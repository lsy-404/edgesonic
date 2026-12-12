// SPDX-License-Identifier: AGPL-3.0-or-later
import { isKnownMetadataIdentity } from "../../../shared/metadataRetrievalMatch";
import { findDuplicateSongs, loadCatalogSnapshot } from "../utils/libraryDiagnostics";

export type MetadataField = "title" | "artist" | "album" | "lyrics" | "cover";
interface Page { limit: number; offset: number }
interface MetadataPage extends Page { fields?: MetadataField[] }

const allFields: MetadataField[] = ["title", "artist", "album", "lyrics", "cover"];

function page<T>(items: T[], { limit, offset }: Page) {
  return { items: items.slice(offset, offset + limit), total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null };
}

export async function listMissingMetadata(db: D1Database, args: MetadataPage) {
  const rows = (await db.prepare(
    `SELECT sm.id, sm.title, ar.name AS artist, al.name AS album,
       CASE WHEN TRIM(COALESCE(sm.lyrics, '')) <> '' OR TRIM(COALESCE(sm.lyrics_rich, '')) <> '' THEN 1 ELSE 0 END AS has_lyrics,
       CASE WHEN TRIM(COALESCE(sm.cover_r2_key, '')) <> '' OR TRIM(COALESCE(al.cover_r2_key, '')) <> '' THEN 1 ELSE 0 END AS has_cover
     FROM song_masters sm
     LEFT JOIN artists ar ON ar.id = sm.artist_id
     LEFT JOIN albums al ON al.id = sm.album_id
     ORDER BY sm.id`,
  ).all<{ id: string; title: string | null; artist: string | null; album: string | null; has_lyrics: number; has_cover: number }>()).results;
  const selected = new Set(args.fields ?? allFields);
  const items = rows.map(row => {
    const missing: MetadataField[] = [];
    if (!isKnownMetadataIdentity(row.title)) missing.push("title");
    if (!isKnownMetadataIdentity(row.artist)) missing.push("artist");
    if (!isKnownMetadataIdentity(row.album)) missing.push("album");
    if (!row.has_lyrics) missing.push("lyrics");
    if (!row.has_cover) missing.push("cover");
    return { id: row.id, title: row.title, artist: row.artist, album: row.album, missing };
  }).filter(row => row.missing.some(field => selected.has(field)));
  return page(items, args);
}

export async function listDuplicateCandidates(db: D1Database, args: Page) {
  const snapshot = await loadCatalogSnapshot(db);
  const items = findDuplicateSongs(snapshot).map(group => ({
    confidence: group.confidence,
    dataMatch: group.dataMatch,
    songs: group.songs.map(({ instances: _instances, ...song }) => song),
  }));
  return page(items, args);
}
