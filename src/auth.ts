import type { JWTVerifyGetKey } from 'jose';
import { accessEmail } from './access';
import type { Env } from './env';
import { iso, randomId, sha256 } from './util';

const SESSION_MS = 14 * 864e5;
export const SESSION_COOKIE = '__Host-session';

export type SiteRole = 'none' | 'reader' | 'editor';
export const SITE_ROLE_LABEL: Record<SiteRole, string> = { none: 'Bez přístupu', reader: 'Čtenář', editor: 'Editor' };
export type Method = 'google' | 'passkey' | 'access' | 'dev';

export interface User {
  id: string;
  email: string;
  name: string;
  /** May do everything, sites do not matter then. */
  admin: boolean;
  /** Role on every site that has none of its own below. */
  base: SiteRole;
  sites: Record<string, SiteRole>;
  active: boolean;
  /** Listed in ALLOWED_EMAILS: always an active admin, so nobody can lock the owner out. */
  owner: boolean;
  google_sub: string | null;
  last_login_at: string | null;
}
export type Who = User & { method: Method };

type Row = Omit<User, 'admin' | 'base' | 'sites' | 'active' | 'owner'> & { role: 'admin' | SiteRole; all_sites: number; active: number; sites: string };
const SELECT = `SELECT u.id, u.email, u.name, u.role, u.all_sites, u.active, u.google_sub, u.last_login_at,
  (SELECT json_group_object(site_id, role) FROM user_sites WHERE user_id = u.id) AS sites FROM users u`;

export const isOwner = (env: Env, email: string) =>
  env.ALLOWED_EMAILS.split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.toLowerCase());

function toUser(env: Env, { role, all_sites, active, sites, ...row }: Row): User {
  const owner = isOwner(env, row.email);
  const admin = owner || role === 'admin';
  return { ...row, admin, owner, active: owner || !!active, base: all_sites && role !== 'admin' ? role : 'none', sites: JSON.parse(sites) };
}

const siteRole = (who: User, siteId: string): SiteRole => (Object.hasOwn(who.sites, siteId) ? who.sites[siteId] : who.base);
export const canSee = (who: User, siteId: string) => who.admin || siteRole(who, siteId) !== 'none';
export const canEditSite = (who: User, siteId: string) => who.admin || siteRole(who, siteId) === 'editor';

export async function listUsers(env: Env): Promise<User[]> {
  const { results } = await env.DB.prepare(`${SELECT} ORDER BY u.active DESC, u.email`).all<Row>();
  return results.map((r) => toUser(env, r));
}

export async function findUser(env: Env, by: 'id' | 'email' | 'google_sub', value: string): Promise<User | null> {
  const row = await env.DB.prepare(`${SELECT} WHERE u.${by} = ?`).bind(value).first<Row>();
  return row && toUser(env, row);
}

/** The account of this address. Only an owner's account is created on the way, everyone else has to be invited. */
export async function userByEmail(env: Env, email: string): Promise<User | null> {
  const address = email.toLowerCase();
  const user = await findUser(env, 'email', address);
  if (user || !isOwner(env, address)) return user;
  await env.DB.prepare(`INSERT OR IGNORE INTO users (id, email, role, all_sites, created_at) VALUES (?, ?, 'admin', 1, ?)`).bind(randomId(16), address, iso(Date.now())).run();
  return findUser(env, 'email', address);
}

export const googleLogin = (env: Env) => !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET;

const cookie = (request: Request, name: string) =>
  request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/**
 * Who sent the request, or an error status. The hub's own session goes first, then the Cloudflare Access token.
 * Both are verified here and both have to lead to an active user.
 */
export async function authenticate(request: Request, env: Env, keys?: JWTVerifyGetKey): Promise<Who | { status: 401 | 403 | 503 }> {
  const dev = !!env.DEV_EMAIL && new URL(request.url).hostname === 'localhost';
  if (!dev && !googleLogin(env) && !(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD)) return { status: 503 };
  const token = cookie(request, SESSION_COOKIE);
  if (token) {
    const session = await env.DB.prepare('SELECT user_id, method FROM sessions WHERE token_hash = ? AND expires_at > ?')
      .bind(await sha256(token), iso(Date.now()))
      .first<{ user_id: string; method: Method }>();
    const user = session && (await findUser(env, 'id', session.user_id));
    if (user?.active) return { ...user, method: session!.method };
  }
  const email = dev ? env.DEV_EMAIL! : await accessEmail(request, env, keys);
  if (!email) return { status: 401 };
  const user = await userByEmail(env, email);
  return user?.active ? { ...user, method: dev ? 'dev' : 'access' } : { status: 403 };
}

export async function createSession(env: Env, userId: string, method: 'google' | 'passkey', now: number): Promise<{ token: string; maxAge: number }> {
  const token = randomId(32);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, method, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(await sha256(token), userId, method, iso(now), iso(now + SESSION_MS)),
    env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(iso(now), userId),
  ]);
  return { token, maxAge: SESSION_MS / 1000 };
}

export async function endSession(request: Request, env: Env): Promise<void> {
  const token = cookie(request, SESSION_COOKIE);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
}

export async function cleanAuth(env: Env, now: number): Promise<void> {
  await env.DB.batch([env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(iso(now)), env.DB.prepare('DELETE FROM used_challenges WHERE expires_at <= ?').bind(iso(now))]);
}
