-- GA4 property number, set by hand. The Search Console property is found by the site's domain.
ALTER TABLE sites ADD COLUMN ga_property TEXT;
UPDATE sites SET ga_property = '564331524' WHERE id = 'brutech';
UPDATE sites SET ga_property = '564394265' WHERE id = 'freedepot';

-- Last 28 days from Google, replaced as a whole. search and sources are JSON, see src/google.ts.
CREATE TABLE google_stats (
  site_id TEXT PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  search TEXT,
  search_error TEXT,
  sources TEXT,
  sources_error TEXT,
  loaded_at TEXT,
  next_at TEXT
);
