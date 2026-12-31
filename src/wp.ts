import type { Env } from './env';
import { closeIncident, openIncident } from './incidents';
import { decrypt, encrypt, errorText, formatLocal, iso, randomId } from './util';
import { WpError, callMcp, callTool, normalizeBase, renewTokens, revokeTokens, type Envelope, type Params, type WpTokens } from './wp-client';

/** Read-only tools of the WP Audit Reader plugin, in the order of one audit. */
const TOOLS: { name: string; batch?: number }[] = [
  { name: 'self-check' },
  { name: 'environment' },
  { name: 'plugins-themes', batch: 10 },
  { name: 'core-integrity', batch: 1000 },
  { name: 'plugin-integrity', batch: 3 },
  { name: 'suspicious-files', batch: 1000 },
  { name: 'content-scan', batch: 200 },
  { name: 'users-access', batch: 200 },
  { name: 'configuration' },
  { name: 'cron' },
  { name: 'database' },
  { name: 'debug-log' },
];
const EVERY_MS = 24 * 3600_000;
const MAX_FAILS = 3;
/** The plugin ends an authorization 90 days after consent, however often its tokens are renewed. */
const OAUTH_GRANT_MS = 90 * 24 * 3600_000;
const OAUTH_WARN_MS = 7 * 24 * 3600_000;
const MAX_PAGES = 200;

interface Connection {
  site_id: string;
  site_name: string;
  base_url: string;
  login: string;
  auth: 'password' | 'oauth';
  password_enc: string;
  run_id: string | null;
  tool_index: number;
  cursor: string | null;
  page: number;
  tool_complete: number;
  fails: number;
  skipped: string;
}

export async function saveConnection(env: Env, siteId: string, baseUrl: string, login: string, password: string, now: number): Promise<void> {
  const base = normalizeBase(baseUrl);
  // Proves the credentials before anything is stored.
  await callTool(base, login, password, 'self-check', {});
  await store(env, siteId, base, login, 'password', password, null, now);
}

export async function saveOauthConnection(env: Env, siteId: string, base: string, tokens: WpTokens, now: number): Promise<void> {
  try {
    await callMcp(base, tokens.access, 'self-check', {});
  } catch (e) {
    await revokeTokens(tokens);
    throw e;
  }
  await store(env, siteId, base, '', 'oauth', JSON.stringify(tokens), iso(now + OAUTH_GRANT_MS), now);
}

