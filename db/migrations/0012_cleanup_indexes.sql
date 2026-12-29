-- Hourly cleanup must cost reads proportional to pending work, not to the whole
-- mail history. Mail is retained permanently by default and deletion keeps
-- identity tombstones, so any full scan of vv_messages grows forever.

-- Per-mailbox retention cutoffs: mailboxes in permanent mode are never visited.
CREATE INDEX vv_messages_retention ON vv_messages(mailbox_id,created_at) WHERE deleted_at IS NULL;
-- Superseded by vv_messages_retention; a global created_at index also walks
-- permanent mailboxes' history.
DROP INDEX IF EXISTS vv_messages_cleanup;
-- Tombstones created by one cleanup run (exact deleted_at match).
CREATE INDEX vv_messages_tombstone ON vv_messages(deleted_at) WHERE deleted_at IS NOT NULL;
-- Only tombstones still holding plaintext; empties once scrubbing completes.
CREATE INDEX vv_messages_unscrubbed ON vv_messages(id) WHERE deleted_at IS NOT NULL
 AND (text_body IS NOT NULL OR html_body IS NOT NULL OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'');
