-- State for CRM connectors: per-contact approval and record choice, the write queue,
-- and the circuit breaker. Additive only: three new tables and their indexes.
-- The previous Worker keeps running on this schema; it never touches these tables.
-- Undo with rollback/0011_connectors.sql (npm run db:rollback).

CREATE TABLE connector_contacts (
  connector    TEXT NOT NULL,
  contact      TEXT NOT NULL,            -- email, lowercase
  record_id    TEXT,                     -- the record the owner picked, when several match
  approved_at  INTEGER,                  -- NULL: writes for this contact wait for the owner
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (connector, contact)
);

CREATE TABLE connector_writes (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  connector        TEXT NOT NULL,
  ref              TEXT NOT NULL UNIQUE, -- stored in the CRM too, to find a write that already happened
  target           TEXT NOT NULL,
  contact          TEXT NOT NULL,
  person           TEXT NOT NULL,        -- who did it
  agent            TEXT NOT NULL,
  topic            TEXT,
  receipt          TEXT NOT NULL,
  done_at          INTEGER NOT NULL,
  status           TEXT NOT NULL,        -- approval, queued, sending, choose, no_match, written, failed, rejected, cancelled
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL DEFAULT 0,
  lease            TEXT,                 -- who is sending it, until lease_until
  lease_until      INTEGER NOT NULL DEFAULT 0,
  record_id        TEXT,
  external_id      TEXT,                 -- what the CRM created
  error_code       TEXT,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX idx_connector_writes_contact ON connector_writes(connector, contact);

CREATE TABLE connector_state (
  connector   TEXT PRIMARY KEY,
  failures    INTEGER NOT NULL DEFAULT 0, -- in a row
  open_until  INTEGER NOT NULL DEFAULT 0, -- no calls until then
  api_used    INTEGER,
  api_max     INTEGER,
  api_at      INTEGER NOT NULL DEFAULT 0
);

-- Created last: the Worker treats this index as the sign that the whole migration is in place.
CREATE INDEX idx_connector_writes_due ON connector_writes(connector, status, next_attempt_at);
