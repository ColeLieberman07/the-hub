-- Action ledger: one row per intent, so an irreversible action (send, book, buy,
-- apply) can't be done twice when an agent retries or two agents collide.
-- Additive only: the previous Worker keeps running on this schema.
-- Undo with rollback/0008_ledger.sql (npm run db:rollback).

CREATE TABLE ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_key    TEXT NOT NULL UNIQUE,            -- the normalized target, or 'target#step'
  target        TEXT NOT NULL,
  step          TEXT,                            -- deliberate repeat of the same item, e.g. 'reminder-2'
  contact       TEXT,                            -- lowercase email address of the person contacted
  contact_key   TEXT,                            -- 'contact#step', email:* items only
  url_key       TEXT,
  state         TEXT NOT NULL CHECK (state IN ('in_progress','done','failed','released','reopened','expired')),
  holder_agent  TEXT,
  holder_key    TEXT,
  token         TEXT NOT NULL,                   -- random per write; tells the writer whether it won
  attempt       INTEGER NOT NULL DEFAULT 1,
  unverified    INTEGER NOT NULL DEFAULT 0,      -- 1 = an earlier attempt ended without a logged outcome
  receipt       TEXT,
  started_at    INTEGER,
  expires_at    INTEGER,
  finished_at   INTEGER,
  updated_at    INTEGER NOT NULL
);
-- One active email per contact and step, whatever the items are called.
CREATE UNIQUE INDEX ux_ledger_contact ON ledger(contact_key)
  WHERE contact_key IS NOT NULL AND state IN ('in_progress','done');
CREATE INDEX idx_ledger_contact ON ledger(contact) WHERE contact IS NOT NULL;
CREATE INDEX idx_ledger_target  ON ledger(target);
CREATE INDEX idx_ledger_url     ON ledger(url_key) WHERE url_key IS NOT NULL;
CREATE INDEX idx_ledger_state   ON ledger(state, expires_at);

ALTER TABLE actions ADD COLUMN step TEXT;
ALTER TABLE actions ADD COLUMN receipt TEXT;
-- Why a 'refused' event was blocked. 'held' and 'done' are blocked duplicates (NULL on
-- older rows means the same); 'final', 'replay' and 'other_contact' are not counted.
ALTER TABLE actions ADD COLUMN block_reason TEXT;
ALTER TABLE actions ADD COLUMN blocked_by_agent TEXT;

-- Everything already done or on hold gets its ledger row.
INSERT INTO ledger (intent_key, target, url_key, state, holder_agent, holder_key, token, started_at, expires_at, finished_at, updated_at)
SELECT c.target, c.target,
       (SELECT a.url_key FROM actions a WHERE a.target = c.target AND a.url_key IS NOT NULL ORDER BY a.id DESC LIMIT 1),
       CASE WHEN c.state = 'done' THEN 'done' ELSE 'in_progress' END,
       c.holder_agent, c.holder_key, c.token, c.claimed_at,
       CASE WHEN c.state = 'done' THEN NULL ELSE c.expires_at END,
       CASE WHEN c.state = 'done' THEN c.updated_at END,
       c.updated_at
  FROM claims c
 WHERE c.state IN ('done', 'claimed', 'in_progress');
