-- A failed write or re-delivery must not restart the mail's clock.
CREATE TABLE vv_receipts (
 mailbox_id TEXT NOT NULL REFERENCES vv_mailboxes(id), upstream_id TEXT NOT NULL,
 received_at INTEGER, ttl_seconds INTEGER NOT NULL, first_seen_at INTEGER NOT NULL,
 PRIMARY KEY(mailbox_id,upstream_id)
);
