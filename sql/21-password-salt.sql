-- Longer password salts: the current scheme ('$s1$' + 128-bit salt, auth/handlers.js) needs 26 characters; the old
-- char(10) held only 54 random bits. Existing hashes keep working and are rehashed at the next login. Safe to re-run.
ALTER TABLE masterserver.users MODIFY passwordsalt VARCHAR(32) NOT NULL;
INSERT IGNORE INTO wres2.schema_version (version) VALUES (21);
