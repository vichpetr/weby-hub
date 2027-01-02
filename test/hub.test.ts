import { SignJWT, createLocalJWKSet, exportJWK, exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate } from '../src/auth';
import { classifyBot, classifyReferrer, isDeclaredBot } from '../src/bots';
import type { Env } from '../src/env';
import { listSites } from '../src/data';
import { runGoogle, sourceChannel } from '../src/google';
import { tick } from '../src/index';
import { LIVE_JS, revision } from '../src/live';
import { mailIncidents, mailSummary } from '../src/notify';
import { createReportSource, receiveReport, runSilence } from '../src/sources';
import { runTraffic, splitVisits, summarize, trafficQuery } from '../src/traffic';
import { checkOnce, runUptime } from '../src/uptime';
import { decrypt, encrypt, iso, localParts } from '../src/util';
import { web } from '../src/web';
import { deleteConnection, runWp, saveConnection, saveOauthConnection, updateWpIncident } from '../src/wp';
import { finishWpOauth, normalizeBase, startWpOauth } from '../src/wp-client';
import { createD1 } from './d1';

const T0 = Date.parse('2026-12-31T10:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
let db: ReturnType<typeof createD1>;
let mails: any[];
let env: Env;
let mailFails = false;

const all = (sql: string) => db.raw.prepare(sql).all() as any[];
const one = (sql: string) => db.raw.prepare(sql).get() as any;
const mockFetch = (fn: (url: string, init: any) => Response | Promise<Response>) => vi.stubGlobal('fetch', vi.fn(async (u: any, i: any) => fn(String(u), i)));

beforeEach(() => {
  db = createD1();
  mails = [];
  mailFails = false;
  env = {
    DB: db as any,
    EMAIL: { send: async (m: any) => { if (mailFails) throw new Error('mail down'); mails.push(m); } } as any,
    PUBLIC_URL: 'https://weby.petrvich.work',
    TIMEZONE: 'Europe/Prague',
    NOTIFY_FROM: 'weby@petrvich.work',
    NOTIFY_TO: 'a@example.com',
    ALLOWED_EMAILS: 'a@example.com',
    ACCESS_TEAM_DOMAIN: '',
    ACCESS_AUD: '',
    CF_ANALYTICS_TOKEN: 't',
    TOKEN_ENC_KEY: 'x'.repeat(40),
    DEV_EMAIL: 'a@example.com',
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe('uptime', () => {
  it('follows redirects on the same domain and accepts a redirect elsewhere', async () => {
    mockFetch((u) => (u === 'https://a.cz/' ? new Response(null, { status: 301, headers: { location: 'https://www.a.cz/' } }) : new Response('ahoj')));
    expect(await checkOnce('https://a.cz', 'ahoj')).toMatchObject({ ok: true, status: 200 });
    mockFetch(() => new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/x' } }));
    expect(await checkOnce('https://a.cz', null)).toMatchObject({ ok: true, status: 302 });
    mockFetch(() => new Response(null, { status: 302, headers: { location: '/' } }));
    expect((await checkOnce('https://a.cz', null)).ok).toBe(false);
  });
  it('reports missing text and server errors', async () => {
    mockFetch(() => new Response('nic'));
    expect((await checkOnce('https://a.cz', 'ahoj')).error).toContain('chybí text');
    mockFetch(() => new Response('', { status: 503 }));
    expect((await checkOnce('https://a.cz', null)).error).toBe('HTTP 503');
  });
  it('ignores a single failed try, opens one incident for an outage, mails it once and mails the recovery', async () => {
    let tries = 0;
    mockFetch((u) => new Response('', { status: u.includes('izodiamant') && tries++ === 0 ? 500 : 200 }));
    await runUptime(env, T0, 0);
    expect(all('SELECT * FROM incidents')).toHaveLength(0);

    mockFetch((u) => new Response('', { status: u.includes('izodiamant') ? 500 : 200 }));
    for (const m of [15, 30]) {
      await runUptime(env, T0 + m * MIN, 0);
      await mailIncidents(env, T0 + m * MIN);
    }
    expect(all('SELECT * FROM incidents')).toHaveLength(1);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('Izodiamant neodpovídá');

    mockFetch(() => new Response(''));
    await runUptime(env, T0 + 45 * MIN, 0);
    await mailIncidents(env, T0 + 45 * MIN);
    await mailIncidents(env, T0 + 50 * MIN);
    expect(mails).toHaveLength(2);
    expect(mails[1].subject).toBe('Vyřešeno: Izodiamant neodpovídá');
    expect(mails[1].text).toContain('30 min');
    expect(one("SELECT AVG(ok) a FROM checks WHERE site_id = 'izodiamant'").a).toBe(0.5);
  });
  it('sends an unsent incident later when the mail service fails', async () => {
    mockFetch(() => new Response('', { status: 500 }));
    await runUptime(env, T0, 0);
    mailFails = true;
    await expect(mailIncidents(env, T0)).rejects.toThrow();
    mailFails = false;
    await mailIncidents(env, T0 + MIN);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toContain('(+10)');
  });
});

describe('sources', () => {
  const report = (token: string, body?: string) => new Request('https://x/api/report', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
  it('accepts reports by token, opens an incident on fail and closes it on ok', async () => {
    const token = await createReportSource(env, 'Záloha', null, 60, T0);
    expect(one("SELECT token_hash FROM sources WHERE kind = 'report'").token_hash).not.toContain(token);
    expect((await receiveReport(env, report('whb_' + 'a'.repeat(43)), T0)).status).toBe(401);
    expect((await receiveReport(env, report(token, '[]nonsense'), T0)).status).toBe(400);
    expect((await receiveReport(env, report(token, 'null'), T0)).status).toBe(400);
    expect((await receiveReport(env, report(token, '{"status":"boom"}'), T0)).status).toBe(400);
    expect((await receiveReport(env, report(token, 'x'.repeat(5000)), T0)).status).toBe(413);
    expect((await receiveReport(env, report(token, '{"status":"fail","message":"disk"}'), T0)).status).toBe(200);
    expect(one('SELECT * FROM incidents').title).toBe('Záloha hlásí chybu');
    expect((await receiveReport(env, report(token), T0 + MIN)).status).toBe(200);
    expect(one('SELECT closed_at FROM incidents').closed_at).toBeTruthy();
  });
  it('does not open an incident for a site that is not watched', async () => {
    const token = await createReportSource(env, 'Záloha', 'auta', 60, T0);
    db.raw.exec("UPDATE sites SET active = 0 WHERE id = 'auta'");
    expect((await receiveReport(env, report(token, '{"status":"fail"}'), T0)).status).toBe(200);
    expect(all('SELECT * FROM incidents')).toHaveLength(0);
    db.raw.exec("UPDATE sites SET active = 1 WHERE id = 'auta'");
    await receiveReport(env, report(token, '{"status":"fail"}'), T0 + MIN);
    expect(all('SELECT * FROM incidents')).toHaveLength(1);
  });
  it('notices silence and its end', async () => {
    db.raw.exec("DELETE FROM sources WHERE kind <> 'report'");
    const token = await createReportSource(env, 'Záloha', 'auta', 60, T0);
    await runSilence(env, T0 + 59 * MIN);
    expect(all('SELECT * FROM incidents')).toHaveLength(0);
    await runSilence(env, T0 + 61 * MIN);
    await runSilence(env, T0 + 90 * MIN);
    expect(all('SELECT * FROM incidents')).toHaveLength(1);
    expect(one('SELECT title FROM incidents').title).toBe('Ticho: Správa auta – Záloha');
    await receiveReport(env, report(token), T0 + 100 * MIN);
    await runSilence(env, T0 + 101 * MIN);
    expect(one('SELECT closed_at FROM incidents').closed_at).toBeTruthy();
  });
});

describe('traffic', () => {
  it('classifies bots and referrers', () => {
    expect(classifyBot('Mozilla/5.0 (compatible; ClaudeBot/1.0)')).toEqual({ bot: 'ClaudeBot', purpose: 'training' });
    expect(classifyBot('Mozilla/5.0 ChatGPT-User/1.0')?.purpose).toBe('user');
    expect(classifyBot('Mozilla/5.0 (iPhone)')).toBeNull();
    expect(['chatgpt.com', 'www.google.cz', 'gemini.google.com', 'l.facebook.com', 'notgoogle.com', 'search.seznam.cz', ''].map(classifyReferrer)).toEqual(['ai', 'search', 'ai', 'social', 'link', 'search', 'direct']);
  });
  it('rejects values that could change the query', () => {
    expect(() => trafficQuery('x', ['a.cz'], '2026-12-30')).toThrow();
    expect(() => trafficQuery('a'.repeat(32), ['a.cz"}'], '2026-12-30')).toThrow();
  });
  it('merges user agents and leaves out own hosts', () => {
    const g = (ua: string, count: number) => ({ count, dimensions: { userAgent: ua } });
    const r = (h: string, visits: number) => ({ count: 1, sum: { visits }, dimensions: { clientRefererHost: h } });
    const s = summarize([g('GPTBot/1', 3), g('GPTBot/2', 4), g('Safari', 9)], [r('a.cz', 5), r('claude.ai', 2)], ['a.cz']);
    expect(s.bots).toEqual([{ bot: 'GPTBot', purpose: 'training', requests: 7 }]);
    expect(s.refs).toEqual([{ host: 'claude.ai', channel: 'ai', visits: 2 }]);
  });
  it('tells people, masked and declared bots apart', () => {
    const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36';
    const g = (clientIP: string | undefined, userAgent: string, type: string, visits: number, more = {}) => ({ count: 1, sum: { visits }, dimensions: { clientIP, userAgent, edgeResponseContentTypeName: type, clientCountryName: 'CZ', verifiedBotCategory: '', ...more } });
    const rows = [
      g('1', chrome, 'html', 2), g('1', chrome, 'js', 0),
      g('2', chrome, 'html', 1, { clientCountryName: 'DE' }), g('2', chrome, 'css', 0, { clientCountryName: 'DE' }),
      g('3', chrome, 'html', 5), g('3', chrome, 'json', 0),
      g('4', chrome, 'html', 7, { verifiedBotCategory: 'Page Preview' }), g('4', chrome, 'js', 0, { verifiedBotCategory: 'Page Preview' }),
      g('5', 'curl/8', 'html', 9),
    ];
    expect(splitVisits(rows)).toEqual({ human: 3, humanCz: 2, masked: 5 });
    const old = chrome.replace('143', '122');
    const many = { ...g('7', chrome, 'html', 30), count: 40 };
    expect(splitVisits([...rows, g('6', old, 'html', 4), g('6', old, 'js', 0), many, g('7', chrome, 'js', 0)])).toEqual({ human: 3, humanCz: 2, masked: 39 });
    expect(splitVisits([g('6', old, 'html', 4), g('6', old, 'js', 0), g('8', chrome.replace('143', '999'), 'html', 0)])).toEqual({ human: 4, humanCz: 4, masked: 0 });
    expect(splitVisits([])).toEqual({ human: 0, humanCz: 0, masked: 0 });
    expect(splitVisits([g(undefined, chrome, 'html', 1)])).toBeNull();
    expect(['Mozilla/5.0 (Linux; Android 14; CUBOT P80) Chrome/143', 'Mozilla/5.0 (compatible; AhrefsBot/7)', 'Mozilla/5.0 HeadlessChrome/143', ''].map(isDeclaredBot)).toEqual([false, true, true, true]);
  });
  it('loads days saved before the split once more', async () => {
    db.raw.exec("UPDATE sites SET active = 0 WHERE id <> 'izodiamant'");
    db.raw.exec("INSERT INTO traffic_daily (site_id, day, requests, visits) VALUES ('izodiamant', '2026-12-24', 1, 1)");
    mockFetch(() => Response.json({ data: { viewer: { zones: [{ total: [{ count: 10, sum: { visits: 4 } }], agents: [], clients: [], referrers: [] }] } } }));
    await runTraffic(env, T0);
    expect(one('SELECT day, visits, visits_human, split FROM traffic_daily')).toEqual({ day: '2026-12-24', visits: 4, visits_human: 0, split: 1 });
  });
  it('fills the last seven days and records an API error', async () => {
    db.raw.exec("UPDATE sites SET active = 0 WHERE id <> 'izodiamant'");
    mockFetch(() => Response.json({ data: null, errors: [{ message: 'not authorized' }] }));
    expect(await runTraffic(env, T0)).toBe(0);
    expect(one("SELECT last_error, last_ok_at FROM sources WHERE id = 'traffic:izodiamant'")).toEqual({ last_error: 'not authorized', last_ok_at: null });
    mockFetch(() => Response.json({ data: { viewer: { zones: [{ total: [{ count: 10, sum: { visits: 4 } }], agents: [], clients: [], referrers: [] }] } }, errors: null }));
    for (let i = 0; i < 9; i++) await runTraffic(env, T0 + i);
    expect(all('SELECT day FROM traffic_daily ORDER BY day').map((r) => r.day)).toEqual(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']);
    expect(one("SELECT last_error FROM sources WHERE id = 'traffic:izodiamant'").last_error).toBeNull();
  });
  it('loads visits and bots of a Free zone, which has no referrers', async () => {
    db.raw.exec("UPDATE sites SET active = 0 WHERE id <> 'izodiamant'");
    let asked = 0;
    const answers = [
      { data: null, errors: [{ message: "zone 'x' does not have access to the field 'clientrefererhost' from the path" }] },
      { data: { viewer: { zones: [{ total: [{ count: 10, sum: { visits: 4 } }], agents: [{ count: 3, dimensions: { userAgent: 'GPTBot/1' } }], clients: [] }] } }, errors: null },
    ];
    mockFetch(() => Response.json(answers[asked++]));
    expect(await runTraffic(env, T0)).toBe(1);
    expect(asked).toBe(2);
    expect(trafficQuery('a'.repeat(32), ['a.cz'], '2026-12-30', ['clientRefererHost'])).not.toContain('clientRefererHost');
    expect(one('SELECT visits FROM traffic_daily').visits).toBe(4);
    expect(one('SELECT bot, requests FROM bots_daily')).toEqual({ bot: 'GPTBot', requests: 3 });
  });
});

describe('google', () => {
  const only = (id: string) => db.raw.exec(`UPDATE sites SET active = 0 WHERE id <> '${id}'`);
  const page = async (id: string) => (await web.request(`http://localhost/web/${id}`, {}, env)).text();
  let publicKey: CryptoKey;
  const google = (over: (url: string, body: any) => Response | undefined = () => undefined) =>
    mockFetch(async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const { payload } = await jwtVerify(init.body.get('assertion'), publicKey, { issuer: 'hub@x.iam.gserviceaccount.com', audience: url, currentDate: new Date(T0) });
        expect(payload.scope).toBe('https://www.googleapis.com/auth/analytics.readonly');
        return Response.json({ access_token: 'tok' });
      }
      expect(init.headers.authorization).toBe('Bearer tok');
      const body = init.body && JSON.parse(init.body);
      const other = over(url, body);
      if (other) return other;
      expect(url).toBe('https://analyticsdata.googleapis.com/v1beta/properties/564331524:runReport');
      if (body.dimensions[0].name === 'date') return Response.json({ rows: [['20261228', '3'], ['20261230', '5']].map(([date, n]) => ({ dimensionValues: [{ value: date }], metricValues: [{ value: n }] })) });
      const row = (group: string, source: string, n: string) => ({ dimensionValues: [{ value: group }, { value: source }], metricValues: [{ value: n }] });
      return Response.json({ rows: [row('Organic Search', 'google', '20'), row('Direct', '(direct)', '7')] });
    });

  beforeEach(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    publicKey = pair.publicKey;
    env.GOOGLE_SA_KEY = JSON.stringify({ client_email: 'hub@x.iam.gserviceaccount.com', private_key: await exportPKCS8(pair.privateKey) });
    only('brutech');
  });

  it('stays quiet without the key', async () => {
    env.GOOGLE_SA_KEY = undefined;
    mockFetch(() => { throw new Error('no call expected'); });
    await runGoogle(env, T0);
    expect(all('SELECT * FROM google_stats')).toEqual([]);
    expect(await page('brutech')).toContain('Google zatím není připojený.');
  });
  it('shows visits and sources, once a day', async () => {
    google();
    await runGoogle(env, T0);
    const html = await page('brutech');
    expect(html).toContain('Celkem 8 návštěv, nejvíc 5 za den.');
    expect(JSON.parse(one('SELECT visits FROM google_stats').visits).slice(0, 3)).toEqual([{ day: '2026-12-28', n: 3 }, { day: '2026-12-29', n: 0 }, { day: '2026-12-30', n: 5 }]);
    expect((await listSites(env, T0, 'brutech'))[0]).toMatchObject({ visits7: null, ga7: 8 });
    expect(html).toContain('google (20)');
    expect(html).toContain('Přímo nebo neznámo');
    const calls = (fetch as any).mock.calls.length;
    await runGoogle(env, T0 + 19 * HOUR);
    expect((fetch as any).mock.calls.length).toBe(calls);
  });
  it('keeps the last good numbers and says what failed', async () => {
    google();
    await runGoogle(env, T0);
    db.raw.exec("UPDATE google_stats SET next_at = NULL");
    google((url) => (url.includes('analyticsdata') ? Response.json({ error: { message: 'no access' } }, { status: 403 }) : undefined));
    await runGoogle(env, T0);
    expect(one('SELECT * FROM google_stats')).toMatchObject({ sources_error: 'no access', next_at: iso(T0 + 4 * HOUR) });
    expect(JSON.parse(one('SELECT sources FROM google_stats').sources)).toHaveLength(2);
    env.GOOGLE_SA_KEY = 'tajne{';
    db.raw.exec("UPDATE google_stats SET next_at = NULL");
    await runGoogle(env, T0);
    expect(one('SELECT sources_error FROM google_stats').sources_error).toBe('GOOGLE_SA_KEY není platný JSON');
  });
  it('counts small sources in their channel', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ dimensionValues: [{ value: 'Referral' }, { value: `web${i}.cz` }], metricValues: [{ value: '2' }] }));
    google((_, body) => (body.dimensions[0].name === 'date' ? undefined : Response.json({ rows })));
    await runGoogle(env, T0);
    const sources = JSON.parse(one('SELECT sources FROM google_stats').sources);
    expect(sources).toHaveLength(51);
    expect(sources.at(-1)).toEqual({ host: '', channel: 'link', n: 20 });
  });
  it('asks only about sites with Google Analytics', async () => {
    only('auta');
    mockFetch(() => { throw new Error('no call expected'); });
    await runGoogle(env, T0);
    expect(all('SELECT * FROM google_stats')).toEqual([]);
  });
  it('drops old numbers when the property changes and refuses a measurement ID', async () => {
    google();
    await runGoogle(env, T0);
    const save = (ga: string) => web.request('http://localhost/web/brutech/nastaveni', { method: 'POST', headers: { origin: 'http://localhost' }, body: new URLSearchParams({ url: one("SELECT url FROM sites WHERE id = 'brutech'").url, active: '1', ga_property: ga }) }, env);
    expect((await save('G-ABC')).status).toBe(400);
    expect((await save('564331524')).status).toBe(200);
    expect(all('SELECT * FROM google_stats')).toHaveLength(1);
    expect((await save('5')).status).toBe(200);
    expect(all('SELECT * FROM google_stats')).toHaveLength(0);
  });
  it('sorts channels', () => {
    expect(sourceChannel('Referral', 'chatgpt.com')).toBe('ai');
    expect(sourceChannel('Paid Search', 'google')).toBe('ads');
    expect(sourceChannel('Organic Social', 'facebook')).toBe('social');
    expect(sourceChannel('Unassigned', '(not set)')).toBe('direct');
  });
});

