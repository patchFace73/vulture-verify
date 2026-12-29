-- 2026-12-25 跨 Isolate 刷新槽抢占令牌、邮箱按源分页索引、空闲常数级清理索引与附件截断标记：
ALTER TABLE vv_refresh_slots ADD COLUMN claim_id TEXT NOT NULL DEFAULT '';
ALTER TABLE vv_messages ADD COLUMN attachments_truncated INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS vv_mailboxes_source_active_list ON vv_mailboxes(source, address, id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vv_mailboxes_custom_ext_retention ON vv_mailboxes(extraction_retention_seconds) WHERE deleted_at IS NULL AND extraction_retention_seconds IS NOT NULL;
CREATE INDEX IF NOT EXISTS vv_mailboxes_deleted_external ON vv_mailboxes(deleted_at) WHERE deleted_at IS NOT NULL AND source <> 'domain';
DROP INDEX IF EXISTS vv_messages_unknown_time;
