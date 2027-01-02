import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { FC } from 'hono/jsx';
import { SESSION_COOKIE, createSession, endSession, findUser, googleLogin, listUsers, SITE_ROLE_LABEL, type Method, type SiteRole, type User } from './auth';
import { allSites } from './data';
import { finishGoogle, startGoogle, type GoogleFlow } from './oidc';
import { PASSKEY_JS, finishRegistration, finishSignIn, listPasskeys, startRegistration, startSignIn, type PasskeyFlow } from './passkeys';
import { field, ownOrigin, page, type App, type C } from './ui';
import { decrypt, encrypt, errorText, formatLocal, iso, randomId } from './util';

const FLOW_COOKIE = { google: '__Host-google', passkey: '__Host-passkey', wp: '__Host-wp' } as const;
const FLOW_MS = 10 * 60_000;
const COOKIE = { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' } as const;

export async function saveFlow(c: C, kind: keyof typeof FLOW_COOKIE, flow: object) {
  setCookie(c, FLOW_COOKIE[kind], await encrypt(c.env.TOKEN_ENC_KEY, JSON.stringify({ kind, flow, until: Date.now() + FLOW_MS })), { ...COOKIE, maxAge: FLOW_MS / 1000 });
}

export async function takeFlow<T>(c: C, kind: keyof typeof FLOW_COOKIE): Promise<T | null> {
  const value = getCookie(c, FLOW_COOKIE[kind]);
  deleteCookie(c, FLOW_COOKIE[kind], COOKIE);
  if (!value) return null;
  try {
    const saved = JSON.parse(await decrypt(c.env.TOKEN_ENC_KEY, value)) as { kind: string; flow: T; until: number };
    return saved.kind === kind && saved.until > Date.now() ? saved.flow : null;
  } catch {
    return null;
  }
}

async function signIn(c: C, user: User, method: 'google' | 'passkey') {
  await endSession(c.req.raw, c.env);
  const { token, maxAge } = await createSession(c.env, user.id, method, Date.now());
  setCookie(c, SESSION_COOKIE, token, { ...COOKIE, maxAge });
}

/** Everything a person needs before they are signed in. */
export const login = new Hono<App>();

const loginPage = (c: C, error?: string) =>
  page(
    c,
    'Přihlášení',
    undefined,
    <div class="card narrow">
      <h1>Přihlášení</h1>
      <p class="mute">Účet zakládá správce. Bez pozvání se dovnitř nedostaneš.</p>
      {error && (
        <div class="msg err" role="alert">
          {error}
        </div>
      )}
      <div class="msg err" role="alert" id="passkey-msg" hidden />
      <div class="stack">
        {googleLogin(c.env) && (
          <a class="btn pri" href="/prihlaseni/google">
            Přihlásit se přes Google
          </a>
        )}
        <button type="button" id="passkey-login">
          Přihlásit se pomocí passkey
        </button>
      </div>
      <p class="mute">Passkey si přidáš po prvním přihlášení na stránce Účet.</p>
    </div>,
    error ? 403 : 200,
    '/passkey.js',
  );

login.get('/passkey.js', (c) => c.body(PASSKEY_JS, 200, { 'content-type': 'text/javascript; charset=utf-8' }));

login.get('/prihlaseni', (c) => loginPage(c));

login.get('/prihlaseni/google', async (c) => {
  if (!googleLogin(c.env)) return loginPage(c, 'Přihlášení přes Google zatím není nastavené.');
  const { url, flow } = await startGoogle(c.env);
  await saveFlow(c, 'google', flow);
  return c.redirect(url, 302);
});

login.get('/prihlaseni/google/zpet', async (c) => {
  if (!googleLogin(c.env)) return loginPage(c, 'Přihlášení přes Google zatím není nastavené.');
  try {
    await signIn(c, await finishGoogle(c.env, new URL(c.req.url).searchParams, await takeFlow<GoogleFlow>(c, 'google')), 'google');
    return c.redirect('/', 303);
  } catch (e) {
    return loginPage(c, errorText(e));
  }
});

login.post('/prihlaseni/passkey/start', async (c) => {
  const { options, flow } = await startSignIn(ownOrigin(c));
  await saveFlow(c, 'passkey', flow);
  return c.json(options);
});

login.post('/prihlaseni/passkey', async (c) => {
  try {
    await signIn(c, await finishSignIn(c.env, ownOrigin(c), await takeFlow<PasskeyFlow>(c, 'passkey'), await c.req.json(), Date.now()), 'passkey');
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: errorText(e) }, 403);
  }
});

