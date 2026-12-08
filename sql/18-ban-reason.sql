-- Ban reason (GM /ban, /tempban), shown to the banned player on the website. Login DB. Safe to re-run.
ALTER TABLE masterserver.users
  ADD COLUMN IF NOT EXISTS ban_reason VARCHAR(100) NOT NULL DEFAULT '';
INSERT IGNORE INTO wres2.schema_version (version) VALUES (18);
