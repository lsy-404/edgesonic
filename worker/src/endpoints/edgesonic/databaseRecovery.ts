// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { Hono } from "hono";
import { z } from "zod";
import { permissionMiddleware } from "../../auth";
import type { User } from "../../types/entities";
import { callCfApi, scriptName } from "./cf";

export const databaseRecoveryRoutes = new Hono<{
  Bindings: Env;
  Variables: { user: User; sessionId?: string };
}>();

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("export") }).strict(),
  z.object({ action: z.literal("preview"), timestamp: z.iso.datetime() }).strict(),
  z.object({
    action: z.literal("restore"), timestamp: z.iso.datetime(), bookmark: z.string().min(1).max(512),
    confirmation: z.string().min(1).max(256),
  }).strict(),
]);

interface DeploymentList {
  deployments: Array<{ created_on: string; versions: Array<{ version_id: string; percentage: number }> }>;
}
interface WorkerVersion {
  resources: { bindings: Array<{ type: string; name: string; database_id?: string }> };
}
interface ExportJob {
  status: "active" | "complete" | "error";
  at_bookmark: string;
  result?: { signed_url: string };
}

async function resolveDatabase(env: Env, token: string, sessionId: string) {
  const account = `/accounts/${env.CF_ACCOUNT_ID}`;
  const script = encodeURIComponent(scriptName(env));
  const list = await callCfApi(token, `${account}/workers/scripts/${script}/deployments`) as DeploymentList;
  const latest = list.deployments.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
  const active = latest?.versions.filter(version => version.percentage > 0);
  if (!active || active.length !== 1 || active[0].percentage !== 100) throw new Error("A single active Worker version is required");
  const version = await callCfApi(token,
    `${account}/workers/scripts/${script}/versions/${encodeURIComponent(active[0].version_id)}`) as WorkerVersion;
  const id = version.resources.bindings.find(b => b.type === "d1" && b.name === "DB")?.database_id;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error("Missing Worker DB binding");
  const path = `${account}/d1/database/${id}`;
  // Verify the deployed binding against this session without sending the cookie credential.
  const verification = await callCfApi(token, `${path}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: "SELECT 1 AS found FROM sessions WHERE id = ? AND expires_at > unixepoch()", params: [sessionId] }),
  }) as Array<{ results: Array<{ found: number }> }>;
  if (verification[0]?.results?.[0]?.found !== 1) throw new Error("Database binding mismatch");
  return path;
}

async function exportSql(token: string, path: string, signal: AbortSignal) {
  let current: string | undefined;
  const deadline = Date.now() + 45_000;
  // D1 cannot serve fresh authentication queries until the export completes.
  for (let poll = 0; poll < 38 && Date.now() < deadline; poll++) {
    if (signal.aborted) break;
    const job = await callCfApi(token, `${path}/export`, {
      method: "POST", signal,
      body: JSON.stringify({ output_format: "polling", current_bookmark: current }),
    }) as ExportJob;
    if (job.status === "complete" && job.result?.signed_url) {
      const url = new URL(job.result.signed_url);
      if (url.protocol !== "https:") throw new Error("Invalid export URL");
      return { url: url.href, bookmark: job.at_bookmark };
    }
    if (job.status !== "active" || !job.at_bookmark) throw new Error("Database export failed");
    current = job.at_bookmark;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return null;
}

databaseRecoveryRoutes.post("/cf/database", permissionMiddleware("manage_permissions"), async c => {
  c.header("Cache-Control", "no-store");
  const sessionId = c.get("sessionId");
  if (!sessionId || c.req.header("Origin") !== new URL(c.req.url).origin ||
      !c.req.header("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return c.json({ ok: false, error: "origin" }, 403);
  }
  const token = c.env.CF_API_TOKEN;
  if (!token || !/^[a-f0-9]{32}$/i.test(c.env.CF_ACCOUNT_ID ?? "")) {
    return c.json({ ok: false, error: "configuration" }, 400);
  }
  const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ ok: false, error: "request" }, 400);
  const body = parsed.data;
  if (body.action !== "export" && Date.parse(body.timestamp) > Date.now()) {
    return c.json({ ok: false, error: "timestamp" }, 400);
  }
  let stage = "binding";
  try {
    const path = await resolveDatabase(c.env, token, sessionId);
    if (body.action === "export") {
      stage = "export";
      const result = await exportSql(token, path, c.req.raw.signal);
      if (!result) return c.json({ ok: false, error: "timeout" }, 504);
      return c.json({ ok: true, ...result });
    }
    const { name } = await callCfApi(token, path) as { name: string };
    if (!name) throw new Error("Missing database name");
    stage = "timestamp";
    const { bookmark } = await callCfApi(token,
      `${path}/time_travel/bookmark?timestamp=${encodeURIComponent(body.timestamp)}`) as { bookmark: string };
    if (!bookmark) throw new Error("Missing recovery bookmark");
    if (body.action === "preview") return c.json({ ok: true, name, bookmark, timestamp: body.timestamp });
    if (body.confirmation !== `RESTORE ${name}` || bookmark !== body.bookmark) {
      return c.json({ ok: false, error: "changed" }, 409);
    }
    stage = "restore";
    const restored = await callCfApi(token, `${path}/time_travel/restore?bookmark=${encodeURIComponent(bookmark)}`,
      { method: "POST" }) as { bookmark: string; previous_bookmark: string };
    if (!restored.previous_bookmark || !restored.bookmark) throw new Error("Restore status unavailable");
    return c.json({ ok: true, previousBookmark: restored.previous_bookmark, bookmark: restored.bookmark });
  } catch {
    return c.json({ ok: false, error: stage }, 502);
  }
});
