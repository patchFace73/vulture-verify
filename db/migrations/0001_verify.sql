-- Incremental V Verify tables coexist with the pinned upstream schema.
PRAGMA foreign_keys = ON;
CREATE TABLE vv_owner (
 id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT NOT NULL,
 login_totp TEXT, last_totp_step INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE vv_sessions (
 hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL,
 reauth_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE vv_recovery_codes (hash TEXT PRIMARY KEY, used_at INTEGER);
CREATE TABLE vv_api_keys (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
 scopes TEXT NOT NULL, mailbox_ids TEXT, otp_group_ids TEXT,
 expires_at INTEGER, revoked_at INTEGER, rate_limit INTEGER NOT NULL DEFAULT 60,
 created_at INTEGER NOT NULL
);
CREATE TABLE vv_rate_limits (key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL);
CREATE TABLE vv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO vv_settings VALUES ('mail_ttl_seconds','300'),('extraction_retention_seconds','86400'),('mail_retention_days','null'),('delete_extracted_mail','false');
CREATE TABLE vv_credentials (
 id TEXT PRIMARY KEY, encrypted TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
 lease_owner TEXT, lease_until INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE vv_mailboxes (
 id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('domain','outlook_graph','imap','url')),
 address TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unverified',
 enabled INTEGER NOT NULL DEFAULT 1, deleted_at INTEGER, expires_at INTEGER,
 ttl_seconds INTEGER CHECK(ttl_seconds BETWEEN 180 AND 300), retention_days INTEGER,
 credential_id TEXT REFERENCES vv_credentials(id), config TEXT NOT NULL DEFAULT '{}',
 retry_after INTEGER, created_at INTEGER NOT NULL, UNIQUE(source,address)
);
CREATE TABLE vv_messages (
 id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES vv_mailboxes(id),
 upstream_id TEXT NOT NULL, source TEXT NOT NULL,
 sender TEXT NOT NULL, sender_address TEXT NOT NULL, subject TEXT NOT NULL, summary TEXT NOT NULL,
 received_at INTEGER, ttl_seconds INTEGER NOT NULL CHECK(ttl_seconds BETWEEN 180 AND 300),
 expires_at INTEGER, text_body TEXT, html_body TEXT, body_key TEXT, raw_key TEXT,
 parse_status TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, deleted_at INTEGER,
 CHECK((received_at IS NULL AND expires_at IS NULL) OR expires_at=received_at+ttl_seconds*1000),
 UNIQUE(mailbox_id,upstream_id)
);
CREATE INDEX vv_messages_code ON vv_messages(mailbox_id,received_at DESC,id DESC) WHERE deleted_at IS NULL;
CREATE INDEX vv_messages_cleanup ON vv_messages(created_at) WHERE deleted_at IS NULL;
CREATE TABLE vv_extractions (
 message_id TEXT PRIMARY KEY REFERENCES vv_messages(id), status TEXT NOT NULL,
 code TEXT, link TEXT, type TEXT, confidence REAL, rule TEXT, candidates TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE TABLE vv_objects (
 key TEXT PRIMARY KEY, message_id TEXT, kind TEXT NOT NULL,
 filename TEXT, mime_type TEXT, size INTEGER NOT NULL, content_id TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX vv_objects_message ON vv_objects(message_id);
CREATE TABLE vv_cleanup_jobs (
 key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt INTEGER NOT NULL, last_error TEXT
);
CREATE TABLE vv_rules (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, sender TEXT, subject TEXT,
 pattern TEXT NOT NULL, kind TEXT NOT NULL, priority INTEGER NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE vv_otp_entries (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, issuer TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK(kind IN ('totp','hotp')), secret TEXT NOT NULL,
 algorithm TEXT NOT NULL, digits INTEGER NOT NULL, period INTEGER NOT NULL,
 counter INTEGER NOT NULL DEFAULT 0, group_id TEXT NOT NULL DEFAULT '',
 mailbox_id TEXT REFERENCES vv_mailboxes(id), icon TEXT NOT NULL DEFAULT '',
 notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE vv_otp_issuances (
 entry_id TEXT NOT NULL REFERENCES vv_otp_entries(id), idempotency_key TEXT NOT NULL,
 counter INTEGER NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(entry_id,idempotency_key), UNIQUE(entry_id,counter)
);
CREATE TABLE vv_audit_events (
 id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL,
 resource TEXT, result TEXT NOT NULL, created_at INTEGER NOT NULL
);
