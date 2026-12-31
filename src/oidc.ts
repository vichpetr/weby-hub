import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { findUser, userByEmail, type User } from './auth';
import type { Env } from './env';
import { randomId, sha256Url } from './util';

/** Kept in an encrypted cookie between leaving for Google and coming back. */
export interface GoogleFlow {
  state: string;
  nonce: string;
  verifier: string;
}

let googleKeys: JWTVerifyGetKey | null = null;
const redirectUri = (env: Env) => `${env.PUBLIC_URL}/prihlaseni/google/zpet`;

export async function startGoogle(env: Env): Promise<{ url: string; flow: GoogleFlow }> {
  const flow = { state: randomId(24), nonce: randomId(24), verifier: randomId(48) };
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(env),
    response_type: 'code',
    scope: 'openid email',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: await sha256Url(flow.verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return { url: url.toString(), flow };
}

/** The user who came back from Google. Throws a message for the login page when they may not enter. */
export async function finishGoogle(env: Env, query: URLSearchParams, flow: GoogleFlow | null, keys?: JWTVerifyGetKey): Promise<User> {
  if (!flow || !query.get('state') || query.get('state') !== flow.state) throw new Error('Přihlášení vypršelo, zkus to znovu.');
  const code = query.get('code');
  if (!code) throw new Error('Google přihlášení nepotvrdil.');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri(env),
      code_verifier: flow.verifier,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
  if (!body.id_token) {
    console.error('google login failed', res.status, body.error);
    throw new Error('Google přihlášení nepotvrdil.');
  }
  googleKeys ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
  const { payload } = await jwtVerify(body.id_token, keys ?? googleKeys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: env.GOOGLE_CLIENT_ID!,
    algorithms: ['RS256'],
  }).catch(() => {
    throw new Error('Odpověď Googlu se nepodařilo ověřit.');
  });
  if (payload.nonce !== flow.nonce || !payload.sub || typeof payload.email !== 'string' || payload.email_verified !== true) throw new Error('Odpověď Googlu se nepodařilo ověřit.');

  // The address decides only the first time. From then on the account belongs to one Google account for good.
  let user = await findUser(env, 'google_sub', payload.sub);
  if (!user) {
    user = await userByEmail(env, payload.email);
    if (user?.active && !user.google_sub) {
      await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ? AND google_sub IS NULL').bind(payload.sub, user.id).run();
      user = await findUser(env, 'google_sub', payload.sub);
    } else user = null;
  }
  if (!user?.active) throw new Error('Tenhle Google účet sem nemá přístup. Požádej správce o pozvání.');
  return user;
}
