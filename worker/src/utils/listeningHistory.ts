// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
export interface ScrobbleSubmission { id: string; time: number }

export async function getListeningHistoryRevision(db: D1Database, username: string): Promise<number | null> {
  const setting = await db.prepare("SELECT revision FROM listening_history_settings WHERE username = ? AND enabled = 1").bind(username).first<{ revision: number }>();
  return setting?.revision ?? null;
}

export function prepareListeningEvents(
  db: D1Database, username: string, submissions: ScrobbleSubmission[], revision: number,
  source: "browser" | "client", userAgent: string | null, playId?: string,
) {
  return db.prepare(`INSERT INTO listening_history_events (username, song_id, played_at, title, artist, album, source, user_agent)
    SELECT setting.username, sm.id, CAST(json_extract(item.value, '$.time') AS INTEGER), sm.title,
      COALESCE((SELECT group_concat(name, ', ') FROM (
        SELECT sar.name FROM song_artists sa JOIN artists sar ON sar.id = sa.artist_id
        WHERE sa.song_id = sm.id ORDER BY sa.position
      )), ar.name, ''), COALESCE(al.name, ''), ?, ?
    FROM listening_history_settings setting CROSS JOIN json_each(?) item
    JOIN song_masters sm ON sm.id = json_extract(item.value, '$.id')
    LEFT JOIN artists ar ON ar.id = sm.artist_id LEFT JOIN albums al ON al.id = sm.album_id
    WHERE setting.username = ? AND setting.enabled = 1 AND setting.revision = ?
      ${playId ? "AND NOT EXISTS (SELECT 1 FROM listening_receipts WHERE username = ? AND play_id = ?)" : ""}`)
    .bind(source, userAgent, JSON.stringify(submissions), username, revision, ...(playId ? [username, playId] : []));
}
