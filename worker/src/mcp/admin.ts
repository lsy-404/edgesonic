// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { z } from "zod";
import { dispatchOperation, isMcpOperationAllowed, isStructuredResponse, McpOperationError, operationResponse, type AppDispatch } from "./operations";
import type { McpPrincipal } from "./context";

export type AppRoute = { method: string; path: string };
type Run<S extends z.ZodObject> = (args: z.infer<S>) => Promise<Record<string, unknown>>;
export type ToolRegistrar = <S extends z.ZodObject>(name: string, scope: string, required: string[], description: string, schema: S, run: Run<S>, readOnly?: boolean, destructive?: boolean) => void;
type Api = (method: string, url: string, body?: unknown) => Promise<Record<string, unknown>>;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const TEXT_LIMIT = 64 * 1024;
const username = z.string().trim().min(1).max(200);
const queryValue = z.union([z.string().max(2000), z.number(), z.boolean()]);

export function reachableEndpoints(routes: readonly AppRoute[], scopes: readonly string[]): AppRoute[] {
  const seen = new Set<string>();
  const endpoints: AppRoute[] = [];
  for (const route of routes) {
    const method = route.method.toUpperCase();
    if (!(METHODS as readonly string[]).includes(method) || route.path.includes("*") || route.path.endsWith(".view")) continue;
    if (!isMcpOperationAllowed(method, route.path, scopes)) continue;
    const key = `${method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push({ method, path: route.path });
  }
  return endpoints.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

async function endpointResult(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get("Content-Type") || "";
  if (isStructuredResponse(response)) return { status: response.status, data: await operationResponse(response) };
  if (!/^text\/|javascript/.test(contentType)) {
    const bytes = (await response.arrayBuffer()).byteLength;
    if (!response.ok) throw new McpOperationError(`Operation returned HTTP ${response.status}`, response.status);
    return { status: response.status, contentType, bytes, note: "Binary response omitted; use download_file for media." };
  }
  const text = await response.text();
  if (!response.ok) throw new McpOperationError(text.slice(0, 500) || `Operation returned HTTP ${response.status}`, response.status);
  return { status: response.status, contentType, text: text.slice(0, TEXT_LIMIT), truncated: text.length > TEXT_LIMIT };
}

export function registerAdminTools(
  tool: ToolRegistrar, api: Api, routes: () => readonly AppRoute[],
  dispatch: AppDispatch, origin: string, env: Env, ctx: ExecutionContext, principal: McpPrincipal,
) {
  tool("list_api_endpoints", "mcp:read", [], "List the server endpoints call_api can reach with this grant, as method and path. Subsonic reads need mcp:read, personal changes (stars, ratings, playlists, play queue, bookmarks, shares, listening history) need mcp:write, and other management endpoints need mcp:admin. Replace :name segments with a value. Each endpoint still checks the account's own permissions.", z.object({ prefix: z.string().max(200).optional() }).strict(), async a => {
    const endpoints = reachableEndpoints(routes(), principal.scopes).filter(e => !a.prefix || e.path.startsWith(a.prefix));
    return { endpoints, total: endpoints.length };
  }, true);
  tool("call_api", "mcp:read", [], "Call an endpoint listed by list_api_endpoints. Query parameters go in query (Subsonic endpoints take them as GET query, arrays as repeated keys); for methods other than GET, body is sent as JSON. Sign-in, credential, OAuth grant and stored-secret endpoints are not reachable. Returns the HTTP status and the parsed response.", z.object({
    method: z.enum(METHODS), path: z.string().min(1).max(2000).regex(/^\/[^?#]*$/),
    query: z.record(z.string().max(200), z.union([queryValue, z.array(queryValue).max(500)])).optional(), body: z.unknown().optional(),
  }).strict(), async a => {
    if (a.method === "GET" && a.body !== undefined) throw new McpOperationError("GET does not take a body");
    const params = new URLSearchParams(Object.entries(a.query ?? {}).flatMap(([key, value]) => (Array.isArray(value) ? value : [value]).map((item): [string, string] => [key, String(item)])));
    const target = params.size ? `${a.path}?${params}` : a.path;
    const body = a.method === "GET" ? undefined : a.body ?? {};
    return endpointResult(await dispatchOperation(dispatch, origin, env, ctx, principal, a.method, target, body));
  }, false, true);

  tool("list_users", "mcp:admin", ["manage_users"], "List accounts with level, enabled state, email and activation status.", z.object({}).strict(), () => api("GET", "/edgesonic/users/list"), true);
  tool("get_user", "mcp:admin", ["manage_users"], "Read one account.", z.object({ username }).strict(), a => api("GET", `/edgesonic/users/get?${new URLSearchParams({ username: a.username })}`), true);
  tool("update_user", "mcp:admin", ["manage_users"], "Change an account's level (0 guest, 1 user, 2 admin, 3 super admin), enabled state or email. Admin-tier accounts and promotions need a super admin; nobody can promote themselves.", z.object({
    username, level: z.number().int().min(0).max(3).optional(), enabled: z.boolean().optional(), email: z.string().email().max(320).nullable().optional(),
  }).strict(), a => api("POST", "/edgesonic/users/update", { username: a.username, level: a.level, enabled: a.enabled === undefined ? undefined : a.enabled ? 1 : 0, email: a.email }), false, true);
  tool("set_user_activation", "mcp:admin", ["manage_users", "manage_activation"], "Set an account's activation: permanent, until a Unix time in seconds, or disabled. Your own activation cannot be changed.", z.object({
    username, mode: z.enum(["permanent", "until", "disabled"]), until: z.number().int().positive().optional(),
  }).strict(), a => api("POST", "/edgesonic/activation/set", a), false, true);
  tool("revoke_user_access", "mcp:admin", ["manage_users", "manage_activation"], "Sign an account out everywhere (sessions) or remove its Subsonic passwords and API keys (credentials).", z.object({
    username, what: z.enum(["sessions", "credentials"]),
  }).strict(), a => api("POST", a.what === "sessions" ? "/edgesonic/activation/revokeSessions" : "/edgesonic/activation/revokeCredentials", { username: a.username }), false, true);

  tool("list_activation_codes", "mcp:admin", ["manage_users", "manage_activation"], "List activation codes with kind, validity, uses and revocation state.", z.object({}).strict(), () => api("GET", "/edgesonic/activation/codes"), true);
  tool("create_activation_code", "mcp:admin", ["manage_users", "manage_activation"], "Create an activation code. permanent activates for good, duration grants durationDays from redemption, window activates between windowStart and windowEnd (Unix seconds). maxUses defaults to 1.", z.object({
    kind: z.enum(["permanent", "duration", "window"]), durationDays: z.number().int().min(1).max(36500).optional(),
    windowStart: z.number().int().nonnegative().optional(), windowEnd: z.number().int().positive().optional(),
    maxUses: z.number().int().min(1).max(1000000).optional(), note: z.string().max(500).optional(),
  }).strict(), a => api("POST", "/edgesonic/activation/codes", a));
  tool("revoke_activation_code", "mcp:admin", ["manage_users", "manage_activation"], "Revoke an activation code so it can no longer be redeemed.", z.object({ code: z.string().trim().min(1).max(200) }).strict(), a => api("POST", "/edgesonic/activation/codes/revoke", a), false, true);

  tool("list_permissions", "mcp:admin", ["manage_permissions"], "Read the permission matrix per account level.", z.object({}).strict(), () => api("GET", "/edgesonic/permissions/list"), true);
  tool("update_permissions", "mcp:admin", ["manage_permissions"], "Enable or disable permissions for account levels 0-2. Level 3 always has every permission, and hard-locked permissions stay off.", z.object({
    permissions: z.array(z.object({ level: z.number().int().min(0).max(2), name: z.string().min(1).max(100), enabled: z.boolean() }).strict()).min(1).max(200),
  }).strict(), a => api("POST", "/edgesonic/permissions/save", a), false, true);
}
