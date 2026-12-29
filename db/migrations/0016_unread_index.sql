-- Per-mailbox unread counts for the sidebar. A partial index holds only unread,
-- live mail, so counting reads unread rows instead of the whole history that
-- permanent retention keeps growing.
CREATE INDEX vv_messages_unread ON vv_messages(mailbox_id) WHERE is_read=0 AND deleted_at IS NULL;