async function store(env: Env, siteId: string, base: string, login: string, auth: Connection['auth'], secret: string, until: string | null, now: number): Promise<void> {
  const encrypted = await encrypt(env.TOKEN_ENC_KEY, secret);
  await revokeStored(env, siteId);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO wp_connections (site_id, base_url, login, password_enc, next_run_at, auth, oauth_until) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (site_id) DO UPDATE SET base_url = excluded.base_url, login = excluded.login, password_enc = excluded.password_enc,
         auth = excluded.auth, oauth_until = excluded.oauth_until, next_run_at = excluded.next_run_at, run_id = NULL, fails = 0, last_error = NULL`,
    ).bind(siteId, base, login, encrypted, iso(now), auth, until),
    env.DB.prepare(`INSERT OR IGNORE INTO sources (id, site_id, kind, name, max_age_min, created_at) VALUES ('wp:' || ?1, ?1, 'wp', 'Audit WordPressu', 2880, ?2)`).bind(siteId, iso(now)),
  ]);
  await closeIncident(env, `wp-auth:${siteId}`, now);
}

async function revokeStored(env: Env, siteId: string): Promise<void> {
  const old = await env.DB.prepare(`SELECT password_enc FROM wp_connections WHERE site_id = ? AND auth = 'oauth'`).bind(siteId).first<{ password_enc: string }>();
  if (!old) return;
  // Tokens that cannot be read any more must not block a new connection.
  const tokens = await decrypt(env.TOKEN_ENC_KEY, old.password_enc).then((v) => JSON.parse(v) as WpTokens, () => null);
  if (tokens) await revokeTokens(tokens);
}

async function callConnected(env: Env, c: Connection, tool: string, params: Params, now: number): Promise<Envelope> {
  const secret = await decrypt(env.TOKEN_ENC_KEY, c.password_enc);
  if (c.auth === 'password') return callTool(c.base_url, c.login, secret, tool, params);
  let tokens = JSON.parse(secret) as WpTokens;
  let stored = c.password_enc;
  const renew = async () => {
    tokens = await renewTokens(tokens, now);
    const next = await encrypt(env.TOKEN_ENC_KEY, JSON.stringify(tokens));
    // A refresh token works once, so the new one is stored before use. A connection made meanwhile is left alone.
    await env.DB.prepare('UPDATE wp_connections SET password_enc = ? WHERE site_id = ? AND password_enc = ?').bind(next, c.site_id, stored).run();
    stored = next;
  };
  if (tokens.access_until < now + 60_000) await renew();
  try {
    return await callMcp(c.base_url, tokens.access, tool, params);
  } catch (e) {
    if (!(e instanceof WpError) || e.status !== 401) throw e;
    await renew();
    return callMcp(c.base_url, tokens.access, tool, params);
  }
}

async function askAgain(env: Env, siteId: string, name: string, why: string, now: number): Promise<void> {
  const key = `wp-auth:${siteId}`;
  const detail = `${why} V detailu webu v hubu klikni na Připojit přes WordPress.`;
  // Mailed again when the warning turns into a failure, but not on every failed try.
  const open = await env.DB.prepare('SELECT detail FROM incidents WHERE key = ? AND closed_at IS NULL').bind(key).first<{ detail: string }>();
  await openIncident(env, { key, siteId, kind: 'wp', title: `${name}: obnov připojení WordPressu`, detail, remind: open !== null && open.detail !== detail }, now);
}

async function warnExpiring(env: Env, now: number): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT c.site_id, c.oauth_until, s.name FROM wp_connections c JOIN sites s ON s.id = c.site_id
      WHERE s.active = 1 AND c.oauth_until <= ? AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.key = 'wp-auth:' || c.site_id AND i.closed_at IS NULL)`,
  )
    .bind(iso(now + OAUTH_WARN_MS))
    .all<{ site_id: string; oauth_until: string; name: string }>();
  for (const r of rows.results) await askAgain(env, r.site_id, r.name, `Souhlas ve WordPressu platí do ${formatLocal(r.oauth_until, env.TIMEZONE)}.`, now);
}

export async function deleteConnection(env: Env, siteId: string, now: number): Promise<void> {
  await revokeStored(env, siteId);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM wp_connections WHERE site_id = ?').bind(siteId),
    env.DB.prepare(`DELETE FROM sources WHERE id = 'wp:' || ?`).bind(siteId),
    env.DB.prepare('DELETE FROM wp_items WHERE site_id = ?').bind(siteId),
    env.DB.prepare('DELETE FROM findings WHERE site_id = ?').bind(siteId),
    env.DB.prepare(`UPDATE incidents SET closed_at = ? WHERE key IN ('silence:wp:' || ?2, 'wp:' || ?2, 'wp-auth:' || ?2) AND closed_at IS NULL`).bind(iso(now), siteId),
  ]);
}

/**
 * Runs up to `maxCalls` requests of due audits, one after another. An audit continues over several cron runs, one page per request.
 * The slot picks the sites of this run. It follows the rowid, which a site keeps, so two runs never work on the same audit.
 */
export async function runWp(env: Env, now: number, slot = { index: 0, count: 1 }, maxCalls = 6): Promise<number> {
  if (slot.index === 0) await warnExpiring(env, now);
  let calls = 0;
  const failed = new Set<string>();
  while (calls < maxCalls) {
    const due = await env.DB.prepare(
      `SELECT c.*, s.name AS site_name FROM wp_connections c JOIN sites s ON s.id = c.site_id
        WHERE s.active = 1 AND c.rowid % ? = ? AND (c.run_id IS NOT NULL OR c.next_run_at <= ?) AND c.site_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY c.run_id IS NULL, c.next_run_at LIMIT 1`,
    )
      .bind(slot.count, slot.index, iso(now), JSON.stringify([...failed]))
      .first<Connection>();
    if (!due) break;
    calls++;
    if (!(await step(env, due, now))) failed.add(due.site_id);
  }
  return calls;
}

