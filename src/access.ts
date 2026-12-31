import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Env } from './env';

let cached: { team: string; keys: JWTVerifyGetKey } | null = null;

function keysOf(team: string): JWTVerifyGetKey {
  if (cached?.team !== team) cached = { team, keys: createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`)) };
  return cached.keys;
}

/**
 * Signed-in e-mail from the Cloudflare Access token, or an error status. The token is verified here too,
 * so a mistake in the Access setup does not open the app.
 */
export async function authenticate(request: Request, env: Env, keys?: JWTVerifyGetKey): Promise<{ email: string } | { status: 403 | 503 }> {
  if (env.DEV_EMAIL && new URL(request.url).hostname === 'localhost') return { email: env.DEV_EMAIL };
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return { status: 503 };
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return { status: 403 };
  try {
    const { payload } = await jwtVerify(token, keys ?? keysOf(env.ACCESS_TEAM_DOMAIN), { issuer: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, algorithms: ['RS256'] });
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    const allowed = env.ALLOWED_EMAILS.split(',').map((e) => e.trim().toLowerCase());
    return email && allowed.includes(email) ? { email } : { status: 403 };
  } catch {
    return { status: 403 };
  }
}
