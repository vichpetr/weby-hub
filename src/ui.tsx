import type { Context } from 'hono';
import { html, raw } from 'hono/html';
import type { Child, FC } from 'hono/jsx';
import type { Who } from './auth';
import { APP_NAME, Wordmark } from './brand';
import type { Env } from './env';

/** who is missing only on the sign-in pages. */
export type App = { Bindings: Env; Variables: { who: Who; rev?: string } };
export type C = Context<App>;

const CSS = `
:root{--bg:#F2F7FB;--card:#fff;--ink:#0B2E4A;--mute:#4D6678;--line:#D6E3ED;--soft:#E9F1F7;--link:#0B62A4;--bad:#B3261E;--warn:#8F4A0C;--good:#2D6B47;--bot:#B4B8C1;--badbg:#FBEAEA;--okbg:#EAF5EE;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#071C2E;--card:#0E2B42;--ink:#EAF3F9;--mute:#9DB6C8;--line:#234A67;--soft:#173A55;--link:#7CCBF5;--bad:#FF9A92;--warn:#F2B47C;--good:#86CFA2;--bot:#565B68;--badbg:#3A1D1C;--okbg:#17301F;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 Inter,system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg)}
a{color:var(--link)}header{background:#0B2E4A;border-bottom:1px solid #234A67;padding:4px 16px;display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center}
header a{color:#D5D7DC;text-decoration:none;padding:10px 2px;border-bottom:2px solid transparent}header a.on{color:#fff;font-weight:600;border-color:#FFE14D}.brand{display:flex;align-items:center;gap:9px;color:#fff;margin-right:8px;padding:8px 0}.word{height:26px;width:auto;display:block}#live{margin-left:auto;color:#A3A8B3;font-size:13px}#live.off{color:#FF9A92}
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
button{font:inherit;font-weight:600;min-height:44px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:0 16px;cursor:pointer}button.pri{background:#0B62A4;border-color:#0B62A4;color:#fff}button.sm{min-height:36px;padding:0 10px;font-size:13px;font-weight:500}
:focus-visible{outline:3px solid #35B6F0;outline-offset:2px}.msg{border-radius:10px;padding:10px 14px;margin-bottom:14px;background:var(--okbg);overflow-wrap:anywhere}.msg.err{background:var(--badbg)}code{font-size:13px;overflow-wrap:anywhere}
.bars{display:flex;align-items:flex-end;gap:2px;height:96px}.bars i{flex:1;display:flex;align-items:flex-end;background:var(--bot);border-radius:2px 2px 0 0;min-height:1px}.bars b{flex:1;background:var(--link);min-height:1px}.bars+p{margin:6px 0 10px}.dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:8px;background:var(--bot)}.dot.people{background:var(--link)}
td .st{white-space:nowrap}
#note{position:fixed;left:16px;right:16px;bottom:16px;z-index:5;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}#note .msg{margin:0;max-width:680px;max-height:60vh;overflow:auto;display:flex;gap:14px;align-items:center;border:1px solid var(--line);box-shadow:0 6px 24px #0004;pointer-events:auto}#note button{flex:none}form[aria-busy]{opacity:.6}button:disabled{cursor:progress}
.tabs{display:flex;flex-wrap:wrap;gap:0 18px;margin:6px 0 14px;border-bottom:1px solid var(--line)}.tabs a{padding:10px 0;color:var(--mute);text-decoration:none;border-bottom:2px solid transparent;margin-bottom:-1px}.tabs a.on{color:var(--ink);font-weight:600;border-color:var(--link)}
form.filter{grid-template-columns:repeat(auto-fit,minmax(min(100%,150px),1fr));margin-bottom:14px}.filter label{grid-template-columns:minmax(0,1fr);min-width:0}.filter .row{grid-column:1/-1}.k.good{color:var(--good)}td.when{white-space:nowrap}.pager{align-items:center;margin:12px 0}#nalezy{scroll-margin-top:12px}
.narrow{max-width:420px;margin:24px auto}.stack{display:grid;gap:10px;margin:14px 0}.row{display:flex;flex-wrap:wrap;gap:10px}div.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px}
.btn{display:flex;align-items:center;justify-content:center;min-height:44px;border-radius:8px;border:1px solid var(--line);padding:0 16px;font-weight:600;color:var(--ink);text-decoration:none}.btn.pri{background:#0B62A4;border-color:#0B62A4;color:#fff}
fieldset{border:0;padding:0;margin:16px 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px}legend{font-size:14px;font-weight:500;margin-bottom:6px;padding:0}
@media (max-width:480px){header{gap:4px 18px}.word{display:none}}
@media (min-width:920px){form.filter{grid-template-columns:repeat(4,minmax(0,1fr)) auto}.filter .row{grid-column:auto;flex-wrap:nowrap}.filter .btn{white-space:nowrap}}
@media (max-width:600px){.finds tr:first-child{display:none}.finds tr{display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:10px 0;border-top:1px solid var(--soft)}.finds td{border:0;padding:0}.finds td:first-child{grid-column:1/-1}.finds td:nth-child(3){grid-column:1}.finds td:nth-child(4){grid-column:2;grid-row:2/4;align-self:center}}
@media (max-width:760px){.site{grid-template-columns:1fr 1fr}.site>:first-child{grid-column:1/-1}}
`;

const Layout: FC<{ title: string; active?: string; rev?: string; who?: Who; script?: string; children?: Child }> = ({ title, active, rev, who, script, children }) => (
  <html lang="cs">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title} · {APP_NAME}</title>
      <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      <link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32" />
      <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      <link rel="manifest" href="/manifest.webmanifest" />
      <meta name="theme-color" content="#0B2E4A" />
      <style>{raw(CSS)}</style>
      {rev && <script src="/live.js" defer />}
      {script && <script src={script} defer />}
    </head>
    <body>
      <header>
        <span class="brand">
          <img src="/favicon.svg" alt="" width="28" height="28" />
          <Wordmark />
        </span>
        {(who
          ? [
              ['/', 'Weby'],
              ['/wordpress', 'WordPress'],
              ['/problemy', 'Problémy'],
              ...(who.admin
                ? [
                    ['/nastaveni', 'Nastavení'],
                    ['/uzivatele', 'Uživatelé'],
                  ]
                : []),
              ['/ucet', 'Účet'],
            ]
          : []
        ).map(([href, label]) => (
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
export const page = (c: C, title: string, active: string | undefined, body: Child, status: 200 | 400 | 403 | 404 = 200, script?: string) =>
  c.html(
    html`<!doctype html>${(
      <Layout title={title} active={active} rev={status === 200 ? c.get('rev') : undefined} who={c.get('who')} script={script}>
        {body}
      </Layout>
    )}`,
    status,
  );

export const field = (form: FormData, name: string, max = 300) => {
  const v = form.get(name);
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
};

export const notFound = (c: C) => page(c, 'Nenalezeno', undefined, <h1>Tenhle web tu není</h1>, 404);

/** Origin that forms and passkeys have to come from. */
export const ownOrigin = (c: C) => {
  const url = new URL(c.req.url);
  return url.hostname === 'localhost' ? url.origin : c.env.PUBLIC_URL;
};
