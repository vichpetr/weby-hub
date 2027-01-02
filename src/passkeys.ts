import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { findUser, type User } from './auth';
import { APP_NAME } from './brand';
import type { Env } from './env';
import { fromB64url, iso, sha256, toB64url } from './util';

const CHALLENGE_MS = 5 * 60_000;

/** Kept in an encrypted cookie between the two requests. userId is null for a sign-in. */
export interface PasskeyFlow {
  challenge: string;
  userId: string | null;
}

export interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

export async function listPasskeys(env: Env, userId: string): Promise<Passkey[]> {
  return (await env.DB.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(userId).all<Passkey>()).results;
}

export async function startRegistration(env: Env, origin: string, user: User) {
  const options = await generateRegistrationOptions({
    rpName: APP_NAME,
    rpID: new URL(origin).hostname,
    userName: user.email,
    userDisplayName: user.name || user.email,
    userID: new TextEncoder().encode(user.id),
    excludeCredentials: (await listPasskeys(env, user.id)).map(({ id }) => ({ id })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { options, flow: { challenge: options.challenge, userId: user.id } satisfies PasskeyFlow };
}

export async function finishRegistration(env: Env, origin: string, user: User, flow: PasskeyFlow | null, response: RegistrationResponseJSON, name: string, now: number): Promise<void> {
  if (!flow || flow.userId !== user.id) throw new Error('Přidání vypršelo, zkus to znovu.');
  const result = await verifyRegistrationResponse({ response, expectedChallenge: flow.challenge, expectedOrigin: origin, expectedRPID: new URL(origin).hostname, requireUserVerification: true }).catch(() => null);
  if (!result?.verified) throw new Error('Passkey se nepodařilo ověřit.');
  const { id, publicKey, counter, transports } = result.registrationInfo.credential;
  const added = await env.DB.prepare('INSERT OR IGNORE INTO passkeys (id, user_id, name, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, user.id, name || 'Passkey', toB64url(publicKey), counter, JSON.stringify(transports ?? []), iso(now))
    .run();
  if (!added.meta.changes) throw new Error('Tenhle passkey už tu je.');
}

export async function startSignIn(origin: string) {
  const options = await generateAuthenticationOptions({ rpID: new URL(origin).hostname, userVerification: 'required' });
  return { options, flow: { challenge: options.challenge, userId: null } satisfies PasskeyFlow };
}

export async function finishSignIn(env: Env, origin: string, flow: PasskeyFlow | null, response: AuthenticationResponseJSON, now: number): Promise<User> {
  if (!flow || flow.userId !== null) throw new Error('Přihlášení vypršelo, zkus to znovu.');
  const refused = new Error('Tenhle passkey tu neplatí.');
  const key = typeof response?.id === 'string' ? await env.DB.prepare('SELECT user_id, public_key, counter FROM passkeys WHERE id = ?').bind(response.id).first<{ user_id: string; public_key: string; counter: number }>() : null;
  if (!key) throw refused;
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: flow.challenge,
    expectedOrigin: origin,
    expectedRPID: new URL(origin).hostname,
    credential: { id: response.id, publicKey: fromB64url(key.public_key), counter: key.counter },
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified) throw refused;
  const user = await findUser(env, 'id', key.user_id);
  if (!user?.active) throw refused;
  const first = await env.DB.prepare('INSERT OR IGNORE INTO used_challenges (hash, expires_at) VALUES (?, ?)').bind(await sha256(flow.challenge), iso(now + 2 * CHALLENGE_MS)).run();
  if (!first.meta.changes) throw new Error('Přihlášení vypršelo, zkus to znovu.');
  await env.DB.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').bind(result.authenticationInfo.newCounter, iso(now), response.id).run();
  return user;
}

/** Runs the browser side. Clicks are caught on the document, because the live refresh replaces the page content. */
export const PASSKEY_JS = `(() => {
  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Nepovedlo se to, zkus to znovu.');
    return data;
  };
  const show = (text) => { const el = document.getElementById('passkey-msg'); el.textContent = text; el.hidden = !text; };
  const run = async (button, job) => {
    show('');
    if (!window.PublicKeyCredential || !PublicKeyCredential.parseRequestOptionsFromJSON) return show('Tenhle prohlížeč passkey neumí. Zkus ho aktualizovat.');
    button.disabled = true;
    try { await job(); }
    catch (e) { show(e.name === 'NotAllowedError' ? 'Ověření bylo zrušené nebo vypršelo.' : e.name === 'InvalidStateError' ? 'Na tomhle zařízení už passkey máš.' : e.message); }
    finally { button.disabled = false; }
  };
  document.addEventListener('click', (e) => {
    const login = e.target.closest('#passkey-login');
    if (login) run(login, async () => {
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(await post('/prihlaseni/passkey/start'));
      const cred = await navigator.credentials.get({ publicKey });
      await post('/prihlaseni/passkey', cred.toJSON());
      location.replace('/');
    });
  });
  document.addEventListener('submit', (e) => {
    if (e.target.id !== 'passkey-add') return;
    e.preventDefault();
    run(e.target.querySelector('button'), async () => {
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(await post('/ucet/passkey/start'));
      const cred = await navigator.credentials.create({ publicKey });
      await post('/ucet/passkey', { name: new FormData(e.target).get('name'), response: cred.toJSON() });
      if (document.dispatchEvent(new CustomEvent('hub:refresh', { cancelable: true, detail: e.target }))) location.reload();
    });
  });
})();
`;
