-- Visits per day from Google Analytics, JSON [{day, n}]. The only visits of sites outside Cloudflare.
ALTER TABLE google_stats ADD COLUMN visits TEXT;

UPDATE sites SET ga_property = '398753517' WHERE id = 'izodiamant' AND ga_property IS NULL;
UPDATE sites SET ga_property = '401489312' WHERE id = 'petrvich' AND ga_property IS NULL;
UPDATE sites SET ga_property = '572174362' WHERE id = 'vila-hedvika' AND ga_property IS NULL;
UPDATE sites SET ga_property = '572211003' WHERE id = 'plan-pan' AND ga_property IS NULL;
UPDATE sites SET ga_property = '572206098' WHERE url = 'https://vojtechbruna.cz' AND ga_property IS NULL;
UPDATE sites SET ga_property = '572210449' WHERE id = 'zs-svetlo' AND ga_property IS NULL;
UPDATE sites SET ga_property = '572217887' WHERE id = 'ms-svetylko' AND ga_property IS NULL;
