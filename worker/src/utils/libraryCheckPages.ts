// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { advanceLibraryChecks, checkAlbumFamilies, libraryCheckCurrent, startLibraryCheck } from "./libraryCheckIndex";
import { checkDuplicatePage } from "./duplicateIndex";
import {
  findDataIssues, findDuplicateAlbums, findFolderAlbumIssues,
  loadCatalogSnapshot, type DiagnosticsReport,
} from "./libraryDiagnostics";
import { isObjectTitle } from "./storageMetadata";

type Phase = "index" | "songs" | "albums" | "empty" | "artists";
type Cursor = { phase: Phase; after: string };

export async function scanLibraryPage(db: D1Database, phase: Phase, after: string, revision?: string) {
  const report: DiagnosticsReport = {
    generatedAt: Math.floor(Date.now() / 1000),
    totals: { songs: 0, albums: 0, folders: 0, errors: 0 },
    songs: [], albums: [], folders: [], errors: [],
  };
  let processed = 0;
  async function finish(next: Cursor | null) {
    if (revision && !await libraryCheckCurrent(db, revision)) return null;
    for (const key of ["songs", "albums", "folders", "errors"] as const) {
      report.totals[key] = report[key].length;
    }
    return { ...report, processed, next: next && { ...next, revision } };
  }

  if (phase === "index") {
    const index = await advanceLibraryChecks(db);
    processed += index.processed;
    revision = index.ready ? await startLibraryCheck(db) : undefined;
    if (!revision) return finish({ phase, after: "" });
    phase = "songs";
    after = "";
  }
  if (!revision) return null;
  if (phase === "songs") {
    const family = await checkDuplicatePage(db, after);
    report.songs = family.songs;
    processed += family.processed;
    if (family.next) return finish({ phase, after: family.next });
    phase = "albums";
    after = "";
  }
  if (phase === "albums") {
    const family = await checkAlbumFamilies(db, after);
    if (family.ids.length) {
      const snapshot = await loadCatalogSnapshot(db, { songIds: family.ids });
      report.albums = findDuplicateAlbums(snapshot);
      report.folders = findFolderAlbumIssues(snapshot);
      report.errors = findDataIssues(snapshot);
      processed += family.ids.length;
    }
    if (family.next) return finish({ phase, after: family.next });
    phase = "empty";
    after = "";
  }
  if (phase === "empty") {
    const empty = (await db.prepare(
      `SELECT id, name FROM albums WHERE id > ? AND id <> 'pending-uploads'
       AND NOT EXISTS (SELECT 1 FROM song_masters WHERE album_id = albums.id)
       ORDER BY id LIMIT 512`,
    ).bind(after).all<{ id: string; name: string }>()).results;
    for (const row of empty) {
      report.errors.push({ kind: "emptyAlbum", id: row.id, label: row.name, detail: "", fix: { action: "deleteAlbum" } });
    }
    processed += empty.length;
    if (empty.length === 512) return finish({ phase, after: empty[empty.length - 1].id });
    phase = "artists";
    after = "";
  }
  const artists = (await db.prepare(
    `SELECT id, name FROM artists WHERE id > ?
     AND (lower(trim(name)) = 'obj' OR lower(trim(name)) GLOB 'obj_[0-9a-f]*')
     ORDER BY id LIMIT 512`,
  ).bind(after).all<{ id: string; name: string }>()).results;
  for (const row of artists) {
    if (isObjectTitle(row.name)) {
      report.errors.push({ kind: "objectArtistName", id: row.id, label: row.name, detail: "", fix: null });
    }
  }
  processed += artists.length;
  return finish(artists.length === 512 ? { phase, after: artists[artists.length - 1].id } : null);
}
