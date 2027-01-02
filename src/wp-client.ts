import { APP_NAME } from './brand';
import { randomId, sha256Url } from './util';

const REQUEST_TIMEOUT_MS = 60_000;

interface Finding {
  finding_key: string;
  severity_hint: string;
  title: string;
  evidence: string;
  path?: string;
  id?: string;
}

export interface Envelope {
  site: { plugin_version: string; wp_version: string };
  data: any;
  findings: Finding[];
  truncated: boolean;
  next_cursor: string | null;
}

export class WpError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

const HINTS: Record<string, string> = {
  rest_no_route: 'Plugin není nainstalovaný, nebo nemá zapnutou volbu „Also offer the tools as read-only REST routes“.',
  audit_reader_disabled: 'Přístup je v pluginu vypnutý (Nástroje → PeekAudit, dřív Audit Reader → Enable access).',
  audit_reader_forbidden: 'Uživatel nemá roli audit_reader.',
  audit_reader_unauthenticated: 'WordPress nepřijal jméno a heslo aplikace.',
  incorrect_password: 'WordPress nepřijal heslo aplikace.',
  invalid_username: 'Uživatel ve WordPressu neexistuje.',
  rest_disabled: 'Web blokuje REST API pro nepřihlášené a heslo aplikace nepřijal.',
  audit_reader_rate_limited: 'Plugin omezil počet dotazů.',
};

