// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import { listeningRankings, type ListeningRank } from "../../utils/listeningRankings";
import type { User } from "../../types/entities";

export const listeningHistoryRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

listeningHistoryRoutes.get("/listening-history", permissionMiddleware("browse"), async (c) => {
  const db = c.env.DB;
  const username = c.get("user").username;
  const timeParam = c.req.query("beforeTime");
  const idParam = c.req.query("beforeId");
  const beforeTime = timeParam === undefined ? null : Number(timeParam);
  const beforeId = idParam === undefined ? null : Number(idParam);
  if ((beforeTime === null) !== (beforeId === null) || (beforeTime !== null && (!Number.isSafeInteger(beforeTime) || !Number.isSafeInteger(beforeId) || beforeId! < 1))) return c.json({ error: "Invalid cursor" }, 400);
  const today = Math.floor(Date.now() / 86400000);
  const statements = [
    db.prepare("SELECT enabled FROM listening_history_settings WHERE username = ?").bind(username),
    db.prepare(`SELECT e.id, e.song_id, e.played_at, e.title, e.artist, e.album, e.source, e.user_agent,
      CASE WHEN e.song_id IS NOT NULL AND EXISTS (SELECT 1 FROM song_instances si WHERE si.master_id = e.song_id AND si.missing = 0) THEN 1 ELSE 0 END AS playable
      FROM listening_history_events e WHERE e.username = ?
      ${beforeTime === null ? "" : "AND (e.played_at, e.id) < (?, ?)"}
      ORDER BY e.played_at DESC, e.id DESC LIMIT 51`).bind(username, ...(beforeTime === null ? [] : [beforeTime, beforeId])),
    db.prepare(`SELECT SUM(CASE WHEN day >= ? THEN plays ELSE 0 END) AS plays7, COALESCE(SUM(plays), 0) AS plays30
      FROM listening_summary WHERE username = ? AND day BETWEEN ? AND ?`).bind(today - 6, username, today - 29, today),
    ...[7, 30].map(days => db.prepare(`SELECT artist, SUM(plays) AS plays FROM listening_summary
      WHERE username = ? AND day BETWEEN ? AND ? AND artist <> ''
      GROUP BY artist ORDER BY plays DESC, artist COLLATE NOCASE, artist LIMIT 1`).bind(username, today - days + 1, today)),
  ];
  const result = await db.batch(statements);
  const setting = result[0].results[0] as { enabled: number } | undefined;
  const rows = result[1].results as Array<{ id: number; song_id: string | null; played_at: number; title: string; artist: string; album: string; source: string; user_agent: string | null; playable: number }>;
  const visible = rows.slice(0, 50);
  const last = visible[visible.length - 1];
  const counts = result[2].results[0] as { plays7: number | null; plays30: number };
  return c.json({
    enabled: setting?.enabled === 1,
    events: visible.map((row) => ({ id: row.id, songId: row.song_id, playedAt: row.played_at, title: row.title, artist: row.artist, album: row.album, source: row.source, userAgent: row.user_agent, playable: row.playable === 1 })),
    next: rows.length > 50 && last ? { beforeTime: last.played_at, beforeId: last.id } : null,
    stats: { plays7: counts.plays7 ?? 0, plays30: counts.plays30, artist7: result[3].results[0] ?? null, artist30: result[4].results[0] ?? null },
  });
});

listeningHistoryRoutes.get("/listening-history/analysis", permissionMiddleware("browse"), async (c) => {
  const period = c.req.query("period") ?? "";
  if (!/^[1-9]\d{3}(-(0[1-9]|1[0-2]))?$/.test(period)) return c.json({ error: "Invalid period" }, 400);
  const [year, month] = period.split("-").map(Number);
  const start = Date.UTC(year, month ? month - 1 : 0, 1) / 86400000;
  const end = Date.UTC(year, month || 12, 1) / 86400000;
  const db = c.env.DB;
  const args = [c.get("user").username, start, end];
  const [daily, rankings] = await db.batch([
    db.prepare(`SELECT day, SUM(plays) AS plays FROM listening_summary
      WHERE username = ? AND day >= ? AND day < ? GROUP BY day`).bind(...args),
    db.prepare(listeningRankings).bind(...args),
  ]);
  const rows = rankings.results as ListeningRank[];
  const topArtists = rows.filter(row => row.kind === "artist");
  const topAlbums = rows.filter(row => row.kind === "album");
  const topTracks = rows.filter(row => row.kind === "track");
  const trend = Array.from({ length: month ? end - start : 12 }, (_, i) => ({
    bucket: period + "-" + String(i + 1).padStart(2, "0"), plays: 0,
  }));
  let plays = 0;
  for (const row of daily.results as Array<{ day: number; plays: number }>) {
    const index = month ? row.day - start : new Date(row.day * 86400000).getUTCMonth();
    trend[index].plays += row.plays;
    plays += row.plays;
  }
  return c.json({
    period, plays, activeDays: daily.results.length, trend,
    artists: topArtists[0]?.total ?? 0, albums: topAlbums[0]?.total ?? 0, tracks: topTracks[0]?.total ?? 0,
    topArtists: topArtists.map(({ id, name, plays, cover }) => ({ id, artist: name, plays, coverArt: cover })),
    topAlbums: topAlbums.map(({ id, album, artist, plays, cover }) => ({ id, album, artist, plays, coverArt: cover })),
    topTracks: topTracks.map(({ id, name, artist, album, plays, cover, playable }) =>
      ({ id, title: name, artist, album, plays, coverArt: cover, playable: playable === 1 })),
  });
});

listeningHistoryRoutes.post("/listening-history/settings", permissionMiddleware("edit_annotations"), async (c) => {
  const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== "boolean") return c.json({ error: "Invalid setting" }, 400);
  await c.env.DB.prepare(`INSERT INTO listening_history_settings (username, enabled) VALUES (?, ?)
    ON CONFLICT(username) DO UPDATE SET enabled = excluded.enabled, revision = listening_history_settings.revision + 1`).bind(c.get("user").username, body.enabled ? 1 : 0).run();
  return c.json({ ok: true, enabled: body.enabled });
});

listeningHistoryRoutes.post("/listening-history/clear", permissionMiddleware("edit_annotations"), async (c) => {
  const username = c.get("user").username;
  const body = await c.req.json().catch(() => null) as { cutoff?: unknown } | null;
  if (body?.cutoff !== undefined && (!Number.isSafeInteger(body.cutoff) || (body.cutoff as number) < 0)) return c.json({ error: "Invalid cutoff" }, 400);
  const newest = body?.cutoff === undefined
    ? await c.env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS cutoff FROM listening_history_events WHERE username = ?").bind(username).first<{ cutoff: number }>()
    : null;
  const cutoff = body?.cutoff === undefined ? newest?.cutoff ?? 0 : body.cutoff as number;
  const result = await c.env.DB.prepare(`DELETE FROM listening_history_events WHERE username = ? AND id IN (
    SELECT id FROM listening_history_events WHERE username = ? AND id <= ? LIMIT 500
  ) RETURNING id`).bind(username, username, cutoff).all();
  const deleted = result.results.length;
  return c.json({ ok: true, deleted, done: deleted < 500, cutoff });
});
