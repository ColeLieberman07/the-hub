-- Team mode: people, invites, per-person agents, per-topic sharing. One team per hub.
-- Additive only: new tables, one new column on four tables, indexes, one trigger.
-- No existing row is updated. The previous Worker keeps running on this schema: its
-- writes get user_id = 'owner' from the column default.
-- Undo with rollback/0009_team.sql (npm run db:rollback).

CREATE TABLE users (
  id          TEXT PRIMARY KEY                   -- permanent handle, never reused: 'owner', 'sam'
              CHECK (length(id) BETWEEN 2 AND 15 AND id GLOB '[a-z]*' AND id NOT GLOB '*[^a-z0-9-]*'),
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  login_hash  TEXT UNIQUE,                       -- sha256 of the personal dashboard key; NULL for the owner (DASHBOARD_KEY)
  login_hint  TEXT,                              -- last 4 characters
  invite_id   TEXT UNIQUE,                       -- one invite creates at most one person
  created_at  INTEGER NOT NULL,
  removed_at  INTEGER
);
CREATE UNIQUE INDEX ux_users_owner ON users(role) WHERE role = 'owner';

CREATE TABLE invites (
  id            TEXT PRIMARY KEY,
  for_user      TEXT,                            -- set: a new login key for this person instead of a new person
  token_hash    TEXT NOT NULL UNIQUE,            -- sha256; the link itself is shown once
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  used_by       TEXT,
  accepted_hash TEXT,                            -- login_hash of the one request that won the invite
  revoked_at    INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((used_at IS NULL) = (used_by IS NULL) AND (used_at IS NULL) = (accepted_hash IS NULL))
);

-- Teammates' agents. Separate from `agents` on purpose: the previous Worker reads only
-- `agents`, so it rejects these keys instead of giving them access to everything.
CREATE TABLE member_agents (
  id             TEXT PRIMARY KEY,               -- '<user>/<name>', e.g. 'sam/claude': what events and holds record
  user_id        TEXT NOT NULL,
  name           TEXT NOT NULL,
  color          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  key_hash       TEXT UNIQUE,
  key_fp         TEXT,
  key_hint       TEXT,
  created_at     INTEGER NOT NULL,
  key_created_at INTEGER NOT NULL,
  revoked_at     INTEGER,
  CHECK (id = user_id || '/' || name),
  UNIQUE (user_id, name)
);

-- A row = this person shares their own work in this topic with the team. No row = private.
CREATE TABLE topic_shares (
  user_id     TEXT NOT NULL,
  topic       TEXT NOT NULL,
  shared_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, topic)
);

-- Who: DEFAULT 'owner' covers every existing row and everything the previous Worker writes.
ALTER TABLE actions  ADD COLUMN user_id TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE claims   ADD COLUMN user_id TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE memories ADD COLUMN user_id TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE ledger   ADD COLUMN user_id TEXT NOT NULL DEFAULT 'owner';
CREATE INDEX idx_actions_user  ON actions(user_id, id);
CREATE INDEX idx_memories_user ON memories(user_id, active, topic, created_at);

-- Each person's own view of an item. `claims` has one row per item for the whole team, so
-- without this one person's topic or 'dismissed' would overwrite another's.
CREATE TABLE person_items (
  user_id     TEXT NOT NULL,
  target      TEXT NOT NULL,
  topic       TEXT,
  state       TEXT NOT NULL,
  agent       TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, target)
);
CREATE INDEX idx_person_items_topic  ON person_items(topic, updated_at);
CREATE INDEX idx_person_items_target ON person_items(target);

INSERT INTO person_items (user_id, target, topic, state, agent, updated_at)
SELECT 'owner', target, topic, state, holder_agent, updated_at FROM claims;

INSERT INTO users (id, name, role, created_at) VALUES ('owner', 'Owner', 'owner', unixepoch() * 1000);

-- Keeps person_items current from the event log itself, whichever Worker version writes.
-- Same rules as the Worker: done stays done, 'found' doesn't undo shortlisted/dismissed, and a
-- newer topic is taken either way. 'released' and 'reopened' never create an item: the owner may
-- release or reopen something that isn't theirs.
-- Created last: the Worker treats this trigger as the sign that the whole migration is in place.
CREATE TRIGGER actions_person_ai AFTER INSERT ON actions
WHEN new.step IS NULL AND new.status <> 'refused'
 AND (new.status NOT IN ('released', 'reopened')
      OR EXISTS (SELECT 1 FROM person_items p WHERE p.user_id = new.user_id AND p.target = new.target))
BEGIN
  INSERT INTO person_items (user_id, target, topic, state, agent, updated_at)
  VALUES (new.user_id, new.target, new.topic, new.status, new.agent, new.created_at)
  ON CONFLICT(user_id, target) DO UPDATE SET
    topic = COALESCE(excluded.topic, person_items.topic),
    state = CASE WHEN (person_items.state = 'done' AND excluded.state IN ('found', 'shortlisted', 'dismissed'))
                   OR (person_items.state IN ('shortlisted', 'dismissed') AND excluded.state = 'found')
                 THEN person_items.state ELSE excluded.state END,
    agent = CASE WHEN (person_items.state = 'done' AND excluded.state IN ('found', 'shortlisted', 'dismissed'))
                   OR (person_items.state IN ('shortlisted', 'dismissed') AND excluded.state = 'found')
                 THEN person_items.agent ELSE excluded.agent END,
    updated_at = CASE WHEN (person_items.state = 'done' AND excluded.state IN ('found', 'shortlisted', 'dismissed'))
                        OR (person_items.state IN ('shortlisted', 'dismissed') AND excluded.state = 'found')
                      THEN person_items.updated_at ELSE excluded.updated_at END;
END;
