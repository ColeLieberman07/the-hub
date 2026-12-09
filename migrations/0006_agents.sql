-- Agent keys move from Worker secrets into the database so agents can be
-- created, rotated and revoked from the dashboard without a redeploy.
-- Only a SHA-256 hash of each key is stored, plus its first 8 hex (the
-- fingerprint already recorded as source_key) and its last 4 characters.
-- Existing HUB_KEY_<AGENT> secrets are imported on first use or when the
-- agent list is opened, so current connector URLs keep working.
CREATE TABLE agents (
  name           TEXT PRIMARY KEY,
  color          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  key_hash       TEXT UNIQUE,
  key_fp         TEXT,
  key_hint       TEXT,
  created_at     INTEGER NOT NULL,
  key_created_at INTEGER NOT NULL,
  revoked_at     INTEGER,
  source         TEXT NOT NULL DEFAULT 'dashboard' CHECK (source IN ('dashboard', 'imported'))
);
