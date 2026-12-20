// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// An offline source is still part of the catalog, and a second playable copy keeps its master visible.
export const TRASHED_SONGS = `SELECT hidden.master_id
  FROM storage_entries trash JOIN song_instances hidden ON hidden.id = trash.instance_id
  WHERE trash.source_id = 'r2-trash' AND hidden.missing = 1 AND hidden.master_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM song_instances live WHERE live.master_id = hidden.master_id AND live.missing = 0)`;

export const VISIBLE_SONGS = `(SELECT sm.* FROM song_masters sm WHERE sm.id NOT IN (${TRASHED_SONGS}))`;

// Pending uploads have no settled album totals until their tags are processed.
export const VISIBLE_ALBUMS = `(WITH hidden AS MATERIALIZED (${TRASHED_SONGS}),
  affected AS (
    SELECT sm.album_id, COUNT(*) FILTER (WHERE sm.id NOT IN hidden) AS songs,
           COALESCE(SUM(sm.duration) FILTER (WHERE sm.id NOT IN hidden), 0) AS duration
      FROM song_masters sm
     WHERE sm.album_id IN (SELECT 'pending-uploads' UNION ALL SELECT album_id FROM song_masters WHERE id IN hidden)
     GROUP BY sm.album_id
  )
  SELECT al.id, al.name, al.sort_name, al.year, al.genre, al.cover_r2_key,
         COALESCE(adjusted.songs, al.song_count) AS song_count,
         COALESCE(adjusted.duration, al.duration) AS duration,
         al.size, al.compilation, al.created_at, al.updated_at
    FROM albums al LEFT JOIN affected adjusted ON adjusted.album_id = al.id
   WHERE adjusted.songs > 0 OR (adjusted.songs IS NULL AND al.id <> 'pending-uploads'))`;

// Standalone artist records remain searchable even when they have no recordings yet.
export const VISIBLE_ARTISTS = `(WITH hidden AS MATERIALIZED (${TRASHED_SONGS}),
  affected(id) AS (
    SELECT artist_id FROM song_masters WHERE id IN hidden
    UNION SELECT album_artist_id FROM song_masters WHERE id IN hidden
    UNION SELECT artist_id FROM song_artists WHERE song_id IN hidden
  )
  SELECT * FROM artists WHERE id NOT IN (
    SELECT a.id FROM affected a WHERE a.id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM song_masters WHERE artist_id = a.id AND id NOT IN hidden)
      AND NOT EXISTS (SELECT 1 FROM song_masters WHERE album_artist_id = a.id AND id NOT IN hidden)
      AND NOT EXISTS (SELECT 1 FROM song_artists WHERE artist_id = a.id AND song_id NOT IN hidden)
  ))`;
