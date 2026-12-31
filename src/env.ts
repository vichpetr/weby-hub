export interface Env {
  DB: D1Database;
  /** Cloudflare Email Sending. Without it nothing is mailed and incidents wait unsent. */
  EMAIL?: SendEmail;
  PUBLIC_URL: string;
  TIMEZONE: string;
  NOTIFY_FROM: string;
  NOTIFY_TO: string;
  /** Comma separated. These people are always admins of the hub, everyone else is invited in the app. */
  ALLOWED_EMAILS: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /** Cloudflare API token with Zone Analytics: Read only, for every account with a watched zone. */
  CF_ANALYTICS_TOKEN?: string;
  /** Key of a Google service account that may read Search Console and Analytics. Without it that part stays empty. */
  GOOGLE_SA_KEY?: string;
  /** OAuth client of the hub's own Google sign-in. Without both only Access and passkeys let people in. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Encrypts Application Passwords stored in D1 and the short-lived sign-in cookies. */
  TOKEN_ENC_KEY: string;
  /** Local development only: signs in without Access, and only on localhost. */
  DEV_EMAIL?: string;
}