describe('WordPress audit', () => {
  const envelope = (over: object = {}) => ({ schema_version: '1.0', generated_at: '', site: { url: '', plugin_version: '1.0.0', wp_version: '6.9' }, data: {}, findings: [], warnings: [], truncated: false, next_cursor: null, ...over });
  const f = (key: string, severity = 'critical', path?: string) => ({ finding_key: key, severity_hint: severity, title: key, evidence: 'e', ...(path ? { path } : {}) });
  let tools: Record<string, (url: URL) => object | Response>;
  const serve = () =>
    mockFetch((u, init) => {
      const url = new URL(u);
      expect(init.redirect).toBe('manual');
      expect(init.headers.authorization).toBe(`Basic ${btoa('hub:tajne heslo')}`);
      const out = tools[url.pathname.split('/').at(-1)!]?.(url) ?? envelope();
      return out instanceof Response ? out : Response.json(out);
    });
  const connect = () => saveConnection(env, 'ms-svetylko', 'https://www.svetylko.com/', 'hub', 'tajne heslo', T0);
  const fullRun = async (now: number) => { for (let i = 0; i < 6; i++) await runWp(env, now + i * MIN); };
  beforeEach(() => { tools = {}; serve(); });

  it('shows how far the first audit is', async () => {
    const overview = async () => (await web.request('http://localhost/wordpress', {}, env)).text();
    await connect();
    expect(await overview()).toContain('Čeká na první audit');
    await runWp(env, T0, undefined, 2);
    expect(await overview()).toMatch(/První audit<div class="mute">Probíhá, krok 3 z 12.*První audit ještě běží/s);
  });
  it('audits sites side by side, each in its own minute', async () => {
    await connect();
    await saveConnection(env, 'zs-svetlo', 'https://www.zssvetlo.cz', 'hub', 'tajne heslo', T0);
    const asked: string[] = [];
    const answer = globalThis.fetch;
    mockFetch((u, init) => {
      if (!u.includes('/wp-json/')) return new Response('');
      asked.push(new URL(u).host);
      return u.includes('svetylko') ? new Response('', { status: 500 }) : answer(u.replace('www.zssvetlo.cz', 'www.svetylko.com'), init);
    });
    await tick(env, T0 + 2 * MIN);
    await tick(env, T0 + 3 * MIN);
    expect(asked).toEqual(['www.svetylko.com', ...Array(6).fill('www.zssvetlo.cz')]);
    for (let m = 4; m < 17; m++) await tick(env, T0 + m * MIN);
    expect(asked).toHaveLength(7);
    await tick(env, T0 + 18 * MIN);
    expect(asked).toHaveLength(13);
    expect(all('SELECT site_id FROM wp_connections WHERE last_run_at IS NOT NULL')).toEqual([{ site_id: 'zs-svetlo' }]);
  });
  it('stores the password encrypted and refuses wrong credentials', async () => {
    tools['self-check'] = () => Response.json({ code: 'rest_no_route' }, { status: 404 });
    await expect(connect()).rejects.toThrow('nemá zapnutou volbu');
    expect(all('SELECT * FROM wp_connections')).toHaveLength(0);
    tools['self-check'] = () => new Response(null, { status: 301, headers: { location: 'https://jinde.cz' } });
    await expect(connect()).rejects.toThrow('přesměrovává');
    delete tools['self-check'];
    await connect();
    const row = one('SELECT * FROM wp_connections');
    expect(row.password_enc).not.toContain('tajne');
    expect(await decrypt(env.TOKEN_ENC_KEY, row.password_enc)).toBe('tajne heslo');
    expect(() => normalizeBase('http://a.cz')).toThrow();
  });
  it('pages through results, tracks findings and mails only new critical ones', async () => {
    tools['plugins-themes'] = (u) =>
      u.searchParams.get('cursor')
        ? envelope({ data: { items: [{ type: 'theme', slug: 't', name: 'T', version: '1', active: true, update: null, auto_update: false, vulnerabilities: { status: 'none', items: [] } }] } })
        : envelope({ data: { items: [{ type: 'plugin', slug: 'p', name: 'P', version: '1', active: true, update: '2', auto_update: false, vulnerabilities: { status: 'known', items: [] } }] }, findings: [f('plugins/vulnerable-p')], truncated: true, next_cursor: 'c2' });
    tools['environment'] = () => envelope({ data: { php: { version: '8.3' }, updates: { core_available: true, core_latest: '7.0' } } });
    await connect();
    await fullRun(T0);
    expect(one('SELECT wp_version, php_version, core_update, run_id, last_skipped FROM wp_connections')).toEqual({ wp_version: '6.9', php_version: '8.3', core_update: '7.0', run_id: null, last_skipped: '[]' });
    expect(all('SELECT slug, update_to, active, vuln FROM wp_items ORDER BY slug')).toEqual([{ slug: 'p', update_to: '2', active: 1, vuln: 'known' }, { slug: 't', update_to: null, active: 1, vuln: 'none' }]);
    await mailIncidents(env, T0 + HOUR);
    expect(mails).toHaveLength(1);

    await fullRun(T0 + 25 * HOUR);
    await mailIncidents(env, T0 + 26 * HOUR);
    expect(mails).toHaveLength(1);

    tools['suspicious-files'] = () => envelope({ findings: [f('files/php-in-uploads-x', 'critical', 'a.php'), f('files/php-in-uploads-x', 'critical', 'b.php')] });
    await fullRun(T0 + 50 * HOUR);
    await mailIncidents(env, T0 + 51 * HOUR);
    expect(mails).toHaveLength(2);
    expect(mails[1].subject).toContain('(3)');

    delete tools['suspicious-files'];
    delete tools['plugins-themes'];
    await fullRun(T0 + 75 * HOUR);
    await mailIncidents(env, T0 + 76 * HOUR);
    expect(all('SELECT * FROM findings WHERE resolved_at IS NULL')).toHaveLength(0);
    expect(mails[2].subject).toContain('Vyřešeno');
  });
  it('does not call findings fixed when the answer was incomplete', async () => {
    tools['core-integrity'] = () => envelope({ findings: [f('core/modified-x')] });
    await connect();
    await fullRun(T0);
    tools['core-integrity'] = () => envelope({ findings: [f('core/cannot-verify', 'warn')] });
    await fullRun(T0 + 25 * HOUR);
    expect(one("SELECT resolved_at FROM findings WHERE key = 'core/modified-x'").resolved_at).toBeNull();
    expect(one('SELECT last_skipped FROM wp_connections').last_skipped).toBe('["core-integrity"]');
    tools['core-integrity'] = () => envelope({ truncated: true });
    await fullRun(T0 + 50 * HOUR);
    expect(one("SELECT resolved_at FROM findings WHERE key = 'core/modified-x'").resolved_at).toBeNull();
  });
  it('lists findings with the day they were fixed, filters and pages', async () => {
    await connect();
    const add = db.raw.prepare(`INSERT INTO findings (site_id, key, locator, tool, severity, title, evidence, first_seen, last_seen, run_id, resolved_at, ignored) VALUES ('ms-svetylko', ?, '', ?, ?, ?, 'e', ?, ?, 'r', ?, ?)`);
    const put = (key: string, tool: string, severity: string, seen: string, fixed: string | null = null, ignored = 0) => add.run(key, tool, severity, `N-${key}.`, seen, seen, fixed, ignored);
    for (let i = 10; i < 40; i++) put(`w${i}`, 'suspicious-files', 'warn', '2026-12-31T19:00:00.000Z');
    put('late', 'cron', 'info', '2026-12-31T23:30:00.000Z');
    put('fixed', 'configuration', 'critical', '2026-12-30T10:00:00.000Z', '2027-01-01T08:05:00.000Z');
    put('ign', 'cron', 'info', '2026-12-31T10:00:00.000Z', null, 1);
    const get = async (q = '') => (await web.request(`http://localhost/web/ms-svetylko${q}`, {}, env)).text();
    const names = async (q: string) => [...(await get(q)).matchAll(/N-(\w+)\./g)].map((m) => m[1]);

    const first = await get();
    expect(first).toContain('Otevřené (31)');
    expect(first).toContain('Opravené (1)');
    expect(first).toContain('Ignorované (1)');
    expect(first).toContain('Strana 1 z 2');
    expect(await names('')).toHaveLength(25);
    expect(await names('?strana=2')).toHaveLength(6);
    expect(await names('?strana=99')).toHaveLength(6);
    expect(await names('?stav=opravene')).toEqual(['fixed']);
    expect(await get('?stav=opravene')).toMatch(/Opraveno 1\. 1\. 2027 0?9:05/);
    expect(await names('?stav=ignorovane')).toEqual(['ign']);
    expect(await names('?stav=vse&typ=cron')).toEqual(['late', 'ign']);
    expect(await names('?stav=vse&zavaznost=critical')).toEqual(['fixed']);
    // Half past midnight in Prague already belongs to the new year.
    expect(await names('?od=2027-01-01')).toEqual(['late']);
    expect(await names('?stav=vse&do=2026-12-30')).toEqual(['fixed']);
    expect(await names('?stav=x&typ=%27&od=2026-02-31&strana=-1')).toHaveLength(25);

    const form = new FormData();
    for (const [k, v] of Object.entries({ key: 'late', locator: '', ignored: '1', filtr: 'typ=cron&x=//evil' })) form.set(k, v);
    const r = await web.request('http://localhost/web/ms-svetylko/nalez', { method: 'POST', body: form, headers: { origin: 'http://localhost' } }, env);
    expect(r.headers.get('location')).toBe('/web/ms-svetylko?typ=cron#nalezy');
    expect(await names('?stav=ignorovane')).toHaveLength(2);
  });
  it('skips a tool that keeps failing, finishes the rest, and gives up for a day when nothing works', async () => {
    tools['content-scan'] = () => new Response('gateway', { status: 504 });
    await connect();
    for (let i = 0; i < 12; i++) await runWp(env, T0 + i * MIN);
    const c = one('SELECT run_id, last_skipped, last_error FROM wp_connections');
    expect(c).toMatchObject({ run_id: null, last_skipped: '["content-scan"]' });
    expect(c.last_error).toContain('504');
    tools['self-check'] = () => Response.json({ code: 'audit_reader_disabled' }, { status: 403 });
    for (let i = 0; i < 5; i++) await runWp(env, T0 + 25 * HOUR + i * MIN);
    expect(one('SELECT next_run_at FROM wp_connections').next_run_at > iso(T0 + 48 * HOUR)).toBe(true);
    expect(one("SELECT last_error FROM sources WHERE kind = 'wp'").last_error).toContain('vypnutý');
    db.raw.exec("DELETE FROM sources WHERE kind <> 'wp'");
    await runSilence(env, T0 + 60 * HOUR);
    expect(one('SELECT title FROM incidents').title).toBe('Ticho: MŠ Světýlko – Audit WordPressu');
  });
  it('closes the incident when the findings are ignored, and cleans up on disconnect', async () => {
    tools['core-integrity'] = () => envelope({ findings: [f('core/modified-x')] });
    await connect();
    await fullRun(T0);
    db.raw.exec('UPDATE findings SET ignored = 1');
    await updateWpIncident(env, 'ms-svetylko', T0 + HOUR);
    expect(one('SELECT closed_at FROM incidents').closed_at).toBeTruthy();
    await deleteConnection(env, 'ms-svetylko', T0 + HOUR);
    expect(all('SELECT * FROM findings')).toHaveLength(0);
  });

  describe('over OAuth', () => {
    const BASE = 'https://www.svetylko.com';
    const BACK = 'https://weby.petrvich.work/web/ms-svetylko/wp/zpet';
    const DAY = 24 * HOUR;
    let live: { access: string; refresh: string } | null;
    let issued: number;
    let calls: any[];
    let meta: any;
    let registered: () => Response;
    const issue = () => {
      live = { access: `a${++issued}`, refresh: `r${issued}` };
      return Response.json({ access_token: live.access, refresh_token: live.refresh, expires_in: 3600 });
    };
    beforeEach(() => {
      [live, issued, calls] = [null, 0, []];
      const oauth = `${BASE}/wp-json/audit-reader/oauth`;
      meta = { issuer: BASE, authorization_endpoint: `${BASE}/wp-admin/admin-post.php?action=wpar_oauth_authorize`, token_endpoint: `${oauth}/token`, registration_endpoint: `${oauth}/register`, revocation_endpoint: `${oauth}/revoke` };
      registered = () => Response.json({ client_id: 'c1' }, { status: 201 });
      mockFetch((u, init) => {
        expect(init.redirect).toBe('manual');
        if (u.endsWith('/.well-known/oauth-authorization-server')) return Response.json(meta);
        if (u.endsWith('/register')) return registered();
        if (u.endsWith('/revoke')) { live = null; return new Response('null'); }
        if (u.endsWith('/token')) {
          const p = init.body as URLSearchParams;
          if (p.get('grant_type') === 'authorization_code') return p.get('code') === 'k' ? issue() : Response.json({ error: 'invalid_grant' }, { status: 400 });
          return live && p.get('refresh_token') === live.refresh ? issue() : Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (init.headers.authorization !== `Bearer ${live?.access}`) return Response.json({ code: 'rest_disabled' }, { status: 401 });
        const { params } = JSON.parse(init.body);
        calls.push(params);
        expect(init.headers['mcp-name']).toBe(params.name);
        return Response.json({ jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: envelope() } });
      });
    });
    const approve = async (now = T0) => {
      const { flow } = await startWpOauth(BASE, BACK, 'ms-svetylko', 'a@example.com');
      await saveOauthConnection(env, 'ms-svetylko', flow.base, await finishWpOauth(new URLSearchParams({ code: 'k', state: flow.state, iss: BASE }), flow, 'ms-svetylko', 'a@example.com', now), now);
    };

    it('asks for consent and accepts only the answer to its own request', async () => {
      const { url, flow } = await startWpOauth(`${BASE}/`, BACK, 'ms-svetylko', 'a@example.com');
      expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ action: 'wpar_oauth_authorize', client_id: 'c1', redirect_uri: BACK, code_challenge_method: 'S256', scope: 'audit:read' });
      const back = (over: object = {}, site = 'ms-svetylko', user = 'a@example.com') => finishWpOauth(new URLSearchParams({ code: 'k', state: flow.state, iss: BASE, ...over }), flow, site, user, T0);
      await expect(back({ state: 'x' })).rejects.toThrow('vypršelo');
      await expect(back({ iss: 'https://jinde.cz' })).rejects.toThrow('vypršelo');
      await expect(back({}, 'zs-svetlo')).rejects.toThrow('vypršelo');
      await expect(back({}, 'ms-svetylko', 'b@example.com')).rejects.toThrow('vypršelo');
      await expect(back({ code: '', error: 'access_denied' })).rejects.toThrow('nepovolil');
      expect(await back()).toMatchObject({ access: 'a1', refresh: 'r1' });

      registered = () => Response.json({ error: 'invalid_redirect_uri' }, { status: 400 });
      await expect(startWpOauth(BASE, BACK, 'x', 'y')).rejects.toThrow('weby.petrvich.work');
      meta.token_endpoint = 'https://jinde.cz/token';
      await expect(startWpOauth(BASE, BACK, 'x', 'y')).rejects.toThrow('není platná');
    });
    it('renews tokens, keeps them encrypted and finishes the audit', async () => {
      await approve();
      expect(one('SELECT password_enc FROM wp_connections').password_enc).not.toMatch(/"|refresh/);
      await fullRun(T0 + 2 * HOUR);
      expect(one('SELECT run_id, last_run_at, last_skipped, last_error FROM wp_connections')).toMatchObject({ run_id: null, last_skipped: '[]', last_error: null });
      expect(issued).toBe(2);
      expect(calls.find((x) => x.name === 'wp-audit-reader-plugins-themes').arguments).toEqual({ batch: 10 });
      // Refused although it should still be valid.
      live!.access = 'jiny';
      await fullRun(T0 + 27 * HOUR);
      expect(one('SELECT last_error FROM wp_connections').last_error).toBeNull();
      await deleteConnection(env, 'ms-svetylko', T0 + 28 * HOUR);
      expect(live).toBeNull();
    });
    it('asks for a new consent before it ends and when it was revoked', async () => {
      await approve();
      await runWp(env, T0 + 82 * DAY);
      expect(all("SELECT * FROM incidents WHERE key LIKE 'wp-auth:%'")).toHaveLength(0);
      await runWp(env, T0 + 84 * DAY);
      expect(one("SELECT title FROM incidents WHERE key LIKE 'wp-auth:%'").title).toContain('obnov připojení');
      await approve(T0 + 84 * DAY);
      expect(one("SELECT closed_at FROM incidents WHERE key LIKE 'wp-auth:%'").closed_at).toBeTruthy();

      live = null;
      await runWp(env, T0 + 86 * DAY);
      expect(one("SELECT detail FROM incidents WHERE key LIKE 'wp-auth:%' AND closed_at IS NULL").detail).toContain('už neplatí');
      expect(one('SELECT run_id, next_run_at FROM wp_connections')).toEqual({ run_id: null, next_run_at: iso(T0 + 87 * DAY) });
    });
    it('mails again when the warning turns into a failure, but only once', async () => {
      await approve();
      const sent = () => mails.filter((m) => m.subject.includes('obnov připojení')).length;
      await runWp(env, T0 + 84 * DAY);
      await mailIncidents(env, T0 + 84 * DAY);
      expect(sent()).toBe(1);
      live = null;
      for (const day of [85, 86]) {
        await runWp(env, T0 + day * DAY);
        await mailIncidents(env, T0 + day * DAY);
      }
      expect(sent()).toBe(2);
    });
  });
});

