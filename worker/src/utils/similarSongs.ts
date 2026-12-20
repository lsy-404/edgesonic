// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { SONG_ROW_JOINS, SONG_SEARCH_ROW_COLS, type SongSearchRow } from "../db/queries";
import { TRASHED_SONGS, VISIBLE_ALBUMS, VISIBLE_ARTISTS, VISIBLE_SONGS } from "../db/visibility";

export interface SimilarSeed {
  kind: "artist" | "album" | "song";
  id: string;
  artistId: string | null;
  artistName: string | null;
  albumId: string | null;
  title: string | null;
  genre: string | null;
  year: number | null;
}

export async function resolveSimilarSeed(db: D1Database, id: string): Promise<SimilarSeed | null> {
  const [artist, song, album] = await Promise.all([
    db.prepare(`SELECT 'artist' AS kind, ar.id AS id, ar.id AS artistId, ar.name AS artistName,
      sm.album_id AS albumId, sm.title, sm.genre, al.year
      FROM ${VISIBLE_ARTISTS} ar LEFT JOIN ${VISIBLE_SONGS} sm ON sm.id = (SELECT id FROM ${VISIBLE_SONGS} WHERE artist_id = ar.id ORDER BY id LIMIT 1)
      LEFT JOIN albums al ON al.id = sm.album_id WHERE ar.id = ?`).bind(id).first<SimilarSeed>(),
    db.prepare(`SELECT 'song' AS kind, sm.id, sm.artist_id AS artistId, ar.name AS artistName,
      sm.album_id AS albumId, sm.title, sm.genre, al.year FROM ${VISIBLE_SONGS} sm
      LEFT JOIN artists ar ON ar.id = sm.artist_id LEFT JOIN albums al ON al.id = sm.album_id WHERE sm.id = ?`).bind(id).first<SimilarSeed>(),
    db.prepare(`SELECT 'album' AS kind, al.id, sm.artist_id AS artistId, ar.name AS artistName,
      al.id AS albumId, sm.title, COALESCE(sm.genre, al.genre) AS genre, al.year FROM ${VISIBLE_ALBUMS} al
      LEFT JOIN ${VISIBLE_SONGS} sm ON sm.id = (SELECT id FROM ${VISIBLE_SONGS} WHERE album_id = al.id ORDER BY id LIMIT 1)
      LEFT JOIN artists ar ON ar.id = sm.artist_id WHERE al.id = ?`).bind(id).first<SimilarSeed>(),
  ]);
  return artist ?? song ?? album;
}

const playable = "EXISTS (SELECT 1 FROM song_instances available WHERE available.master_id = sm.id AND available.missing = 0)";

