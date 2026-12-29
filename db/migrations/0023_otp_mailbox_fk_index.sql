-- 2026-12-25 补齐 vv_otp_entries.mailbox_id 外键索引以消除物理删除外部邮箱墓碑时的双倍全表扫描，并移除废弃 group_id 死索引：
CREATE INDEX IF NOT EXISTS vv_otp_entries_mailbox ON vv_otp_entries(mailbox_id);
DROP INDEX IF EXISTS vv_otp_entries_group;