describe('summary', () => {
  it('goes out once a day from seven in the morning local time', async () => {
    expect(localParts(Date.parse('2026-12-31T23:30:00Z'), 'Europe/Prague')).toEqual({ day: '2027-01-01', hour: 0 });
    expect(await mailSummary(env, Date.parse('2026-12-31T05:55:00Z'))).toBe(false);
    expect(await mailSummary(env, Date.parse('2026-12-31T06:00:00Z'))).toBe(true);
    expect(await mailSummary(env, Date.parse('2026-12-31T09:00:00Z'))).toBe(false);
    expect(mails[0].subject).toBe('Weby: vše v pořádku');
  });
});

describe('access', () => {
  it('lets in only a valid token of an allowed e-mail', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] });
    const e = { ...env, ACCESS_TEAM_DOMAIN: 'https://t.cloudflareaccess.com', ACCESS_AUD: 'aud' };
    const sign = (email: string, aud = 'aud', exp = '1h') => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(e.ACCESS_TEAM_DOMAIN).setAudience(aud).setExpirationTime(exp).sign(privateKey);
    const auth = async (t?: string, ee = e) => authenticate(new Request('https://weby.petrvich.work/', { headers: t ? { 'cf-access-jwt-assertion': t } : {} }), ee, keys);
    expect(await auth(await sign('A@example.com'))).toMatchObject({ email: 'a@example.com', admin: true, method: 'access' });
    expect(await auth(await sign('b@example.com'))).toEqual({ status: 403 });
    expect(await auth(await sign('a@example.com', 'jiny'))).toEqual({ status: 401 });
    expect(await auth(await sign('a@example.com', 'aud', '-1h'))).toEqual({ status: 401 });
    expect(await auth()).toEqual({ status: 401 });
    expect(await auth(undefined, env)).toEqual({ status: 503 });
  });
  it('protects every page and refuses posts from another origin', async () => {
    for (const p of ['/', '/web/auta', '/wordpress', '/problemy', '/nastaveni', '/live', '/live.js']) expect((await web.request(`https://weby.petrvich.work${p}`, {}, env)).status).toBe(503);
    const post = (origin: string) => web.request('http://localhost/web/auta/nastaveni', { method: 'POST', headers: { origin }, body: new URLSearchParams({ url: 'https://auta.petrvich.work', active: '0' }) }, env);
    expect((await post('https://zly.cz')).status).toBe(403);
    expect(one("SELECT active FROM sites WHERE id = 'auta'").active).toBe(1);
    expect((await post('http://localhost')).status).toBe(200);
    expect(one("SELECT active FROM sites WHERE id = 'auta'").active).toBe(0);
  });
});

