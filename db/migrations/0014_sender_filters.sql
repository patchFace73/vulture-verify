-- Sender allow/block list for domain mail, checked before a catch-all address is
-- created. Block wins over allow. Allow lists are per mailbox only: a global
-- allow list would silently stop every catch-all address from receiving.
CREATE TABLE vv_sender_filters (
 id TEXT PRIMARY KEY,
 action TEXT NOT NULL CHECK(action IN ('block','allow')),
 sender TEXT NOT NULL,
 sender_match TEXT NOT NULL DEFAULT 'exact' CHECK(sender_match IN ('exact','regex')),
 mailbox_id TEXT REFERENCES vv_mailboxes(id),
 note TEXT,
 created_at INTEGER NOT NULL,
 CHECK(action='block' OR mailbox_id IS NOT NULL)
);
CREATE INDEX vv_sender_filters_scope ON vv_sender_filters(mailbox_id);
