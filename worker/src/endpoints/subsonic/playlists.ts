// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import { Hono } from "hono";
import { isSmartPlaylistId } from "../../../../shared/smartPlaylists";
import { createQueries } from "../../db/queries";
import { subsonicOK } from "../../utils/xml";
import { mapPlaylist, mapPlaylistDetail, mapSong } from "../../types/subsonic";
import { permissionMiddleware, subsonicError } from "../../auth";
import { hasPermission } from "../../utils/permissions";
import { pushPlaylistUpsert, pushPlaylistDeleted } from "../../utils/peerSync";
import type { User } from "../../types/entities";
import { ensureSmartPlaylists, getSmartPlaylist, prepareSmartPlaylistQuery, querySmartPlaylist, smartPlaylistAsPlaylist, validateSmartPlaylistRules, type SmartPlaylistRow } from "../../utils/smartPlaylists";

export const playlistsRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

const XML = { "Content-Type": "application/xml; charset=UTF-8" } as const;
const attrs = (o: object) => ({ _attributes: o as Record<string, string | number | boolean | undefined> });

// ============================================================================
// Multi-value param helper — Subsonic clients send repeated keys as either
// query params (?songId=A&songId=B) or form fields (POST).
// ============================================================================
async function readMulti(c: import("hono").Context, name: string): Promise<string[]> {
  const fromQuery = c.req.queries(name);
  if (fromQuery && fromQuery.length > 0) return fromQuery.filter((v) => v !== "");

  if (c.req.method === "POST") {
    try {
      const body = await c.req.parseBody({ all: true });
      const raw = body[name];
      if (raw === undefined) return [];
      if (Array.isArray(raw)) return raw.map((v) => String(v)).filter((v) => v !== "");
      return [String(raw)].filter((v) => v !== "");
    } catch {
      return [];
    }
  }
  return [];
}

