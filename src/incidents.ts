import type { Env } from './env';
import { iso, randomId } from './util';

export type IncidentKind = 'down' | 'silence' | 'report' | 'wp';

export interface Incident {
  id: string;
  key: string;
  site_id: string | null;
  kind: IncidentKind;
  title: string;
  detail: string | null;
  opened_at: string;
  closed_at: string | null;
}

/** Opens an incident unless one with the same key is open. With remind, a changed situation is mailed again. */
export async function openIncident(
  env: Env,
  i: { key: string; siteId: string | null; kind: IncidentKind; title: string; detail: string | null; remind?: boolean },
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO incidents (id, key, site_id, kind, title, detail, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) WHERE closed_at IS NULL DO UPDATE SET title = excluded.title, detail = excluded.detail,
       open_mail_at = CASE WHEN ? THEN NULL ELSE open_mail_at END`,
  )
    .bind(randomId(), i.key, i.siteId, i.kind, i.title, i.detail, iso(now), i.remind ? 1 : 0)
    .run();
}

export async function closeIncident(env: Env, key: string, now: number): Promise<void> {
  await env.DB.prepare('UPDATE incidents SET closed_at = ? WHERE key = ? AND closed_at IS NULL').bind(iso(now), key).run();
}
