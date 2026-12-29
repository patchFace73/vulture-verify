-- Explicit inheritance prevents NULL from meaning both permanent and global.
ALTER TABLE vv_mailboxes ADD COLUMN retention_mode TEXT NOT NULL DEFAULT 'inherit'
 CHECK(retention_mode IN ('inherit','permanent','days'));
UPDATE vv_mailboxes SET retention_mode='days' WHERE retention_days IS NOT NULL;
ALTER TABLE vv_mailboxes ADD COLUMN extraction_retention_seconds INTEGER
 CHECK(extraction_retention_seconds IS NULL OR extraction_retention_seconds>=300);
ALTER TABLE vv_mailboxes ADD COLUMN delete_extracted_mail INTEGER
 CHECK(delete_extracted_mail IS NULL OR delete_extracted_mail IN (0,1));
