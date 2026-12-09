-- Read-only email capture (Gmail, Outlook). Full email bodies are never stored:
-- only the extracted fact, the sender's domain, the date and a link back.

-- One-time OAuth state + PKCE verifier, valid for 10 minutes.
CREATE TABLE oauth_states (
  state      TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  verifier   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE email_connections (
  id               TEXT PRIMARY KEY,               -- '<provider>:<8 hex of sha256(account)>'
  provider         TEXT NOT NULL CHECK (provider IN ('gmail', 'outlook')),
  account          TEXT NOT NULL,                  -- the mailbox address, shown in the dashboard
  tokens           TEXT NOT NULL,                  -- AES-GCM encrypted JSON (access + refresh token)
  auto_sync        INTEGER NOT NULL DEFAULT 0,     -- 1 = hourly; default manual-only
  connected_at     INTEGER NOT NULL,
  last_sync_at     INTEGER,                        -- emails received before this have been read
  last_sync_result TEXT,                           -- short JSON summary of the last sync
  UNIQUE (provider, account)
);

-- Messages already read (hash of the provider's message id), so nothing is processed twice.
CREATE TABLE email_seen (
  connection_id TEXT NOT NULL,
  message_key   TEXT NOT NULL,
  seen_at       INTEGER NOT NULL,
  PRIMARY KEY (connection_id, message_key)
);

-- What was extracted, for the dashboard and for audit.
CREATE TABLE email_facts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  message_key   TEXT NOT NULL,
  category      TEXT NOT NULL,
  fact          TEXT NOT NULL,
  sender_domain TEXT,
  email_date    INTEGER,
  link          TEXT,
  target        TEXT,
  memory_id     TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_email_facts_created ON email_facts (created_at DESC);
