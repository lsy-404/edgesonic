// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { findDuplicateSongs, loadCatalogSnapshot, type DuplicateSongGroup } from "./libraryDiagnostics";

const dirty = "SET revision = revision + 1, matches = NULL";
function invalidate(name: string, change: string, ids: string) {
  return `CREATE TRIGGER IF NOT EXISTS check_dup_${name} AFTER ${change} BEGIN
    DELETE FROM library_check_snapshot;
    UPDATE library_duplicate_families ${dirty}
      WHERE family IN (SELECT song_key FROM library_check_keys WHERE song_id IN (${ids}));
  END`;
}

// Only repeated keys have a queue row. Membership and confidence depend on the underlying media too.
export const duplicateSchema = [
  `CREATE TABLE IF NOT EXISTS library_duplicate_families (
    id INTEGER PRIMARY KEY AUTOINCREMENT, family TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL DEFAULT 0, matches TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_duplicate_dirty ON library_duplicate_families(family) WHERE matches IS NULL",
  ...["INSERT", "UPDATE OF song_key"].map((event, i) =>
    `CREATE TRIGGER IF NOT EXISTS check_dup_add_${i} AFTER ${event} ON library_check_keys
     WHEN NEW.song_key IS NOT NULL AND EXISTS (
       SELECT 1 FROM library_check_keys WHERE song_key = NEW.song_key AND song_id != NEW.song_id
     ) BEGIN
       INSERT INTO library_duplicate_families(family) VALUES(NEW.song_key)
       ON CONFLICT(family) DO UPDATE ${dirty};
     END`),
  `CREATE TRIGGER IF NOT EXISTS check_dup_remove AFTER DELETE ON library_check_keys
    WHEN OLD.song_key IS NOT NULL BEGIN
      DELETE FROM library_duplicate_families WHERE family = OLD.song_key AND NOT EXISTS (
        SELECT 1 FROM library_check_keys WHERE song_key = OLD.song_key LIMIT 1 OFFSET 1
      );
      UPDATE library_duplicate_families ${dirty} WHERE family = OLD.song_key;
    END`,
  invalidate("position", `UPDATE OF track, disc, duration, genre, participants, sort_title, album_artist_id ON song_masters
    WHEN (OLD.track, OLD.disc, OLD.duration, OLD.genre, OLD.participants, OLD.sort_title, OLD.album_artist_id)
      IS NOT (NEW.track, NEW.disc, NEW.duration, NEW.genre, NEW.participants, NEW.sort_title, NEW.album_artist_id)`, "NEW.id"),
  invalidate("instance_add", "INSERT ON song_instances", "NEW.master_id"),
  invalidate("instance_remove", "DELETE ON song_instances", "OLD.master_id"),
  invalidate("instance_edit", `UPDATE OF master_id, missing, source_type, parent_instance_id, storage_object_id,
    source_dedup_key, storage_uri, suffix, size, source_etag, bit_rate, sample_rate, bit_depth, duration ON song_instances
    WHEN (OLD.master_id, OLD.missing, OLD.source_type, OLD.parent_instance_id, OLD.storage_object_id,
          OLD.source_dedup_key, OLD.storage_uri, OLD.suffix, OLD.size, OLD.source_etag,
          OLD.bit_rate, OLD.sample_rate, OLD.bit_depth, OLD.duration) IS NOT
         (NEW.master_id, NEW.missing, NEW.source_type, NEW.parent_instance_id, NEW.storage_object_id,
          NEW.source_dedup_key, NEW.storage_uri, NEW.suffix, NEW.size, NEW.source_etag,
          NEW.bit_rate, NEW.sample_rate, NEW.bit_depth, NEW.duration)`, "OLD.master_id, NEW.master_id"),
  invalidate("object", "UPDATE OF size, etag ON storage_objects WHEN OLD.size IS NOT NEW.size OR OLD.etag IS NOT NEW.etag",
    "SELECT master_id FROM song_instances WHERE storage_object_id = NEW.id"),
  invalidate("trash", `UPDATE OF source_id, instance_id ON storage_entries
    WHEN OLD.source_id = 'r2-trash' OR NEW.source_id = 'r2-trash'`,
    "SELECT master_id FROM song_instances WHERE id IN (NEW.instance_id, OLD.instance_id)"),
  invalidate("purge", "DELETE ON storage_entries WHEN OLD.source_id = 'r2-trash'",
    "SELECT master_id FROM song_instances WHERE id = OLD.instance_id"),
];

interface Family {
  id: number;
  family: string;
  revision: number;
  pending: number;
  n: number;
}

type Match = [DuplicateSongGroup["confidence"], string[]];

export async function checkDuplicatePage(db: D1Database, after: string, pendingOnly = false) {
  const pageSize = 512;
  const families = (await db.prepare(
    `SELECT id, family, revision, matches IS NULL AS pending,
            (SELECT COUNT(*) FROM library_check_keys WHERE song_key = family) AS n
       FROM library_duplicate_families
      WHERE family > ? ${pendingOnly ? "AND matches IS NULL" : ""}
      ORDER BY family LIMIT ?`,
  ).bind(after, pageSize / 2 + 1).all<Family>()).results;
  let count = 0;
  const page: Family[] = [];
  for (const row of families) {
    if (count && count + row.n > pageSize) break;
    page.push(row);
    count += row.n;
  }
  if (!page.length) return { songs: [], processed: 0, next: null };
  const members = (await db.prepare(
    `SELECT song_id, song_key FROM library_check_keys
      WHERE song_key IN (SELECT value FROM json_each(?)) ORDER BY song_key, song_id`,
  ).bind(JSON.stringify(page.map(row => row.family))).all<{ song_id: string; song_key: string }>()).results;
  const ids = members.map(row => row.song_id);
  const songs = findDuplicateSongs(await loadCatalogSnapshot(db, { songIds: ids }));
  const pending = page.filter(row => row.pending);
  if (pending.length) {
    const byId = new Map(members.map(row => [row.song_id, row.song_key]));
    const matches = new Map<string, Match[]>(pending.map(row => [row.family, []]));
    for (const group of songs) {
      const family = byId.get(group.survivorId);
      if (family) matches.get(family)?.push([group.confidence, group.songs.map(song => song.id)]);
    }
    // Do not publish a page read before a concurrent change or after a family was removed and recreated.
    await db.prepare(
      `UPDATE library_duplicate_families AS d SET matches = json_extract(j.value, '$[2]')
         FROM json_each(?) j WHERE d.id = json_extract(j.value, '$[0]')
          AND d.revision = json_extract(j.value, '$[1]') AND d.matches IS NULL`,
    ).bind(JSON.stringify(pending.map(row => [row.id, row.revision, matches.get(row.family)]))).run();
  }
  return { songs, processed: ids.length, next: page.length < families.length ? page.at(-1)!.family : null };
}
