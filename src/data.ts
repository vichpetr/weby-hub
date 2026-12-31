import type { Env } from './env';
import type { SourceRow } from './google';
import type { Incident } from './incidents';
import { iso } from './util';

export interface SiteView {
  id: string;
  name: string;
  url: string;
  platform: string;
  notion_url: string | null;
  ga_property: string | null;
  expect_text: string | null;
  active: number;
  last_check_at: string | null;
  last_ok: number | null;
  last_status: number | null;
  last_ms: number | null;
  last_error: string | null;
  uptime30: number | null;
  visits7: number | null;
  days7: number;
  visitsPrev: number | null;
  daysPrev: number;
  /** Set only when every loaded day could be split. */
  humans7: number | null;
  humansPrev: number | null;
  ai7: number | null;
  open: number;
  wp: number;
  updates: number;
  critical: number;
  warnings: number;
}

const dayAgo = (now: number, n: number) => iso(now - n * 864e5).slice(0, 10);

export async function listSites(env: Env, now: number, id: string | null = null): Promise<SiteView[]> {
  const rows = await env.DB.prepare(
    `SELECT s.id, s.name, s.url, s.platform, s.notion_url, s.ga_property, s.expect_text, s.active, s.last_check_at, s.last_ok, s.last_status, s.last_ms, s.last_error,
       (SELECT AVG(ok) FROM checks c WHERE c.site_id = s.id AND c.at >= ?1) AS uptime30,
       (SELECT SUM(visits) FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?2) AS visits7,
       (SELECT COUNT(*) FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?2) AS days7,
       (SELECT SUM(visits) FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?3 AND t.day < ?2) AS visitsPrev,
       (SELECT COUNT(*) FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?3 AND t.day < ?2) AS daysPrev,
       (SELECT CASE WHEN COUNT(visits_human) = COUNT(*) THEN SUM(visits_human) END FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?2) AS humans7,
       (SELECT CASE WHEN COUNT(visits_human) = COUNT(*) THEN SUM(visits_human) END FROM traffic_daily t WHERE t.site_id = s.id AND t.day >= ?3 AND t.day < ?2) AS humansPrev,
       (SELECT SUM(requests) FROM bots_daily b WHERE b.site_id = s.id AND b.day >= ?2 AND b.purpose <> 'search') AS ai7,
       (SELECT COUNT(*) FROM incidents i WHERE i.site_id = s.id AND i.closed_at IS NULL) AS open,
       EXISTS (SELECT 1 FROM wp_connections w WHERE w.site_id = s.id) AS wp,
       (SELECT COUNT(*) FROM wp_items i WHERE i.site_id = s.id AND i.update_to IS NOT NULL) AS updates,
       (SELECT COUNT(*) FROM findings f WHERE f.site_id = s.id AND f.severity = 'critical' AND f.resolved_at IS NULL AND f.ignored = 0) AS critical,
       (SELECT COUNT(*) FROM findings f WHERE f.site_id = s.id AND f.severity = 'warn' AND f.resolved_at IS NULL AND f.ignored = 0) AS warnings
     FROM sites s WHERE ?4 IS NULL OR s.id = ?4 ORDER BY s.active DESC, open DESC, s.name`,
  )
    .bind(iso(now - 30 * 864e5), dayAgo(now, 7), dayAgo(now, 14), id)
    .all<SiteView>();
  return rows.results;
}

export async function listIncidents(env: Env, siteId: string | null, limit: number, sites: string[] | null = null): Promise<Incident[]> {
  const rows = await env.DB.prepare('SELECT * FROM incidents WHERE (?1 IS NULL OR site_id = ?1) AND (?3 IS NULL OR site_id IN (SELECT value FROM json_each(?3))) ORDER BY closed_at IS NOT NULL, opened_at DESC LIMIT ?2').bind(siteId, limit, sites && JSON.stringify(sites)).all<Incident>();
  return rows.results;
}

export interface TrafficDay {
  day: string;
  visits: number;
  human: number | null;
  cz: number | null;
  masked: number | null;
}

