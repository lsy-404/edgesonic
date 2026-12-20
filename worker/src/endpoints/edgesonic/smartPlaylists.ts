// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import type { User } from "../../types/entities";
import { mapSong } from "../../types/subsonic";
import { createQueries } from "../../db/queries";
import { ensureSmartPlaylists, getSmartPlaylist, querySmartPlaylist, validateSmartPlaylistRules, type SmartPlaylistRow } from "../../utils/smartPlaylists";

export const smartPlaylistRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

smartPlaylistRoutes.get("/smart-playlists", permissionMiddleware("browse"), async (c) => {
  await ensureSmartPlaylists(c.env.DB);
  const rows = await c.env.DB.prepare("SELECT * FROM smart_playlists WHERE owner = ? ORDER BY updated_at DESC, id").bind(c.get("user").username).all<SmartPlaylistRow>();
  return c.json({ playlists: rows.results.map((row) => ({ ...row, rules: JSON.parse(row.rules) })) });
});

smartPlaylistRoutes.post("/smart-playlists/preview", permissionMiddleware("browse"), async (c) => {
  const body = await c.req.json().catch(() => null) as { rules?: unknown } | null;
  const rules = validateSmartPlaylistRules(body?.rules);
  if (!rules) return c.json({ error: "Invalid rules" }, 400);
  const songs = await querySmartPlaylist(c.env.DB, c.get("user").username, rules);
  const annotations = await createQueries(c.env.DB).getAnnotationsMap(c.get("user").username, "song", songs.map((song) => song.id));
  return c.json({ songs: songs.map((song) => {
    const item = mapSong(song, song.album_id, annotations.get(`song:${song.id}`));
    return { id: item.id, title: item.title, artist: item.artist, artistId: item.artistId, artists: item.artists, album: item.album, coverArt: item.coverArt, duration: item.duration, starred: !!item.starred };
  }) });
});

smartPlaylistRoutes.post("/smart-playlists", permissionMiddleware("manage_playlists"), async (c) => {
  const body = await c.req.json().catch(() => null) as { id?: unknown; name?: unknown; rules?: unknown } | null;
  const rules = validateSmartPlaylistRules(body?.rules);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 200 || !rules || (body?.id !== undefined && typeof body.id !== "string")) return c.json({ error: "Invalid playlist" }, 400);
  await ensureSmartPlaylists(c.env.DB);
  const owner = c.get("user").username;
  const id = body?.id as string | undefined;
  const now = Math.floor(Date.now() / 1000);
  if (id) {
    if (!await getSmartPlaylist(c.env.DB, owner, id)) return c.json({ error: "Playlist not found" }, 404);
    await c.env.DB.prepare("UPDATE smart_playlists SET name = ?, rules = ?, updated_at = ? WHERE id = ? AND owner = ?").bind(name, JSON.stringify(rules), now, id, owner).run();
    return c.json({ id });
  }
  const newId = `smart-${crypto.randomUUID()}`;
  await c.env.DB.prepare("INSERT INTO smart_playlists (id, owner, name, rules, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(newId, owner, name, JSON.stringify(rules), now, now).run();
  return c.json({ id: newId });
});

smartPlaylistRoutes.post("/smart-playlists/delete", permissionMiddleware("manage_playlists"), async (c) => {
  const body = await c.req.json().catch(() => null) as { id?: unknown } | null;
  if (typeof body?.id !== "string") return c.json({ error: "Invalid playlist" }, 400);
  await ensureSmartPlaylists(c.env.DB);
  const result = await c.env.DB.prepare("DELETE FROM smart_playlists WHERE id = ? AND owner = ?").bind(body.id, c.get("user").username).run();
  if (!result.meta.changes) return c.json({ error: "Playlist not found" }, 404);
  return c.json({ ok: true });
});
