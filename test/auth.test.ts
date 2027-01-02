import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanAuth } from '../src/auth';
import type { Env } from '../src/env';
import { fromB64url, iso, sha256Url, toB64url } from '../src/util';
import { web } from '../src/web';
import { createD1 } from './d1';

const ORIGIN = 'https://weby.petrvich.work';
let db: ReturnType<typeof createD1>;
let env: Env;
const one = (sql: string) => db.raw.prepare(sql).get() as any;
const all = (sql: string) => db.raw.prepare(sql).all() as any[];
const google = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(google.publicKey)), kid: 'k', alg: 'RS256' };

/** A browser: keeps cookies and sends the right origin. */
function browser() {
  const jar = new Map<string, string>();
  const go = async (path: string, init: { form?: Record<string, string> | [string, string][]; json?: unknown; origin?: string } = {}) => {
    const post = init.form || init.json !== undefined;
    const headers: Record<string, string> = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (post) headers.origin = init.origin ?? ORIGIN;
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    const r = await web.request(ORIGIN + path, { method: post ? 'POST' : 'GET', headers, body: init.form ? new URLSearchParams(init.form as any) : init.json !== undefined ? JSON.stringify(init.json) : undefined }, env);
    for (const c of r.headers.getSetCookie()) {
      expect(c).toMatch(/^__Host-/);
      expect(c).toContain('HttpOnly');
      expect(c).toContain('Secure');
      const [, name, value] = c.match(/^([^=]+)=([^;]*)/)!;
      if (value && !/Max-Age=0/.test(c)) jar.set(name, value);
      else jar.delete(name);
    }
    return r;
  };
  const viaGoogle = async (email: string, sub = `sub-${email}`, claims: Record<string, unknown> = {}, aud = 'client') => {
    const url = new URL((await go('/prihlaseni/google')).headers.get('location')!);
    vi.stubGlobal('fetch', vi.fn(async (u: any, i: any) => {
      if (String(u).includes('certs')) return Response.json({ keys: [jwk] });
      expect(await sha256Url(i.body.get('code_verifier'))).toBe(url.searchParams.get('code_challenge'));
      const id_token = await new SignJWT({ email, email_verified: true, nonce: url.searchParams.get('nonce')!, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer('https://accounts.google.com').setAudience(aud).setSubject(sub).setExpirationTime('5m').sign(google.privateKey);
      return Response.json({ id_token });
    }));
    return go(`/prihlaseni/google/zpet?code=c&state=${url.searchParams.get('state')}`);
  };
  return { jar, go, viaGoogle };
}

beforeEach(() => {
  db = createD1();
  env = {
    DB: db as any, PUBLIC_URL: ORIGIN, TIMEZONE: 'Europe/Prague', NOTIFY_FROM: '', NOTIFY_TO: '', ALLOWED_EMAILS: 'Boss@example.com', ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '',
    TOKEN_ENC_KEY: 'x'.repeat(40), GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret',
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const addUser = (id: string, role: string, sites: Record<string, string> = {}, all = 0) => {
  db.raw.exec(`INSERT INTO users (id, email, role, all_sites, created_at) VALUES ('${id}', '${id}@example.com', '${role}', ${all}, '2026-12-31')`);
  for (const [s, r] of Object.entries(sites)) db.raw.exec(`INSERT INTO user_sites (user_id, site_id, role) VALUES ('${id}', '${s}', '${r}')`);
};

describe('Google sign-in', () => {
  it('sends strangers to the sign-in page', async () => {
    const b = browser();
    const r = await b.go('/');
    expect([r.status, r.headers.get('location')]).toEqual([302, '/prihlaseni']);
    expect((await b.go('/live')).status).toBe(401);
    expect(await (await b.go('/prihlaseni')).text()).toContain('Přihlásit se přes Google');
  });
  it('lets the owner in, creates the account once and signs out', async () => {
    const b = browser();
    expect((await b.viaGoogle('boss@example.com')).headers.get('location')).toBe('/');
    expect((await b.go('/uzivatele')).status).toBe(200);
    expect(one('SELECT role, google_sub FROM users')).toEqual({ role: 'admin', google_sub: 'sub-boss@example.com' });
    expect(one('SELECT token_hash FROM sessions').token_hash).not.toBe(b.jar.get('__Host-session'));
    const stolen = new Map(b.jar);
    await b.go('/odhlasit', { form: {} });
    for (const [k, v] of stolen) b.jar.set(k, v);
    expect((await b.go('/')).status).toBe(302);
  });
  it('refuses strangers, other Google accounts and bad tokens', async () => {
    addUser('ctenar', 'reader');
    const b = browser();
    for (const attempt of [
      () => b.viaGoogle('cizi@example.com'),
      () => b.viaGoogle('ctenar@example.com', 's', { email_verified: false }),
      () => b.viaGoogle('ctenar@example.com', 's', { nonce: 'jiny' }),
      () => b.viaGoogle('ctenar@example.com', 's', {}, 'jina-aplikace'),
      () => b.go('/prihlaseni/google/zpet?code=c&state=x'),
    ]) expect((await attempt()).status).toBe(403);
    expect(all('SELECT * FROM sessions')).toHaveLength(0);
    expect((await b.viaGoogle('ctenar@example.com', 'prvni')).status).toBe(303);
    expect((await browser().viaGoogle('ctenar@example.com', 'druhy')).status).toBe(403);
    db.raw.exec('UPDATE users SET active = 0');
    expect((await b.go('/')).status).toBe(302);
    expect((await browser().viaGoogle('ctenar@example.com', 'prvni')).status).toBe(403);
  });
  it('ends an expired session', async () => {
    const b = browser();
    await b.viaGoogle('boss@example.com');
    db.raw.exec(`UPDATE sessions SET expires_at = '${iso(Date.now() - 1)}'`);
    expect((await b.go('/')).status).toBe(302);
    await cleanAuth(env, Date.now());
    expect(all('SELECT * FROM sessions')).toHaveLength(0);
  });
});

describe('roles', () => {
  const as = async (id: string) => {
    const b = browser();
    expect((await b.viaGoogle(`${id}@example.com`)).status).toBe(303);
    return b;
  };
  const settings = { url: 'https://izodiamant.cz', expect_text: 'ahoj', active: '1', ga_property: '99' };

  it('shows a reader only assigned sites and nothing to change', async () => {
    addUser('ctenar', 'reader', { brutech: 'reader' });
    db.raw.exec(`INSERT INTO incidents (id, key, site_id, kind, title, opened_at) VALUES ('1', 'a', 'brutech', 'down', 'Muj problem', '2026-12-31'), ('2', 'b', 'izodiamant', 'down', 'Cizi problem', '2026-12-31'), ('3', 'c', NULL, 'report', 'Bez webu', '2026-12-31')`);
    const b = await as('ctenar');
    const home = await (await b.go('/')).text();
    expect(home).toContain('BRUTECH');
    expect(home).not.toContain('/web/izodiamant');
    expect(home).not.toContain('/nastaveni');
    const problems = await (await b.go('/problemy')).text();
    expect(problems).toContain('Muj problem');
    expect(problems).not.toMatch(/Cizi problem|Bez webu/);
    expect(await (await b.go('/wordpress')).text()).not.toContain('/web/ms-svetylko');
    const detail = await (await b.go('/web/brutech')).text();
    expect(detail).not.toContain('<form');
    expect(detail).not.toContain('notion');
    expect((await b.go('/web/izodiamant')).status).toBe(404);
    for (const p of ['/nastaveni', '/uzivatele', '/uzivatele/x']) expect((await b.go(p)).status).toBe(403);
    for (const p of ['/web/brutech/nastaveni', '/web/brutech/wp', '/web/brutech/wp/odpojit', '/web/brutech/nalez', '/nastaveni/web', '/nastaveni/zdroj', '/nastaveni/zdroj/smazat', '/uzivatele', '/uzivatele/ctenar', '/uzivatele/ctenar/zapnout'])
      expect([p, (await b.go(p, { form: settings })).status]).toEqual([p, 403]);
  });
  it('lets an editor change assigned sites, but not whose data is loaded', async () => {
    addUser('editor', 'reader', { brutech: 'editor', freedepot: 'reader' });
    const b = await as('editor');
    expect((await b.go('/web/brutech/nastaveni', { form: settings })).status).toBe(200);
    expect(one("SELECT url, expect_text, ga_property FROM sites WHERE id = 'brutech'")).toEqual({ url: 'https://bru-tech.cz', expect_text: 'ahoj', ga_property: '564331524' });
    expect((await b.go('/web/izodiamant/nastaveni', { form: settings })).status).toBe(404);
    expect((await b.go('/web/freedepot/nastaveni', { form: settings })).status).toBe(403);
    expect(await (await b.go('/web/freedepot')).text()).not.toContain('<form');
    expect(await (await b.go('/web/brutech')).text()).toContain('<form');
    expect((await b.go('/uzivatele', { form: { email: 'x@example.com', admin: '1', base: 'none' } })).status).toBe(403);
  });
  it('uses the role for other sites only where a site has none of its own', async () => {
    addUser('vsude', 'editor', { izodiamant: 'none', brutech: 'reader' }, 1);
    db.raw.exec("INSERT INTO incidents (id, key, site_id, kind, title, opened_at) VALUES ('1', 'a', 'freedepot', 'down', 'Muj', '2026-12-31'), ('2', 'b', 'izodiamant', 'down', 'Cizi', '2026-12-31'), ('3', 'c', NULL, 'report', 'Hub', '2026-12-31')");
    const b = await as('vsude');
    expect((await b.go('/web/izodiamant')).status).toBe(404);
    expect((await b.go('/web/brutech/nastaveni', { form: settings })).status).toBe(403);
    expect((await b.go('/web/freedepot/nastaveni', { form: settings })).status).toBe(200);
    const problems = await (await b.go('/problemy')).text();
    expect(problems).toContain('Muj');
    expect(problems).not.toMatch(/Cizi|>Hub</);
  });
  it('lets an admin manage users, but never lock out the owner', async () => {
    const b = await as('boss');
    const form: [string, string][] = [['email', 'Novy@Example.com'], ['name', '<b>'], ['base', 'none'], ['site:brutech', 'editor'], ['site:freedepot', 'reader'], ['site:auta', ''], ['site:neni', 'editor']];
    expect(await (await b.go('/uzivatele', { form })).text()).toContain('Uživatel přidán.');
    expect((await b.go('/uzivatele', { form })).status).toBe(400);
    expect((await b.go('/uzivatele', { form: { email: 'a@b.cz', base: 'admin' } })).status).toBe(400);
    const { id } = one("SELECT id FROM users WHERE email = 'novy@example.com'");
    expect((await b.go('/uzivatele', { form: { email: 'a@b.cz', base: 'none', 'site:brutech': 'admin' } })).status).toBe(400);
    expect(all('SELECT site_id, role FROM user_sites ORDER BY site_id')).toEqual([{ site_id: 'brutech', role: 'editor' }, { site_id: 'freedepot', role: 'reader' }]);
    expect(await (await b.go('/uzivatele')).text()).toContain('Editor: BRUTECH');
    expect(await (await b.go(`/uzivatele/${id}`)).text()).toContain('&lt;b&gt;');
    const n = await as('novy');
    expect((await n.go('/')).status).toBe(200);
    await b.go(`/uzivatele/${id}/smazat`, { form: {} });
    expect(one(`SELECT COUNT(*) AS n FROM users WHERE id = '${id}'`).n).toBe(1);
    await b.go(`/uzivatele/${id}/vypnout`, { form: {} });
    expect((await n.go('/')).status).toBe(302);
    await b.go(`/uzivatele/${id}/smazat`, { form: {} });
    expect(all('SELECT site_id FROM user_sites')).toHaveLength(0);

    const boss = one("SELECT id FROM users WHERE email = 'boss@example.com'").id;
    await b.go(`/uzivatele/${boss}`, { form: { base: 'none' } });
    await b.go(`/uzivatele/${boss}/vypnout`, { form: {} });
    db.raw.exec("UPDATE users SET role = 'reader', active = 0");
    expect((await b.go('/uzivatele')).status).toBe(200);
    expect((await b.go('/uzivatele', { form, origin: 'https://zly.cz' })).status).toBe(403);
  });
});

describe('passkeys', () => {
  const bytes = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
  const digest = async (v: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', v));
  const utf = (s: string) => new TextEncoder().encode(s);

  /** A software authenticator with one ES256 key. */
  async function device() {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const id = crypto.getRandomValues(new Uint8Array(16));
    const clientData = (type: string, challenge: string, origin: string) => utf(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
    const base = { id: toB64url(id), rawId: toB64url(id), type: 'public-key', clientExtensionResults: {} };
    let counter = 0;
    return {
      async create(options: any, origin = ORIGIN) {
        const cose = bytes([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32], fromB64url(pub.x!), [0x22, 0x58, 32], fromB64url(pub.y!));
        const auth = bytes(await digest(utf(options.rp.id)), [0x45, 0, 0, 0, 0], new Uint8Array(16), [0, 16], id, cose);
        const attestation = bytes([0xa3, 0x63], utf('fmt'), [0x64], utf('none'), [0x67], utf('attStmt'), [0xa0, 0x68], utf('authData'), [0x58, auth.length], auth);
        return { ...base, response: { clientDataJSON: toB64url(clientData('webauthn.create', options.challenge, origin)), attestationObject: toB64url(attestation), transports: ['internal'] } };
      },
      async get(options: any, { origin = ORIGIN, flags = 0x05 } = {}) {
        counter++;
        const auth = bytes(await digest(utf(options.rpId)), [flags, 0, 0, 0, counter]);
        const client = clientData('webauthn.get', options.challenge, origin);
        const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes(auth, await digest(client))));
        const int = (v: Uint8Array) => { let i = 0; while (i < 31 && !v[i]) i++; const t = v.slice(i); return t[0] & 0x80 ? bytes([2, t.length + 1, 0], t) : bytes([2, t.length], t); };
        const rs = bytes(int(raw.slice(0, 32)), int(raw.slice(32)));
        return { ...base, response: { clientDataJSON: toB64url(client), authenticatorData: toB64url(auth), signature: toB64url(bytes([0x30, rs.length], rs)) } };
      },
    };
  }
  const start = async (b: ReturnType<typeof browser>, path: string) => (await b.go(`${path}/start`, { json: {} })).json();

  async function registered() {
    const b = browser();
    await b.viaGoogle('boss@example.com');
    const d = await device();
    const options: any = await start(b, '/ucet/passkey');
    expect(options).toMatchObject({ rp: { id: 'weby.petrvich.work' }, authenticatorSelection: { userVerification: 'required' } });
    const r = await b.go('/ucet/passkey', { json: { name: 'Notebook', response: await d.create(options) } });
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
    return { b, d };
  }

  it('adds a passkey, signs in with it once per challenge and removes it', async () => {
    const { b, d } = await registered();
    expect(await (await b.go('/ucet')).text()).toContain('Notebook');
    const n = browser();
    const answer = await d.get(await start(n, '/prihlaseni/passkey'));
    const flow = n.jar.get('__Host-passkey')!;
    expect((await n.go('/prihlaseni/passkey', { json: answer })).status).toBe(200);
    expect((await n.go('/uzivatele')).status).toBe(200);
    expect(one("SELECT method FROM sessions ORDER BY rowid DESC").method).toBe('passkey');

    const replay = browser();
    replay.jar.set('__Host-passkey', flow);
    db.raw.exec('UPDATE passkeys SET counter = 0');
    expect((await replay.go('/prihlaseni/passkey', { json: answer })).status).toBe(403);

    await b.go('/ucet/passkey/smazat', { form: { id: one('SELECT id FROM passkeys').id } });
    const gone = browser();
    expect((await gone.go('/prihlaseni/passkey', { json: await d.get(await start(gone, '/prihlaseni/passkey')) })).status).toBe(403);
  });
  it('refuses another origin, a missing PIN check, a foreign key and a disabled user', async () => {
    const { d } = await registered();
    const other = await device();
    const attempt = async (make: (o: any) => Promise<unknown>) => {
      const b = browser();
      return (await b.go('/prihlaseni/passkey', { json: await make(await start(b, '/prihlaseni/passkey')) })).status;
    };
    expect(await attempt((o) => d.get(o, { origin: 'https://weby.zly.cz' }))).toBe(403);
    expect(await attempt((o) => d.get(o, { flags: 0x01 }))).toBe(403);
    expect(await attempt((o) => d.get({ ...o, challenge: 'AAAA' }))).toBe(403);
    expect(await attempt((o) => other.get(o))).toBe(403);
    expect(await attempt(async (o) => ({ ...(await other.get(o)), id: one('SELECT id FROM passkeys').id }))).toBe(403);
    expect(await attempt(async () => null)).toBe(403);
    db.raw.exec("UPDATE users SET email = 'uz-ne@example.com', active = 0");
    expect(await attempt((o) => d.get(o))).toBe(403);
    db.raw.exec('UPDATE users SET active = 1');
    expect(await attempt((o) => d.get(o))).toBe(200);
  });
  it('does not take a sign-in challenge for adding a key, or a key of someone else', async () => {
    const { b, d } = await registered();
    const fresh = await device();
    await start(b, '/prihlaseni/passkey');
    const options: any = { ...((await start(browser(), '/prihlaseni/passkey')) as object), rp: { id: 'weby.petrvich.work' } };
    expect((await b.go('/ucet/passkey', { json: { name: 'x', response: await fresh.create(options) } })).status).toBe(400);
    addUser('ctenar', 'reader');
    const c = browser();
    await c.viaGoogle('ctenar@example.com');
    expect((await c.go('/ucet/passkey', { json: { name: 'x', response: await d.create(await start(c, '/ucet/passkey')) } })).status).toBe(400);
    await c.go('/ucet/passkey/smazat', { form: { id: one('SELECT id FROM passkeys').id } });
    expect(all('SELECT * FROM passkeys')).toHaveLength(1);
  });
});
