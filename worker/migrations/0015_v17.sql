-- Schema 17 (femtocms 0.33.0): invitation tickets. ticket_hash is the SHA-256 of the one-time ticket (kept after use, so
-- a second use is recognised); ticket_until is when the unused ticket ends, NULL once used (and for every other key).
ALTER TABLE keys ADD COLUMN ticket_hash TEXT;
ALTER TABLE keys ADD COLUMN ticket_until TEXT;
CREATE UNIQUE INDEX keys_ticket ON keys(ticket_hash) WHERE ticket_hash IS NOT NULL;
UPDATE settings SET value = '17' WHERE key = 'schema_version';
