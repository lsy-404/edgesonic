// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { advanceLibraryChecks, fieldMask, metadataFields, type MetadataField } from "../utils/libraryCheckIndex";
import { checkDuplicatePage } from "../utils/duplicateIndex";
import { findDuplicateSongs, loadCatalogSnapshot, type DuplicateSongGroup } from "../utils/libraryDiagnostics";
import { McpOperationError } from "./operations";
import { TRASHED_SONGS } from "../db/visibility";

export type { MetadataField };
interface Page { limit: number; offset: number }
interface MetadataPage extends Page { fields?: MetadataField[] }

async function prepareChecks(db: D1Database) {
  const progress = await advanceLibraryChecks(db, 4);
  if (!progress.ready) {
    throw new McpOperationError("Library check index is building. Repeat this request at the same offset.", 503, progress);
  }
}

export async function listMissingMetadata(db: D1Database, { limit, offset, fields }: MetadataPage) {
  await prepareChecks(db);
  const mask = fieldMask(fields ?? metadataFields);
  const filter = `WHERE missing & ? AND song_id NOT IN (${TRASHED_SONGS})`;
  const [count, page] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT COUNT(*) AS total FROM library_check_keys ${filter}`).bind(mask),
    db.prepare(`WITH matches AS MATERIALIZED (
        SELECT song_id, missing FROM library_check_keys ${filter}
        ORDER BY song_id LIMIT ? OFFSET ?
      ) SELECT sm.id, sm.title, ar.name AS artist, al.name AS album, m.missing
      FROM matches m JOIN song_masters sm ON sm.id = m.song_id
      LEFT JOIN artists ar ON ar.id = sm.artist_id LEFT JOIN albums al ON al.id = sm.album_id
      ORDER BY m.song_id`).bind(mask, limit, offset),
  ]);
  const total = Number(count.results[0].total);
  const items = page.results.map(row => ({
    ...row, missing: metadataFields.filter((_, i) => Number(row.missing) & (1 << i)),
  }));
  return { items, total, nextOffset: offset + limit < total ? offset + limit : null };
}

export async function listDuplicateCandidates(db: D1Database, { limit, offset }: Page) {
  await prepareChecks(db);
  let processed = 0;
  for (let page = 0; page < 2; page++) {
    const batch = await checkDuplicatePage(db, "", true);
    processed += batch.processed;
    if (!batch.next) break;
  }
  const [stats, page] = await db.batch<{ pending: number; total: number; members: string }>([
    db.prepare(`SELECT COALESCE(SUM(json_array_length(matches)), 0) AS total,
       COUNT(*) - COUNT(matches) AS pending FROM library_duplicate_families`),
    db.prepare(`SELECT json_extract(m.value, '$[1]') AS members
       FROM library_duplicate_families AS d, json_each(d.matches) AS m
       ORDER BY json_extract(m.value, '$[0]'), d.family, m.key LIMIT ? OFFSET ?`).bind(limit, offset),
  ]);
  const { total, pending } = stats.results[0];
  if (pending) {
    throw new McpOperationError("Duplicate checks are in progress. Repeat this request at the same offset.",
      503, { processed, pending, ready: false });
  }
  const members = page.results.map(row => JSON.parse(row.members) as string[]);
  if (!members.length) return { items: [], total, nextOffset: null };
  const snapshot = await loadCatalogSnapshot(db, { songIds: members.flat() });
  const byMember = new Map<string, DuplicateSongGroup>();
  for (const group of findDuplicateSongs(snapshot)) {
    for (const song of group.songs) byMember.set(song.id, group);
  }
  const items = members.map(ids => {
    const group = byMember.get(ids[0]);
    if (!group || group.songs.length !== ids.length || ids.some(id => byMember.get(id) !== group)) {
      throw new McpOperationError("Library changed during the check. Restart at offset 0.", 409);
    }
    return {
      confidence: group.confidence,
      dataMatch: group.dataMatch,
      songs: group.songs.map(({ instances: _instances, ...song }) => song),
    };
  });
  return { items, total, nextOffset: offset + limit < total ? offset + limit : null };
}
