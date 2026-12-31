import { Hono, type Context } from 'hono';
import { html, raw } from 'hono/html';
import type { Child, FC } from 'hono/jsx';
import { authenticate } from './access';
import { CHANNEL_LABEL, PURPOSE_LABEL, type Channel, type Purpose } from './bots';
import { listIncidents, listSites, listSources, listUpdates, siteTraffic, siteWp, type SiteView, type WpItem, type TrafficDay } from './data';
import type { Env } from './env';
import type { Incident } from './incidents';
import { siteGoogle, type GoogleStats, type SourceRow } from './google';
import { LIVE_JS, revision } from './live';
import { createReportSource, receiveReport } from './sources';
import { duration, errorText, formatLocal, iso } from './util';
import { deleteConnection, describe, saveConnection, updateWpIncident } from './wp';

type App = { Bindings: Env; Variables: { email: string; rev?: string } };
type C = Context<App>;

const STALE_TICK_MS = 20 * 60_000;

const CSS = `
:root{--bg:#F4F4F1;--card:#fff;--ink:#16181D;--mute:#5B606B;--line:#DCDDD8;--soft:#F0F0EC;--link:#1F4FB8;--bad:#B3261E;--warn:#8F4A0C;--good:#2D6B47;--bot:#B4B8C1;--badbg:#FBEAEA;--okbg:#EAF5EE;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#121317;--card:#1C1E24;--ink:#ECEDEF;--mute:#A3A8B3;--line:#33363F;--soft:#282B32;--link:#8FB0FF;--bad:#FF9A92;--warn:#F2B47C;--good:#86CFA2;--bot:#565B68;--badbg:#3A1D1C;--okbg:#17301F;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 Inter,system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg)}
a{color:var(--link)}header{background:#16181D;padding:4px 16px;display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center}
header a{color:#D5D7DC;text-decoration:none;padding:10px 2px;border-bottom:2px solid transparent}header a.on{color:#fff;font-weight:600;border-color:#6E9BFF}header b{color:#fff;margin-right:8px}#live{margin-left:auto;color:#A3A8B3;font-size:13px}#live.off{color:#FF9A92}
main{max-width:1100px;margin:0 auto;padding:20px 16px 48px}h1{font-size:24px;line-height:1.25;margin:0 0 4px}h2{font-size:18px;margin:28px 0 10px}p{margin:0 0 12px}
.mute{color:var(--mute);font-size:13px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.sites{display:grid;gap:10px;margin-top:16px}.site{display:grid;grid-template-columns:minmax(180px,1.5fr) repeat(4,minmax(90px,1fr));gap:8px 16px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px;color:inherit;text-decoration:none}
.site:hover{border-color:var(--link)}.site.off{opacity:.6}.site strong{display:block;overflow-wrap:anywhere}.k{display:block;font-size:12px;color:var(--mute)}
.st{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:13px}.st:before{content:"";width:9px;height:9px;border-radius:9px;background:currentColor;flex:none}
.bad{color:var(--bad)}.warn{color:var(--warn)}.good{color:var(--good)}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 12px 8px 0;border-top:1px solid var(--soft);vertical-align:top}th{font-size:12px;color:var(--mute);border-top:0;font-weight:600}td{overflow-wrap:anywhere}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.inc{padding:10px 0;border-top:1px solid var(--soft)}.inc:first-child{border-top:0}.inc p{margin:2px 0;white-space:pre-line;overflow-wrap:anywhere}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:12px}.two>.card{margin:0;min-width:0}
form.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px;align-items:end}label{display:grid;gap:4px;font-size:14px;font-weight:500}
input,select{font:inherit;font-size:16px;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:9px 11px;width:100%;min-height:44px}
button{font:inherit;font-weight:600;min-height:44px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:0 16px;cursor:pointer}button.pri{background:#1F4FB8;border-color:#1F4FB8;color:#fff}button.sm{min-height:36px;padding:0 10px;font-size:13px;font-weight:500}
:focus-visible{outline:3px solid #6E9BFF;outline-offset:2px}.msg{border-radius:10px;padding:10px 14px;margin-bottom:14px;background:var(--okbg);overflow-wrap:anywhere}.msg.err{background:var(--badbg)}code{font-size:13px;overflow-wrap:anywhere}
.bars{display:flex;align-items:flex-end;gap:2px;height:96px}.bars i{flex:1;display:flex;align-items:flex-end;background:var(--bot);border-radius:2px 2px 0 0;min-height:1px}.bars b{flex:1;background:var(--link);min-height:1px}.bars+p{margin:6px 0 10px}.dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:8px;background:var(--bot)}.dot.people{background:var(--link)}
td .st{white-space:nowrap}
@media (max-width:480px){header{gap:4px 18px}header b{display:none}}
@media (max-width:760px){.site{grid-template-columns:1fr 1fr}.site>:first-child{grid-column:1/-1}}
`;

