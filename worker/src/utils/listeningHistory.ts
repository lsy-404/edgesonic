// SPDX-License-Identifier: AGPL-3.0-or-later
const listeningHistoryReady = new WeakMap<D1Database, Promise<void>>();

// The schema probe reads every sqlite_master row, so it runs once per isolate.
export function ensureListeningHistory(db: D1Database): Promise<void> {
  let ready = listeningHistoryReady.get(db);
  if (!ready) {
    ready = applyListeningHistory(db).catch((error) => { listeningHistoryReady.delete(db); throw error; });
    listeningHistoryReady.set(db, ready);
  }
  return ready;
}

async function applyListeningHistory(db: D1Database): Promise<void> {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_listening_history_song'").first()) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS listening_history_settings (
    username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 0
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS listening_history_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    song_id TEXT REFERENCES song_masters(id) ON DELETE SET NULL,
    played_at INTEGER NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_listening_history_user_time ON listening_history_events(username, played_at DESC, id DESC)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_listening_history_song ON listening_history_events(song_id)").run();
}

export interface ScrobbleSubmission { id: string; time: number }

export async function getListeningHistoryRevision(db: D1Database, username: string): Promise<number | null> {
  await ensureListeningHistory(db);
  const setting = await db.prepare("SELECT revision FROM listening_history_settings WHERE username = ? AND enabled = 1").bind(username).first<{ revision: number }>();
  return setting?.revision ?? null;
}

export async function recordListeningEvents(db: D1Database, username: string, submissions: ScrobbleSubmission[], revision: number): Promise<void> {
  await db.prepare(`INSERT INTO listening_history_events (username, song_id, played_at, title, artist, album)
    SELECT setting.username, sm.id, CAST(json_extract(item.value, '$.time') AS INTEGER), sm.title,
      COALESCE((SELECT group_concat(name, ', ') FROM (
        SELECT sar.name FROM song_artists sa JOIN artists sar ON sar.id = sa.artist_id
        WHERE sa.song_id = sm.id ORDER BY sa.position
      )), ar.name, ''), COALESCE(al.name, '')
    FROM listening_history_settings setting CROSS JOIN json_each(?) item
    JOIN song_masters sm ON sm.id = json_extract(item.value, '$.id')
    LEFT JOIN artists ar ON ar.id = sm.artist_id LEFT JOIN albums al ON al.id = sm.album_id
    WHERE setting.username = ? AND setting.enabled = 1 AND setting.revision = ?`)
    .bind(JSON.stringify(submissions), username, revision).run();
}
