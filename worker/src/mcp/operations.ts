// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import type { McpPrincipal } from "./context";
import { withMcpPrincipal } from "./context";
import { xmlToJson } from "../middleware/format";

export type AppDispatch = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

const routes: Record<string, string> = {
  "POST /edgesonic/transcode/start": "mcp:write",
  "GET /rest/download": "mcp:read",
  "GET /rest/search3": "mcp:read",
  "GET /rest/getSong": "mcp:read",
  "GET /rest/getAlbum": "mcp:read",
  "GET /rest/getAlbumList2": "mcp:read",
  "GET /rest/getLyricsBySongId": "mcp:read",
  "GET /storage/files/list": "mcp:read",
  "GET /storage/files/song-locations": "mcp:read",
  "POST /storage/files/upload": "mcp:upload",
  "POST /tag/write": "mcp:write",
  "POST /tag/batchWrite": "mcp:write",
  "POST /tag/tidyFolder": "mcp:write",
  "POST /storage/files/move": "mcp:write",
  "POST /storage/files/moveFolder": "mcp:write",
  "POST /storage/files/mkdir": "mcp:write",
  "POST /storage/files/copy": "mcp:write",
  "POST /storage/files/trash": "mcp:delete",
};

const adminPrefixes = ["/edgesonic/", "/storage/", "/tag/", "/rest/"];
// Sign-in, credential, OAuth grant and stored-secret routes would let a token mint or read other credentials.
const adminExcluded = ["/edgesonic/auth/", "/edgesonic/mcp/", "/edgesonic/users/updateSelf", "/edgesonic/features/secrets/"];

function isMcpAdminPath(pathname: string): boolean {
  return adminPrefixes.some(prefix => pathname.startsWith(prefix))
    && !adminExcluded.some(prefix => pathname.startsWith(prefix))
    && !pathname.split("/").some(part => part === "." || part === "..");
}

const subsonicRead = [
  "ping", "getLicense", "getOpenSubsonicExtensions", "getMusicFolders", "getIndexes", "getMusicDirectory", "getGenres",
  "getArtists", "getArtist", "getAlbum", "getSong", "getVideos", "getVideoInfo", "getArtistInfo", "getArtistInfo2",
  "getAlbumInfo", "getAlbumInfo2", "getSimilarSongs", "getSimilarSongs2", "getTopSongs", "getAlbumList", "getAlbumList2",
  "getRandomSongs", "getSongsByGenre", "getNowPlaying", "getStarred", "getStarred2", "search", "search2", "search3",
  "getPlaylists", "getPlaylist", "getPlayQueue", "getLyrics", "getLyricsBySongId", "getBookmarks", "getShares",
  "getPodcasts", "getNewestPodcasts", "getPodcastEpisode", "getInternetRadioStations", "getUser", "getScanStatus",
];
const subsonicWrite = [
  "star", "unstar", "setRating", "scrobble", "createPlaylist", "updatePlaylist", "deletePlaylist", "savePlayQueue",
  "createBookmark", "deleteBookmark", "createShare", "updateShare", "deleteShare",
];
// Personal library features; each route still applies the account's own permissions.
const userRoutes: Array<[method: string, path: string, scope: string]> = [
  ...subsonicRead.map((name): [string, string, string] => ["GET", `/rest/${name}`, "mcp:read"]),
  ...subsonicWrite.map((name): [string, string, string] => ["GET", `/rest/${name}`, "mcp:write"]),
  ["GET", "/edgesonic/listening-history", "mcp:read"],
  ["GET", "/edgesonic/smart-playlists", "mcp:read"],
  ["POST", "/edgesonic/smart-playlists/preview", "mcp:read"],
  ["GET", "/edgesonic/messages", "mcp:read"],
  ["GET", "/edgesonic/stats/library", "mcp:read"],
  ["GET", "/edgesonic/album-display-groups", "mcp:read"],
  ["GET", "/edgesonic/album-display-groups/:id", "mcp:read"],
  ["GET", "/edgesonic/videos", "mcp:read"],
  ["GET", "/edgesonic/videos/links", "mcp:read"],
  ["GET", "/edgesonic/activation/me", "mcp:read"],
  ["GET", "/edgesonic/version", "mcp:read"],
  ["POST", "/edgesonic/listening-history/settings", "mcp:write"],
  ["POST", "/edgesonic/listening-history/clear", "mcp:write"],
  ["POST", "/edgesonic/smart-playlists", "mcp:write"],
  ["POST", "/edgesonic/smart-playlists/delete", "mcp:write"],
  ["POST", "/edgesonic/messages/read", "mcp:write"],
  ["POST", "/edgesonic/messages/dismiss", "mcp:write"],
];
const userRoutePatterns = userRoutes.map(([method, path, scope]) => ({
  method, scope, pattern: new RegExp(`^${path.replace(/:[A-Za-z]+/g, "[^/]+")}$`),
}));

function userRouteScope(method: string, pathname: string): string | undefined {
  const path = pathname.startsWith("/rest/") ? pathname.replace(/\.view$/, "") : pathname;
  return userRoutePatterns.find(route => route.method === method && route.pattern.test(path))?.scope;
}

export function isMcpOperationAllowed(method: string, pathname: string, scopes: readonly string[]): boolean {
  const upper = method.toUpperCase();
  const scope = routes[`${upper} ${pathname}`] ?? userRouteScope(upper, pathname);
  if (scope && scopes.includes(scope)) return true;
  return scopes.includes("mcp:admin") && isMcpAdminPath(pathname);
}

export class McpOperationError extends Error {
  constructor(message: string, readonly status = 400, readonly details?: unknown) { super(message); }
}

export function isStructuredResponse(response: Response): boolean {
  const type = response.headers.get("Content-Type") || "";
  return type.includes("application/json") || type.includes("application/xml");
}

export async function operationResponse(response: Response): Promise<Record<string, unknown>> {
  if (!isStructuredResponse(response)) {
    await response.body?.cancel();
    throw new McpOperationError(`Operation returned HTTP ${response.status}`, response.ok ? 502 : response.status);
  }
  const data = response.headers.get("Content-Type")!.includes("application/json")
    ? await response.json<Record<string, unknown>>()
    : xmlToJson(await response.text());
  const inner = data["subsonic-response"] as Record<string, unknown> | undefined;
  if (!response.ok || data.ok === false || inner?.status === "failed") {
    const error = (inner?.error ?? data.error) as string | { message?: string } | undefined;
    throw new McpOperationError(typeof error === "string" ? error : error?.message || `Operation failed: HTTP ${response.status}`, response.ok ? 400 : response.status, data);
  }
  return inner ?? data;
}

export function dispatchOperation(
  dispatch: AppDispatch, origin: string, env: Env, ctx: ExecutionContext, principal: McpPrincipal,
  method: string, path: string, body?: unknown,
): Promise<Response> {
  const url = new URL(path, origin);
  if (url.origin !== new URL(origin).origin || !isMcpOperationAllowed(method, url.pathname, principal.scopes)) {
    throw new McpOperationError("Operation not authorized", 403);
  }
  url.searchParams.set("f", "json");
  const headers = new Headers();
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const request = new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return Promise.resolve(dispatch(request, withMcpPrincipal(env, principal), ctx));
}

export async function invokeOperation(
  dispatch: AppDispatch, origin: string, env: Env, ctx: ExecutionContext, principal: McpPrincipal,
  method: string, path: string, body?: unknown,
): Promise<Record<string, unknown>> {
  return operationResponse(await dispatchOperation(dispatch, origin, env, ctx, principal, method, path, body));
}
