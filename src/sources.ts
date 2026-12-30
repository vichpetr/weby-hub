import type { Env } from './env';
import { closeIncident, openIncident } from './incidents';
import { duration, iso, randomId, sha256 } from './util';

interface SourceRow {
  id: string;
  site_id: string | null;
  site_name: string | null;
  name: string;
  max_age_min: number;
  created_at: string;
  last_ok_at: string | null;
  last_error: string | null;
  open: number;
}

/** Opens an incident for every source that stopped delivering, closes it when data come again. */
export async function runSilence(env: Env, now: number): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT s.id, s.site_id, w.name AS site_name, s.name, s.max_age_min, s.created_at, s.last_ok_at, s.last_error,
            EXISTS (SELECT 1 FROM incidents i WHERE i.key = 'silence:' || s.id AND i.closed_at IS NULL) AS open
       FROM sources s LEFT JOIN sites w ON w.id = s.site_id WHERE COALESCE(w.active, 1) = 1`,
  ).all<SourceRow>();
  for (const s of rows.results) {
    const since = s.last_ok_at ?? s.created_at;
    const silent = now - Date.parse(since) > s.max_age_min * 60_000;
    if (silent && !s.open) {
      const what = [s.site_name, s.name].filter(Boolean).join(' – ');
      const detail = `${s.last_ok_at ? 'Poslední data před' : 'Od založení nepřišla žádná data, čeká se'} ${duration(since, now)}.${s.last_error ? ` Poslední chyba: ${s.last_error}` : ''}`;
      await openIncident(env, { key: `silence:${s.id}`, siteId: s.site_id, kind: 'silence', title: `Ticho: ${what}`, detail }, now);
    } else if (!silent && s.open) {
      await closeIncident(env, `silence:${s.id}`, now);
    }
  }
}

/** Creates a source for an own app or scheduled job. The token is returned once and only its hash is stored. */
export async function createReportSource(env: Env, name: string, siteId: string | null, maxAgeMin: number, now: number): Promise<string> {
  const token = `whb_${randomId(32)}`;
  await env.DB.prepare(`INSERT INTO sources (id, site_id, kind, name, max_age_min, token_hash, created_at) VALUES (?, ?, 'report', ?, ?, ?, ?)`)
    .bind(`report:${randomId()}`, siteId, name, maxAgeMin, await sha256(token), iso(now))
    .run();
  return token;
}

const STATUSES = ['ok', 'warn', 'fail'];

/** POST /api/report with a Bearer token and optional JSON {"status": "ok|warn|fail", "message": "…"}. */
export async function receiveReport(env: Env, request: Request, now: number): Promise<Response> {
  const reply = (status: number, body: object) => Response.json(body, { status });
  const token = /^Bearer (whb_[A-Za-z0-9_-]{20,64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return reply(401, { error: 'missing or malformed token' });
  const source = await env.DB.prepare(`SELECT s.id, s.site_id, s.name, COALESCE(w.active, 1) AS active FROM sources s LEFT JOIN sites w ON w.id = s.site_id WHERE s.token_hash = ?`)
    .bind(await sha256(token))
    .first<{ id: string; site_id: string | null; name: string; active: number }>();
  if (!source) return reply(401, { error: 'unknown token' });
  if (Number(request.headers.get('content-length') ?? 0) > 4096) return reply(413, { error: 'body too large' });
  const text = await request.text();
  if (text.length > 4096) return reply(413, { error: 'body too large' });
  let body: { status?: unknown; message?: unknown } = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') throw new Error();
      body = parsed;
    } catch {
      return reply(400, { error: 'body must be a JSON object' });
    }
  }
  const status = body.status ?? 'ok';
  if (typeof status !== 'string' || !STATUSES.includes(status)) return reply(400, { error: 'status must be ok, warn or fail' });
  const message = typeof body.message === 'string' ? body.message.slice(0, 500) : null;
  await env.DB.prepare('UPDATE sources SET last_ok_at = ?, status = ?, message = ? WHERE id = ?').bind(iso(now), status, message, source.id).run();
  const key = `report:${source.id}`;
  // A site that is not watched must not send e-mails, but its reports are still recorded.
  if (status === 'fail' && !source.active) return reply(200, { ok: true });
  if (status === 'fail') await openIncident(env, { key, siteId: source.site_id, kind: 'report', title: `${source.name} hlásí chybu`, detail: message }, now);
  else await closeIncident(env, key, now);
  return reply(200, { ok: true });
}
