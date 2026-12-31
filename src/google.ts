import { SignJWT, importPKCS8 } from 'jose';
import { classifyReferrer, type Channel } from './bots';
import type { Env } from './env';
import { errorText, iso } from './util';

const DAY = 864e5;
const HOUR = 36e5;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEARCH_API = 'https://searchconsole.googleapis.com/webmasters/v3/sites';
const ANALYTICS_API = 'https://analyticsdata.googleapis.com/v1beta/properties';
const SCOPES = 'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly';

export interface SearchStats {
  clicks: number;
  impressions: number;
  queries: { query: string; clicks: number; impressions: number; position: number }[];
}
export type SourceRow = { host: string; channel: Channel; n: number };
export interface GoogleStats {
  search: SearchStats | null;
  search_error: string | null;
  sources: SourceRow[] | null;
  sources_error: string | null;
}

async function accessToken(key: string, now: number): Promise<string> {
  let account: { client_email?: string; private_key?: string };
  try {
    account = JSON.parse(key);
  } catch {
    // The parser's own message would quote a piece of the key.
    throw new Error('GOOGLE_SA_KEY není platný JSON');
  }
  if (!account.client_email || !account.private_key) throw new Error('GOOGLE_SA_KEY není klíč servisního účtu');
  const assertion = await new SignJWT({ scope: SCOPES })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(account.client_email)
    .setAudience(TOKEN_URL)
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor(now / 1000) + 600)
    .sign(await importPKCS8(account.private_key, 'RS256'));
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json()) as { access_token?: string; error_description?: string };
  if (!body.access_token) throw new Error(`Přihlášení ke Googlu selhalo: ${body.error_description ?? `HTTP ${res.status}`}`);
  return body.access_token;
}

async function call<T>(token: string, url: string, body?: object): Promise<T> {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(data.error?.message ?? `Google API HTTP ${res.status}`);
  return data;
}

/** A property of the whole parent domain would mix in other sites, so only the site's own domain counts. */
export function pickProperty(siteUrl: string, properties: string[]): string | null {
  const host = new URL(siteUrl).hostname;
  const bare = host.replace(/^www\./, '');
  return [`sc-domain:${bare}`, `https://${host}/`, `https://${bare}/`, `https://www.${bare}/`].find((p) => properties.includes(p)) ?? null;
}

async function loadSearch(token: string, siteUrl: string, now: number): Promise<SearchStats> {
  const { siteEntry = [] } = await call<{ siteEntry?: { siteUrl: string }[] }>(token, SEARCH_API);
  const property = pickProperty(siteUrl, siteEntry.map((s) => s.siteUrl));
  if (!property) throw new Error('Servisní účet tento web v Search Console nevidí');
  // Google finishes the numbers of a day about two days later.
  const range = { startDate: iso(now - 29 * DAY).slice(0, 10), endDate: iso(now - 2 * DAY).slice(0, 10) };
  type Rows = { rows?: { keys?: string[]; clicks: number; impressions: number; position: number }[] };
  const url = `${SEARCH_API}/${encodeURIComponent(property)}/searchAnalytics/query`;
  const [total, queries] = await Promise.all([call<Rows>(token, url, range), call<Rows>(token, url, { ...range, dimensions: ['query'], rowLimit: 10 })]);
  return {
    clicks: total.rows?.[0]?.clicks ?? 0,
    impressions: total.rows?.[0]?.impressions ?? 0,
    queries: (queries.rows ?? []).map((r) => ({ query: r.keys?.[0] ?? '', clicks: r.clicks, impressions: r.impressions, position: Math.round(r.position * 10) / 10 })),
  };
}

export function sourceChannel(group: string, source: string): Channel {
  const known = classifyReferrer(source);
  if (known === 'ai') return 'ai';
  if (/paid|display|cross-network/i.test(group)) return 'ads';
  if (/search/i.test(group)) return 'search';
  if (/social|video/i.test(group)) return 'social';
  if (/email/i.test(group)) return 'email';
  return /referral/i.test(group) ? known : 'direct';
}

async function loadSources(token: string, property: string): Promise<SourceRow[]> {
  const { rows = [] } = await call<{ rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] }>(token, `${ANALYTICS_API}/${property}:runReport`, {
    dateRanges: [{ startDate: '28daysAgo', endDate: 'yesterday' }],
    dimensions: [{ name: 'sessionDefaultChannelGroup' }, { name: 'sessionSource' }],
    metrics: [{ name: 'sessions' }],
    orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    limit: 10_000,
  });
  const all = rows.map(({ dimensionValues: [group, source], metricValues: [sessions] }) => ({
    host: source.value.startsWith('(') ? '' : source.value,
    channel: sourceChannel(group.value, source.value),
    n: Number(sessions.value),
  }));
  // Names of small sources are not stored, their visits still count in the channel.
  const rest = new Map<Channel, number>();
  for (const r of all.splice(50)) rest.set(r.channel, (rest.get(r.channel) ?? 0) + r.n);
  return [...all, ...[...rest].map(([channel, n]) => ({ host: '', channel, n }))];
}

/** Refreshes the site that has waited longest, one per run, each about once a day. */
export async function runGoogle(env: Env, now: number): Promise<void> {
  if (!env.GOOGLE_SA_KEY) return;
  const site = await env.DB.prepare(
    `SELECT s.id, s.url, s.ga_property FROM sites s LEFT JOIN google_stats g ON g.site_id = s.id
      WHERE s.active = 1 AND (g.next_at IS NULL OR g.next_at <= ?) ORDER BY g.next_at LIMIT 1`,
  )
    .bind(iso(now))
    .first<{ id: string; url: string; ga_property: string | null }>();
  if (!site) return;
  let search: PromiseSettledResult<SearchStats>;
  let sources: PromiseSettledResult<SourceRow[] | null>;
  try {
    const token = await accessToken(env.GOOGLE_SA_KEY, now);
    [search, sources] = await Promise.allSettled([loadSearch(token, site.url, now), site.ga_property ? loadSources(token, site.ga_property) : null]);
  } catch (reason) {
    search = sources = { status: 'rejected', reason };
  }
  const value = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' && r.value ? JSON.stringify(r.value) : null);
  const error = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? errorText(r.reason) : null);
  const failed = error(search) ?? error(sources);
  if (failed) console.error('google failed', site.id, failed);
  // After an error the last good numbers stay.
  await env.DB.prepare(
    `INSERT INTO google_stats (site_id, search, search_error, sources, sources_error, loaded_at, next_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (site_id) DO UPDATE SET search = COALESCE(?2, search), search_error = ?3,
       sources = CASE WHEN ?5 IS NULL THEN ?4 ELSE sources END, sources_error = ?5, loaded_at = ?6, next_at = ?7`,
  )
    .bind(site.id, value(search), error(search), value(sources), site.ga_property ? error(sources) : null, iso(now), iso(now + (failed ? 4 : 20) * HOUR))
    .run();
}

export async function siteGoogle(env: Env, siteId: string): Promise<GoogleStats | null> {
  const row = await env.DB.prepare('SELECT search, search_error, sources, sources_error FROM google_stats WHERE site_id = ?')
    .bind(siteId)
    .first<{ search: string | null; search_error: string | null; sources: string | null; sources_error: string | null }>();
  return row && { ...row, search: row.search ? JSON.parse(row.search) : null, sources: row.sources ? JSON.parse(row.sources) : null };
}