async function readField(c: import("hono").Context, name: string): Promise<string | undefined> {
  const fromQuery = c.req.query(name);
  if (fromQuery !== undefined) return fromQuery;
  if (c.req.method === "POST") {
    try {
      const body = await c.req.parseBody();
      const raw = body[name];
      if (raw === undefined) return undefined;
      return Array.isArray(raw) ? String(raw[0]) : String(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function bool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
}

// ============================================================================
// /rest/getPlaylists — list playlists visible to the caller
// ============================================================================
const getPlaylistsHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => {
  const user = c.get("user");
  const queries = createQueries(c.env.DB);
  // `username` param: callers with view_all_users_items (admin default) may
  // inspect another user's playlists. Everyone else silently falls back to
  // their own list — this replaces the older `user.level === 3` check.
  const username = c.req.query("username");
  let target = user.username;
  if (username && username !== user.username) {
    const canAll = await hasPermission(c.env, user, "view_all_users_items");
    if (canAll) target = username;
  }

  const rows = await queries.getPlaylistsForUser(target);
  await ensureSmartPlaylists(c.env.DB);
  const smart = await c.env.DB.prepare("SELECT * FROM smart_playlists WHERE owner = ? ORDER BY updated_at DESC, id").bind(user.username).all<SmartPlaylistRow>();
  const validSmart = target === user.username ? smart.results.flatMap((row) => {
    const rules = validateSmartPlaylistRules(JSON.parse(row.rules));
    return rules ? [{ row, rules }] : [];
  }) : [];
  const results = validSmart.length ? await c.env.DB.batch<{ song_count: number; duration: number }>(validSmart.map(({ rules }) => prepareSmartPlaylistQuery(c.env.DB, user.username, rules, true))) : [];
  const smartRows = validSmart.map(({ row }, index) => ({ ...smartPlaylistAsPlaylist(row, []), song_count: results[index].results[0].song_count, duration: results[index].results[0].duration }));
  return c.text(
    subsonicOK({
      playlists: {
        playlist: [...rows, ...smartRows].map((r) => attrs(mapPlaylist(r))),
      },
    }),
    200, XML
  );
};

// ============================================================================
// /rest/getPlaylist — playlist detail + entries
// ============================================================================
const getPlaylistHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => {
  const user = c.get("user");
  const id = c.req.query("id");
  if (!id) return c.text(subsonicError(10, "Required parameter 'id' missing"), 400, XML);

  const queries = createQueries(c.env.DB);
  if (isSmartPlaylistId(id)) {
    await ensureSmartPlaylists(c.env.DB);
    const row = await getSmartPlaylist(c.env.DB, user.username, id);
    if (!row) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
    const rules = validateSmartPlaylistRules(JSON.parse(row.rules));
    if (!rules) return c.text(subsonicError(0, "Invalid playlist rules"), 500, XML);
    const songs = await querySmartPlaylist(c.env.DB, user.username, rules);
    const annotations = await queries.getAnnotationsMap(user.username, "song", songs.map((song) => song.id));
    const playlist = smartPlaylistAsPlaylist(row, songs);
    const entries = songs.map((song) => mapSong(song, song.album_id, annotations.get(`song:${song.id}`)));
    return c.text(subsonicOK({ playlist: { _attributes: mapPlaylist(playlist) as unknown as Record<string, string | number | boolean | undefined>, entry: entries.map((entry) => attrs(entry)) } }), 200, XML);
  }
  const playlist = await queries.getPlaylistById(id);
  if (!playlist) return c.text(subsonicError(70, "Playlist not found"), 404, XML);

  // pre-existing `user.level !== 3` check).
  if (playlist.owner !== user.username && !playlist.public) {
    const canAll = await hasPermission(c.env, user, "view_all_users_items");
    if (!canAll) {
      return c.text(subsonicError(50, "Not authorized to view this playlist"), 403, XML);
    }
  }

  const songs = await queries.getPlaylistSongs(id);
  const songAnn = await queries.getAnnotationsMap(user.username, "song", songs.map((s) => s.id));
  const detail = mapPlaylistDetail(playlist, songs, songAnn);
  return c.text(
    subsonicOK({
      playlist: {
        _attributes: detail.attrs as unknown as Record<string, string | number | boolean | undefined>,
        entry: detail.entries.map((e) => attrs(e)),
      },
    }),
    200, XML
  );
};

// ============================================================================
// /rest/createPlaylist
// - With `playlistId`: replace contents (clear + reinsert songIds in order)
// - With `name`: create new playlist owned by caller, optional songIds
// ============================================================================
const createPlaylistHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => {
  const user = c.get("user");
  const playlistId = await readField(c, "playlistId");
  const name = await readField(c, "name");
  const songIds = await readMulti(c, "songId");

  const queries = createQueries(c.env.DB);

  if (playlistId) {
    if (isSmartPlaylistId(playlistId)) return c.text(subsonicError(50, "Smart playlists are read-only"), 403, XML);
    const existing = await queries.getPlaylistById(playlistId);
    if (!existing) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
    if (existing.owner !== user.username) {
      const canAll = await hasPermission(c.env, user, "view_all_users_items");
      if (!canAll) {
        return c.text(subsonicError(50, "Not authorized to modify this playlist"), 403, XML);
      }
    }
    await queries.replacePlaylistSongs(playlistId, songIds);
    if (name) {
      await queries.updatePlaylistMeta(playlistId, { name });
    }
    if (existing.owner === user.username) {
      c.executionCtx.waitUntil(pushPlaylistUpsert(c.env.DB, user.username, playlistId).catch(() => {}));
    }
    const updated = await queries.getPlaylistById(playlistId);
    const songs = await queries.getPlaylistSongs(playlistId);
    if (!updated) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
    const songAnn = await queries.getAnnotationsMap(user.username, "song", songs.map((s) => s.id));
    const detail = mapPlaylistDetail(updated, songs, songAnn);
    return c.text(
      subsonicOK({
        playlist: {
          _attributes: detail.attrs as unknown as Record<string, string | number | boolean | undefined>,
          entry: detail.entries.map((e) => attrs(e)),
        },
      }),
      200, XML
    );
  }

  if (!name) {
    return c.text(subsonicError(10, "Required parameter 'name' or 'playlistId' missing"), 400, XML);
  }

  const newId = crypto.randomUUID().substring(0, 12);
  await queries.createPlaylist({ id: newId, name, owner: user.username, songIds });
  c.executionCtx.waitUntil(pushPlaylistUpsert(c.env.DB, user.username, newId).catch(() => {}));
  const created = await queries.getPlaylistById(newId);
  if (!created) return c.text(subsonicError(0, "Playlist creation failed"), 500, XML);
  const songs = await queries.getPlaylistSongs(newId);
  const songAnn = await queries.getAnnotationsMap(user.username, "song", songs.map((s) => s.id));
  const detail = mapPlaylistDetail(created, songs, songAnn);
  return c.text(
    subsonicOK({
      playlist: {
        _attributes: detail.attrs as unknown as Record<string, string | number | boolean | undefined>,
        entry: detail.entries.map((e) => attrs(e)),
      },
    }),
    200, XML
  );
};

// ============================================================================
// /rest/updatePlaylist — partial update on an existing playlist
// ============================================================================
const updatePlaylistHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => {
  const user = c.get("user");
  const playlistId = await readField(c, "playlistId");
  if (!playlistId) return c.text(subsonicError(10, "Required parameter 'playlistId' missing"), 400, XML);
  if (isSmartPlaylistId(playlistId)) return c.text(subsonicError(50, "Smart playlists are read-only"), 403, XML);

  const queries = createQueries(c.env.DB);
  const existing = await queries.getPlaylistById(playlistId);
  if (!existing) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
  if (existing.owner !== user.username) {
    const canAll = await hasPermission(c.env, user, "view_all_users_items");
    if (!canAll) {
      return c.text(subsonicError(50, "Not authorized to modify this playlist"), 403, XML);
    }
  }

  const name = await readField(c, "name");
  const comment = await readField(c, "comment");
  const publicVal = bool(await readField(c, "public"));
  const songIdsToAdd = await readMulti(c, "songIdToAdd");
  const rawIndices = await readMulti(c, "songIndexToRemove");
  const indices = rawIndices
    .map((s) => parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n >= 0);

  await queries.updatePlaylistMeta(playlistId, {
    name: name ?? undefined,
    comment: comment === undefined ? undefined : (comment === "" ? null : comment),
    isPublic: publicVal,
  });
  if (indices.length > 0) {
    await queries.removeSongsFromPlaylist(playlistId, indices);
  }
  if (songIdsToAdd.length > 0) {
    await queries.addSongsToPlaylist(playlistId, songIdsToAdd);
  }

  if (existing.owner === user.username) {
    c.executionCtx.waitUntil(pushPlaylistUpsert(c.env.DB, user.username, playlistId).catch(() => {}));
  }

  return c.text(subsonicOK({}), 200, XML);
};

// ============================================================================
// /rest/deletePlaylist — owner or admin (level 3)
// ============================================================================
const deletePlaylistHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => {
  const user = c.get("user");
  const id = await readField(c, "id");
  if (!id) return c.text(subsonicError(10, "Required parameter 'id' missing"), 400, XML);
  if (isSmartPlaylistId(id)) return c.text(subsonicError(50, "Smart playlists are read-only"), 403, XML);

  const queries = createQueries(c.env.DB);
  const existing = await queries.getPlaylistById(id);
  if (!existing) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
  if (existing.owner !== user.username) {
    const canAll = await hasPermission(c.env, user, "view_all_users_items");
    if (!canAll) {
      return c.text(subsonicError(50, "Not authorized to delete this playlist"), 403, XML);
    }
  }

  await queries.deletePlaylist(id);
  // Outbound peer sync: pass through the playlist's pre-deletion owner/public
  // so the scope filter decides whether to propagate.
  {
    const ownerIsLocalUser = existing.owner === user.username;
    const wasPublic = existing.public === 1;
    if (ownerIsLocalUser || wasPublic) {
      c.executionCtx.waitUntil(
        pushPlaylistDeleted(c.env.DB, user.username, existing.name, ownerIsLocalUser, wasPublic).catch(() => {}),
      );
    }
  }
  return c.text(subsonicOK({}), 200, XML);
};

const movePlaylistSongHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User; authMethod: string; authSource?: string } }>) => {
  if (c.get("authMethod") !== "session" || c.get("authSource") !== "cookie") return c.text(subsonicError(50, "Browser session required"), 403, XML);
  const body = await c.req.json().catch(() => null) as { id?: unknown; from?: unknown; to?: unknown; expectedIds?: unknown } | null;
  if (typeof body?.id !== "string" || isSmartPlaylistId(body.id) || !Number.isSafeInteger(body.from) || !Number.isSafeInteger(body.to) || (body.from as number) < 0 || (body.to as number) < 0 || Math.abs((body.from as number) - (body.to as number)) !== 1 || !Array.isArray(body.expectedIds) || body.expectedIds.length > 100000 || body.expectedIds.some((id: unknown) => typeof id !== "string" || id.length > 200)) return c.text(subsonicError(10, "Invalid playlist move"), 400, XML);
  const user = c.get("user");
  const queries = createQueries(c.env.DB);
  const playlist = await queries.getPlaylistById(body.id);
  if (!playlist || playlist.owner !== user.username) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
  const moved = await queries.swapVisiblePlaylistSongs(body.id, user.username, body.from as number, body.to as number, body.expectedIds as string[]);
  if (!moved) return c.text(subsonicError(0, "Playlist changed; reload and try again"), 409, XML);
  c.executionCtx.waitUntil(pushPlaylistUpsert(c.env.DB, user.username, body.id).catch(() => {}));
  return c.text(subsonicOK({}), 200, XML);
};

