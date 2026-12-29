ALTER TABLE vv_mailboxes ADD COLUMN auth_status TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE vv_mailboxes ADD COLUMN read_status TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE vv_messages ADD COLUMN mailbox_folder TEXT NOT NULL DEFAULT 'inbox';
ALTER TABLE vv_messages ADD COLUMN has_remote_attachments INTEGER NOT NULL DEFAULT 0;
