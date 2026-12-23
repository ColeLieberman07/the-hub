-- One event envelope for audit, feed and weekly summary; options for the summary and connectors.
-- Additive only: two new tables, indexes, triggers. No existing row is changed.
-- The previous Worker keeps running on this schema: the triggers record its writes too.
-- A trigger runs inside the write it mirrors, so every NOT NULL value copied from another
-- table has a fallback: a bad source row must never block that write.
-- Undo with rollback/0010_events.sql (npm run db:rollback).

CREATE TABLE events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  schema_version  INTEGER NOT NULL DEFAULT 1,
  kind            TEXT NOT NULL,                 -- 'item', 'memory', 'team', 'agent', ... (open set)
  at              INTEGER NOT NULL,
  person          TEXT NOT NULL DEFAULT 'owner', -- who acted
  agent           TEXT NOT NULL DEFAULT 'unknown',
  subject         TEXT,                          -- item target, memory id, person handle, ...
  topic           TEXT,
  outcome         TEXT NOT NULL,                 -- 'done', 'refused', 'stored', ... (open set)
  payload         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  source          TEXT,                          -- set when a trigger mirrored a row: 'actions' or 'memories'
  source_id       TEXT
);
CREATE INDEX idx_events_at     ON events(at);
CREATE INDEX idx_events_person ON events(person, id);
CREATE INDEX idx_events_topic  ON events(topic, id);
CREATE UNIQUE INDEX ux_events_source ON events(source, source_id, outcome) WHERE source IS NOT NULL;

CREATE TABLE team_settings (
  key         TEXT PRIMARY KEY,                  -- 'summary', 'connector.<name>'
  value       TEXT NOT NULL CHECK (json_valid(value)),
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL
);

-- Backfill, oldest first so ids follow time.
INSERT INTO events (kind, at, person, agent, subject, topic, outcome, payload, source, source_id)
SELECT * FROM (
  SELECT 'item' AS kind, COALESCE(created_at, 0) AS at, COALESCE(user_id, 'owner'), COALESCE(NULLIF(agent, ''), 'unknown'),
         target, topic, COALESCE(NULLIF(status, ''), 'unknown'),
         json_object('note', note, 'url', url, 'step', step, 'receipt', receipt, 'block_reason', block_reason,
                     'blocked_by', blocked_by_agent, 'expires_at', claim_expires_at),
         'actions', CAST(id AS TEXT)
    FROM actions
  UNION ALL
  SELECT 'memory', COALESCE(created_at, 0), COALESCE(user_id, 'owner'), COALESCE(NULLIF(source_agent, ''), 'unknown'),
         id, topic, CASE WHEN replaces_id IS NULL THEN 'stored' ELSE 'replaced' END,
         json_object('fact', fact, 'kind', kind, 'replaces_id', replaces_id), 'memories', id
    FROM memories
  UNION ALL
  SELECT 'memory', COALESCE(forgotten_at, 0), COALESCE(user_id, 'owner'),
         COALESCE(NULLIF(substr(forgotten_by, 1, instr(forgotten_by || ':', ':') - 1), ''), 'unknown'),
         id, topic, 'forgotten', json_object('fact', fact, 'kind', kind), 'memories', id
    FROM memories WHERE forgotten_at IS NOT NULL
) ORDER BY at;

CREATE TRIGGER events_actions_ai AFTER INSERT ON actions BEGIN
  INSERT OR REPLACE INTO events (kind, at, person, agent, subject, topic, outcome, payload, source, source_id)
  VALUES ('item', COALESCE(new.created_at, 0), COALESCE(new.user_id, 'owner'), COALESCE(NULLIF(new.agent, ''), 'unknown'),
          new.target, new.topic, COALESCE(NULLIF(new.status, ''), 'unknown'),
          json_object('note', new.note, 'url', new.url, 'step', new.step, 'receipt', new.receipt,
                      'block_reason', new.block_reason, 'blocked_by', new.blocked_by_agent,
                      'expires_at', new.claim_expires_at),
          'actions', CAST(new.id AS TEXT));
END;
CREATE TRIGGER events_actions_ad AFTER DELETE ON actions BEGIN
  DELETE FROM events WHERE source = 'actions' AND source_id = CAST(old.id AS TEXT);
END;
CREATE TRIGGER events_memories_ai AFTER INSERT ON memories BEGIN
  INSERT OR REPLACE INTO events (kind, at, person, agent, subject, topic, outcome, payload, source, source_id)
  VALUES ('memory', COALESCE(new.created_at, 0), COALESCE(new.user_id, 'owner'), COALESCE(NULLIF(new.source_agent, ''), 'unknown'),
          new.id, new.topic, CASE WHEN new.replaces_id IS NULL THEN 'stored' ELSE 'replaced' END,
          json_object('fact', new.fact, 'kind', new.kind, 'replaces_id', new.replaces_id), 'memories', new.id);
END;
CREATE TRIGGER events_memories_au AFTER UPDATE OF forgotten_at ON memories
WHEN new.forgotten_at IS NOT NULL AND old.forgotten_at IS NULL BEGIN
  INSERT OR REPLACE INTO events (kind, at, person, agent, subject, topic, outcome, payload, source, source_id)
  VALUES ('memory', new.forgotten_at, COALESCE(new.user_id, 'owner'),
          COALESCE(NULLIF(substr(new.forgotten_by, 1, instr(new.forgotten_by || ':', ':') - 1), ''), 'unknown'),
          new.id, new.topic, 'forgotten', json_object('fact', new.fact, 'kind', new.kind), 'memories', new.id);
END;
-- Created last: the Worker treats this trigger as the sign that the whole migration is in place.
CREATE TRIGGER events_memories_ad AFTER DELETE ON memories BEGIN
  DELETE FROM events WHERE source = 'memories' AND source_id = old.id;
END;