login.post('/odhlasit', async (c) => {
  await endSession(c.req.raw, c.env);
  deleteCookie(c, SESSION_COOKIE, COOKIE);
  return page(
    c,
    'Odhlášeno',
    undefined,
    <div class="card narrow">
      <h1>Odhlášeno</h1>
      <div class="stack">
        <a class="btn pri" href="/prihlaseni">
          Přihlásit se znovu
        </a>
        {c.req.header('cf-access-jwt-assertion') && (
          <a class="btn" href="/cdn-cgi/access/logout">
            Odhlásit i z Cloudflare Access
          </a>
        )}
      </div>
    </div>,
  );
});

/** Own account for everyone and the list of users for admins. Mounted behind the sign-in check. */
export const account = new Hono<App>();

const METHOD_LABEL: Record<Method, string> = { google: 'Google', passkey: 'passkey', access: 'Cloudflare Access', dev: 'vývojový režim' };

async function accountPage(c: C) {
  const who = c.get('who');
  const tz = c.env.TIMEZONE;
  const keys = await listPasskeys(c.env, who.id);
  return page(
    c,
    'Účet',
    '/ucet',
    <>
      <h1>{who.name || who.email}</h1>
      <p class="mute">
        {who.email}{who.admin ? ', správce' : ''}. Teď přihlášení přes {METHOD_LABEL[who.method]}.
      </p>
      <h2>Passkey</h2>
      <div class="msg err" role="alert" id="passkey-msg" hidden />
      <div class="card">
        {keys.length === 0 && <p class="mute">Zatím žádný. S passkey se přihlásíš otiskem, obličejem nebo PINem zařízení, bez hesla.</p>}
        <table>
          {keys.map((k) => (
            <tr>
              <td>
                {k.name}
                <span class="k">
                  Přidán {formatLocal(k.created_at, tz)}, naposledy použit {formatLocal(k.last_used_at, tz)}
                </span>
              </td>
              <td class="n">
                <form method="post" action="/ucet/passkey/smazat">
                  <input type="hidden" name="id" value={k.id} />
                  <button class="sm">Odebrat</button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      </div>
      <form class="grid card" id="passkey-add">
        <label>
          Název nového passkey
          <input name="name" required maxlength={60} placeholder="Notebook" />
        </label>
        <button class="pri">Přidat passkey</button>
      </form>
      <h2>Odhlášení</h2>
      <div class="card row">
        <form method="post" action="/odhlasit" data-native="">
          <button>Odhlásit se</button>
        </form>
        <form method="post" action="/ucet/odhlasit-vse">
          <button>Odhlásit všechna zařízení</button>
        </form>
      </div>
    </>,
    200,
    '/passkey.js',
  );
}

account.get('/ucet', accountPage);

account.post('/ucet/passkey/start', async (c) => {
  const { options, flow } = await startRegistration(c.env, ownOrigin(c), c.get('who'));
  await saveFlow(c, 'passkey', flow);
  return c.json(options);
});

account.post('/ucet/passkey', async (c) => {
  try {
    const { name, response } = await c.req.json<{ name?: unknown; response: RegistrationResponseJSON }>();
    await finishRegistration(c.env, ownOrigin(c), c.get('who'), await takeFlow<PasskeyFlow>(c, 'passkey'), response, typeof name === 'string' ? name.trim().slice(0, 60) : '', Date.now());
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: errorText(e) }, 400);
  }
});

account.post('/ucet/passkey/smazat', async (c) => {
  await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(field(await c.req.formData(), 'id', 2000), c.get('who').id).run();
  return c.redirect('/ucet', 303);
});

account.post('/ucet/odhlasit-vse', async (c) => {
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(c.get('who').id).run();
  return c.redirect('/ucet', 303);
});

type Site = { id: string; name: string };

const RoleSelect: FC<{ name: string; value: SiteRole | ''; base?: boolean }> = ({ name, value, base }) => (
  <select name={name}>
    {base && (
      <option value="" selected={value === ''}>
        Jako ostatní weby
      </option>
    )}
    {(Object.keys(SITE_ROLE_LABEL) as SiteRole[]).map((r) => (
      <option value={r} selected={value === r}>
        {SITE_ROLE_LABEL[r]}
      </option>
    ))}
  </select>
);

const UserForm: FC<{ user?: User; sites: Site[]; action: string }> = ({ user, sites, action }) => (
  <form class="card" method="post" action={action}>
    <div class="grid">
      {!user && (
        <label>
          E-mail Google účtu
          <input name="email" type="email" required maxlength={200} />
        </label>
      )}
      <label>
        Jméno
        <input name="name" maxlength={80} value={user?.name ?? ''} placeholder="nepovinné" />
      </label>
      <label>
        Oprávnění
        <select name="admin">
          <option value="0">Podle webů níže</option>
          <option value="1" selected={!!user?.admin}>
            Správce všeho
          </option>
        </select>
      </label>
    </div>
    <fieldset>
      <legend>Role u jednotlivých webů (u správce se nepoužije)</legend>
      <label>
        Ostatní weby, i ty přidané později
        <RoleSelect name="base" value={user?.base ?? 'none'} />
      </label>
      {sites.map((s) => (
        <label>
          {s.name}
          <RoleSelect name={`site:${s.id}`} value={user && Object.hasOwn(user.sites, s.id) ? user.sites[s.id] : ''} base />
        </label>
      ))}
    </fieldset>
    <button class="pri">{user ? 'Uložit' : 'Přidat uživatele'}</button>
  </form>
);

/** What the user gets, in words: sites by role, sites with their own role named. */
function access(user: User, sites: Site[]): string[] {
  if (user.admin) return ['Všechny weby'];
  const own = (role: SiteRole) => sites.filter((s) => user.sites[s.id] === role && role !== user.base).map((s) => s.name);
  const lines = (['editor', 'reader'] as const).flatMap((r) => {
    const names = [...(user.base === r ? ['všechny ostatní weby'] : []), ...own(r)];
    return names.length ? [`${SITE_ROLE_LABEL[r]}: ${names.join(', ')}`] : [];
  });
  const without = user.base === 'none' ? [] : own('none');
  return [...lines, ...(without.length ? [`Bez přístupu: ${without.join(', ')}`] : [])];
}

async function usersPage(c: C, error?: string, done?: string) {
  const [users, sites] = await Promise.all([listUsers(c.env), allSites(c.env)]);
  return page(
    c,
    'Uživatelé',
    '/uzivatele',
    <>
      <h1>Uživatelé</h1>
      <p class="mute">Správce může všechno. Ostatním nastav u každého webu roli: editor ho upravuje, čtenář si ho jen prohlíží.</p>
      {error && (
        <div class="msg err" role="alert">
          {error}
        </div>
      )}
      {done && (
        <div class="msg" role="status">
          {done}
        </div>
      )}
      <div class="card scroll">
        <table style="min-width:520px">
          <tr>
            <th>Uživatel</th>
            <th>Oprávnění</th>
            <th>Poslední přihlášení</th>
          </tr>
          {users.map((u) => (
            <tr>
              <td>
                <a href={`/uzivatele/${u.id}`}>{u.name || u.email}</a>
                {u.name && <span class="k">{u.email}</span>}
              </td>
              <td>
                {!u.active ? 'Vypnutý' : u.admin ? 'Správce' : access(u, sites).length ? 'Podle webů' : 'Zatím bez webu'}
                {access(u, sites).map((line) => (
                  <span class="k">{line}</span>
                ))}
              </td>
              <td>{formatLocal(u.last_login_at, c.env.TIMEZONE)}</td>
            </tr>
          ))}
        </table>
      </div>
      <h2>Přidat uživatele</h2>
      <p class="mute">Pozvánka se neposílá. Dej mu adresu hubu, přihlásí se Google účtem s tímhle e-mailem.</p>
      <UserForm sites={sites} action="/uzivatele" />
    </>,
    error ? 400 : 200,
  );
}

async function readUserForm(c: C) {
  const form = await c.req.formData();
  const pick = (name: string) => {
    const role = field(form, name);
    if (!Object.hasOwn(SITE_ROLE_LABEL, role)) throw new Error('Vyber roli.');
    return role as SiteRole;
  };
  const admin = field(form, 'admin') === '1';
  const base = pick('base');
  const roles: Record<string, SiteRole> = {};
  for (const key of new Set(form.keys())) if (key.startsWith('site:') && field(form, key)) roles[key.slice(5)] = pick(key);
  return {
    email: field(form, 'email', 200).toLowerCase(),
    name: field(form, 'name', 80),
    // Stored as one column plus a flag: without all_sites the role alone gives access to nothing.
    role: admin ? 'admin' : base === 'none' ? 'reader' : base,
    all: admin || base !== 'none' ? 1 : 0,
    sites: JSON.stringify(roles),
  };
}

/** Unknown site ids are left out by the join. */
const saveSites = (c: C, userId: string, sites: string) => [
  c.env.DB.prepare('DELETE FROM user_sites WHERE user_id = ?').bind(userId),
  c.env.DB.prepare('INSERT INTO user_sites (user_id, site_id, role) SELECT ?1, s.id, j.value FROM sites s JOIN json_each(?2) j ON j.key = s.id').bind(userId, sites),
];

account.get('/uzivatele', (c) => usersPage(c));

account.post('/uzivatele', async (c) => {
  try {
    const u = await readUserForm(c);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.email)) throw new Error('Zadej platný e-mail.');
    if (await findUser(c.env, 'email', u.email)) throw new Error('Uživatel s tímhle e-mailem už tu je.');
    const id = randomId(16);
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO users (id, email, name, role, all_sites, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, u.email, u.name, u.role, u.all, iso(Date.now())),
      ...saveSites(c, id, u.sites),
    ]);
    return await usersPage(c, undefined, 'Uživatel přidán.');
  } catch (e) {
    return usersPage(c, errorText(e));
  }
});

