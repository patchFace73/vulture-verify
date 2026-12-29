-- 2026-12-25 放宽自定义提取保留期部分索引谓词以覆盖软删除后仍待排空的邮箱，消除每小时清理对 vv_mailboxes 永久墓碑的全表扫描：
DROP INDEX IF EXISTS vv_mailboxes_custom_ext_retention;
CREATE INDEX IF NOT EXISTS vv_mailboxes_custom_ext_retention
  ON vv_mailboxes(extraction_retention_seconds)
  WHERE extraction_retention_seconds IS NOT NULL;
