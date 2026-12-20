// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { getProfile } from "../transcode/profiles";
import { getEffectivePermissions } from "../utils/permissions";
import { withMcpPrincipal, type McpPrincipal } from "./context";
import { McpOperationError, type AppDispatch } from "./operations";

export function createDownload(origin: string, id: string, profile?: string) {
  if (!id || id === "." || id === ".." || id.length > 200) throw new McpOperationError("Invalid file ID");
  const url = new URL(`/mcp/download/${encodeURIComponent(id)}`, origin);
  if (profile) url.searchParams.set("profile", profile);
  return { downloadUrl: url.href, method: profile ? "POST" : "GET" };
}

export async function receiveDownload(request: Request, env: Env, ctx: ExecutionContext, principal: McpPrincipal, dispatch: AppDispatch): Promise<Response> {
  const profile = new URL(request.url).searchParams.get("profile");
  const method = profile === null ? "GET" : "POST";
  if (request.method !== method) return new Response("Method not allowed", { status: 405, headers: { Allow: method } });
  let id: string;
  try {
    id = decodeURIComponent(new URL(request.url).pathname.slice("/mcp/download/".length));
  } catch {
    throw new McpOperationError("Invalid file ID");
  }
  if (!id || id.length > 200) throw new McpOperationError("Invalid file ID");
  if (profile !== null) {
    if (!principal.scopes.includes("mcp:write") || !(await getEffectivePermissions(env, principal.user)).manage_sources) {
      throw new McpOperationError("Transcoding not authorized", 403);
    }
    if (!getProfile(profile)) throw new McpOperationError("Unknown profile");
    const target = new URL("/edgesonic/transcode/start", request.url);
    return dispatch(new Request(target, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, profile }),
    }), withMcpPrincipal(env, principal), ctx);
  }
  const url = new URL("/rest/download", request.url);
  url.searchParams.set("id", id);
  const headers = new Headers();
  for (const name of ["Range", "If-None-Match"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const response = await dispatch(new Request(url, { headers }), withMcpPrincipal(env, principal), ctx);
  const responseHeaders = new Headers(response.headers);
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
}
