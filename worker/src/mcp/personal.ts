// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { z } from "zod";
import type { ToolRegistrar } from "./admin";

type Api = (method: string, url: string, body?: unknown) => Promise<Record<string, unknown>>;
type Params = Record<string, string | number | boolean | readonly (string | number)[] | undefined>;

const id = z.string().min(1).max(200);
const ids = z.array(id).max(500);

function rest(method: string, params: Params): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) query.append(key, String(item));
  }
  return `/rest/${method}?${query}`;
}

export function registerPersonalTools(tool: ToolRegistrar, api: Api) {
  tool("get_artist", "mcp:read", ["browse"], "Read an artist and their albums.", z.object({ id }).strict(), a => api("GET", rest("getArtist", a)), true);
  tool("list_albums", "mcp:read", ["browse"], "List albums by newest, recent (played), frequent, random, starred, highest (rated), alphabeticalByName, alphabeticalByArtist, byYear (fromYear/toYear) or byGenre (genre).", z.object({
    type: z.enum(["newest", "recent", "frequent", "random", "starred", "highest", "alphabeticalByName", "alphabeticalByArtist", "byYear", "byGenre"]),
    size: z.number().int().min(1).max(500).default(50), offset: z.number().int().min(0).default(0),
    genre: z.string().max(200).optional(), fromYear: z.number().int().optional(), toYear: z.number().int().optional(),
  }).strict(), a => api("GET", rest("getAlbumList2", a)), true);
  tool("list_genres", "mcp:read", ["browse"], "List genres with song and album counts.", z.object({}).strict(), () => api("GET", rest("getGenres", {})), true);
  tool("get_lyrics", "mcp:read", ["browse"], "Read a song's stored lyrics, including synced lines when available.", z.object({ id }).strict(), a => api("GET", rest("getLyricsBySongId", a)), true);
  tool("get_similar_songs", "mcp:read", ["browse"], "Find playable songs similar to a song, album or artist ID.", z.object({ id, count: z.number().int().min(1).max(200).default(50) }).strict(), a => api("GET", rest("getSimilarSongs2", a)), true);
  tool("get_starred", "mcp:read", ["browse"], "List the songs, albums and artists you starred.", z.object({}).strict(), () => api("GET", rest("getStarred2", {})), true);
  tool("list_playlists", "mcp:read", [], "List playlists you own or that are shared with you.", z.object({}).strict(), () => api("GET", rest("getPlaylists", {})), true);
  tool("get_playlist", "mcp:read", [], "Read a playlist and its songs in order.", z.object({ id }).strict(), a => api("GET", rest("getPlaylist", a)), true);
  tool("get_listening_history", "mcp:read", ["browse"], "Read your listening history, newest first, 50 per page. For the next page pass the returned next.beforeTime and next.beforeId.", z.object({
    beforeTime: z.number().int().nonnegative().optional(), beforeId: z.number().int().positive().optional(),
  }).strict(), a => api("GET", `/edgesonic/listening-history${a.beforeTime === undefined || a.beforeId === undefined ? "" : `?${new URLSearchParams({ beforeTime: String(a.beforeTime), beforeId: String(a.beforeId) })}`}`), true);

  tool("star_items", "mcp:write", ["edit_annotations"], "Star or unstar songs, albums and artists.", z.object({
    star: z.boolean(), songIds: ids.optional(), albumIds: ids.optional(), artistIds: ids.optional(),
  }).strict(), a => api("GET", rest(a.star ? "star" : "unstar", { id: a.songIds, albumId: a.albumIds, artistId: a.artistIds })));
  tool("set_rating", "mcp:write", ["edit_annotations"], "Rate a song, album or artist from 1 to 5; 0 clears the rating.", z.object({ id, rating: z.number().int().min(0).max(5) }).strict(), a => api("GET", rest("setRating", a)));
  tool("create_playlist", "mcp:write", ["manage_playlists"], "Create a playlist from song IDs in order.", z.object({ name: z.string().trim().min(1).max(500), songIds: ids.default([]) }).strict(), a => api("GET", rest("createPlaylist", { name: a.name, songId: a.songIds })));
  tool("update_playlist", "mcp:write", ["manage_playlists"], "Rename a playlist, change its comment or visibility, append songs, or remove songs by zero-based index.", z.object({
    id, name: z.string().trim().min(1).max(500).optional(), comment: z.string().max(2000).optional(), public: z.boolean().optional(),
    addSongIds: ids.optional(), removeIndexes: z.array(z.number().int().min(0)).max(500).optional(),
  }).strict(), a => api("GET", rest("updatePlaylist", { playlistId: a.id, name: a.name, comment: a.comment, public: a.public, songIdToAdd: a.addSongIds, songIndexToRemove: a.removeIndexes })));
  tool("remove_playlist", "mcp:write", ["manage_playlists"], "Delete one of your playlists. Songs are not affected.", z.object({ id }).strict(), a => api("GET", rest("deletePlaylist", a)), false, true);
}