playlistsRoutes.post("/movePlaylistSong", permissionMiddleware("manage_playlists"), movePlaylistSongHandler);
const removePlaylistSongHandler = async (c: import("hono").Context<{ Bindings: Env; Variables: { user: User; authMethod: string; authSource?: string } }>) => {
  if (c.get("authMethod") !== "session" || c.get("authSource") !== "cookie") return c.text(subsonicError(50, "Browser session required"), 403, XML);
  const body = await c.req.json().catch(() => null) as { id?: unknown; index?: unknown; expectedIds?: unknown } | null;
  if (typeof body?.id !== "string" || isSmartPlaylistId(body.id) || !Number.isSafeInteger(body.index) || (body.index as number) < 0 || !Array.isArray(body.expectedIds) || body.expectedIds.length > 100000 || body.expectedIds.some((id: unknown) => typeof id !== "string" || id.length > 200)) return c.text(subsonicError(10, "Invalid playlist removal"), 400, XML);
  const user = c.get("user");
  const queries = createQueries(c.env.DB);
  const playlist = await queries.getPlaylistById(body.id);
  if (!playlist || playlist.owner !== user.username) return c.text(subsonicError(70, "Playlist not found"), 404, XML);
  const removed = await queries.removeVisiblePlaylistSong(body.id, user.username, body.index as number, body.expectedIds as string[]);
  if (!removed) return c.text(subsonicError(0, "Playlist changed; reload and try again"), 409, XML);
  c.executionCtx.waitUntil(pushPlaylistUpsert(c.env.DB, user.username, body.id).catch(() => {}));
  return c.text(subsonicOK({}), 200, XML);
};

