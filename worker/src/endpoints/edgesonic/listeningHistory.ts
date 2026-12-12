// SPDX-License-Identifier: AGPL-3.0-or-later
import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import type { User } from "../../types/entities";
import { ensureListeningHistory } from "../../utils/listeningHistory";

export const listeningHistoryRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

listeningHistoryRoutes.get("/listening-history", permissionMiddleware("browse"), async (c) => {
  const db = c.env.DB;
  const username = c.get("user").username;
  const timeParam = c.req.query("beforeTime");
  const idParam = c.req.query("beforeId");
  const beforeTime = timeParam === undefined ? null : Number(timeParam);
  const beforeId = idParam === undefined ? null : Number(idParam);
  if ((beforeTime === null) !== (beforeId === null) || (beforeTime !== null && (!Number.isSafeInteger(beforeTime) || !Number.isSafeInteger(beforeId) || beforeId! < 1))) return c.json({ error: "Invalid cursor" }, 400);
  await ensureListeningHistory(db);
  const now = Math.floor(Date.now() / 1000);
  const statements = [
    db.prepare("SELECT enabled FROM listening_history_settings WHERE username = ?").bind(username),
    db.prepare(`SELECT e.id, e.song_id, e.played_at, e.title, e.artist, e.album,
      CASE WHEN e.song_id IS NOT NULL AND EXISTS (SELECT 1 FROM song_instances si WHERE si.master_id = e.song_id AND si.missing = 0) THEN 1 ELSE 0 END AS playable
      FROM listening_history_events e WHERE e.username = ?
      AND (? IS NULL OR e.played_at < ? OR (e.played_at = ? AND e.id < ?))
      ORDER BY e.played_at DESC, e.id DESC LIMIT 51`).bind(username, beforeTime, beforeTime, beforeTime, beforeId),
    db.prepare(`SELECT SUM(CASE WHEN played_at >= ? THEN 1 ELSE 0 END) AS plays7, COUNT(*) AS plays30
      FROM listening_history_events WHERE username = ? AND played_at >= ? AND played_at <= ?`).bind(now - 7 * 86400, username, now - 30 * 86400, now),
    db.prepare(`SELECT artist, COUNT(*) AS plays FROM listening_history_events
      WHERE username = ? AND played_at >= ? AND played_at <= ? AND artist <> ''
      GROUP BY artist ORDER BY plays DESC, artist COLLATE NOCASE LIMIT 1`).bind(username, now - 7 * 86400, now),
    db.prepare(`SELECT artist, COUNT(*) AS plays FROM listening_history_events
      WHERE username = ? AND played_at >= ? AND played_at <= ? AND artist <> ''
      GROUP BY artist ORDER BY plays DESC, artist COLLATE NOCASE LIMIT 1`).bind(username, now - 30 * 86400, now),
  ];
  const result = await db.batch(statements);
  const setting = result[0].results[0] as { enabled: number } | undefined;
  const rows = result[1].results as Array<{ id: number; song_id: string | null; played_at: number; title: string; artist: string; album: string; playable: number }>;
  const visible = rows.slice(0, 50);
  const last = visible[visible.length - 1];
  const counts = result[2].results[0] as { plays7: number | null; plays30: number };
  return c.json({
    enabled: setting?.enabled === 1,
    events: visible.map((row) => ({ id: row.id, songId: row.song_id, playedAt: row.played_at, title: row.title, artist: row.artist, album: row.album, playable: row.playable === 1 })),
    next: rows.length > 50 && last ? { beforeTime: last.played_at, beforeId: last.id } : null,
    stats: { plays7: counts.plays7 ?? 0, plays30: counts.plays30, artist7: result[3].results[0] ?? null, artist30: result[4].results[0] ?? null },
  });
});

listeningHistoryRoutes.post("/listening-history/settings", permissionMiddleware("edit_annotations"), async (c) => {
  const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== "boolean") return c.json({ error: "Invalid setting" }, 400);
  await ensureListeningHistory(c.env.DB);
  await c.env.DB.prepare(`INSERT INTO listening_history_settings (username, enabled) VALUES (?, ?)
    ON CONFLICT(username) DO UPDATE SET enabled = excluded.enabled, revision = listening_history_settings.revision + 1`).bind(c.get("user").username, body.enabled ? 1 : 0).run();
  return c.json({ ok: true, enabled: body.enabled });
});

listeningHistoryRoutes.post("/listening-history/clear", permissionMiddleware("edit_annotations"), async (c) => {
  await ensureListeningHistory(c.env.DB);
  const username = c.get("user").username;
  const body = await c.req.json().catch(() => null) as { cutoff?: unknown } | null;
  if (body?.cutoff !== undefined && (!Number.isSafeInteger(body.cutoff) || (body.cutoff as number) < 0)) return c.json({ error: "Invalid cutoff" }, 400);
  const newest = body?.cutoff === undefined
    ? await c.env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS cutoff FROM listening_history_events WHERE username = ?").bind(username).first<{ cutoff: number }>()
    : null;
  const cutoff = body?.cutoff === undefined ? newest?.cutoff ?? 0 : body.cutoff as number;
  const result = await c.env.DB.prepare(`DELETE FROM listening_history_events WHERE username = ? AND id IN (
    SELECT id FROM listening_history_events WHERE username = ? AND id <= ? LIMIT 500
  )`).bind(username, username, cutoff).run();
  const deleted = result.meta.changes;
  return c.json({ ok: true, deleted, done: deleted < 500, cutoff });
});
