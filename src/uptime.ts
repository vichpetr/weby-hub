import type { Env } from './env';
import { closeIncident, openIncident } from './incidents';
import { errorText, iso } from './util';

const TIMEOUT_MS = 15_000;
const RETRY_AFTER_MS = 8_000;
const MAX_REDIRECTS = 4;
const PARALLEL = 5;
const UA = 'weby-hub/1.0 (+https://weby.petrvich.work)';

export interface CheckResult {
  ok: boolean;
  status: number | null;
  ms: number;
  error: string | null;
}

interface SiteRow {
  id: string;
  name: string;
  url: string;
  expect_text: string | null;
  down: number;
}

const sameSite = (a: string, b: string) => a.split('.').slice(-2).join('.') === b.split('.').slice(-2).join('.');

/** One request chain. A redirect to a different domain, such as a sign-in page, proves the site answers and is not followed. */
export async function checkOnce(url: string, expectText: string | null): Promise<CheckResult> {
  const start = Date.now();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let status: number | null = null;
  const result = (error: string | null): CheckResult => ({ ok: !error, status, ms: Date.now() - start, error });
  try {
    let current = new URL(url);
    for (let hop = 0; ; hop++) {
      const res = await fetch(current, { redirect: 'manual', signal, headers: { 'user-agent': UA, 'cache-control': 'no-cache' } });
      status = res.status;
      const location = res.headers.get('location');
      if (status >= 300 && status < 400 && location) {
        await res.body?.cancel();
        const next = new URL(location, current);
        if (!sameSite(next.hostname, current.hostname)) return result(null);
        if (hop >= MAX_REDIRECTS) return result('Příliš mnoho přesměrování');
        current = next;
        continue;
      }
      if (status >= 400) {
        await res.body?.cancel();
        return result(`HTTP ${status}`);
      }
      if (!expectText) {
        await res.body?.cancel();
        return result(null);
      }
      return result((await res.text()).includes(expectText) ? null : `Na stránce chybí text „${expectText}“`);
    }
  } catch (e) {
    return result(e instanceof Error && e.name === 'TimeoutError' ? `Bez odpovědi do ${TIMEOUT_MS / 1000} s` : errorText(e));
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Checks every active site. A failure counts only when a second try a few seconds later fails too. */
export async function runUptime(env: Env, now: number, retryAfterMs = RETRY_AFTER_MS): Promise<number> {
  const sites = (
    await env.DB.prepare(`SELECT id, name, url, expect_text, EXISTS (SELECT 1 FROM incidents i WHERE i.key = 'down:' || sites.id AND i.closed_at IS NULL) AS down
       FROM sites WHERE active = 1 ORDER BY id`).all<SiteRow>()).results;
  const at = iso(now);
  const done: { site: SiteRow; r: CheckResult }[] = [];
  for (let i = 0; i < sites.length; i += PARALLEL) {
    done.push(
      ...(await Promise.all(
        sites.slice(i, i + PARALLEL).map(async (site) => {
          let r = await checkOnce(site.url, site.expect_text);
          if (!r.ok) {
            await wait(retryAfterMs);
            r = await checkOnce(site.url, site.expect_text);
          }
          return { site, r };
        }),
      )),
    );
  }
  if (!done.length) return 0;
  const rows = JSON.stringify(done.map(({ site, r }) => ({ id: site.id, ok: r.ok ? 1 : 0, status: r.status, ms: r.ms, error: r.error })));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO checks (site_id, at, ok, status, ms, error)
       SELECT value ->> 'id', ?, value ->> 'ok', value ->> 'status', value ->> 'ms', value ->> 'error' FROM json_each(?)`,
    ).bind(at, rows),
    env.DB.prepare(
      `UPDATE sites SET last_check_at = ?1, last_ok = j.value ->> 'ok', last_status = j.value ->> 'status', last_ms = j.value ->> 'ms', last_error = j.value ->> 'error'
       FROM json_each(?2) j WHERE sites.id = j.value ->> 'id'`,
    ).bind(at, rows),
    env.DB.prepare(`UPDATE sources SET last_ok_at = ? WHERE kind = 'uptime' AND site_id IN (SELECT value ->> 'id' FROM json_each(?))`).bind(at, rows),
  ]);
  for (const { site, r } of done) {
    const key = `down:${site.id}`;
    if (!r.ok) await openIncident(env, { key, siteId: site.id, kind: 'down', title: `${site.name} neodpovídá`, detail: `${r.error} (${site.url})` }, now);
    else if (site.down) await closeIncident(env, key, now);
  }
  return done.length;
}
