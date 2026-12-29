-- API Key list shows when each key was last used. Written on every authenticated
-- key request (one indexed single-row UPDATE, same order of cost as the rate-limit
-- counter that request already writes). NULL = never used since this migration.
ALTER TABLE vv_api_keys ADD COLUMN last_used_at INTEGER;
