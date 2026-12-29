-- Sender condition is either exact (full address or @domain, as before) or an
-- RE2 regex that must match the whole lower-cased sender address, which covers
-- rotating subdomains. Builtin template edits are stored here under their
-- builtin: id; deleting that row restores the default.
ALTER TABLE vv_rules ADD COLUMN sender_match TEXT NOT NULL DEFAULT 'exact' CHECK(sender_match IN ('exact','regex'));
