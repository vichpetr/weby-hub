import type { Env } from './env';
import { browserVersion, classifyBot, classifyReferrer, isDeclaredBot } from './bots';
import { errorText, iso } from './util';

const DAY = 864e5;
/** Days filled in on the first run or after an outage of the hub. */
const BACKFILL_DAYS = 7;
const PAGE = 2000;
const CLIENT_PAGE = 5000;
/** Fields that some Cloudflare plans refuse, together with the whole query. */
const OPTIONAL = ['clientRefererHost', 'clientIP', 'verifiedBotCategory'];

interface Group {
  count: number;
  sum?: { visits: number };
  dimensions?: Partial<Record<'userAgent' | 'clientRefererHost' | 'clientIP' | 'verifiedBotCategory' | 'clientCountryName' | 'edgeResponseContentTypeName', string>>;
}

/** The values go into the query text, so only plain ones are let through. */
export function trafficQuery(zone: string, hosts: string[], day: string, without: string[] = []): string {
  if (!/^[a-f0-9]{32}$/.test(zone)) throw new Error('Neplatné ID zóny');
  if (!hosts.length || hosts.some((h) => !/^[a-z0-9.-]+$/i.test(h))) throw new Error('Neplatný název hostitele');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Neplatný den');
  const filter = `filter: {date: "${day}", requestSource: "eyeball", clientRequestHTTPHost_in: ${JSON.stringify(hosts)}}`;
  const client = ['userAgent', 'clientCountryName', 'edgeResponseContentTypeName', 'clientIP', 'verifiedBotCategory'].filter((f) => !without.includes(f));
  return `{ viewer { zones(filter: {zoneTag: "${zone}"}) {
    total: httpRequestsAdaptiveGroups(limit: 1, ${filter}) { count sum { visits } }
    agents: httpRequestsAdaptiveGroups(limit: ${PAGE}, ${filter}, orderBy: [count_DESC]) { count dimensions { userAgent } }
    clients: httpRequestsAdaptiveGroups(limit: ${CLIENT_PAGE}, ${filter}, orderBy: [count_DESC]) { count sum { visits } dimensions { ${client.join(' ')} } }
    ${without.includes('clientRefererHost') ? '' : `referrers: httpRequestsAdaptiveGroups(limit: ${PAGE}, ${filter}, orderBy: [sum_visits_DESC]) { count sum { visits } dimensions { clientRefererHost } }`}
  } } }`;
}

export interface Split {
  human: number;
  humanCz: number;
  masked: number;
}

/** About a year and a half of releases. Scrapers copy a browser name once and keep it for years. */
const OUTDATED = 20;

/**
 * Splits visits by who probably made them. An ordinary browser is up to date and also loads the scripts and styles of
 * a page; most robots that only pretend to be one fail in one or the other. Addresses are used here to pair the requests
 * and are never stored.
 */
export function splitVisits(clients: Group[]): Split | null {
  // Without addresses, or with a cut list, page loads cannot be paired with their scripts.
  if (clients.length >= CLIENT_PAGE || clients.some((g) => g.dimensions?.clientIP === undefined)) return null;
  const visitors = new Map<string, { ip: string; version: number | null; visits: number; cz: boolean; pages: number; assets: number }>();
  for (const { count, sum, dimensions: d = {} } of clients) {
    const ua = d.userAgent ?? '';
    if (d.verifiedBotCategory || isDeclaredBot(ua)) continue;
    const key = `${d.clientIP} ${ua}`;
    const v = visitors.get(key) ?? { ip: d.clientIP!, version: browserVersion(ua), visits: 0, cz: d.clientCountryName === 'CZ', pages: 0, assets: 0 };
    v.visits += sum?.visits ?? 0;
    if (d.edgeResponseContentTypeName === 'html') v.pages += count;
    if (/^(js|css)$/.test(d.edgeResponseContentTypeName ?? '')) v.assets += count;
    visitors.set(key, v);
  }
  // The newest version counts only when two addresses have it, so one made-up number changes nothing.
  const seen = new Map<number, Set<string>>();
  for (const v of visitors.values()) if (v.version) seen.set(v.version, (seen.get(v.version) ?? new Set()).add(v.ip));
  const newest = Math.max(0, ...[...seen].filter(([, ips]) => ips.size > 1).map(([version]) => version));

  const out = { human: 0, humanCz: 0, masked: 0 };
  for (const v of visitors.values()) {
    const scraper = !v.assets || (v.pages >= 20 && v.pages > 10 * v.assets) || (v.version !== null && v.version <= newest - OUTDATED);
    if (scraper) out.masked += v.visits;
    else {
      out.human += v.visits;
      if (v.cz) out.humanCz += v.visits;
    }
  }
  return out;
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

type Zone = { total: Group[]; agents: Group[]; clients: Group[]; referrers?: Group[] };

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
export async function runTraffic(env: Env, now: number, limit = 3): Promise<number> {
  const days = JSON.stringify(Array.from({ length: BACKFILL_DAYS }, (_, i) => iso(now - (BACKFILL_DAYS - i) * DAY).slice(0, 10)));
  const todo = await env.DB.prepare(
    `SELECT s.id, s.cf_zone, s.hosts, MIN(d.value) AS day FROM sites s JOIN json_each(?) d
      WHERE s.active = 1 AND s.cf_zone IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM traffic_daily t WHERE t.site_id = s.id AND t.day = d.value AND t.split = 1)
      GROUP BY s.id ORDER BY RANDOM() LIMIT ?`,
  )
    .bind(days, limit)
    .all<{ id: string; cf_zone: string; hosts: string; day: string }>();
  let loaded = 0;
  for (const s of todo.results) {
    try {
      if (!env.CF_ANALYTICS_TOKEN) throw new Error('Chybí CF_ANALYTICS_TOKEN');
      const hosts = JSON.parse(s.hosts) as string[];
      const without: string[] = [];
      let { zone, error } = await loadZone(env.CF_ANALYTICS_TOKEN, trafficQuery(s.cf_zone, hosts, s.day));
      for (;;) {
        const refused = OPTIONAL.find((f) => !without.includes(f) && error?.toLowerCase().includes(`'${f.toLowerCase()}'`));
        if (!refused) break;
        without.push(refused);
        ({ zone, error } = await loadZone(env.CF_ANALYTICS_TOKEN, trafficQuery(s.cf_zone, hosts, s.day, without)));
      }
      if (error) throw new Error(error);
      if (!zone) throw new Error('Token nevidí zónu webu');
      const { bots, refs } = summarize(zone.agents, zone.referrers ?? [], hosts);
      const split = splitVisits(zone.clients);
      await env.DB.batch([
        env.DB.prepare(
          'INSERT OR REPLACE INTO traffic_daily (site_id, day, requests, visits, visits_human, visits_human_cz, visits_masked, split) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
        ).bind(s.id, s.day, zone.total[0]?.count ?? 0, zone.total[0]?.sum?.visits ?? 0, split?.human ?? null, split?.humanCz ?? null, split?.masked ?? null),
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
