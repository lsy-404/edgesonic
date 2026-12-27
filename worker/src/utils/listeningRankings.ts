// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Detached songs retain their last known labels without matching unrelated catalog entries by name.
export const listeningRankings = `
WITH totals AS (
  SELECT song_id, snapshot, SUM(plays) AS plays
  FROM listening_song_summary
  WHERE username = ? AND day >= ? AND day < ?
  GROUP BY song_id, snapshot
), songs AS MATERIALIZED (
  SELECT sm.id, sm.album_id, sm.artist_id, t.plays,
    COALESCE(sm.title, json_extract(NULLIF(t.snapshot, ''), '$[0]')) AS title,
    COALESCE(ar.name, json_extract(NULLIF(t.snapshot, ''), '$[1]')) AS artist,
    COALESCE(al.name, json_extract(NULLIF(t.snapshot, ''), '$[2]')) AS album,
    COALESCE(aa.name, ar.name, json_extract(NULLIF(t.snapshot, ''), '$[1]')) AS album_artist,
    al.cover_r2_key IS NOT NULL AS album_art,
    (sm.cover_r2_key IS NOT NULL OR al.cover_r2_key IS NOT NULL) AS has_art
  FROM totals t
  LEFT JOIN song_masters sm ON sm.id = t.song_id
  LEFT JOIN artists ar ON ar.id = sm.artist_id
  LEFT JOIN artists aa ON aa.id = sm.album_artist_id
  LEFT JOIN albums al ON al.id = sm.album_id
), entries AS (
  SELECT 'artist' AS kind, a.id, COALESCE(a.name, s.artist) AS name,
    '' AS artist, '' AS album, s.id AS song, s.plays, s.has_art,
    CASE WHEN a.image_r2_key IS NOT NULL THEN 'ar-' || a.id ELSE s.id END AS cover
  FROM songs s
  LEFT JOIN song_artists sa ON sa.song_id = s.id
  LEFT JOIN artists a ON a.id = COALESCE(sa.artist_id, s.artist_id)
  WHERE COALESCE(a.name, s.artist) <> ''
  UNION ALL
  SELECT 'album', album_id, album, album_artist, album, id, plays, has_art,
    CASE WHEN album_art THEN
      CASE WHEN album_id LIKE 'al-%' THEN album_id ELSE 'al-' || album_id END
      ELSE id END
  FROM songs WHERE album <> ''
  UNION ALL
  SELECT 'track', id, title, artist, album, id, plays, has_art, id FROM songs
), grouped AS (
  SELECT *, SUM(plays) OVER entity AS listens,
    ROW_NUMBER() OVER (entity ORDER BY has_art DESC, plays DESC, song) AS representative
  FROM entries
  WINDOW entity AS (PARTITION BY kind, id, CASE WHEN id IS NULL THEN json_array(name, artist, album) END)
), ranked AS (
  SELECT kind, id, name, artist, album, cover, listens AS plays,
    COUNT(*) OVER (PARTITION BY kind) AS total,
    ROW_NUMBER() OVER (PARTITION BY kind ORDER BY listens DESC, name COLLATE NOCASE, artist, id) AS position
  FROM grouped WHERE representative = 1
)
SELECT *, CASE WHEN kind = 'track' THEN EXISTS (
  SELECT 1 FROM song_instances si WHERE si.master_id = ranked.id AND si.missing = 0
) ELSE 0 END AS playable
FROM ranked WHERE position <= 10 ORDER BY kind, position`;

export interface ListeningRank {
  kind: "artist" | "album" | "track";
  id: string | null;
  name: string;
  artist: string;
  album: string;
  cover: string | null;
  plays: number;
  total: number;
  playable: number;
}
