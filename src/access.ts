import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Env } from './env';

let cached: { team: string; keys: JWTVerifyGetKey } | null = null;

function keysOf(team: string): JWTVerifyGetKey {
  if (cached?.team !== team) cached = { team, keys: createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`)) };
  return cached.keys;
}

/** Verified e-mail from the Cloudflare Access token, or null. Who that person is in the hub is decided in auth.ts. */
export async function accessEmail(request: Request, env: Env, keys?: JWTVerifyGetKey): Promise<string | null> {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  try {
    const { payload } = await jwtVerify(token, keys ?? keysOf(env.ACCESS_TEAM_DOMAIN), { issuer: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, algorithms: ['RS256'] });
    return typeof payload.email === 'string' && payload.email ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}
