import type { Env } from './env';
import { classifyBot, classifyReferrer } from './bots';
import { errorText, iso } from './util';

const DAY = 864e5;
/** Days filled in on the first run or after an outage of the hub. */
const BACKFILL_DAYS = 7;
const PAGE = 2000;

interface Group {
  count: number;
  sum?: { visits: number };
  dimensions?: { userAgent?: string; clientRefererHost?: string };
}

/** The values go into the query text, so only plain ones are let through. */
export function trafficQuery(zone: string, hosts: string[], day: string, withReferrers = true): string {
  if (!/^[a-f0-9]{32}$/.test(zone)) throw new Error('Neplatné ID zóny');
  if (!hosts.length || hosts.some((h) => !/^[a-z0-9.-]+$/i.test(h))) throw new Error('Neplatný název hostitele');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Neplatný den');
  const filter = `filter: {date: "${day}", requestSource: "eyeball", clientRequestHTTPHost_in: ${JSON.stringify(hosts)}}`;
  return `{ viewer { zones(filter: {zoneTag: "${zone}"}) {
    total: httpRequestsAdaptiveGroups(limit: 1, ${filter}) { count sum { visits } }
    agents: httpRequestsAdaptiveGroups(limit: ${PAGE}, ${filter}, orderBy: [count_DESC]) { count dimensions { userAgent } }
    ${withReferrers ? `referrers: httpRequestsAdaptiveGroups(limit: ${PAGE}, ${filter}, orderBy: [sum_visits_DESC]) { count sum { visits } dimensions { clientRefererHost } }` : ''}
  } } }`;
}

export function summarize(agents: Group[], referrers: Group[], ownHosts: string[]) {
  const bots = new Map<string, { bot: string; purpose: string; requests: number }>();
  for (const g of agents) {
    const hit = classifyBot(g.dimensions?.userAgent ?? '');
    if (!hit) continue;
    const row = bots.get(hit.bot) ?? { ...hit, requests: 0 };
    row.requests += g.count;
    bots.set(hit.bot, row);
  }
  const refs = new Map<string, { host: string; channel: string; visits: number }>();
  for (const g of referrers) {
    const host = (g.dimensions?.clientRefererHost ?? '').toLowerCase();
    const visits = g.sum?.visits ?? 0;
    if (!visits || ownHosts.includes(host)) continue;
    const row = refs.get(host) ?? { host, channel: classifyReferrer(host), visits: 0 };
    row.visits += visits;
    refs.set(host, row);
  }
  return { bots: [...bots.values()], refs: [...refs.values()].sort((a, b) => b.visits - a.visits).slice(0, 50) };
}

type Zone = { total: Group[]; agents: Group[]; referrers?: Group[] };

async function loadZone(token: string, query: string): Promise<{ zone?: Zone; error?: string }> {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json()) as { data?: { viewer?: { zones?: Zone[] } }; errors?: { message: string }[] | null };
  if (!res.ok || body.errors?.length) return { error: body.errors?.[0]?.message ?? `Cloudflare API HTTP ${res.status}` };
  return { zone: body.data?.viewer?.zones?.[0] };
}

/**
 * Loads the oldest missing finished day (UTC) of up to `limit` sites. Called often, so a failed or missed day is made up.
 * The order is random, so sites that keep failing do not hold back the others.
 */
export async function runTraffic(env: Env, now: number, limit = 5): Promise<number> {
  const days = JSON.stringify(Array.from({ length: BACKFILL_DAYS }, (_, i) => iso(now - (BACKFILL_DAYS - i) * DAY).slice(0, 10)));
  const todo = await env.DB.prepare(
    `SELECT s.id, s.cf_zone, s.hosts, MIN(d.value) AS day FROM sites s JOIN json_each(?) d
      WHERE s.active = 1 AND s.cf_zone IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM traffic_daily t WHERE t.site_id = s.id AND t.day = d.value)
      GROUP BY s.id ORDER BY RANDOM() LIMIT ?`,
  )
    .bind(days, limit)
    .all<{ id: string; cf_zone: string; hosts: string; day: string }>();
  let loaded = 0;
  for (const s of todo.results) {
    try {
      if (!env.CF_ANALYTICS_TOKEN) throw new Error('Chybí CF_ANALYTICS_TOKEN');
      const hosts = JSON.parse(s.hosts) as string[];
      let { zone, error } = await loadZone(env.CF_ANALYTICS_TOKEN, trafficQuery(s.cf_zone, hosts, s.day));
      // Zones on the Free plan refuse the whole query because of the referrer field.
      if (error && /clientrefererhost/i.test(error)) ({ zone, error } = await loadZone(env.CF_ANALYTICS_TOKEN, trafficQuery(s.cf_zone, hosts, s.day, false)));
      if (error) throw new Error(error);
      if (!zone) throw new Error('Token nevidí zónu webu');
      const { bots, refs } = summarize(zone.agents, zone.referrers ?? [], hosts);
      await env.DB.batch([
        env.DB.prepare('INSERT OR REPLACE INTO traffic_daily (site_id, day, requests, visits) VALUES (?, ?, ?, ?)').bind(s.id, s.day, zone.total[0]?.count ?? 0, zone.total[0]?.sum?.visits ?? 0),
        env.DB.prepare(
          `INSERT OR REPLACE INTO bots_daily (site_id, day, bot, purpose, requests)
           SELECT ?, ?, value ->> 'bot', value ->> 'purpose', value ->> 'requests' FROM json_each(?)`,
        ).bind(s.id, s.day, JSON.stringify(bots)),
        env.DB.prepare(
          `INSERT OR REPLACE INTO referrals_daily (site_id, day, host, channel, visits)
           SELECT ?, ?, value ->> 'host', value ->> 'channel', value ->> 'visits' FROM json_each(?)`,
        ).bind(s.id, s.day, JSON.stringify(refs)),
        env.DB.prepare(`UPDATE sources SET last_ok_at = ?, last_error = NULL WHERE id = 'traffic:' || ?`).bind(iso(now), s.id),
      ]);
      loaded++;
    } catch (e) {
      console.error('traffic failed', s.id, errorText(e));
      await env.DB.prepare(`UPDATE sources SET last_error = ? WHERE id = 'traffic:' || ?`).bind(errorText(e), s.id).run();
    }
  }
  return loaded;
}
