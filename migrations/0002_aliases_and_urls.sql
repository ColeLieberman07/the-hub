-- Company aliases + posting URLs, so the same organization or posting is
-- recognized however an agent spells it.

-- alias → canonical organization slug (the middle part of verb:organization:item).
CREATE TABLE company_aliases (
  alias      TEXT PRIMARY KEY,
  canonical  TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CHECK (alias <> canonical)
);

INSERT INTO company_aliases (alias, canonical) VALUES
  ('coke', 'coca-cola'),
  ('coke-canada', 'coca-cola'),
  ('coca-cola-canada', 'coca-cola'),
  ('coca-cola-company', 'coca-cola'),
  ('the-coca-cola-company', 'coca-cola'),
  ('coca-cola-canada-bottling', 'coca-cola'),
  ('bank-of-montreal', 'bmo'),
  ('bmo-financial-group', 'bmo'),
  ('bmo-financial', 'bmo'),
  ('royal-bank', 'rbc'),
  ('royal-bank-of-canada', 'rbc'),
  ('toronto-dominion', 'td'),
  ('td-bank', 'td'),
  ('td-bank-group', 'td'),
  ('bank-of-nova-scotia', 'scotiabank'),
  ('scotia', 'scotiabank'),
  ('canadian-imperial-bank-of-commerce', 'cibc'),
  ('capital-one-canada', 'capital-one'),
  ('capitalone', 'capital-one'),
  ('manulife-financial', 'manulife'),
  ('canadian-apartment-properties-reit', 'capreit'),
  ('meta-platforms', 'meta'),
  ('facebook', 'meta'),
  ('alphabet', 'google'),
  ('microsoft-corporation', 'microsoft');

-- The posting URL as given, and a normalized key (host + path + non-tracking
-- query) used to recognize the same posting under different target names.
ALTER TABLE actions ADD COLUMN url TEXT;
ALTER TABLE actions ADD COLUMN url_key TEXT;
CREATE INDEX idx_actions_url_key ON actions(url_key) WHERE url_key IS NOT NULL;
