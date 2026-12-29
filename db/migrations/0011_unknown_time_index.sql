-- A not-found /code request must not scan every historical receipt just to
-- determine whether this mailbox contains a receipt with unknown time.
CREATE INDEX vv_messages_unknown_time ON vv_messages(mailbox_id)
 WHERE deleted_at IS NULL AND received_at IS NULL;
