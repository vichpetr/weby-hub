# weby-hub

Cloudflare Worker (Hono, D1) that watches the websites Petr manages. Features, setup and limits are in `README.md`.

- UI text is Czech and uses tykání.
- The hub only reads from watched sites. Anything that changes a WordPress site belongs to a separate, approved phase, never to `wp-audit-reader`, which stays read-only.
- Everything except `/healthz` and `/api/report` is behind Cloudflare Access and `src/access.ts`, which fails closed.
- One cron run must stay under 50 subrequests and 50 D1 queries (free plan). Write rows in bulk with `json_each`, and move work to another minute in `src/index.ts` instead of adding a cron.
- A finding counts as resolved only after a complete answer of its tool. Keep that rule when touching `src/wp.ts`.
- Application Passwords are stored encrypted and never logged, shown or put in an error message.
- Schema changes go into a new file in `migrations/`. Never change an applied migration.
- Run `npm test` and `npm run typecheck` before pushing.

## Project profile

- Tasks: Notion, Aplikace → Weby hub
- Stack: TypeScript, Hono, Cloudflare Workers, D1
- Delivery: direct (merge to `main` deploys to production through Cloudflare Workers Builds)
- Checks: `npm test`, `npm run typecheck`, gitleaks in CI
