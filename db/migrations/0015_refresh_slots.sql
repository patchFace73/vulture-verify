-- Long-polling /code?wait= shares upstream fetches across isolates: per mailbox,
-- one poll round per 5 s slot does the Graph/IMAP/URL fetch and the others only
-- re-read local mail. One small row per external mailbox; a claim that loses
-- the race writes nothing.
CREATE TABLE vv_refresh_slots (
 mailbox_id TEXT PRIMARY KEY REFERENCES vv_mailboxes(id),
 slot INTEGER NOT NULL,
 since INTEGER NOT NULL
);
