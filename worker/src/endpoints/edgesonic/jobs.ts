// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import { hasPermission } from "../../utils/permissions";
import type { User } from "../../types/entities";

export const jobsRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();
type State = "all" | "active" | "failed" | "completed";
type Kind = "all" | "work" | "scan" | "transcode";
const kinds: Kind[] = ["all", "work", "scan", "transcode"];
const states: State[] = ["all", "active", "failed", "completed"];
const safeTaskTypes = ["metadata", "scrape", "transcode", "lossless"] as const;
const safeEngines = ["sandbox", "external", "browser_pool"];

function failureCategory(message: string | null): string | null {
  if (!message) return null;
  if (/timeout|timed out|deadline/i.test(message)) return "timeout";
  if (/rate.?limit|too many requests|\b429\b/i.test(message)) return "rate";
  if (/unsupported|codec|decode|invalid format/i.test(message)) return "format";
  if (/unauthori[sz]ed|forbidden|permission|\b401\b|\b403\b/i.test(message)) return "permission";
  if (/network|connect|fetch|dns|\b50[0234]\b/i.test(message)) return "network";
  if (/not found|missing|\b404\b/i.test(message)) return "missing";
  if (/storage|disk|space|quota/i.test(message)) return "storage";
  return "other";
}
function stateFilter(kind: Exclude<Kind, "all">, state: State): string {
  if (state === "all") return "1=1";
  const active = kind === "work" ? "'queued','claimed'" : kind === "scan" ? "'pending','running'" : "'pending','processing'";
  if (state === "active") return `status IN (${active})`;
  if (state === "failed") return "status = 'failed'";
  return kind === "work" ? "status IN ('completed','canceled')" : "status = 'completed'";
}

