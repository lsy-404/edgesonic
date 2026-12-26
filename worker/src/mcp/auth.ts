import OAuthProvider, { AuthorizationError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { lookupUser, SESSION_COOKIE } from "../auth";
import { authorizeAccess } from "../utils/identityAuthority";
import { resolveActivation } from "../utils/activation";
import { hasPermission } from "../utils/permissions";
import { resolveSsoPolicy } from "../utils/ssoPolicy";
import { isDemoMode } from "../utils/demoMode";
import { withMcpPrincipal, type McpPrincipal } from "./context";
import { getFeature } from "../utils/features";
import { acknowledgementError } from "@platform-kit/non-anthropic";
import { consentPage, loginPage, requiresAcknowledgement } from "./consent";
import { OAuthStore } from "./oauthStore";

export { withMcpPrincipal } from "./context";
export type { McpPrincipal } from "./context";
export const MCP_SCOPES = ["mcp:read", "mcp:upload", "mcp:write", "mcp:delete", "mcp:admin"] as const;
const MCP_ADMIN_LEVEL = 2;
type Dispatcher = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response> | Response;
type McpDispatcher = (request: Request, env: Env, ctx: ExecutionContext, principal: McpPrincipal) => Promise<Response> | Response;
type GrantProps = { username: string; authSource: "local" | "sso"; issuer?: string; subject?: string };
type ProviderEnv = Env & { OAUTH_KV: OAuthStore; OAUTH_PROVIDER: OAuthHelpers };

async function session(request: Request, env: Env, ctx: ExecutionContext, app: Dispatcher): Promise<{ identity: GrantProps; level: number; permissions?: Record<string, boolean> } | Response | null> {
  const cookie = request.headers.get("Cookie") || "";
  const token = cookie.split(";").map(s => s.trim()).find(s => s.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const response = await app(new Request(new URL("/edgesonic/auth/me", request.url), { headers: { Cookie: cookie } }), env, ctx);
  if (!response.ok) return response.status === 401 ? null : new Response("Access denied", { status: response.status });
  const info = await response.json<{ ok: boolean; username: string; level: number; permissions?: Record<string, boolean>; authSource: "local" | "sso"; activation: { active: boolean } }>();
  if (!info.ok || !info.activation.active || info.level === 0 || info.permissions?.browse === false) return new Response("Access denied", { status: 403 });
  const account = { level: info.level, permissions: info.permissions };
  if (info.authSource !== "sso") return { ...account, identity: { username: info.username, authSource: "local" } };
  const row = await env.DB.prepare(`SELECT s.sso_issuer AS issuer, i.subject AS subject FROM sessions s
    JOIN oidc_identities i ON i.issuer = s.sso_issuer AND i.username = s.username
    WHERE s.token = ? AND s.username = ? AND s.expires_at > ? LIMIT 1`)
    .bind(token, info.username, Math.floor(Date.now() / 1000)).first<{ issuer: string; subject: string }>();
  return row ? { ...account, identity: { username: info.username, authSource: "sso", ...row } } : null;
}

async function livePrincipal(env: Env, url: string, props: GrantProps, scopes: string[]): Promise<McpPrincipal | null> {
  if (!props || typeof props.username !== "string" || !["local", "sso"].includes(props.authSource)) return null;
  const user = await lookupUser(env.DB, props.username);
  if (!user || !user.enabled || user.level === 0) return null;
  const policy = resolveSsoPolicy(env, url);
  if (policy.failClosed || (policy.mode === "required" && props.authSource !== "sso") || (policy.mode === "disabled" && props.authSource === "sso")) return null;
  let identity: { username: string } | { subject: string } = { username: user.username };
  if (props.authSource === "sso") {
    if (!props.issuer || !props.subject) return null;
    const mapping = await env.DB.prepare("SELECT subject FROM oidc_identities WHERE issuer = ? AND username = ? AND subject = ? LIMIT 1")
      .bind(props.issuer, user.username, props.subject).first();
    if (!mapping) return null;
    identity = { subject: props.subject };
  }
  const access = await authorizeAccess(env, identity);
  if (policy.mode === "required" && !access) return null;
  if (access) user.accessGranted = true;
  else if (!(await resolveActivation(env, user)).active) return null;
  const effective = scopes.filter(s => (MCP_SCOPES as readonly string[]).includes(s));
  if (!(await hasPermission(env, user, "browse"))) return null;
  if (!(await hasPermission(env, user, "upload"))) { const i = effective.indexOf("mcp:upload"); if (i >= 0) effective.splice(i, 1); }
  if (isDemoMode(env) || !(await hasPermission(env, user, "delete"))) { const i = effective.indexOf("mcp:delete"); if (i >= 0) effective.splice(i, 1); }
  if (isDemoMode(env) || user.level < MCP_ADMIN_LEVEL) { const i = effective.indexOf("mcp:admin"); if (i >= 0) effective.splice(i, 1); }
  if (!effective.includes("mcp:read")) return null;
  return { user, scopes: effective };
}

export function createMcpAuthHandler(app: Dispatcher, mcp: McpDispatcher): Dispatcher {
  return async (request, env, ctx) => {
    const path = new URL(request.url).pathname;
    if (!(path === "/mcp" || path.startsWith("/mcp/") || path === "/authorize" || path === "/edgesonic/mcp/grants" || path === "/edgesonic/mcp/grants/revoke" || path === "/oauth/token" || path === "/oauth/register" || path === "/oauth/revoke" || path.startsWith("/.well-known/oauth-"))) return app(request, env, ctx);
    const grantManagement = path === "/edgesonic/mcp/grants" || path === "/edgesonic/mcp/grants/revoke";
    if (!grantManagement && !(await getFeature(env, "mcp_enabled"))) return new Response("Not found", { status: 404 });
    const origin = new URL(request.url).origin;
    const provider = new OAuthProvider<ProviderEnv>({
      apiRoute: "/mcp", authorizeEndpoint: "/authorize", tokenEndpoint: "/oauth/token", clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [...MCP_SCOPES], requiredScopes: [...MCP_SCOPES], resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      apiHandler: { async fetch(req, e, context) {
        const auth = context as typeof context & { props: GrantProps; auth: { scope: string[] } };
        try {
          const principal = await livePrincipal(e, req.url, auth.props, auth.auth.scope);
          if (!principal) return new Response("Access denied", { status: 403 });
          if (new URL(req.url).pathname.startsWith("/mcp/upload/") && !principal.scopes.includes("mcp:upload")) return new Response("Insufficient scope", { status: 403 });
          return mcp(req, withMcpPrincipal(e, principal), context, principal);
        } catch { return new Response("Authorization unavailable", { status: 503 }); }
      } },
      defaultHandler: { async fetch(req, e, context) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/edgesonic/mcp/grants" || pathname === "/edgesonic/mcp/grants/revoke") {
          const account = await session(req, e, context, app);
          if (account instanceof Response) return account;
          if (!account) return new Response("Authentication required", { status: 401 });
          const userId = encodeURIComponent(account.identity.username);
          if (pathname === "/edgesonic/mcp/grants" && req.method === "GET") {
            const result = await e.OAUTH_PROVIDER.listUserGrants(userId);
            return Response.json(result, { headers: { "Cache-Control": "no-store" } });
          }
          if (pathname === "/edgesonic/mcp/grants/revoke" && req.method === "POST") {
            if (req.headers.get("Origin") !== new URL(req.url).origin || !req.headers.get("Content-Type")?.startsWith("application/json")) return new Response("Forbidden", { status: 403 });
            const body = await req.json<{ grantId?: unknown }>();
            if (typeof body.grantId !== "string" || !body.grantId) return new Response("Invalid grant", { status: 400 });
            await e.OAUTH_PROVIDER.revokeGrant(body.grantId, userId);
            return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
          }
          return new Response("Method not allowed", { status: 405 });
        }
        if (pathname !== "/authorize") return app(req, e, context);
        const account = await session(req, e, context, app);
        if (account instanceof Response) return account;
        if (!account) return req.method === "GET" ? loginPage() : new Response("Sign in again", { status: 401 });
        const { identity, level, permissions } = account;
        try {
          const oauth = e.OAUTH_PROVIDER;
          if (req.method === "GET") {
            const parsed = await oauth.parseAuthRequest(req);
            const details = await oauth.describeConsent(parsed);
            const demo = isDemoMode(e);
            details.scope = [...new Set(["mcp:read", ...details.scope])].filter(scope => {
              if (scope === "mcp:admin") return !demo && level >= MCP_ADMIN_LEVEL;
              if (scope === "mcp:delete") return !demo && permissions?.delete !== false;
              if (scope === "mcp:upload") return permissions?.upload !== false;
              return scope === "mcp:read" || scope === "mcp:write";
            });
            const bound = { ...parsed, scope: details.scope, account: identity.username, gated: requiresAcknowledgement(details) };
            const transaction = await oauth.beginConsent(bound);
            transaction.headers.set("Content-Type", "text/html; charset=utf-8");
            return new Response(consentPage(details, transaction.handle, identity.username), { headers: transaction.headers });
          }
          if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
          const form = await req.formData();
          const handle = String(form.get("handle") || "");
          if (form.get("decision") !== "approve") { const denied = await oauth.denyConsent(req, handle); return new Response(null, { status: 302, headers: denied.headers }); }
          const approved = await oauth.approveConsent(req, handle);
          const bound = approved.request as typeof approved.request & { account: string; gated: boolean };
          if (bound.account !== identity.username) return new Response("Account changed. Restart authorization.", { status: 403, headers: approved.headers });
          const selected = [...new Set(form.getAll("scope").map(String))];
          if (selected.some(scope => !bound.scope.includes(scope))) return new Response("Invalid scope", { status: 400, headers: approved.headers });
          const principal = await livePrincipal(e, req.url, identity, selected);
          if (!principal) return new Response("Access denied", { status: 403 });
          if (bound.gated) {
            const error = acknowledgementError(form);
            if (error) return new Response(error, { status: 400, headers: approved.headers });
          }
          const result = await oauth.completeAuthorization({ request: approved.request, userId: encodeURIComponent(identity.username), metadata: {}, scope: principal.scopes, props: identity });
          approved.headers.set("Location", result.redirectTo);
          return new Response(null, { status: 302, headers: approved.headers });
        } catch (error) {
          if (error instanceof AuthorizationError) return new Response("Invalid or expired authorization request", { status: 400 });
          return new Response("Authorization unavailable", { status: 503 });
        }
      } },
    });
    return provider.fetch(request, { ...env, OAUTH_KV: new OAuthStore(env.DB) } as ProviderEnv, ctx);
  };
}
