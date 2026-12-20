// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { isKnownMetadataIdentity } from "../../../shared/metadataRetrievalMatch";
import { albumTitleKey, artistKey, songTitleKey } from "./libraryDiagnostics";
import { isObjectTitle } from "./storageMetadata";
import { duplicateSchema } from "./duplicateIndex";

export const metadataFields = ["title", "artist", "album", "lyrics", "cover"] as const;
export type MetadataField = typeof metadataFields[number];

export function fieldMask(fields: readonly MetadataField[]): number {
  return fields.reduce((mask, field) => mask | (1 << metadataFields.indexOf(field)), 0);
}

// A new generation prevents an in-flight index page from overwriting a more recent edit.
function invalidate(name: string, change: string, songs: string) {
  return `CREATE TRIGGER IF NOT EXISTS check_${name} AFTER UPDATE OF ${change} BEGIN
    DELETE FROM library_check_snapshot;
    DELETE FROM library_check_keys WHERE song_id IN (${songs});
    INSERT INTO library_check_keys(song_id) ${songs};
  END`;
}

const indexReady = new WeakMap<D1Database, Promise<void>>();

// The schema probe reads every sqlite_master row, so it runs once per isolate.
function ensureIndex(db: D1Database): Promise<void> {
  let ready = indexReady.get(db);
  if (!ready) {
    ready = applyIndex(db).catch((error) => { indexReady.delete(db); throw error; });
    indexReady.set(db, ready);
  }
  return ready;
}

async function applyIndex(db: D1Database) {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'check_dup_purge'").first()) return;
  const schema = [
    "CREATE TABLE IF NOT EXISTS library_check_snapshot (revision INTEGER PRIMARY KEY AUTOINCREMENT)",
    ...[
      "DELETE ON song_masters",
      "INSERT ON albums",
      "DELETE ON albums",
      `UPDATE OF song_count, duration, size, compilation, year ON albums
        WHEN (OLD.song_count, OLD.duration, OLD.size, OLD.compilation, OLD.year)
          IS NOT (NEW.song_count, NEW.duration, NEW.size, NEW.compilation, NEW.year)`,
      "INSERT ON artists",
      "DELETE ON artists",
      "INSERT ON storage_entries WHEN NEW.instance_id IS NOT NULL",
      "DELETE ON storage_entries WHEN OLD.instance_id IS NOT NULL",
      `UPDATE OF path, parent_id, instance_id, source_id ON storage_entries
        WHEN (OLD.path, OLD.parent_id, OLD.instance_id, OLD.source_id)
          IS NOT (NEW.path, NEW.parent_id, NEW.instance_id, NEW.source_id)`,
    ].map((event, i) => `CREATE TRIGGER IF NOT EXISTS check_snapshot_${i} AFTER ${event} BEGIN
      DELETE FROM library_check_snapshot;
    END`),
    `CREATE TABLE IF NOT EXISTS library_check_keys (
      generation INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id TEXT NOT NULL UNIQUE REFERENCES song_masters(id) ON DELETE CASCADE,
      song_key TEXT, album_key TEXT, missing INTEGER
    )`,
    "CREATE INDEX IF NOT EXISTS idx_check_pending ON library_check_keys(generation) WHERE missing IS NULL",
    "CREATE INDEX IF NOT EXISTS idx_check_song ON library_check_keys(song_key, song_id)",
    "CREATE INDEX IF NOT EXISTS idx_check_album ON library_check_keys(album_key, song_id)",
    `CREATE TRIGGER IF NOT EXISTS check_added AFTER INSERT ON song_masters BEGIN
      DELETE FROM library_check_snapshot;
      INSERT INTO library_check_keys(song_id) VALUES (NEW.id);
    END`,
    invalidate("song", `title, artist_id, album_id, lyrics, lyrics_rich, cover_r2_key ON song_masters
      WHEN OLD.title IS NOT NEW.title OR OLD.artist_id IS NOT NEW.artist_id OR OLD.album_id IS NOT NEW.album_id
        OR OLD.lyrics IS NOT NEW.lyrics OR OLD.lyrics_rich IS NOT NEW.lyrics_rich OR OLD.cover_r2_key IS NOT NEW.cover_r2_key`,
      "SELECT NEW.id"),
    invalidate("artist", "name ON artists WHEN OLD.name IS NOT NEW.name",
      "SELECT id FROM song_masters WHERE artist_id = NEW.id"),
    invalidate("album", "name, cover_r2_key ON albums WHEN OLD.name IS NOT NEW.name OR OLD.cover_r2_key IS NOT NEW.cover_r2_key",
      "SELECT id FROM song_masters WHERE album_id = NEW.id"),
    ...duplicateSchema,
  ];
  await db.batch(schema.map(sql => db.prepare(sql)));
}

// Concurrent readers share one revision until the first change to diagnostic input.
export async function startLibraryCheck(db: D1Database): Promise<string | undefined> {
  const [, current] = await db.batch<{ revision: number }>([
    db.prepare(`INSERT INTO library_check_snapshot (revision)
      SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM library_check_snapshot)
        AND NOT EXISTS (SELECT 1 FROM library_check_keys WHERE missing IS NULL)`),
    db.prepare("SELECT revision FROM library_check_snapshot LIMIT 1"),
  ]);
  return current.results[0]?.revision.toString();
}