export async function siteTraffic(env: Env, siteId: string, now: number) {
  const from = dayAgo(now, 30);
  const [days, bots, refs] = await Promise.all([
    env.DB.prepare('SELECT day, visits, visits_human AS human, visits_human_cz AS cz, visits_masked AS masked FROM traffic_daily WHERE site_id = ? AND day >= ? ORDER BY day').bind(siteId, from).all<TrafficDay>(),
    env.DB.prepare('SELECT bot, purpose, SUM(requests) AS n FROM bots_daily WHERE site_id = ? AND day >= ? GROUP BY bot ORDER BY n DESC').bind(siteId, from).all<{ bot: string; purpose: string; n: number }>(),
    env.DB.prepare('SELECT host, channel, SUM(visits) AS n FROM referrals_daily WHERE site_id = ? AND day >= ? GROUP BY host ORDER BY n DESC').bind(siteId, from).all<SourceRow>(),
  ]);
  return { days: days.results, bots: bots.results, refs: refs.results };
}

export interface WpView {
  site_id: string;
  base_url: string;
  login: string;
  auth: 'password' | 'oauth';
  oauth_until: string | null;
  run_id: string | null;
  tool_index: number;
  last_run_at: string | null;
  next_run_at: string;
  last_error: string | null;
  last_skipped: string;
  wp_version: string | null;
  php_version: string | null;
  plugin_version: string | null;
  core_update: string | null;
}

export async function siteWp(env: Env, siteId: string) {
  const [conn, items, findings] = await Promise.all([
    env.DB.prepare(
      `SELECT site_id, base_url, login, auth, oauth_until, run_id, tool_index, last_run_at, next_run_at, last_error, last_skipped, wp_version, php_version, plugin_version, core_update FROM wp_connections WHERE site_id = ?`,
    )
      .bind(siteId)
      .first<WpView>(),
    env.DB.prepare(`SELECT type, slug, name, version, active, update_to, auto_update, vuln FROM wp_items WHERE site_id = ? ORDER BY vuln = 'known' DESC, update_to IS NULL, name`)
      .bind(siteId)
      .all<WpItem>(),
    env.DB.prepare(
      `SELECT key, locator, severity, title, evidence, first_seen, ignored FROM findings WHERE site_id = ? AND resolved_at IS NULL
        ORDER BY ignored, CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, first_seen DESC, key LIMIT 300`,
    )
      .bind(siteId)
      .all<{ key: string; locator: string; severity: string; title: string; evidence: string; first_seen: string; ignored: number }>(),
  ]);
  return { conn, items: items.results, findings: findings.results };
}

export interface WpItem {
  type: string;
  slug: string;
  name: string;
  version: string;
  active: number;
  update_to: string | null;
  auto_update: number;
  vuln: string;
}

export async function listUpdates(env: Env) {
  const [items, conns] = await Promise.all([
    env.DB.prepare(
      `SELECT i.*, s.name AS site_name FROM wp_items i JOIN sites s ON s.id = i.site_id WHERE s.active = 1 AND (i.update_to IS NOT NULL OR i.vuln = 'known')
        ORDER BY i.vuln = 'known' DESC, s.name, i.name`,
    ).all<WpItem & { site_id: string; site_name: string }>(),
    env.DB.prepare(
      `SELECT s.id AS site_id, s.name AS site_name, c.base_url, c.wp_version, c.php_version, c.core_update, c.run_id, c.tool_index, c.last_run_at, c.last_error, c.site_id IS NOT NULL AS connected
         FROM sites s LEFT JOIN wp_connections c ON c.site_id = s.id WHERE s.platform = 'wordpress' AND s.active = 1 ORDER BY s.name`,
    ).all<{ site_id: string; site_name: string; base_url: string | null; wp_version: string | null; php_version: string | null; core_update: string | null; run_id: string | null; tool_index: number; last_run_at: string | null; last_error: string | null; connected: number }>(),
  ]);
  return { items: items.results, conns: conns.results };
}

export async function listSources(env: Env) {
  const rows = await env.DB.prepare(
    `SELECT s.id, s.kind, s.name, s.max_age_min, s.created_at, s.last_ok_at, s.status, s.message, s.last_error, w.name AS site_name
       FROM sources s LEFT JOIN sites w ON w.id = s.site_id WHERE COALESCE(w.active, 1) = 1 ORDER BY s.kind = 'report' DESC, s.kind, w.name, s.name`,
  ).all<{ id: string; kind: string; name: string; max_age_min: number; created_at: string; last_ok_at: string | null; status: string | null; message: string | null; last_error: string | null; site_name: string | null }>();
  return rows.results;
}

export async function allSites(env: Env): Promise<{ id: string; name: string }[]> {
  return (await env.DB.prepare('SELECT id, name FROM sites ORDER BY name').all<{ id: string; name: string }>()).results;
}
