-- Snapshot of the Notion registry Spravované weby, 30 December 2026.
INSERT INTO sites (id, name, url, platform, cf_zone, hosts, notion_url) VALUES
  ('petrvich', 'Petr Vích', 'https://petrvich.eu', 'cloudflare', '80dd5783181548e11244a5544c3b52fe', '["petrvich.eu", "www.petrvich.eu"]', 'https://app.notion.com/p/413f37478df88144aa07e8d718fc7738'),
  ('vila-hedvika', 'Vila Hedvika', 'https://www.vila-hedvika.net', 'cloudflare', '5759668c10648896d09a342c254707d4', '["www.vila-hedvika.net", "vila-hedvika.net"]', 'https://app.notion.com/p/411f37478df881d593eeecfb90736337'),
  ('plan-pan', 'Plan & Pan', 'https://plantopan.cz', 'cloudflare', '15cd5da1f88fd08d39b42098fcdb36b5', '["plantopan.cz", "www.plantopan.cz", "app.plantopan.cz"]', 'https://app.notion.com/p/406f37478df8817397afc1bc5bc2b907'),
  ('izodiamant', 'Izodiamant', 'https://izodiamant.cz', 'cloudflare', '950f76c4b1050261fd7853048cc805db', '["izodiamant.cz", "www.izodiamant.cz"]', 'https://app.notion.com/p/409f37478df88074bc19cd63338680d3'),
  ('freedepot', 'Freedepot', 'https://freedepot.cz', 'cloudflare', '3c860b3c9dfc8eb933ad7f44fe7b386d', '["freedepot.cz", "www.freedepot.cz"]', 'https://app.notion.com/p/409f37478df880ef8514f77853ddf4a3'),
  ('brutech', 'BRUTECH', 'https://bru-tech.cz', 'cloudflare', '69d6202f97fb9cf8cc0479ad1b5ad339', '["bru-tech.cz", "www.bru-tech.cz"]', 'https://app.notion.com/p/409f37478df88072a62fed1c3ca2f1ee'),
  ('zs-svetlo', 'ZŠ Světlo', 'https://www.zssvetlo.cz', 'wordpress', NULL, '[]', 'https://app.notion.com/p/41df37478df881e4a614fba1d787137a'),
  ('ms-svetylko', 'MŠ Světýlko', 'https://www.svetylko.com', 'wordpress', NULL, '[]', 'https://app.notion.com/p/41df37478df8816a85c0c2e9aae6b943'),
  ('rodinne-finance', 'Rodinné finance', 'https://rodinne-finance.petrvich.work', 'cloudflare', '50aefb631934a64391fde34eeb01c686', '["rodinne-finance.petrvich.work"]', 'https://app.notion.com/p/433f37478df881aa8915f549d172fc90'),
  ('auta', 'Správa auta', 'https://auta.petrvich.work', 'cloudflare', '50aefb631934a64391fde34eeb01c686', '["auta.petrvich.work"]', 'https://app.notion.com/p/424f37478df88147baa6d2f8dbc160ec');

INSERT INTO sources (id, site_id, kind, name, max_age_min, created_at)
SELECT 'uptime:' || id, id, 'uptime', 'Dostupnost', 60, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM sites;

INSERT INTO sources (id, site_id, kind, name, max_age_min, created_at)
SELECT 'traffic:' || id, id, 'traffic', 'Návštěvnost z Cloudflare', 2880, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM sites WHERE cf_zone IS NOT NULL;