export async function libraryCheckCurrent(db: D1Database, revision: string) {
  return !!await db.prepare("SELECT 1 FROM library_check_snapshot WHERE revision = ?").bind(revision).first();
}

interface PendingSong {
  id: string;
  generation: number | null;
  title: string;
  artist: string | null;
  album: string | null;
  album_id: string;
  has_lyrics: number;
  has_cover: number;
}

function indexSong(song: PendingSong) {
  let missing = 0;
  for (const field of ["title", "artist", "album"] as const) {
    if (!isKnownMetadataIdentity(song[field])) missing |= fieldMask([field]);
  }
  if (!song.has_lyrics) missing |= fieldMask(["lyrics"]);
  if (!song.has_cover) missing |= fieldMask(["cover"]);
  const pending = song.album_id === "pending-uploads";
  const title = songTitleKey(song.title);
  return [
    song.id,
    song.generation,
    pending || !title || isObjectTitle(song.title) ? null : JSON.stringify([title, artistKey(song.artist)]),
    pending ? null : JSON.stringify(albumTitleKey(song.album)),
    missing,
  ];
}

const PAGE = 512;

// Walk unindexed IDs once, then service edits queued by the triggers, including earlier IDs.
const pendingSongs = `WITH tail AS MATERIALIZED (
  SELECT id FROM song_masters WHERE id > COALESCE((
    SELECT song_id FROM library_check_keys WHERE missing IS NOT NULL ORDER BY song_id DESC LIMIT 1
  ), '') ORDER BY id LIMIT ?
), pending AS MATERIALIZED (
  SELECT id FROM tail UNION ALL
  SELECT song_id FROM library_check_keys WHERE missing IS NULL AND NOT EXISTS (SELECT 1 FROM tail)
  LIMIT ?
)`;

export async function advanceLibraryChecks(db: D1Database, pages = 1) {
  await ensureIndex(db);
  let processed = 0;
  for (let page = 0; page < pages; page++) {
    const rows = (await db.prepare(
      `${pendingSongs}
       SELECT sm.id, k.generation, sm.title, sm.album_id, ar.name AS artist, al.name AS album,
         (TRIM(COALESCE(sm.lyrics, '')) <> '' OR TRIM(COALESCE(sm.lyrics_rich, '')) <> '') AS has_lyrics,
         (TRIM(COALESCE(sm.cover_r2_key, '')) <> '' OR TRIM(COALESCE(al.cover_r2_key, '')) <> '') AS has_cover
       FROM pending p JOIN song_masters sm ON sm.id = p.id
       LEFT JOIN library_check_keys k ON k.song_id = p.id
       LEFT JOIN artists ar ON ar.id = sm.artist_id LEFT JOIN albums al ON al.id = sm.album_id
       WHERE k.missing IS NULL`,
    ).bind(PAGE, PAGE).all<PendingSong>()).results;
    if (!rows.length) return { processed, ready: true };
    const payload = JSON.stringify(rows.map(indexSong));
    await db.prepare(
      `INSERT INTO library_check_keys(song_id, song_key, album_key, missing)
       SELECT sm.id, json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]'), json_extract(j.value, '$[4]')
       FROM json_each(?) AS j JOIN song_masters sm ON sm.id = json_extract(j.value, '$[0]')
       LEFT JOIN library_check_keys k ON k.song_id = sm.id
       WHERE k.generation IS json_extract(j.value, '$[1]') AND k.missing IS NULL
       ON CONFLICT(song_id) DO UPDATE SET song_key = excluded.song_key,
         album_key = excluded.album_key, missing = excluded.missing`,
    ).bind(payload).run();
    processed += rows.length;
    if (rows.length < PAGE) break;
  }
  const pending = await db.prepare(`${pendingSongs} SELECT 1 FROM pending LIMIT 1`).bind(1, 1).first();
  return { processed, ready: !pending };
}

// A normalized family must stay together even when it crosses the page boundary.
export async function checkAlbumFamilies(db: D1Database, after: string) {
  const groups = (await db.prepare(
    `SELECT album_key AS family, COUNT(*) AS n FROM library_check_keys
     WHERE album_key > ? GROUP BY album_key ORDER BY album_key LIMIT ?`,
  ).bind(after, PAGE + 1).all<{ family: string; n: number }>()).results;
  if (!groups.length) return { ids: [], next: null };
  let end = 0;
  let count = 0;
  for (const group of groups) {
    if (end && count + group.n > PAGE) break;
    count += group.n;
    end++;
  }
  const last = groups[end - 1].family;
  const rows = (await db.prepare(
    `SELECT song_id FROM library_check_keys WHERE album_key > ? AND album_key <= ?
     ORDER BY album_key, song_id`,
  ).bind(after, last)
    .all<{ song_id: string }>()).results;
  return { ids: rows.map(row => row.song_id), next: end < groups.length ? last : null };
}