async function step(env: Env, c: Connection, now: number): Promise<boolean> {
  const runId = c.run_id ?? randomId();
  const index = c.run_id ? c.tool_index : 0;
  const page = c.run_id ? c.page : 0;
  const cursor = c.run_id ? c.cursor : null;
  const skipped: string[] = c.run_id ? JSON.parse(c.skipped) : [];
  const tool = TOOLS[index]!;
  let result: Envelope;
  try {
    const params: Params = {};
    if (tool.batch) params.batch = tool.batch;
    if (cursor) params.cursor = cursor;
    result = await callConnected(env, c, tool.name, params, now);
  } catch (e) {
    const code = e instanceof WpError ? e.code : '';
    const message = `${tool.name}: ${errorText(e)}`;
    const fails = c.fails + 1;
    // An older plugin lacks some tools; that is a gap in the audit, not its failure.
    if (index > 0 && code === 'rest_no_route') {
      await advance(env, c, runId, index, [...skipped, tool.name], now);
      return true;
    }
    if (code === 'reauth') await askAgain(env, c.site_id, c.site_name, 'Souhlas ve WordPressu už neplatí, audit neběží.', now);
    if (fails < MAX_FAILS && code !== 'reauth') {
      await env.DB.prepare('UPDATE wp_connections SET run_id = ?, tool_index = ?, page = ?, cursor = ?, skipped = ?, fails = ?, last_error = ? WHERE site_id = ?')
        .bind(runId, index, page, cursor, JSON.stringify(skipped), fails, message, c.site_id)
        .run();
    } else if (index === 0 || code === 'reauth') {
      // Nothing works without self-check or consent: give up until tomorrow. The silence check reports a lasting failure.
      await env.DB.batch([
        env.DB.prepare('UPDATE wp_connections SET run_id = NULL, fails = 0, last_error = ?, next_run_at = ? WHERE site_id = ?').bind(message, iso(now + EVERY_MS), c.site_id),
        env.DB.prepare(`UPDATE sources SET last_error = ? WHERE id = 'wp:' || ?`).bind(message, c.site_id),
      ]);
    } else {
      await env.DB.prepare('UPDATE wp_connections SET last_error = ? WHERE site_id = ?').bind(message, c.site_id).run();
      await advance(env, c, runId, index, [...skipped, tool.name], now);
    }
    return false;
  }

  const more = !!result.next_cursor && result.next_cursor !== cursor && page + 1 < MAX_PAGES;
  // Findings missing from an incomplete or unverifiable answer must not count as fixed.
  const complete = (page === 0 || c.tool_complete === 1) && (more || !result.truncated) && !result.findings.some((f) => /cannot-verify|source-unavailable/.test(f.finding_key));
  await env.DB.batch([...storePage(env, c.site_id, runId, tool.name, result, now)]);
  if (more) {
    await env.DB.prepare(
      'UPDATE wp_connections SET run_id = ?, tool_index = ?, cursor = ?, page = ?, tool_complete = ?, fails = 0, skipped = ? WHERE site_id = ?',
    )
      .bind(runId, index, result.next_cursor, page + 1, complete ? 1 : 0, JSON.stringify(skipped), c.site_id)
      .run();
    return true;
  }
  if (complete) {
    const stmts = [env.DB.prepare('UPDATE findings SET resolved_at = ? WHERE site_id = ? AND tool = ? AND run_id <> ? AND resolved_at IS NULL').bind(iso(now), c.site_id, tool.name, runId)];
    if (tool.name === 'plugins-themes') stmts.push(env.DB.prepare('DELETE FROM wp_items WHERE site_id = ? AND run_id <> ?').bind(c.site_id, runId));
    await env.DB.batch(stmts);
  }
  await advance(env, c, runId, index, complete ? skipped : [...skipped, tool.name], now);
  return true;
}