async function userPage(c: C, id: string, error?: string, done?: string) {
  const [user, sites, keys] = await Promise.all([findUser(c.env, 'id', id), allSites(c.env), listPasskeys(c.env, id)]);
  if (!user) return page(c, 'Nenalezeno', '/uzivatele', <h1>Tenhle uživatel tu není</h1>, 404);
  return page(
    c,
    user.name || user.email,
    '/uzivatele',
    <>
      <h1>{user.name || user.email}</h1>
      <p class="mute">
        {user.email}. {user.google_sub ? 'Google účet propojený' : 'Google účet zatím nepropojený'}, passkey: {keys.length}.
      </p>
      {error && (
        <div class="msg err" role="alert">
          {error}
        </div>
      )}
      {done && (
        <div class="msg" role="status">
          {done}
        </div>
      )}
      {user.owner ? (
        <div class="card mute">Tenhle účet je v nastavení aplikace mezi hlavními správci (ALLOWED_EMAILS). Roli mu tu změnit ani vypnout nejde.</div>
      ) : (
        <UserForm user={user} sites={sites} action={`/uzivatele/${id}`} />
      )}
      <h2>Přístup</h2>
      <div class="card row">
        <form method="post" action={`/uzivatele/${id}/zrusit-prihlaseni`}>
          <button>Odhlásit a zrušit passkey</button>
        </form>
        {!user.owner && (
          <>
            <form method="post" action={`/uzivatele/${id}/${user.active ? 'vypnout' : 'zapnout'}`}>
              <button>{user.active ? 'Vypnout účet' : 'Zapnout účet'}</button>
            </form>
            {!user.active && (
              <form method="post" action={`/uzivatele/${id}/smazat`}>
                <button>Smazat účet</button>
              </form>
            )}
          </>
        )}
      </div>
    </>,
    error ? 400 : 200,
  );
}