const Layout: FC<{ title: string; active?: string; rev?: string; children?: Child }> = ({ title, active, rev, children }) => (
  <html lang="cs">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title} · Weby hub</title>
      <style>{raw(CSS)}</style>
      {rev && <script src="/live.js" defer />}
    </head>
    <body>
      <header>
        <b>Weby hub</b>
        {[
          ['/', 'Weby'],
          ['/wordpress', 'WordPress'],
          ['/problemy', 'Problémy'],
          ['/nastaveni', 'Nastavení'],
        ].map(([href, label]) => (
          <a href={href} class={active === href ? 'on' : ''} aria-current={active === href ? 'page' : undefined}>
            {label}
          </a>
        ))}
        {rev && <span id="live" data-rev={rev} />}
      </header>
      <main>{children}</main>
    </body>
  </html>
);

/** Answers to a form stay as they are: they show messages, and a new token, only once. */
const page = (c: C, title: string, active: string | undefined, body: Child, status: 200 | 400 | 404 = 200) =>
  c.html(
    html`<!doctype html>${(
      <Layout title={title} active={active} rev={status === 200 ? c.get('rev') : undefined}>
        {body}
      </Layout>
    )}`,
    status,
  );

const num = (n: number) => n.toLocaleString('cs-CZ');
/** Rounded down, so a site with an outage never shows 100 %. */
const pct = (v: number) => `${(Math.floor(v * 1000) / 10).toLocaleString('cs-CZ')} %`;
const Ago: FC<{ at: string | null; now: number }> = ({ at, now }) =>
  at ? (
    <>
      před{' '}
      <time datetime={at} data-ago="">
        {duration(at, now)}
      </time>
    </>
  ) : (
    <>zatím nikdy</>
  );

function siteState(s: SiteView): [cls: string, label: string] {
  if (!s.active) return ['mute', 'Nesleduje se'];
  if (s.last_ok === null) return ['mute', 'Čeká na první kontrolu'];
  if (!s.last_ok) return ['bad', 'Neodpovídá'];
  if (s.critical) return ['bad', `Kritické nálezy: ${s.critical}`];
  if (s.open) return ['warn', `Problémy: ${s.open}`];
  return ['good', 'V pořádku'];
}

const Trend: FC<{ s: SiteView }> = ({ s }) => {
  if (s.visits7 === null) return <>–</>;
  // Only two full weeks are comparable.
  const [n, prev] = s.humans7 === null ? [s.visits7, s.visitsPrev] : [s.humans7, s.humansPrev];
  const diff = s.days7 === 7 && s.daysPrev === 7 && prev ? Math.round(((n - prev) / prev) * 100) : null;
  return (
    <>
      {num(n)}
      {diff !== null && <span class="mute"> ({diff > 0 ? '+' : ''}{diff} %)</span>}
      {s.humans7 !== null && <span class="k">z {num(s.visits7)} návštěv</span>}
    </>
  );
};

/** Days as bars, people at the bottom and everything else above them. */
const Visits: FC<{ days: TrafficDay[] }> = ({ days }) => {
  const max = Math.max(1, ...days.map((d) => d.visits));
  const total = days.reduce((a, d) => a + d.visits, 0);
  const known = days.filter((d) => d.human !== null);
  const sum = (f: (d: TrafficDay) => number) => known.reduce((a, d) => a + f(d), 0);
  const people = sum((d) => d.human!);
  const masked = sum((d) => d.masked!);
  const cz = sum((d) => d.cz!);
  const rows: [cls: string, label: string, note: string, n: number][] = [
    ['people', 'Nejspíš lidé', `Aktuální prohlížeč, který načetl i skripty nebo styly stránky. Z Česka ${num(cz)}.`, people],
    ['', 'Nejspíš skrytí roboti', 'Tváří se jako prohlížeč, ale dávno zastaralý, nebo stahují jen text stránky.', masked],
    ['', 'Přiznaní roboti', 'Vyhledávače, AI, nástroje a kontroly dostupnosti.', Math.max(0, sum((d) => d.visits) - people - masked)],
  ];
  return (
    <div class="card">
      <div class="bars" role="img" aria-label={`Návštěvy po dnech, celkem ${num(total)}, nejvíc za den ${num(max)}`}>
        {days.map((d) => (
          <i style={`height:${Math.round((d.visits / max) * 100)}%`} title={`${d.day}: ${num(d.visits)} návštěv, ${d.human === null ? 'lidé nerozlišeni' : `nejspíš lidé ${num(d.human)}`}`}>
            {!!d.human && <b style={`height:${(d.human / d.visits) * 100}%`} />}
          </i>
        ))}
      </div>
      <p class="mute">
        Celkem {num(total)} návštěv, nejvíc {num(max)} za den.
        {known.length < days.length && ` Lidé a roboti jsou rozlišení u ${known.length} z ${days.length} dnů.`}
      </p>
      {known.length > 0 && (
        <>
          <table>
            {rows.map(([cls, label, note, n]) => (
              <tr>
                <td>
                  <span class={`dot ${cls}`} />
                  {label}
                  <span class="k">{note}</span>
                </td>
                <td class="n">{num(n)}</td>
              </tr>
            ))}
          </table>
          <span class="mute">Je to odhad z dat Cloudflare. Robot s opravdovým prohlížečem se počítá mezi lidi, člověk se stránkou uloženou v prohlížeči může chybět.</span>
        </>
      )}
    </div>
  );
};

