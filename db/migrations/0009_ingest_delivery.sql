-- Standalone trusted delivery gateway retry ledger. No public mail ingestion.
CREATE TABLE vv_ingest_deliveries (
 id TEXT PRIMARY KEY, recipient TEXT NOT NULL, raw_hash TEXT NOT NULL,
 received_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
