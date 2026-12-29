CREATE TABLE vv_otp_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
INSERT INTO vv_otp_groups VALUES('','未分组',0);
ALTER TABLE vv_otp_entries ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE vv_otp_issuances ADD COLUMN result TEXT;
CREATE INDEX vv_otp_entries_group ON vv_otp_entries(group_id,name,id);
CREATE TRIGGER vv_otp_group_insert BEFORE INSERT ON vv_otp_entries
BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM vv_otp_groups WHERE id=NEW.group_id) THEN RAISE(ABORT,'OTP group missing') END; END;
CREATE TRIGGER vv_otp_group_update BEFORE UPDATE OF group_id ON vv_otp_entries
BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM vv_otp_groups WHERE id=NEW.group_id) THEN RAISE(ABORT,'OTP group missing') END; END;
