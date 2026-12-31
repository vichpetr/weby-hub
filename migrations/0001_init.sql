CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'cloudflare' CHECK (platform IN ('cloudflare', 'wordpress', 'other')),
  cf_zone TEXT,
  hosts TEXT NOT NULL DEFAULT '[]',
  notion_url TEXT,
  expect_text TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  last_check_at TEXT,
  last_ok INTEGER,
  last_status INTEGER,
  last_ms INTEGER,
  last_error TEXT
);

CREATE TABLE checks (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER,
  ms INTEGER,
  error TEXT,
  PRIMARY KEY (site_id, at)
) WITHOUT ROWID;
CREATE INDEX checks_at ON checks (at);

CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  site_id TEXT REFERENCES sites (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  open_mail_at TEXT,
  close_mail_at TEXT
);
CREATE UNIQUE INDEX incidents_open ON incidents (key) WHERE closed_at IS NULL;
CREATE INDEX incidents_opened ON incidents (opened_at);

-- Anything that is expected to deliver data regularly. Silence longer than max_age_min opens an incident.
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  site_id TEXT REFERENCES sites (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('uptime', 'traffic', 'wp', 'report')),
  name TEXT NOT NULL,
  max_age_min INTEGER NOT NULL,
  token_hash TEXT UNIQUE,
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  status TEXT,
  message TEXT,
  last_error TEXT
);

CREATE TABLE traffic_daily (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL,
  visits INTEGER NOT NULL,
  PRIMARY KEY (site_id, day)
) WITHOUT ROWID;

CREATE TABLE bots_daily (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  bot TEXT NOT NULL,
  purpose TEXT NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (site_id, day, bot)
) WITHOUT ROWID;

CREATE TABLE referrals_daily (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  channel TEXT NOT NULL,
  visits INTEGER NOT NULL,
  PRIMARY KEY (site_id, day, host)
) WITHOUT ROWID;

-- Connection to the WP Audit Reader plugin and the state of the audit in progress.
CREATE TABLE wp_connections (
  site_id TEXT PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  base_url TEXT NOT NULL,
  login TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  next_run_at TEXT NOT NULL,
  run_id TEXT,
  tool_index INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  page INTEGER NOT NULL DEFAULT 0,
  tool_complete INTEGER NOT NULL DEFAULT 1,
  fails INTEGER NOT NULL DEFAULT 0,
  skipped TEXT NOT NULL DEFAULT '[]',
  last_run_at TEXT,
  last_error TEXT,
  last_skipped TEXT NOT NULL DEFAULT '[]',
  wp_version TEXT,
  php_version TEXT,
  plugin_version TEXT,
  core_update TEXT
);

CREATE TABLE wp_items (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  active INTEGER NOT NULL,
  update_to TEXT,
  auto_update INTEGER NOT NULL,
  vuln TEXT NOT NULL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (site_id, type, slug)
) WITHOUT ROWID;

CREATE TABLE findings (
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  locator TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  run_id TEXT NOT NULL,
  resolved_at TEXT,
  ignored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, key, locator)
) WITHOUT ROWID;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