jobsRoutes.get("/jobs", async (c) => {
  const user = c.get("user");
  const [canWork, canScan] = await Promise.all([
    hasPermission(c.env, user, "dispatch_work"),
    hasPermission(c.env, user, "manage_sources"),
  ]);
  if (!canWork && !canScan) return c.json({ ok: false, error: "Not authorized" }, 403);
  const kind = (c.req.query("kind") || "all") as Kind;
  const state = (c.req.query("state") || "all") as State;
  if (!kinds.includes(kind) || !states.includes(state)) return c.json({ ok: false, error: "Invalid filter" }, 400);
  const db = c.env.DB;
  const tasks: Array<{ kind: Exclude<Kind, "all">; promise: Promise<unknown> }> = [];
  if (canWork && (kind === "all" || kind === "work")) tasks.push({ kind: "work", promise: db.prepare(`SELECT rowid AS ref, task_type, status, attempts, max_attempts, created_at, heartbeat_at, error_message,
      CASE WHEN status = 'queued' AND task_type IN ('metadata','scrape') AND id NOT LIKE 'wt-scrape-retrieve:%' THEN 1 ELSE 0 END AS can_cancel
      FROM work_queue WHERE ${stateFilter("work", state)} ORDER BY rowid DESC LIMIT 50`).all() });
  if (canScan && (kind === "all" || kind === "scan")) tasks.push({ kind: "scan", promise: db.prepare(`SELECT rowid AS ref, status, total_items, scanned_items, started_at, ended_at, error_message
      FROM scan_jobs WHERE ${stateFilter("scan", state)} ORDER BY rowid DESC LIMIT 50`).all() });
  if (canScan && (kind === "all" || kind === "transcode")) tasks.push({ kind: "transcode", promise: db.prepare(`SELECT rowid AS ref, status, engine, created_at, completed_at, error_message
      FROM transcode_jobs WHERE ${stateFilter("transcode", state)} ORDER BY rowid DESC LIMIT 50`).all() });
  const results = await Promise.allSettled(tasks.map((task) => task.promise));
  const errors: string[] = [];
  const jobs: Array<Record<string, unknown> & { createdAt: number; kind: string }> = [];
  results.forEach((result, index) => {
    const task = tasks[index];
    if (result.status === "rejected") { errors.push(task.kind); return; }
    const rows = (result.value as { results: Array<Record<string, unknown>> }).results;
    for (const row of rows) {
      const ref = Number(row.ref);
      const createdAt = Number(row.created_at ?? row.started_at ?? 0);
      const status = typeof row.status === "string" && ["queued", "claimed", "pending", "running", "processing", "completed", "failed", "canceled"].includes(row.status) ? row.status : "unknown";
      const common = { kind: task.kind, ref, createdAt, status, failure: status === "failed" ? failureCategory(typeof row.error_message === "string" ? row.error_message : null) ?? "other" : null };
      if (task.kind === "work") {
        const type = safeTaskTypes.includes(row.task_type as typeof safeTaskTypes[number]) ? String(row.task_type) : "other";
        jobs.push({ ...common, type, attempts: Number(row.attempts) || 0, maxAttempts: Number(row.max_attempts) || 0, heartbeatAt: row.heartbeat_at ? Number(row.heartbeat_at) : null, canCancel: row.can_cancel === 1 && type !== "other" });
      } else if (task.kind === "scan") {
        jobs.push({ ...common, scanned: Number(row.scanned_items) || 0, total: Number(row.total_items) || 0, endedAt: row.ended_at ? Number(row.ended_at) : null });
      } else {
        jobs.push({ ...common, engine: typeof row.engine === "string" && safeEngines.includes(row.engine) ? row.engine : null, endedAt: row.completed_at ? Number(row.completed_at) : null });
      }
    }
  });
  jobs.sort((a, b) => b.createdAt - a.createdAt || Number(b.ref) - Number(a.ref));
  let devices: Array<{ types: string[]; inFlight: number; capacity: number }> | null = null;
  if (canWork && (kind === "all" || kind === "work") && c.env.WORK_COORDINATOR) {
    try {
      const ns = c.env.WORK_COORDINATOR;
      const response = await ns.get(ns.idFromName("pool")).fetch("https://coordinator/agents");
      if (!response.ok) throw new Error("Coordinator unavailable");
      const data = await response.json() as { agents?: Array<{ taskTypes?: unknown; inFlight?: unknown; maxConcurrent?: unknown }> };
      if (!Array.isArray(data.agents)) throw new Error("Invalid coordinator response");
      devices = data.agents.map((agent) => ({
        types: Array.isArray(agent.taskTypes) ? agent.taskTypes.filter((type): type is string => typeof type === "string" && safeTaskTypes.includes(type as typeof safeTaskTypes[number])) : [],
        inFlight: typeof agent.inFlight === "number" && Number.isFinite(agent.inFlight) ? Math.max(0, Math.min(8, Math.floor(agent.inFlight))) : 0,
        capacity: typeof agent.maxConcurrent === "number" && Number.isFinite(agent.maxConcurrent) ? Math.max(0, Math.min(8, Math.floor(agent.maxConcurrent))) : 0,
      }));
    } catch { devices = null; }
  }
  return c.json({ ok: true, jobs: jobs.slice(0, 100), errors, devices, permissions: { work: canWork, scan: canScan } });
});

jobsRoutes.post("/jobs/cancel", permissionMiddleware("dispatch_work"), async (c) => {
  const body = await c.req.json().catch(() => null) as { ref?: unknown; createdAt?: unknown; type?: unknown } | null;
  if (!Number.isSafeInteger(body?.ref) || (body!.ref as number) < 1 || !Number.isSafeInteger(body?.createdAt) || !["metadata", "scrape"].includes(body?.type as string)) return c.json({ ok: false, error: "Invalid task" }, 400);
  const result = await c.env.DB.prepare(`UPDATE work_queue SET status = 'canceled', error_message = 'Canceled by operator'
    WHERE rowid = ? AND created_at = ? AND task_type = ? AND status = 'queued'
      AND task_type IN ('metadata','scrape') AND id NOT LIKE 'wt-scrape-retrieve:%'`)
    .bind(body!.ref, body!.createdAt, body!.type).run();
  if (!result.meta.changes) return c.json({ ok: false, error: "Task is no longer available for cancellation" }, 409);
  return c.json({ ok: true });
});
