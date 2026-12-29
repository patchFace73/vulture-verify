-- 2026-12-25 全仓审查加固迁移：
-- 1. 收件箱列表排序表达式索引与后台清理索引，降低 D1 全表扫描与临时排序开销
-- 2. 2FA 密钥盲索引（secret_hmac）用于 O(1) 查重，以及收藏置顶字段（is_favorite）
-- 3. 清理已废弃的 vv_otp_groups 触发器
CREATE INDEX IF NOT EXISTS vv_messages_list ON vv_messages(mailbox_id, COALESCE(received_at, created_at) DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vv_extractions_created ON vv_extractions(created_at);
CREATE INDEX IF NOT EXISTS vv_sessions_expires ON vv_sessions(expires_at);
CREATE INDEX IF NOT EXISTS vv_rate_limits_window ON vv_rate_limits(window);
CREATE INDEX IF NOT EXISTS vv_otp_issuances_created ON vv_otp_issuances(created_at);
CREATE INDEX IF NOT EXISTS vv_ingest_deliveries_received ON vv_ingest_deliveries(received_at);
CREATE INDEX IF NOT EXISTS vv_receipts_first_seen ON vv_receipts(first_seen_at);
CREATE INDEX IF NOT EXISTS vv_messages_domain_tombstone ON vv_messages(deleted_at) WHERE source = 'domain' AND deleted_at IS NOT NULL;
ALTER TABLE vv_otp_entries ADD COLUMN secret_hmac TEXT;
ALTER TABLE vv_otp_entries ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS vv_otp_entries_secret_hmac ON vv_otp_entries(secret_hmac);
DROP TRIGGER IF EXISTS vv_otp_group_insert;
DROP TRIGGER IF EXISTS vv_otp_group_update;
