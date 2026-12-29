-- Preset service templates become ordinary rules (docs/exec-plans/active/management-restructure.md §7):
-- editable, disableable and deletable like any rule, ranked only by priority.
-- Ids keep the builtin: prefix so historic vv_extractions.rule values still
-- resolve; nothing re-inserts a preset after the owner deletes it.
-- fold_width: match against NFKC-folded text (full-width digits/colons), which
-- presets always did and custom rules did not; kept per rule so no rule changes
-- what it matches.
ALTER TABLE vv_rules ADD COLUMN fold_width INTEGER NOT NULL DEFAULT 0 CHECK(fold_width IN (0,1));
UPDATE vv_rules SET fold_width=1 WHERE id LIKE 'builtin:%';
INSERT OR IGNORE INTO vv_rules(id,name,sender,sender_match,subject,pattern,kind,priority,enabled,capture_group,flags,fold_width,created_at) VALUES
('builtin:google','Google 验证码','@accounts.google.com','exact',NULL,'(?:G-|(?:Google )?verification code[^0-9\n]{0,40}\n?[^0-9]{0,8}|验证码[^0-9\n]{0,40}\n?[^0-9]{0,8})([0-9]{6})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:microsoft','Microsoft 安全码','@accountprotection.microsoft.com','exact',NULL,'(?:security code|single-use code|安全代码|安全码|安全代碼|Sicherheitscode|code de sécurité|código de seguridad)[^0-9\n]{0,40}\n?[^0-9]{0,8}([0-9]{6,8})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:github','GitHub 验证码','@github.com','exact',NULL,'(?:verification code|device verification code|验证码)[^0-9\n]{0,40}\n?[^0-9]{0,8}([0-9]{6,8})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:apple','Apple 验证码','.+@(?:id|email)\.apple\.com','regex',NULL,'(?:verification code|Apple (?:ID|Account) code|验证码|驗證碼)[^0-9\n]{0,40}\n?[^0-9]{0,8}([0-9]{6})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:amazon','Amazon OTP','.+@amazon\.(?:com|co\.uk|de|fr|it|es|ca|com\.au|co\.jp|in|com\.mx|com\.br|nl|se|pl|sg|ae|sa|com\.tr|cn)','regex',NULL,'(?:one[- ]time password|OTP|验证码|ワンタイムパスワード|Einmalkennwort|mot de passe à usage unique)[^0-9\n]{0,40}\n?[^0-9]{0,8}([0-9]{6})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:openai','OpenAI / ChatGPT 验证码','.+@(?:[a-z0-9-]+\.)*openai\.com','regex',NULL,'(?:ChatGPT code|OpenAI code|(?:temporary )?verification code|login code|验证码)[^0-9\n]{0,40}\n?[^0-9]{0,8}([0-9]{6})(?:[^0-9]|$)','code',0,1,1,'i',1,0),
('builtin:steam','Steam 令牌','@steampowered.com','exact',NULL,'(?:Steam Guard code|Login Code|Steam 令牌验证码)[^\n]*\n\s*([A-Z0-9]{5})\s*(?:\n|$)','code',0,1,1,'',1,0);
-- Log (audit) retention for the maintenance settings: null keeps events forever.
-- The index serves the log page cursor and bounded retention deletes.
CREATE INDEX vv_audit_events_time ON vv_audit_events(created_at);
INSERT OR IGNORE INTO vv_settings(key,value) VALUES('audit_retention_days','null');