const Incidents: FC<{ list: Incident[]; tz: string; now: number; empty: string }> = ({ list, tz, now, empty }) => (
  <div class="card">
    {list.length === 0 && <span class="mute">{empty}</span>}
    {list.map((i) => (
      <div class="inc">
        <span class={`st ${i.closed_at ? 'good' : 'bad'}`}>{i.closed_at ? 'Vyřešeno' : 'Trvá'}</span> <strong>{i.title}</strong>
        {i.detail && <p>{i.detail}</p>}
        <p class="mute">
          Od {formatLocal(i.opened_at, tz)}, {i.closed_at ? `trvalo ${duration(i.opened_at, Date.parse(i.closed_at))}` : `trvá ${duration(i.opened_at, now)}`}
        </p>
      </div>
    ))}
  </div>
);

const TYPE: Record<string, string> = { plugin: 'Plugin', 'mu-plugin': 'Povinný plugin', 'drop-in': 'Drop-in', theme: 'Šablona' };

const Items: FC<{ items: (WpItem & { site_id?: string; site_name?: string })[] }> = ({ items }) => (
  <div class="card scroll">
    <table>
      <tr>
        {items[0]?.site_name && <th>Web</th>}
        <th>Název</th>
        <th>Verze</th>
        <th>Stav</th>
      </tr>
      {items.map((i) => (
        <tr>
          {i.site_name && (
            <td>
              <a href={`/web/${i.site_id}`}>{i.site_name}</a>
            </td>
          )}
          <td>
            {i.name}
            <span class="k">
              {TYPE[i.type] ?? i.type}
              {i.active ? '' : ', neaktivní'}
            </span>
          </td>
          <td>{i.update_to ? `${i.version} → ${i.update_to}` : i.version}</td>
          <td>
            {i.vuln === 'known' && <span class="st bad">Známá zranitelnost</span>}
            {i.update_to && <span class="k">{i.auto_update ? 'Aktualizuje se samo' : 'Aktualizuj ručně'}</span>}
            {i.vuln !== 'known' && !i.update_to && <span class="mute">Aktuální</span>}
          </td>
        </tr>
      ))}
    </table>
  </div>
);

export const web = new Hono<App>();

web.use(async (c, next) => {
  await next();
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  c.header('Cache-Control', 'no-store');
  c.header('Strict-Transport-Security', 'max-age=31536000');
});

/** Public, for an outside monitor: fails when the cron stopped, because then nothing else would report it. */
web.get('/healthz', async (c) => {
  const row = await c.env.DB.prepare(`SELECT value FROM meta WHERE key = 'last_tick'`).first<{ value: string }>();
  const running = !!row && Date.now() - Date.parse(row.value) < STALE_TICK_MS;
  // "db" is for the deploy smoke test, which runs before the first tick of a new deployment.
  return c.json({ ok: running, db: true, last_tick: row?.value ?? null }, running ? 200 : 503);
});

web.post('/api/report', (c) => receiveReport(c.env, c.req.raw, Date.now()));

web.use(async (c, next) => {
  const who = await authenticate(c.req.raw, c.env);
  if ('status' in who) return c.text(who.status === 503 ? 'Přihlášení zatím není nastavené (ACCESS_TEAM_DOMAIN, ACCESS_AUD).' : 'Nemáš přístup.', who.status);
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const url = new URL(c.req.url);
    if (c.req.header('origin') !== (url.hostname === 'localhost' ? url.origin : c.env.PUBLIC_URL)) return c.text('Neplatný původ požadavku.', 403);
  }
  c.set('email', who.email);
  await next();
});

web.get('/live.js', (c) => c.body(LIVE_JS, 200, { 'content-type': 'text/javascript; charset=utf-8' }));

web.get('/live', async (c) => c.json({ rev: await revision(c.env) }));

// Taken before the page reads its data, so a change in between causes one more refresh and is never missed.
web.use(async (c, next) => {
  if (c.req.method === 'GET') c.set('rev', await revision(c.env));
  await next();
});

