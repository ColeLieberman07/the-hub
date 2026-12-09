-- The Hub: initial schema.
-- All timestamps are unix epoch milliseconds (INTEGER).

-- ── Layer 1: shared memory ────────────────────────────────────────────────
CREATE TABLE memories (
  id            TEXT PRIMARY KEY,                -- 'm_' + 8 chars, short enough for an LLM to quote
  fact          TEXT NOT NULL,
  topic         TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('preference','decision','deadline','fact','contact')),
  source_agent  TEXT NOT NULL,                   -- derived from the API key, never self-reported
  source_key    TEXT NOT NULL,                   -- '<agent>:<sha256 prefix>' of the key used
  created_at    INTEGER NOT NULL,
  replaces_id   TEXT REFERENCES memories(id),
  replaced_by   TEXT REFERENCES memories(id),
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  forgotten_at  INTEGER,
  forgotten_by  TEXT
);
CREATE INDEX idx_memories_active_topic ON memories(active, topic, created_at);
CREATE INDEX idx_memories_active_kind  ON memories(active, kind, created_at);

-- Keyword search index (external content: no duplicated text).
CREATE VIRTUAL TABLE memories_fts USING fts5(
  fact, topic,
  content = 'memories', content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, fact, topic) VALUES (new.rowid, new.fact, new.topic);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact, topic) VALUES ('delete', old.rowid, old.fact, old.topic);
END;
CREATE TRIGGER memories_au AFTER UPDATE OF fact, topic ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact, topic) VALUES ('delete', old.rowid, old.fact, old.topic);
  INSERT INTO memories_fts(rowid, fact, topic) VALUES (new.rowid, new.fact, new.topic);
END;

-- ── Layer 2: action log ───────────────────────────────────────────────────
-- Append-only event history. Never updated; only hard-deleted by an admin.
CREATE TABLE actions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  target            TEXT NOT NULL,
  agent             TEXT NOT NULL,
  source_key        TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('claimed','done','failed','released','refused','reopened')),
  note              TEXT,
  created_at        INTEGER NOT NULL,
  claim_expires_at  INTEGER
);
CREATE INDEX idx_actions_target  ON actions(target, id);
CREATE INDEX idx_actions_created ON actions(created_at);
CREATE INDEX idx_actions_status  ON actions(status, created_at);

-- Current lock state per target: the row the atomic conditional write targets.
-- state 'claimed' with expires_at <= now is treated as free.
CREATE TABLE claims (
  target        TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN ('claimed','done','failed','released','reopened')),
  holder_agent  TEXT,
  holder_key    TEXT,
  token         TEXT NOT NULL,                   -- random per write; tells the writer whether it won
  claimed_at    INTEGER,
  expires_at    INTEGER,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_claims_state ON claims(state, expires_at);

-- ── Bookkeeping ───────────────────────────────────────────────────────────
CREATE TABLE agent_seen (
  agent         TEXT PRIMARY KEY,
  key_fp        TEXT NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  last_tool     TEXT
);

-- 'rev' is bumped by every write, so the dashboard can poll one row cheaply.
CREATE TABLE meta (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT INTO meta (k, v) VALUES ('rev', 0);
