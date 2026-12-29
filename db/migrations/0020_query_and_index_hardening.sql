-- 2026-12-25 查询计划与复合游标索引加固：
-- 1. 修复 0019 vv_messages_list 抢占未读计数索引的回归，将 is_read 纳入覆盖部分索引键
-- 2. 将审计日志时间索引升级为 (created_at DESC, id DESC) 支持行值游标翻页零临时排序
-- 3. 补齐邮箱侧栏列表、待清理对象队列、2FA 列表与按名查询索引，消除全表扫描与 TEMP B-TREE
DROP INDEX IF EXISTS vv_messages_unread;
CREATE INDEX vv_messages_unread ON vv_messages(mailbox_id, is_read) WHERE is_read = 0 AND deleted_at IS NULL;
DROP INDEX IF EXISTS vv_audit_events_time;
CREATE INDEX vv_audit_events_time ON vv_audit_events(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS vv_mailboxes_active_list ON vv_mailboxes(address, id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vv_cleanup_jobs_due ON vv_cleanup_jobs(next_attempt);
CREATE INDEX IF NOT EXISTS vv_otp_entries_list ON vv_otp_entries(is_favorite DESC, issuer, name, id);
CREATE INDEX IF NOT EXISTS vv_otp_entries_name ON vv_otp_entries(name);