describe('pages and cron', () => {
  it('renders and escapes', async () => {
    db.raw.exec(`INSERT INTO incidents (id, key, site_id, kind, title, opened_at) VALUES ('1', 'k', 'auta', 'down', '<script>x</script>', '2026-12-31T10:00:00Z')`);
    for (const p of ['/', '/web/auta', '/web/ms-svetylko', '/wordpress', '/problemy', '/nastaveni']) {
      const r = await web.request(`http://localhost${p}`, {}, env);
      expect(r.status).toBe(200);
      expect(await r.text()).not.toContain('<script>');
    }
    expect((await web.request('http://localhost/web/neni', {}, env)).status).toBe(404);
  });
  it('changes the revision only when shown data changes', async () => {
    const start = await revision(env);
    db.raw.exec("INSERT INTO meta (key, value) VALUES ('last_tick', 'x')");
    expect(await revision(env)).toBe(start);
    const seen = new Set([start]);
    for (const sql of [
      "UPDATE sites SET last_check_at = '2026-12-31T10:15:00Z', last_ok = 1 WHERE id = 'auta'",
      "UPDATE sources SET last_error = 'x' WHERE id = 'traffic:auta'",
      "INSERT INTO incidents (id, key, site_id, kind, title, opened_at) VALUES ('1', 'k', 'auta', 'down', 't', '2026-12-31T10:00:00Z')",
      "UPDATE incidents SET closed_at = '2026-12-31T10:20:00Z'",
    ]) {
      db.raw.exec(sql);
      seen.add(await revision(env));
    }
    expect(seen.size).toBe(5);
  });
  it('refreshes read pages but not answers to a form', async () => {
    expect(() => new Function(LIVE_JS)).not.toThrow();
    const settings = await (await web.request('http://localhost/nastaveni', {}, env)).text();
    expect(settings).toContain('src="/live.js"');
    expect(settings).toContain(`data-rev="${await revision(env)}"`);
    for (const path of ['/web/auta', '/ucet', '/uzivatele']) expect(await (await web.request(`http://localhost${path}`, {}, env)).text()).toContain('src="/live.js"');
    expect(await (await web.request('http://localhost/ucet', {}, env)).text()).toContain('action="/odhlasit" data-native=""');
    const r = await web.request('http://localhost/nastaveni/zdroj', { method: 'POST', headers: { origin: 'http://localhost' }, body: new URLSearchParams({ name: 'Záloha', hours: '2' }) }, env);
    const answer = await r.text();
    expect(answer).toContain('whb_');
    expect(answer).not.toContain('live.js');
  });
  it('health turns red when the cron stops', async () => {
    const health = async () => (await web.request('https://weby.petrvich.work/healthz', {}, env)).status;
    expect(await health()).toBe(503);
    mockFetch(() => Response.json({}));
    await tick(env, Date.now());
    expect(await health()).toBe(200);
    db.raw.exec("UPDATE meta SET value = '2026-01-01T00:00:00Z' WHERE key = 'last_tick'");
    expect(await health()).toBe(503);
  });
  it('encrypts with a random nonce and refuses a weak key', async () => {
    expect(await encrypt(env.TOKEN_ENC_KEY, 'a')).not.toBe(await encrypt(env.TOKEN_ENC_KEY, 'a'));
    await expect(encrypt('short', 'a')).rejects.toThrow();
  });
});
