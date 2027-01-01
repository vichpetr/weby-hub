const enc = new TextEncoder();
const dec = new TextDecoder();

export const iso = (ms: number) => new Date(ms).toISOString();
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

export function toB64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export function randomId(bytes = 12): string {
  return toB64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(value: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const sha256Url = async (value: string) => toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value))));

async function aesKey(secret: string | undefined): Promise<CryptoKey> {
  if (!secret || secret.length < 32) throw new Error('TOKEN_ENC_KEY chybí nebo je kratší než 32 znaků');
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(secret)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encrypt(secret: string | undefined, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(plain));
  return `v1.${toB64url(iv)}.${toB64url(new Uint8Array(ct))}`;
}

export async function decrypt(secret: string | undefined, value: string): Promise<string> {
  const [version, iv, ct] = value.split('.');
  if (version !== 'v1' || !iv || !ct) throw new Error('Neznámý formát uloženého hesla');
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, await aesKey(secret), fromB64url(ct)));
}

/** Date and hour in the given zone, for the daily summary. */
export function localParts(ms: number, timeZone: string): { day: string; hour: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

export function formatLocal(value: string | null, timeZone: string): string {
  if (!value) return '–';
  return new Intl.DateTimeFormat('cs-CZ', { timeZone, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

/** With the year, for records that stay for a long time. */
export function formatDateTime(value: string, timeZone: string): string {
  return new Intl.DateTimeFormat('cs-CZ', { timeZone, year: 'numeric', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

/** UTC time at which a local day starts, for zones with whole-hour offsets. */
export function startOfDay(day: string, timeZone: string): string {
  const utc = Date.parse(day);
  const local = localParts(utc, timeZone);
  return iso(2 * utc - Date.parse(local.day) - local.hour * 3600_000);
}

export function duration(fromIso: string, toMs: number): string {
  const min = Math.max(0, Math.round((toMs - Date.parse(fromIso)) / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ${min % 60} min`;
  return `${Math.floor(min / 1440)} dní`;
}
