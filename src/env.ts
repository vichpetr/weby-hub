export interface Env {
  DB: D1Database;
  /** Cloudflare Email Sending. Without it nothing is mailed and incidents wait unsent. */
  EMAIL?: SendEmail;
  PUBLIC_URL: string;
  TIMEZONE: string;
  NOTIFY_FROM: string;
  NOTIFY_TO: string;
  /** Comma separated. Checked on top of the Access policy. */
  ALLOWED_EMAILS: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /** Cloudflare API token with Zone Analytics: Read only, for every account with a watched zone. */
  CF_ANALYTICS_TOKEN?: string;
  /** Encrypts Application Passwords stored in D1. */
  TOKEN_ENC_KEY: string;
  /** Local development only: signs in without Access, and only on localhost. */
  DEV_EMAIL?: string;
}