export async function findLocalSimilarSongs(db: D1Database, user: string, seed: SimilarSeed, limit: number): Promise<SongSearchRow[]> {
  if (!seed.artistId && !seed.albumId && !seed.genre) return [];
  const artist = seed.artistId ?? "";
  const album = seed.kind === "artist" ? "" : seed.albumId ?? "";
  const genre = seed.genre?.trim() ?? "";
  const year = seed.year ?? 0;
  const exclude = seed.kind === "song" ? seed.id : "";
  const sameArtist = "(? <> '' AND (sm.artist_id = ? OR EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = sm.id AND sa.artist_id = ?)))";
  const sameAlbum = "(? <> '' AND sm.album_id = ?)";
  const sameGenre = "(? <> '' AND LOWER(TRIM(COALESCE(sm.genre, al.genre))) = LOWER(?))";
  const matchValues = [artist, artist, artist, album, album, genre, genre];
  const candidateValues = [artist, artist, artist, artist, album, album, genre, genre, genre, genre];
  // Each branch is one indexed lookup; the genre split mirrors COALESCE(sm.genre, al.genre).
  const sql = `WITH candidates AS MATERIALIZED (
    SELECT id FROM song_masters WHERE ? <> '' AND artist_id = ?
    UNION SELECT song_id FROM song_artists WHERE ? <> '' AND artist_id = ?
    UNION SELECT id FROM song_masters WHERE ? <> '' AND album_id = ?
    UNION SELECT id FROM song_masters WHERE ? <> '' AND LOWER(TRIM(genre)) = LOWER(?)
    UNION SELECT genre_song.id FROM albums genre_album
      JOIN song_masters genre_song ON genre_song.album_id = genre_album.id AND genre_song.genre IS NULL
      WHERE ? <> '' AND LOWER(TRIM(genre_album.genre)) = LOWER(?)
    ), ranked AS MATERIALIZED (
    SELECT sm.id,
      (CASE WHEN ${sameArtist} THEN 8 ELSE 0 END + CASE WHEN ${sameAlbum} THEN 5 ELSE 0 END +
       CASE WHEN ${sameGenre} THEN 3 ELSE 0 END + CASE WHEN ? <> 0 AND ABS(COALESCE(al.year, 0) - ?) <= 3 THEN 1 ELSE 0 END +
       CASE WHEN an.starred = 1 THEN 1 ELSE 0 END + CASE WHEN an.rating >= 4 THEN 1 ELSE 0 END) AS similarity,
      RANDOM() AS tie
    FROM candidates JOIN song_masters sm ON sm.id = candidates.id
    LEFT JOIN albums al ON al.id = sm.album_id
    LEFT JOIN annotations an ON an.user_id = ? AND an.item_type = 'song' AND an.item_id = sm.id
    WHERE sm.id <> ? AND ${playable}
    ORDER BY similarity DESC, tie LIMIT ?
    )
    SELECT ${SONG_SEARCH_ROW_COLS} FROM ranked JOIN song_masters sm ON sm.id = ranked.id
    ${SONG_ROW_JOINS} ORDER BY ranked.similarity DESC, ranked.tie`;
  const result = await db.prepare(sql).bind(...candidateValues, ...matchValues, year, year, user, exclude, limit).all<SongSearchRow>();
  return result.results;
}

export async function matchExternalTracks(db: D1Database, tracks: Array<{ name: string; artist: string }>, excludeId: string, limit: number): Promise<SongSearchRow[]> {
  const candidates = tracks.filter((track) => track.name && track.artist).map((track) => ({ title: track.name.trim(), artist: track.artist.trim() }));
  if (!candidates.length) return [];
  const result = await db.prepare(`WITH candidates AS (
      SELECT CAST(key AS INTEGER) AS rank, json_extract(value, '$.title') AS title, json_extract(value, '$.artist') AS artist FROM json_each(?)
    )
    SELECT ${SONG_SEARCH_ROW_COLS}, MIN(candidates.rank) AS candidate_rank
    FROM candidates JOIN song_masters sm ON LOWER(sm.title) = LOWER(candidates.title)
    JOIN artists matched_artist ON matched_artist.id = sm.artist_id AND LOWER(matched_artist.name) = LOWER(candidates.artist)
    ${SONG_ROW_JOINS}
    WHERE sm.id <> ? AND ${playable}
    GROUP BY sm.id ORDER BY candidate_rank, sm.id LIMIT ?`).bind(JSON.stringify(candidates), excludeId, limit).all<SongSearchRow>();
  return result.results;
}

export async function matchExternalArtists(db: D1Database, artists: string[], limit: number): Promise<SongSearchRow[]> {
  if (!artists.length) return [];
  const result = await db.prepare(`WITH candidates AS (SELECT CAST(key AS INTEGER) AS rank, value AS name FROM json_each(?))
    SELECT ${SONG_SEARCH_ROW_COLS}, MIN(candidates.rank) AS candidate_rank
    FROM candidates JOIN artists matched_artist ON LOWER(matched_artist.name) = LOWER(candidates.name)
    JOIN song_masters sm ON sm.artist_id = matched_artist.id ${SONG_ROW_JOINS}
    WHERE ${playable} GROUP BY sm.id ORDER BY candidate_rank, RANDOM() LIMIT ?`).bind(JSON.stringify(artists), limit).all<SongSearchRow>();
  return result.results;
}

