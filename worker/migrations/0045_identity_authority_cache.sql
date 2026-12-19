CREATE TABLE IF NOT EXISTS access_authority (
  subject TEXT PRIMARY KEY,
  allowed INTEGER NOT NULL,
  service_identity TEXT,
  expires_at INTEGER,
  event_ts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS identity_event_jti (
  jti TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identity_event_jti_seen ON identity_event_jti(seen_at);
