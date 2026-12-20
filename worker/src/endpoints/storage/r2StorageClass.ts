// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import {
  MANUAL_DEADLINE_MS, getR2StorageClassConfig, getR2StorageClassLastRun, parseR2StorageClassConfig,
  previewR2StorageClass, runAndRecordR2StorageClass, saveR2StorageClassConfig,
} from "../../utils/r2StorageClass";
import type { User } from "../../types/entities";

export const r2StorageClassRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

r2StorageClassRoutes.get("/sources/r2StorageClass", permissionMiddleware("manage_sources"), async (c) => {
  return c.json({ ok: true, config: await getR2StorageClassConfig(c.env), lastRun: await getR2StorageClassLastRun(c.env) });
});

r2StorageClassRoutes.get("/sources/r2StorageClass/preview", permissionMiddleware("manage_sources"), async (c) => {
  return c.json({ ok: true, ...await previewR2StorageClass(c.env, await getR2StorageClassConfig(c.env)) });
});

r2StorageClassRoutes.post("/sources/r2StorageClass", permissionMiddleware("manage_sources"), async (c) => {
  const config = parseR2StorageClassConfig(await c.req.json().catch(() => null));
  if (!config) return c.json({ ok: false, error: "Invalid R2 storage class settings" }, 400);
  await saveR2StorageClassConfig(c.env, config);
  return c.json({ ok: true });
});

r2StorageClassRoutes.post("/sources/r2StorageClass/run", permissionMiddleware("manage_sources"), async (c) => {
  const result = await runAndRecordR2StorageClass(c.env, MANUAL_DEADLINE_MS);
  if (result.error) return c.json({ ok: false, error: result.error }, 400);
  return c.json({ ok: true, result });
});