export async function matchExternalTopTracks(db: D1Database, tracks: Array<{ name: string; artist: string }>): Promise<SongSearchRow[]> {
  if (!tracks.length) return [];
  const candidates = tracks.map((track) => ({ title: track.name, artist: track.artist }));
  const result = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT CAST(key AS INTEGER) AS rank, json_extract(value, '$.title') AS title,
             json_extract(value, '$.artist') AS artist FROM json_each(?)
    ), matches AS MATERIALIZED (
      SELECT candidates.rank, sm.id,
        ROW_NUMBER() OVER (PARTITION BY candidates.rank ORDER BY
          CASE WHEN LOWER(sm.title) = LOWER(candidates.title) AND LOWER(matched_artist.name) = LOWER(candidates.artist) THEN 0 ELSE 1 END,
          sm.id) AS choice
      FROM candidates JOIN ${VISIBLE_SONGS} sm ON (LOWER(sm.title) = LOWER(candidates.title) OR sm.title LIKE candidates.title)
      JOIN artists matched_artist ON matched_artist.id = sm.artist_id
        AND (LOWER(matched_artist.name) = LOWER(candidates.artist) OR matched_artist.name LIKE candidates.artist)
    )
    SELECT ${SONG_SEARCH_ROW_COLS} FROM matches JOIN song_masters sm ON sm.id = matches.id
    ${SONG_ROW_JOINS} WHERE matches.choice = 1 ORDER BY matches.rank`)
    .bind(JSON.stringify(candidates)).all<SongSearchRow>();
  return result.results;
}

export async function matchExternalArtistInfo(db: D1Database, names: string[]): Promise<Map<number, { id: string; name: string; albumCount: number }>> {
  if (!names.length) return new Map();
  const result = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT CAST(key AS INTEGER) AS rank, value AS name FROM json_each(?)
    ), matches AS MATERIALIZED (
      SELECT candidates.rank, ar.id, ar.name,
        ROW_NUMBER() OVER (PARTITION BY candidates.rank ORDER BY CASE WHEN LOWER(ar.name) = LOWER(candidates.name) THEN 0 ELSE 1 END, ar.id) AS choice
      FROM candidates JOIN ${VISIBLE_ARTISTS} ar ON LOWER(ar.name) = LOWER(candidates.name) OR ar.name LIKE candidates.name
    ), selected AS MATERIALIZED (SELECT rank, id, name FROM matches WHERE choice = 1),
    selected_ids AS MATERIALIZED (SELECT DISTINCT id FROM selected),
    hidden AS MATERIALIZED (${TRASHED_SONGS}),
    artist_albums AS MATERIALIZED (
      SELECT selected_ids.id AS artist_id, sm.album_id FROM selected_ids JOIN song_masters sm ON sm.artist_id = selected_ids.id WHERE sm.id NOT IN hidden
      UNION SELECT selected_ids.id, sm.album_id FROM selected_ids JOIN song_masters sm ON sm.album_artist_id = selected_ids.id WHERE sm.id NOT IN hidden
      UNION SELECT selected_ids.id, sm.album_id FROM selected_ids JOIN song_artists sa ON sa.artist_id = selected_ids.id JOIN song_masters sm ON sm.id = sa.song_id WHERE sm.id NOT IN hidden
    )
    SELECT selected.rank, selected.id, selected.name, COUNT(DISTINCT artist_albums.album_id) AS albumCount
    FROM selected LEFT JOIN artist_albums ON artist_albums.artist_id = selected.id
    GROUP BY selected.rank, selected.id, selected.name ORDER BY selected.rank`)
    .bind(JSON.stringify(names)).all<{ rank: number; id: string; name: string; albumCount: number }>();
  return new Map(result.results.map((row) => [row.rank, { id: row.id, name: row.name, albumCount: row.albumCount }]));
}
