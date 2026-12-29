-- 2026-12-25 凭据反查索引与跨 Isolate 刷新槽状态同步：
-- 1. 消除每小时清理与删凭据外键检查在 vv_mailboxes（含历史墓碑）上的全表扫描
-- 2. 为 vv_refresh_slots 增加槽状态列，使并发长轮询跟随方能感知 inflight / incomplete / time_* / 上游错误
CREATE INDEX IF NOT EXISTS vv_mailboxes_credential ON vv_mailboxes(credential_id) WHERE credential_id IS NOT NULL;
ALTER TABLE vv_refresh_slots ADD COLUMN state TEXT NOT NULL DEFAULT 'ok';
ALTER TABLE vv_refresh_slots ADD COLUMN error_code TEXT;
ALTER TABLE vv_refresh_slots ADD COLUMN error_message TEXT;
ALTER TABLE vv_refresh_slots ADD COLUMN error_status INTEGER;
ALTER TABLE vv_refresh_slots ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
