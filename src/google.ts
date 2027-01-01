import { SignJWT, importPKCS8 } from 'jose';
import { classifyReferrer, type Channel } from './bots';
import type { Env } from './env';
import { errorText, iso } from './util';

const DAY = 864e5;
const HOUR = 36e5;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ANALYTICS_API = 'https://analyticsdata.googleapis.com/v1beta/properties';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';

export type SourceRow = { host: string; channel: Channel; n: number };
export type GaDay = { day: string; n: number };
export interface GoogleStats {
  sources: SourceRow[] | null;
  visits: GaDay[] | null;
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
  const assertion = await new SignJWT({ scope: SCOPE })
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

export function sourceChannel(group: string, source: string): Channel {
  const known = classifyReferrer(source);
  if (known === 'ai') return 'ai';
  if (/paid|display|cross-network/i.test(group)) return 'ads';
  if (/search/i.test(group)) return 'search';
  if (/social|video/i.test(group)) return 'social';
  if (/email/i.test(group)) return 'email';
  return /referral/i.test(group) ? known : 'direct';
}

type Report = { rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] };

async function loadSources(token: string, property: string): Promise<SourceRow[]> {
  const { rows = [] } = await call<Report>(token, `${ANALYTICS_API}/${property}:runReport`, {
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

/** Google leaves out days without a visit, so they are filled in from the first measured day. */
async function loadVisits(token: string, property: string, now: number): Promise<GaDay[]> {
  const { rows = [] } = await call<Report>(token, `${ANALYTICS_API}/${property}:runReport`, {
    dateRanges: [{ startDate: '28daysAgo', endDate: 'yesterday' }],
    dimensions: [{ name: 'date' }],
    metrics: [{ name: 'sessions' }],
    orderBys: [{ dimension: { dimensionName: 'date' } }],
  });
  const known = new Map(rows.map(({ dimensionValues: [date], metricValues: [n] }) => [date.value.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'), Number(n.value)]));
  const first = [...known.keys()][0];
  const days: GaDay[] = [];
  for (let ago = 28; first && ago > 0; ago--) {
    const day = iso(now - ago * DAY).slice(0, 10);
    if (day >= first) days.push({ day, n: known.get(day) ?? 0 });
  }
  return days;
}

/** Refreshes the site that has waited longest, one per run, each about once a day. */
export async function runGoogle(env: Env, now: number): Promise<void> {
  if (!env.GOOGLE_SA_KEY) return;
  const site = await env.DB.prepare(
    `SELECT s.id, s.ga_property FROM sites s LEFT JOIN google_stats g ON g.site_id = s.id
      WHERE s.active = 1 AND s.ga_property IS NOT NULL AND (g.next_at IS NULL OR g.next_at <= ?) ORDER BY g.next_at LIMIT 1`,
  )
    .bind(iso(now))
    .first<{ id: string; ga_property: string }>();
  if (!site) return;
  let data: [SourceRow[], GaDay[]] | null = null;
  let error: string | null = null;
  try {
    const token = await accessToken(env.GOOGLE_SA_KEY, now);
    data = await Promise.all([loadSources(token, site.ga_property), loadVisits(token, site.ga_property, now)]);
  } catch (reason) {
    error = errorText(reason);
    console.error('google failed', site.id, error);
  }
  // After an error the last good numbers stay.
  await env.DB.prepare(
    `INSERT INTO google_stats (site_id, sources, visits, sources_error, loaded_at, next_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (site_id) DO UPDATE SET sources = COALESCE(?2, sources), visits = COALESCE(?3, visits), sources_error = ?4, loaded_at = ?5, next_at = ?6`,
  )
    .bind(site.id, data && JSON.stringify(data[0]), data && JSON.stringify(data[1]), error, iso(now), iso(now + (error ? 4 : 20) * HOUR))
    .run();
}

export async function siteGoogle(env: Env, siteId: string): Promise<GoogleStats | null> {
  const row = await env.DB.prepare('SELECT sources, visits, sources_error FROM google_stats WHERE site_id = ?')
    .bind(siteId)
    .first<{ sources: string | null; visits: string | null; sources_error: string | null }>();
  return row && { ...row, sources: row.sources ? JSON.parse(row.sources) : null, visits: row.visits ? JSON.parse(row.visits) : null };
}