/** An https origin with an optional path of a WordPress in a subfolder, without a trailing slash. */
export function normalizeBase(input: string): string {
  const u = new URL(input);
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('Adresa WordPressu musí začínat https://');
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

export type Params = Record<string, string | number>;

export async function callTool(base: string, login: string, password: string, tool: string, params: Params): Promise<Envelope> {
  const url = new URL(`${base}/wp-json/audit-reader/v1/${tool}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const auth = btoa(String.fromCharCode(...new TextEncoder().encode(`${login}:${password}`)));
  // Redirects are refused, so the password never goes to an address nobody entered.
  const res = await fetch(url, { redirect: 'manual', headers: { authorization: `Basic ${auth}`, accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await readJson(res);
  if (!res.ok) {
    const code = String(body?.code ?? `http_${res.status}`);
    throw new WpError(HINTS[code] ?? `HTTP ${res.status} (${code})`, code, res.status);
  }
  return checkEnvelope(body);
}

async function readJson(res: Response): Promise<any> {
  if (res.status >= 300 && res.status < 400) throw new WpError(`Web přesměrovává na ${res.headers.get('location') ?? 'jinou adresu'}. Zadej v připojení cílovou adresu.`, 'redirect');
  return res.json().catch(() => null);
}

function checkEnvelope(body: any): Envelope {
  if (!body || !Array.isArray(body.findings) || typeof body.truncated !== 'boolean' || !body.site) throw new WpError('Odpověď nemá formát pluginu PeekAudit.', 'bad_envelope');
  return body as Envelope;
}

const MCP_VERSION = '2026-07-28';

/** OAuth tokens work on the plugin's MCP endpoint only. This protocol revision needs no session. */
export async function callMcp(base: string, token: string, tool: string, params: Params): Promise<Envelope> {
  const name = `wp-audit-reader-${tool}`;
  const res = await fetch(`${base}/wp-json/audit-reader/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': MCP_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: params, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} } },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await readJson(res);
  if (body?.error?.code === -32602 && body.error.message === 'Unknown tool.') throw new WpError('Tenhle nástroj plugin nemá.', 'rest_no_route');
  if (!res.ok || body?.error) {
    const code = String(body?.code ?? body?.error?.code ?? `http_${res.status}`);
    const hint = res.status === 401 ? 'WordPress nepřijal souhlas. Připoj web znovu.' : code === 'rest_no_route' ? 'Plugin není nainstalovaný nebo aktivní.' : HINTS[code];
    throw new WpError(hint ?? `HTTP ${res.status} (${body?.error?.message ?? code})`, code, res.status);
  }
  if (body?.result?.isError) throw new WpError(String(body.result.content?.[0]?.text ?? 'Nástroj skončil chybou.').slice(0, 200), 'tool_failed');
  return checkEnvelope(body?.result?.structuredContent);
}

export interface WpTokens {
  client_id: string;
  token_url: string;
  revoke_url: string;
  access: string;
  access_until: number;
  refresh: string;
}

/** Kept in an encrypted cookie between leaving for WordPress and coming back. */
export interface WpFlow {
  site: string;
  user: string;
  state: string;
  verifier: string;
  base: string;
  issuer: string;
  client_id: string;
  token_url: string;
  revoke_url: string;
  redirect_uri: string;
}

const OAUTH_TIMEOUT_MS = 15_000;

/** Finds the plugin's OAuth server, registers the hub there and returns where an administrator approves it. */
export async function startWpOauth(baseUrl: string, redirectUri: string, site: string, user: string): Promise<{ url: string; flow: WpFlow }> {
  const base = normalizeBase(baseUrl);
  const res = await fetch(`${base}/.well-known/oauth-authorization-server`, { redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
  const meta = await readJson(res);
  if (!res.ok || !meta) throw new Error('Plugin nenabízí OAuth. Zapni v něm přístup i přihlášení přes OAuth.');
  if (typeof meta.issuer !== 'string' || meta.issuer.replace(/\/+$/, '') !== base) throw new Error(`Web se hlásí jako ${String(meta.issuer).slice(0, 100)}. Zadej v připojení tuhle adresu.`);
  const endpoint = (key: string): string => {
    const u = URL.parse(String(meta[key]));
    // The document must not send the administrator or the tokens to another site.
    if (!u || u.protocol !== 'https:' || u.origin !== new URL(base).origin) throw new Error('Odpověď pluginu pro OAuth není platná.');
    return u.toString();
  };
  const [authorizeUrl, tokenUrl, registerUrl, revokeUrl] = ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint'].map(endpoint) as [string, string, string, string];

  const reg = await fetch(registerUrl, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: APP_NAME, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
  });
  const client = await readJson(reg);
  if (client?.error === 'invalid_redirect_uri') throw new Error(`Plugin hub nezná. V Nástroje → PeekAudit (dřív Audit Reader) přidej ${new URL(redirectUri).host} mezi další povolené aplikace pro OAuth. Když tam to pole není, aktualizuj plugin.`);
  if (client?.code === 'rest_disabled') throw new Error('Web blokuje REST API nepřihlášeným. Povol výjimku pro /wp-json/audit-reader/oauth/.');
  if (!reg.ok || typeof client?.client_id !== 'string') throw new Error(`Registrace v pluginu se nepovedla (HTTP ${reg.status}).`);

  const flow: WpFlow = { site, user, state: randomId(24), verifier: randomId(48), base, issuer: meta.issuer, client_id: client.client_id, token_url: tokenUrl, revoke_url: revokeUrl, redirect_uri: redirectUri };
  const url = new URL(authorizeUrl);
  for (const [k, v] of Object.entries({
    client_id: flow.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'audit:read',
    state: flow.state,
    code_challenge: await sha256Url(flow.verifier),
    code_challenge_method: 'S256',
    resource: `${base}/wp-json/audit-reader/mcp`,
  }))
    url.searchParams.set(k, v);
  return { url: url.toString(), flow };
}

export async function finishWpOauth(query: URLSearchParams, flow: WpFlow | null, site: string, user: string, now: number): Promise<WpTokens> {
  if (!flow || flow.site !== site || flow.user !== user || query.get('state') !== flow.state || query.get('iss') !== flow.issuer) throw new Error('Připojování vypršelo, zkus to znovu.');
  const code = query.get('code');
  if (!code) throw new Error(query.get('error') === 'access_denied' ? 'Ve WordPressu jsi přístup nepovolil.' : 'WordPress přístup nepotvrdil.');
  return requestTokens(flow, { grant_type: 'authorization_code', code, redirect_uri: flow.redirect_uri, code_verifier: flow.verifier }, now);
}

export const renewTokens = (t: WpTokens, now: number) => requestTokens(t, { grant_type: 'refresh_token', refresh_token: t.refresh }, now);

async function requestTokens(at: { client_id: string; token_url: string; revoke_url: string }, params: Record<string, string>, now: number): Promise<WpTokens> {
  const res = await fetch(at.token_url, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...params, client_id: at.client_id }), signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
  const body = await readJson(res);
  if (body?.error === 'invalid_grant' || body?.error === 'invalid_client') throw new WpError('Souhlas ve WordPressu už neplatí. Připoj web znovu.', 'reauth');
  if (!res.ok || typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new WpError(`WordPress nevydal přístup (HTTP ${res.status}).`, 'token_failed');
  return { client_id: at.client_id, token_url: at.token_url, revoke_url: at.revoke_url, access: body.access_token, access_until: now + Number(body.expires_in ?? 0) * 1000, refresh: body.refresh_token };
}

/** Best effort: the authorization ends by itself, and an administrator can revoke it in the plugin. */
export async function revokeTokens(t: WpTokens): Promise<void> {
  await fetch(t.revoke_url, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token: t.refresh, client_id: t.client_id }), signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) }).catch(() => undefined);
}
