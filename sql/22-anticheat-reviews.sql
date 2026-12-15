-- Anticheat review queue: a player who collects STRIKES_TO_REVIEW strikes within a minute is no longer kicked; their
-- strikes (kind, detail, time) are stored here for a GM to judge (/reviews, /review, /reviewed) and ban later. Game DB.
-- One row per player per flagged session, rewritten as more strikes come in. Safe to re-run.
CREATE TABLE IF NOT EXISTS wres2.anticheat_reviews (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  displayname VARCHAR(32) NOT NULL,
  opened INT UNSIGNED NOT NULL, -- unix seconds, also tells two sessions of the same player apart
  strikes TEXT NOT NULL, -- JSON [{t, kind, detail}], oldest first
  closed TINYINT NOT NULL DEFAULT 0,
  UNIQUE KEY user_opened (user_id, opened),
  KEY open_reviews (closed, opened)
);
INSERT IGNORE INTO wres2.schema_version (version) VALUES (22);
