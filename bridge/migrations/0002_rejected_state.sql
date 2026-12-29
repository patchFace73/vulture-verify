-- Add rejected/dead terminal states, envelope_from for retry parity, and
-- optimized pending/cleanup indexes.
CREATE TABLE bridge_deliveries_v2 (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  raw_hash TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'staging' CHECK(state IN ('staging','ready','delivered','rejected','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER,
  error_code TEXT,
  needs_cleanup INTEGER NOT NULL DEFAULT 0,
  envelope_from TEXT NOT NULL DEFAULT ''
);
INSERT INTO bridge_deliveries_v2(id,recipient,raw_hash,received_at,state,attempts,next_attempt_at,lease_token,lease_until,delivered_at,error_code,needs_cleanup,envelope_from)
  SELECT id,recipient,raw_hash,received_at,state,attempts,next_attempt_at,lease_token,lease_until,delivered_at,error_code,needs_cleanup,'' FROM bridge_deliveries;
DROP TABLE bridge_deliveries;
ALTER TABLE bridge_deliveries_v2 RENAME TO bridge_deliveries;
CREATE INDEX bridge_pending ON bridge_deliveries(state,next_attempt_at,lease_until,received_at);
CREATE INDEX bridge_cleanup ON bridge_deliveries(needs_cleanup,delivered_at) WHERE needs_cleanup = 1;
