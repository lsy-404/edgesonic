CREATE TABLE listening_song_summary (
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  song_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  plays INTEGER NOT NULL,
  PRIMARY KEY (username, day, song_id, snapshot)
) WITHOUT ROWID;

INSERT INTO listening_song_summary (username, day, song_id, snapshot, plays)
SELECT username, played_at / 86400, COALESCE(song_id, ''),
  CASE WHEN song_id IS NULL THEN json_array(title, artist, album) ELSE '' END, COUNT(*)
FROM listening_history_events GROUP BY 1, 2, 3, 4;

CREATE TRIGGER listening_song_insert AFTER INSERT ON listening_history_events BEGIN
  INSERT INTO listening_song_summary (username, day, song_id, snapshot, plays)
  VALUES (NEW.username, NEW.played_at / 86400, COALESCE(NEW.song_id, ''),
    CASE WHEN NEW.song_id IS NULL THEN json_array(NEW.title, NEW.artist, NEW.album) ELSE '' END, 1)
  ON CONFLICT(username, day, song_id, snapshot) DO UPDATE SET plays = plays + 1;
END;
CREATE TRIGGER listening_song_delete AFTER DELETE ON listening_history_events BEGIN
  UPDATE listening_song_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END);
  DELETE FROM listening_song_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END) AND plays = 0;
END;
CREATE TRIGGER listening_song_relink AFTER UPDATE OF song_id ON listening_history_events
WHEN OLD.song_id IS NOT NEW.song_id BEGIN
  UPDATE listening_song_summary SET plays = plays - 1
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END);
  DELETE FROM listening_song_summary
  WHERE username = OLD.username AND day = OLD.played_at / 86400 AND song_id = COALESCE(OLD.song_id, '')
    AND snapshot = (CASE WHEN OLD.song_id IS NULL THEN json_array(OLD.title, OLD.artist, OLD.album) ELSE '' END) AND plays = 0;
  INSERT INTO listening_song_summary (username, day, song_id, snapshot, plays)
  VALUES (NEW.username, NEW.played_at / 86400, COALESCE(NEW.song_id, ''),
    CASE WHEN NEW.song_id IS NULL THEN json_array(NEW.title, NEW.artist, NEW.album) ELSE '' END, 1)
  ON CONFLICT(username, day, song_id, snapshot) DO UPDATE SET plays = plays + 1;
END;
