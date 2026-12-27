ALTER TABLE listening_history_events ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE listening_history_events ADD COLUMN user_agent TEXT;
CREATE INDEX idx_history_clear ON listening_history_events(username, id);

CREATE TABLE listening_receipts (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  play_id TEXT NOT NULL,
  received INTEGER NOT NULL,
  PRIMARY KEY (username, play_id)
) WITHOUT ROWID;
CREATE INDEX idx_receipts_received ON listening_receipts(received);

CREATE TABLE listening_summary (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  artist TEXT NOT NULL,
  title TEXT NOT NULL,
  plays INTEGER NOT NULL,
  PRIMARY KEY (username, day, artist, title)
) WITHOUT ROWID;

INSERT INTO listening_summary (username, day, artist, title, plays)
SELECT username, played_at / 86400, artist, title, COUNT(*)
FROM listening_history_events GROUP BY username, played_at / 86400, artist, title;

CREATE TRIGGER listening_summary_insert AFTER INSERT ON listening_history_events BEGIN
  INSERT INTO listening_summary (username, day, artist, title, plays)
  VALUES (NEW.username, NEW.played_at / 86400, NEW.artist, NEW.title, 1)
  ON CONFLICT(username, day, artist, title) DO UPDATE SET plays = plays + 1;
END;
CREATE TRIGGER listening_summary_delete AFTER DELETE ON listening_history_events BEGIN
  UPDATE listening_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND artist = OLD.artist AND title = OLD.title;
  DELETE FROM listening_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND artist = OLD.artist AND title = OLD.title AND plays = 0;
END;