web.get('/', async (c) => {
  const now = Date.now();
  const sites = await listSites(c.env, now);
  const active = sites.filter((s) => s.active);
  const down = active.filter((s) => s.last_ok === 0).length;
  const last = active.map((s) => s.last_check_at).filter(Boolean).sort().at(-1) ?? null;
  return page(
    c,
    'Weby',
    '/',
    <>
      <h1>{down ? `Neodpovídá webů: ${down}` : last ? 'Všechny weby odpovídají' : 'Čeká se na první kontrolu'}</h1>
      <p class="mute">
        Sledovaných webů: {active.length}. Poslední kontrola <Ago at={last} now={now} />.
      </p>
      <div class="sites">
        {sites.map((s) => {
          const [cls, label] = siteState(s);
          return (
            <a class={`site ${s.active ? '' : 'off'}`} href={`/web/${s.id}`}>
              <span>
                <strong>{s.name}</strong>
                <span class={`st ${cls}`}>{label}</span>
              </span>
              <span>
                <span class="k">Dostupnost 30 dní</span>
                {s.uptime30 === null ? '–' : pct(s.uptime30)}
              </span>
              <span>
                <span class="k">{s.humans7 === null ? 'Návštěvy 7 dní' : 'Nejspíš lidé 7 dní'}</span>
                <Trend s={s} />
              </span>
              <span>
                <span class="k">AI roboti 7 dní</span>
                {s.visits7 === null ? '–' : num(s.ai7 ?? 0)}
              </span>
              <span>
                <span class="k">{s.platform === 'wordpress' ? 'Aktualizace WP' : 'Odezva'}</span>
                {s.platform === 'wordpress' ? (s.wp ? s.updates : 'Nepřipojeno') : s.last_ms === null ? '–' : `${num(s.last_ms)} ms`}
              </span>
            </a>
          );
        })}
      </div>
    </>,
  );
});

const Sources: FC<{ rows: SourceRow[]; analytics: boolean; property: string | null; connected: boolean; error: string | null }> = ({ rows, analytics, property, connected, error }) => {
  const channels = new Map<Channel, number>();
  for (const r of rows) channels.set(r.channel, (channels.get(r.channel) ?? 0) + r.n);
  return (
    <div class="card">
      <strong>Zdroje návštěv</strong>
      {rows.length > 0 ? (
        <table>
          {[...channels].sort((a, b) => b[1] - a[1]).map(([ch, n]) => (
            <tr>
              <td>
                {CHANNEL_LABEL[ch]}
                <span class="k">
                  {rows
                    .filter((r) => r.channel === ch && r.host)
                    .slice(0, 4)
                    .map((r) => `${r.host} (${num(r.n)})`)
                    .join(', ')}
                </span>
              </td>
              <td class="n">{num(n)}</td>
            </tr>
          ))}
        </table>
      ) : (
        <p class="mute">
          {!property
            ? 'Zdroje umí ukázat Google Analytics. Pokud ho web má, doplň číslo služby v Nastavení webu.'
            : analytics
              ? 'Za posledních 28 dní žádná měřená návštěva.'
              : connected
                ? 'Čeká na data z Google Analytics.'
                : 'Google zatím není připojený.'}
        </p>
      )}
      {analytics && <span class="mute">Google Analytics za 28 dní. Jen lidé, kteří povolili měření, proto čti hlavně poměr zdrojů.</span>}
      {error && <p class="bad">Google Analytics: {error}</p>}
    </div>
  );
};

const Search: FC<{ stats: GoogleStats['search']; connected: boolean; error: string | null }> = ({ stats, connected, error }) => (
  <div class="card">
    <strong>Hledání v Googlu</strong>
    {stats ? (
      <>
        <p class="mute">
          Za 28 dní {num(stats.clicks)} kliknutí z {num(stats.impressions)} zobrazení.
        </p>
        {stats.queries.length > 0 && (
          <table>
            <tr>
              <th>Hledaný výraz</th>
              <th class="n">Kliknutí</th>
              <th class="n">Pozice</th>
            </tr>
            {stats.queries.map((q) => (
              <tr>
                <td>
                  {q.query}
                  <span class="k">zobrazení {num(q.impressions)}</span>
                </td>
                <td class="n">{num(q.clicks)}</td>
                <td class="n">{num(q.position)}</td>
              </tr>
            ))}
          </table>
        )}
        <span class="mute">Search Console, poslední dva dny chybí. Vzácné výrazy Google neukazuje.</span>
      </>
    ) : (
      !error && <p class="mute">{connected ? 'Čeká na data ze Search Console.' : 'Google zatím není připojený.'}</p>
    )}
    {error && <p class="mute">Search Console: {error}</p>}
  </div>
);