account.get('/uzivatele/:id', (c) => userPage(c, c.req.param('id')));

account.post('/uzivatele/:id', async (c) => {
  const id = c.req.param('id');
  try {
    const u = await readUserForm(c);
    const user = await findUser(c.env, 'id', id);
    if (!user || user.owner) return userPage(c, id);
    await c.env.DB.batch([c.env.DB.prepare('UPDATE users SET name = ?, role = ?, all_sites = ? WHERE id = ?').bind(u.name, u.role, u.all, id), ...saveSites(c, id, u.sites)]);
    return await userPage(c, id, undefined, 'Uloženo.');
  } catch (e) {
    return userPage(c, id, errorText(e));
  }
});

account.post('/uzivatele/:id/:action', async (c) => {
  const { id, action } = c.req.param();
  const user = await findUser(c.env, 'id', id);
  const run = (...sql: string[]) => c.env.DB.batch(sql.map((q) => c.env.DB.prepare(q).bind(id)));
  if (user && action === 'zrusit-prihlaseni') await run('DELETE FROM sessions WHERE user_id = ?', 'DELETE FROM passkeys WHERE user_id = ?');
  else if (!user || user.owner) return userPage(c, id);
  else if (action === 'vypnout') await run('UPDATE users SET active = 0 WHERE id = ?', 'DELETE FROM sessions WHERE user_id = ?');
  else if (action === 'zapnout') await run('UPDATE users SET active = 1 WHERE id = ?');
  else if (action === 'smazat' && !user.active) {
    await run('DELETE FROM users WHERE id = ?');
    return c.redirect('/uzivatele', 303);
  }
  return c.redirect(`/uzivatele/${id}`, 303);
});