function storePage(env: Env, siteId: string, runId: string, tool: string, r: Envelope, now: number): D1PreparedStatement[] {
  const stmts = [
    env.DB.prepare(
      `INSERT INTO findings (site_id, key, locator, tool, severity, title, evidence, first_seen, last_seen, run_id)
       SELECT ?1, value ->> 'finding_key', COALESCE(value ->> 'path', value ->> 'id', ''), ?2, value ->> 'severity_hint', value ->> 'title', value ->> 'evidence', ?3, ?3, ?4
         FROM json_each(?5) WHERE true
       ON CONFLICT (site_id, key, locator) DO UPDATE SET tool = excluded.tool, severity = excluded.severity, title = excluded.title, evidence = excluded.evidence,
         last_seen = excluded.last_seen, run_id = excluded.run_id,
         first_seen = CASE WHEN resolved_at IS NULL THEN first_seen ELSE excluded.first_seen END, resolved_at = NULL`,
    ).bind(siteId, tool, iso(now), runId, JSON.stringify(r.findings)),
  ];
  if (tool === 'self-check') {
    stmts.push(env.DB.prepare('UPDATE wp_connections SET plugin_version = ?, wp_version = ? WHERE site_id = ?').bind(r.site.plugin_version, r.site.wp_version, siteId));
  }
  if (tool === 'environment') {
    stmts.push(
      env.DB.prepare('UPDATE wp_connections SET php_version = ?, core_update = ? WHERE site_id = ?').bind(
        r.data?.php?.version ?? null,
        r.data?.updates?.core_available ? (r.data.updates.core_latest ?? 'ano') : null,
        siteId,
      ),
    );
  }
  if (tool === 'plugins-themes') {
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO wp_items (site_id, type, slug, name, version, active, update_to, auto_update, vuln, run_id)
         SELECT ?1, value ->> 'type', value ->> 'slug', value ->> 'name', value ->> 'version', value ->> 'active', NULLIF(value ->> 'update', ''), value ->> 'auto_update',
                COALESCE(value ->> '$.vulnerabilities.status', 'n/a'), ?2 FROM json_each(?3)`,
      ).bind(siteId, runId, JSON.stringify(r.data?.items ?? [])),
    );
  }
  return stmts;
}

/** Moves to the next tool, or closes the audit after the last one. */
async function advance(env: Env, c: Connection, runId: string, index: number, skipped: string[], now: number): Promise<void> {
  if (index + 1 < TOOLS.length) {
    await env.DB.prepare('UPDATE wp_connections SET run_id = ?, tool_index = ?, cursor = NULL, page = 0, tool_complete = 1, fails = 0, skipped = ? WHERE site_id = ?')
      .bind(runId, index + 1, JSON.stringify(skipped), c.site_id)
      .run();
    return;
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE wp_connections SET run_id = NULL, tool_index = 0, cursor = NULL, page = 0, fails = 0, skipped = '[]', last_skipped = ?, last_run_at = ?, next_run_at = ?,
              last_error = CASE WHEN ? THEN last_error END WHERE site_id = ?`,
    ).bind(JSON.stringify(skipped), iso(now), iso(now + EVERY_MS), skipped.length ? 1 : 0, c.site_id),
    env.DB.prepare(`UPDATE sources SET last_ok_at = ?, last_error = NULL WHERE id = 'wp:' || ?`).bind(iso(now), c.site_id),
  ]);
  await updateWpIncident(env, c.site_id, now, runId);
}

/** Evidence such as "line 1" says little without the file it is in. */
export const describe = (f: { evidence: string; locator: string }) => (f.locator && !f.evidence.includes(f.locator) ? `${f.locator} (${f.evidence})` : f.evidence);

/** One incident per site for all critical findings. It is mailed again only when the finished audit brought a new one. */
export async function updateWpIncident(env: Env, siteId: string, now: number, runId?: string): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT f.title, f.evidence, f.locator, f.first_seen, f.last_seen, f.run_id, s.name FROM findings f JOIN sites s ON s.id = f.site_id
      WHERE f.site_id = ? AND f.severity = 'critical' AND f.resolved_at IS NULL AND f.ignored = 0 ORDER BY f.first_seen DESC, f.key`,
  )
    .bind(siteId)
    .all<{ title: string; evidence: string; locator: string; first_seen: string; last_seen: string; run_id: string; name: string }>();
  const list = rows.results;
  if (!list.length) return closeIncident(env, `wp:${siteId}`, now);
  const fresh = !!runId && list.some((f) => f.run_id === runId && f.first_seen === f.last_seen);
  const shown = list.slice(0, 10).map((f) => `${f.title}: ${describe(f)}`);
  if (list.length > shown.length) shown.push(`a dalších ${list.length - shown.length}`);
  await openIncident(
    env,
    { key: `wp:${siteId}`, siteId, kind: 'wp', title: `${list[0]!.name}: kritické nálezy ve WordPressu (${list.length})`, detail: shown.join('\n'), remind: fresh },
    now,
  );
}