async function sitePage(c: C, id: string, message?: { text: string; error: boolean }) {
  const now = Date.now();
  const tz = c.env.TIMEZONE;
  const [s] = await listSites(c.env, now, id);
  if (!s) return page(c, 'Nenalezeno', undefined, <h1>Tenhle web tu není</h1>, 404);
  const [incidents, traffic, wp, google] = await Promise.all([listIncidents(c.env, id, 10), siteTraffic(c.env, id, now), siteWp(c.env, id), siteGoogle(c.env, id)]);
  const [cls, label] = siteState(s);
  const connected = !!c.env.GOOGLE_SA_KEY;
  const skipped = wp.conn ? (JSON.parse(wp.conn.last_skipped) as string[]) : [];
  return page(
    c,
    s.name,
    undefined,
    <>
      <h1>{s.name}</h1>
      <p>
        <span class={`st ${cls}`}>{label}</span>{' '}
        <span class="mute">
          {s.last_error ? `${s.last_error}, ` : ''}
          {s.last_check_at && (
            <>
              kontrola <Ago at={s.last_check_at} now={now} />
            </>
          )}
          {s.last_ms !== null ? `, odezva ${num(s.last_ms)} ms` : ''}
          {s.uptime30 !== null ? `, dostupnost za 30 dní ${pct(s.uptime30)}` : ''}
        </span>
      </p>
      <p>
        <a href={s.url} rel="noreferrer">
          Otevřít web
        </a>
        {s.notion_url && (
          <>
            {' · '}
            <a href={s.notion_url} rel="noreferrer">
              Projekt v Notion
            </a>
          </>
        )}
      </p>
      {message && (
        <div class={`msg ${message.error ? 'err' : ''}`} role="status">
          {message.text}
        </div>
      )}
      <h2>Problémy</h2>
      <Incidents list={incidents} tz={tz} now={now} empty="Zatím žádný problém." />

      {traffic.days.length > 0 && (
        <>
          <h2>Návštěvnost za 30 dní</h2>
          <Visits days={traffic.days} />
          <div class="card">
            <strong>Kteří roboti web čtou</strong>
            {traffic.bots.length === 0 && <p class="mute">Žádný známý robot.</p>}
            <table>
              {traffic.bots.map((b) => (
                <tr>
                  <td>
                    {b.bot}
                    <span class="k">{PURPOSE_LABEL[b.purpose as Purpose]}</span>
                  </td>
                  <td class="n">{num(b.n)}</td>
                </tr>
              ))}
            </table>
            <span class="mute">Podle názvu, kterým se robot sám představí.</span>
          </div>
        </>
      )}

      <h2>Odkud lidé chodí</h2>
      <div class="two">
        <Sources rows={google?.sources ?? traffic.refs} analytics={!!google?.sources} property={s.ga_property} connected={connected} error={google?.sources_error ?? null} />
        <Search stats={google?.search ?? null} connected={connected} error={google?.search_error ?? null} />
      </div>

      {(s.platform === 'wordpress' || wp.conn) && (
        <>
          <h2>WordPress</h2>
          {wp.conn && (
            <div class="card">
              <strong>
                WordPress {wp.conn.wp_version ?? '–'}, PHP {wp.conn.php_version ?? '–'}
              </strong>
              {wp.conn.core_update && <p class="warn">Je k dispozici WordPress {wp.conn.core_update}.</p>}
              <p class="mute">
                {wp.conn.run_id ? (
                  `Právě běží audit, krok ${wp.conn.tool_index + 1} z 12.`
                ) : (
                  <>
                    Poslední audit <Ago at={wp.conn.last_run_at} now={now} />, další {formatLocal(wp.conn.next_run_at, tz)}.
                  </>
                )} Plugin WP Audit
                Reader {wp.conn.plugin_version ?? '–'}.
              </p>
              {skipped.length > 0 && <p class="warn">Nezkontrolováno úplně: {skipped.join(', ')}.</p>}
              {wp.conn.last_error && <p class="bad">Poslední chyba: {wp.conn.last_error}</p>}
              <a href={`${wp.conn.base_url}/wp-admin/update-core.php`} rel="noreferrer">
                Otevřít aktualizace ve WordPressu
              </a>
            </div>
          )}
          {wp.findings.length > 0 && (
            <div class="card scroll">
              <table>
                <tr>
                  <th>Nález</th>
                  <th>Závažnost</th>
                  <th />
                </tr>
                {wp.findings.map((f) => (
                  <tr>
                    <td>
                      {f.title}
                      <span class="k">
                        {describe(f)} · od {formatLocal(f.first_seen, tz)}
                      </span>
                    </td>
                    <td>{f.ignored ? <span class="mute">Ignorováno</span> : <span class={`st ${f.severity === 'critical' ? 'bad' : f.severity === 'warn' ? 'warn' : 'mute'}`}>{f.severity === 'critical' ? 'Kritické' : f.severity === 'warn' ? 'Varování' : 'Info'}</span>}</td>
                    <td class="n">
                      <form method="post" action={`/web/${id}/nalez`}>
                        <input type="hidden" name="key" value={f.key} />
                        <input type="hidden" name="locator" value={f.locator} />
                        <input type="hidden" name="ignored" value={f.ignored ? '0' : '1'} />
                        <button class="sm">{f.ignored ? 'Vrátit' : 'Ignorovat'}</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </table>
            </div>
          )}
          {wp.items.length > 0 && <Items items={wp.items} />}
          <div class="card">
            <strong>{wp.conn ? 'Změnit připojení' : 'Připojit plugin WP Audit Reader'}</strong>
            <p class="mute">V pluginu zapni přístup i čtecí REST routy. Použij uživatele s rolí audit_reader a jeho heslo aplikace, ne heslo správce.</p>
            <form class="grid" method="post" action={`/web/${id}/wp`}>
              <label>
                Adresa WordPressu
                <input name="base_url" type="url" required value={wp.conn?.base_url ?? new URL(s.url).origin} />
              </label>
              <label>
                Uživatel
                <input name="login" required autocomplete="off" value={wp.conn?.login ?? ''} />
              </label>
              <label>
                Heslo aplikace
                <input name="password" type="password" required autocomplete="new-password" />
              </label>
              <button class="pri">Ověřit a uložit</button>
            </form>
            {wp.conn && (
              <form method="post" action={`/web/${id}/wp/odpojit`} style="margin-top:12px">
                <button class="sm">Odpojit a smazat nálezy</button>
              </form>
            )}
          </div>
        </>
      )}

      <h2>Nastavení webu</h2>
      <form class="grid card" method="post" action={`/web/${id}/nastaveni`}>
        <label>
          Sledovaná adresa
          <input name="url" type="url" required value={s.url} />
        </label>
        <label>
          Text, který na stránce musí být
          <input name="expect_text" value={s.expect_text ?? ''} placeholder="nepovinné" />
        </label>
        <label>
          Číslo služby Google Analytics
          <input name="ga_property" inputmode="numeric" pattern="[0-9]+" value={s.ga_property ?? ''} placeholder="nepovinné, Správce → Podrobnosti služby" />
        </label>
        <label>
          Sledování
          <select name="active">
            <option value="1" selected={!!s.active}>
              Zapnuté
            </option>
            <option value="0" selected={!s.active}>
              Vypnuté
            </option>
          </select>
        </label>
        <button class="pri">Uložit</button>
      </form>
    </>,
    message?.error ? 400 : 200,
  );
}

const field = (form: FormData, name: string, max = 300) => {
  const v = form.get(name);
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
};

function httpsUrl(value: string): string {
  const u = URL.canParse(value) ? new URL(value) : null;
  if (!u || u.protocol !== 'https:' || u.username || u.password) throw new Error('Adresa musí začínat https://');
  return u.toString().replace(/\/$/, '');
}

const exists = (c: C, id: string) => c.env.DB.prepare('SELECT 1 FROM sites WHERE id = ?').bind(id).first();

web.get('/web/:id', (c) => sitePage(c, c.req.param('id')));

web.post('/web/:id/nastaveni', async (c) => {
  const id = c.req.param('id');
  const form = await c.req.formData();
  try {
    const active = field(form, 'active') === '1' ? 1 : 0;
    const url = httpsUrl(field(form, 'url'));
    const ga = field(form, 'ga_property') || null;
    if (ga && !/^\d{1,15}$/.test(ga)) throw new Error('Číslo služby Google Analytics má jen číslice, měřicí ID G-… sem nepatří.');
    const stmts = [
      // The old numbers belong to the old address or property, so they go before the change is saved.
      c.env.DB.prepare('DELETE FROM google_stats WHERE site_id = ?1 AND NOT EXISTS (SELECT 1 FROM sites WHERE id = ?1 AND url = ?2 AND ga_property IS ?3)').bind(id, url, ga),
      c.env.DB.prepare('UPDATE sites SET url = ?, expect_text = ?, active = ?, ga_property = ? WHERE id = ?').bind(url, field(form, 'expect_text') || null, active, ga, id),
    ];
    // Nothing would ever close the incidents of a site that is no longer watched.
    if (!active) stmts.push(c.env.DB.prepare('UPDATE incidents SET closed_at = ?1, close_mail_at = ?1, open_mail_at = COALESCE(open_mail_at, ?1) WHERE site_id = ?2 AND closed_at IS NULL').bind(iso(Date.now()), id));
    await c.env.DB.batch(stmts);
    return sitePage(c, id, { text: 'Uloženo.', error: false });
  } catch (e) {
    return sitePage(c, id, { text: errorText(e), error: true });
  }
});

web.post('/web/:id/wp', async (c) => {
  const id = c.req.param('id');
  if (!(await exists(c, id))) return sitePage(c, id);
  const form = await c.req.formData();
  try {
    await saveConnection(c.env, id, field(form, 'base_url'), field(form, 'login'), field(form, 'password'), Date.now());
    return sitePage(c, id, { text: 'Připojeno. První audit začne do 15 minut a poběží na několik kroků.', error: false });
  } catch (e) {
    return sitePage(c, id, { text: `Připojení se nepovedlo: ${errorText(e)}`, error: true });
  }
});

web.post('/web/:id/wp/odpojit', async (c) => {
  await deleteConnection(c.env, c.req.param('id'), Date.now());
  return sitePage(c, c.req.param('id'), { text: 'Odpojeno. Heslo aplikace zruš i ve WordPressu.', error: false });
});

web.post('/web/:id/nalez', async (c) => {
  const id = c.req.param('id');
  const form = await c.req.formData();
  const ignored = field(form, 'ignored') === '1' ? 1 : 0;
  await c.env.DB.prepare('UPDATE findings SET ignored = ? WHERE site_id = ? AND key = ? AND locator = ?').bind(ignored, id, field(form, 'key'), field(form, 'locator', 2000)).run();
  await updateWpIncident(c.env, id, Date.now());
  return c.redirect(`/web/${id}`, 303);
});

web.get('/wordpress', async (c) => {
  const now = Date.now();
  const { items, conns } = await listUpdates(c.env);
  return page(
    c,
    'WordPress',
    '/wordpress',
    <>
      <h1>WordPress weby</h1>
      <p class="mute">Stav čte plugin WP Audit Reader jednou denně. Aktualizace se odsud zatím nespouštějí.</p>
      <div class="card scroll">
        <table>
          <tr>
            <th>Web</th>
            <th>WordPress</th>
            <th>PHP</th>
            <th>Poslední audit</th>
          </tr>
          {conns.map((w) => (
            <tr>
              <td>
                <a href={`/web/${w.site_id}`}>{w.site_name}</a>
              </td>
              <td>
                {w.connected ? (w.wp_version ?? '–') : 'Nepřipojeno'}
                {w.core_update && <span class="k warn">K dispozici {w.core_update}</span>}
              </td>
              <td>{w.php_version ?? '–'}</td>
              <td>
                {w.connected ? <Ago at={w.last_run_at} now={now} /> : '–'}
                {w.last_error && <span class="k bad">{w.last_error}</span>}
              </td>
            </tr>
          ))}
        </table>
      </div>
      <h2>Čekající aktualizace a zranitelnosti</h2>
      {items.length ? <Items items={items} /> : <div class="card mute">{conns.some((w) => w.last_run_at) ? 'Nic nečeká.' : 'Zatím neproběhl žádný audit.'}</div>}
    </>,
  );
});

web.get('/problemy', async (c) =>
  page(
    c,
    'Problémy',
    '/problemy',
    <>
      <h1>Problémy</h1>
      <p class="mute">Nahoře ty, které trvají. Celkem posledních 100.</p>
      <Incidents list={await listIncidents(c.env, null, 100)} tz={c.env.TIMEZONE} now={Date.now()} empty="Zatím žádný problém." />
    </>,
  ),
);

async function settingsPage(c: C, note?: { token?: string; error?: string }) {
  const now = Date.now();
  const [sources, sites] = await Promise.all([listSources(c.env), listSites(c.env, now)]);
  return page(
    c,
    'Nastavení',
    '/nastaveni',
    <>
      <h1>Zdroje dat</h1>
      <p class="mute">Když zdroj mlčí déle, než má, přijde e-mail.</p>
      {note?.error && (
        <div class="msg err" role="alert">
          {note.error}
        </div>
      )}
      {note?.token && (
        <div class="msg" role="status">
          <strong>Token se ukáže jen teď, ulož si ho:</strong>
          <br />
          <code>{note.token}</code>
          <br />
          Použití: <code>{`curl -X POST ${c.env.PUBLIC_URL}/api/report -H "Authorization: Bearer TOKEN" -d '{"status":"ok","message":"hotovo"}'`}</code>
        </div>
      )}
      <div class="card scroll">
        <table>
          <tr>
            <th>Zdroj</th>
            <th>Naposledy</th>
            <th>Limit ticha</th>
            <th />
          </tr>
          {sources.map((s) => {
            const silent = now - Date.parse(s.last_ok_at ?? s.created_at) > s.max_age_min * 60_000;
            return (
              <tr>
                <td>
                  {[s.site_name, s.name].filter(Boolean).join(' – ')}
                  {s.message && <span class="k">{s.message}</span>}
                  {s.last_error && <span class="k bad">{s.last_error}</span>}
                </td>
                <td>
                  <span class={`st ${silent || s.status === 'fail' ? 'bad' : s.status === 'warn' ? 'warn' : s.last_ok_at ? 'good' : 'mute'}`}>
                    <span>
                      <Ago at={s.last_ok_at} now={now} />
                    </span>
                  </span>
                </td>
                <td>{s.max_age_min >= 120 ? `${Math.round(s.max_age_min / 60)} h` : `${s.max_age_min} min`}</td>
                <td class="n">
                  {s.kind === 'report' && (
                    <form method="post" action="/nastaveni/zdroj/smazat">
                      <input type="hidden" name="id" value={s.id} />
                      <button class="sm">Smazat</button>
                    </form>
                  )}
                </td>
              </tr>
            );
          })}
        </table>
      </div>
      <h2>Přidat vlastní aplikaci nebo úlohu</h2>
      <form class="grid card" method="post" action="/nastaveni/zdroj">
        <label>
          Název
          <input name="name" required maxlength={80} placeholder="Záloha Rodinných financí" />
        </label>
        <label>
          Web
          <select name="site_id">
            <option value="">Bez webu</option>
            {sites.map((s) => (
              <option value={s.id}>{s.name}</option>
            ))}
          </select>
        </label>
        <label>
          Upozornit po hodinách ticha
          <input name="hours" type="number" min="1" max="1440" required value="26" />
        </label>
        <button class="pri">Vytvořit token</button>
      </form>
      <h2>Přidat web</h2>
      <form class="grid card" method="post" action="/nastaveni/web">
        <label>
          Název
          <input name="name" required maxlength={80} />
        </label>
        <label>
          Adresa
          <input name="url" type="url" required placeholder="https://" />
        </label>
        <label>
          Platforma
          <select name="platform">
            <option value="cloudflare">Cloudflare</option>
            <option value="wordpress">WordPress</option>
            <option value="other">Jiná</option>
          </select>
        </label>
        <label>
          ID zóny Cloudflare
          <input name="cf_zone" pattern="[a-f0-9]{32}" placeholder="nepovinné, pro návštěvnost" />
        </label>
        <button class="pri">Přidat web</button>
      </form>
    </>,
    note?.error ? 400 : 200,
  );
}

web.get('/nastaveni', (c) => settingsPage(c));

web.post('/nastaveni/zdroj', async (c) => {
  const form = await c.req.formData();
  const name = field(form, 'name', 80);
  const hours = Number(field(form, 'hours'));
  const siteId = field(form, 'site_id') || null;
  if (!name || !Number.isInteger(hours) || hours < 1 || hours > 1440 || (siteId && !(await exists(c, siteId)))) return settingsPage(c, { error: 'Zkontroluj název, web a počet hodin (1 až 1440).' });
  return settingsPage(c, { token: await createReportSource(c.env, name, siteId, hours * 60, Date.now()) });
});

web.post('/nastaveni/zdroj/smazat', async (c) => {
  const id = field(await c.req.formData(), 'id');
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM sources WHERE id = ? AND kind = 'report'`).bind(id),
    c.env.DB.prepare(`UPDATE incidents SET closed_at = ?1, close_mail_at = ?1, open_mail_at = COALESCE(open_mail_at, ?1) WHERE key IN ('silence:' || ?2, 'report:' || ?2) AND closed_at IS NULL`).bind(iso(Date.now()), id),
  ]);
  return c.redirect('/nastaveni', 303);
});

web.post('/nastaveni/web', async (c) => {
  const form = await c.req.formData();
  try {
    const name = field(form, 'name', 80);
    const url = httpsUrl(field(form, 'url'));
    const zone = field(form, 'cf_zone') || null;
    const platform = field(form, 'platform');
    const id = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id || !['cloudflare', 'wordpress', 'other'].includes(platform)) throw new Error('Zadej název a platformu.');
    if (zone && !/^[a-f0-9]{32}$/.test(zone)) throw new Error('ID zóny má 32 znaků 0–9 a a–f.');
    if (await exists(c, id)) throw new Error('Web s tímhle názvem už tu je.');
    const host = new URL(url).hostname;
    const hosts = host.startsWith('www.') ? [host, host.slice(4)] : host.split('.').length === 2 ? [host, `www.${host}`] : [host];
    const t = iso(Date.now());
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO sites (id, name, url, platform, cf_zone, hosts) VALUES (?, ?, ?, ?, ?, ?)').bind(id, name, url, platform, zone, JSON.stringify(hosts)),
      c.env.DB.prepare(`INSERT INTO sources (id, site_id, kind, name, max_age_min, created_at) VALUES ('uptime:' || ?1, ?1, 'uptime', 'Dostupnost', 60, ?2)`).bind(id, t),
      ...(zone ? [c.env.DB.prepare(`INSERT INTO sources (id, site_id, kind, name, max_age_min, created_at) VALUES ('traffic:' || ?1, ?1, 'traffic', 'Návštěvnost z Cloudflare', 2880, ?2)`).bind(id, t)] : []),
    ]);
    return c.redirect(`/web/${id}`, 303);
  } catch (e) {
    return settingsPage(c, { error: errorText(e) });
  }
});