playlistsRoutes.post("/removePlaylistSong", permissionMiddleware("manage_playlists"), removePlaylistSongHandler);


// ============================================================================
// Route registration — Subsonic clients hit both `/rest/<name>` and the
// `.view` legacy suffix. Each handler is bound to both forms × {GET, POST}.
// ============================================================================
function register(
  path: string,
  middleware: ReturnType<typeof permissionMiddleware> | null,
  handler: (c: import("hono").Context<{ Bindings: Env; Variables: { user: User } }>) => Promise<Response>,
) {
  const paths = [`/${path}`, `/${path}.view`];
  for (const p of paths) {
    if (middleware) {
      playlistsRoutes.get(p, middleware, handler);
      playlistsRoutes.post(p, middleware, handler);
    } else {
      playlistsRoutes.get(p, handler);
      playlistsRoutes.post(p, handler);
    }
  }
}

// getPlaylists / getPlaylist are read-only; gated by browse via authMiddleware (Subsonic standard).
register("getPlaylists", null, getPlaylistsHandler);
register("getPlaylist", null, getPlaylistHandler);
register("createPlaylist", permissionMiddleware("manage_playlists"), createPlaylistHandler);
register("updatePlaylist", permissionMiddleware("manage_playlists"), updatePlaylistHandler);
register("deletePlaylist", permissionMiddleware("manage_playlists"), deletePlaylistHandler);
