CREATE TABLE bridge_deliveries (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  raw_hash TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'staging' CHECK(state IN ('staging','ready','delivered')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER,
  error_code TEXT,
  needs_cleanup INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX bridge_pending ON bridge_deliveries(state,next_attempt_at,lease_until);
CREATE INDEX bridge_cleanup ON bridge_deliveries(needs_cleanup,delivered_at);
