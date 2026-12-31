-- Visits split by who probably made them. NULL = could not be told apart. split = 0 marks days loaded before the split
-- existed; the ones Cloudflare still has are loaded again.
ALTER TABLE traffic_daily ADD COLUMN visits_human INTEGER;
ALTER TABLE traffic_daily ADD COLUMN visits_human_cz INTEGER;
ALTER TABLE traffic_daily ADD COLUMN visits_masked INTEGER;
ALTER TABLE traffic_daily ADD COLUMN split INTEGER NOT NULL DEFAULT 0;

INSERT INTO sites (id, name, url, platform, cf_zone, hosts) VALUES
  ('vojtech-bruna', 'Vojtěch Brůna', 'https://vojtechbruna.cz', 'cloudflare', '643a7ab668916c5a5db9df9bd77ad7c6', '["vojtechbruna.cz", "www.vojtechbruna.cz"]');
INSERT INTO sources (id, site_id, kind, name, max_age_min, created_at) VALUES
  ('uptime:vojtech-bruna', 'vojtech-bruna', 'uptime', 'Dostupnost', 60, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('traffic:vojtech-bruna', 'vojtech-bruna', 'traffic', 'Návštěvnost z Cloudflare', 2880, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
