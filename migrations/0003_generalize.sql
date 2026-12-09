-- Generalization: the hub coordinates any kind of work, not one domain.
--  1. company_aliases → entity_aliases (organizations, people, products, places)
--  2. lifecycle stages on items: found, shortlisted, in_progress, dismissed
--     (alongside claimed/done/failed/released/refused/reopened)
--  3. an optional topic per item, so briefings can group by topic and verb
-- Existing rows are kept; SQLite CHECK constraints need a table rebuild.

-- 1 ── entity aliases ───────────────────────────────────────────────────────
ALTER TABLE company_aliases RENAME TO entity_aliases;
ALTER TABLE entity_aliases ADD COLUMN kind TEXT NOT NULL DEFAULT 'organization'
  CHECK (kind IN ('organization', 'person', 'product', 'place', 'other'));

-- 2+3 ── actions (append-only event log) ────────────────────────────────────
CREATE TABLE actions_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  target            TEXT NOT NULL,
  agent             TEXT NOT NULL,
  source_key        TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN (
                      'claimed','found','shortlisted','in_progress','done','failed','dismissed',
                      'released','refused','reopened')),
  note              TEXT,
  created_at        INTEGER NOT NULL,
  claim_expires_at  INTEGER,
  url               TEXT,
  url_key           TEXT,
  topic             TEXT
);
INSERT INTO actions_new (id, target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key)
  SELECT id, target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key FROM actions;
DROP TABLE actions;
ALTER TABLE actions_new RENAME TO actions;
CREATE INDEX idx_actions_target  ON actions(target, id);
CREATE INDEX idx_actions_created ON actions(created_at);
CREATE INDEX idx_actions_status  ON actions(status, created_at);
CREATE INDEX idx_actions_url_key ON actions(url_key) WHERE url_key IS NOT NULL;
CREATE INDEX idx_actions_topic   ON actions(topic, created_at) WHERE topic IS NOT NULL;

-- 2+3 ── claims (current state per item) ────────────────────────────────────
-- 'claimed' and 'in_progress' are holds: they block other agents until expires_at.
CREATE TABLE claims_new (
  target        TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN (
                  'claimed','found','shortlisted','in_progress','done','failed','dismissed',
                  'released','reopened')),
  holder_agent  TEXT,
  holder_key    TEXT,
  token         TEXT NOT NULL,
  claimed_at    INTEGER,
  expires_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  topic         TEXT
);
INSERT INTO claims_new (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at)
  SELECT target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at FROM claims;
DROP TABLE claims;
ALTER TABLE claims_new RENAME TO claims;
CREATE INDEX idx_claims_state   ON claims(state, expires_at);
CREATE INDEX idx_claims_updated ON claims(updated_at);

-- Every item recorded so far came from the first use case (internship research).
UPDATE actions SET topic = 'job-search' WHERE topic IS NULL;
UPDATE claims  SET topic = 'job-search' WHERE topic IS NULL;
