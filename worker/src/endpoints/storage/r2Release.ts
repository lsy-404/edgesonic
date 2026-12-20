// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { Hono } from "hono";
import { permissionMiddleware } from "../../auth";
import {
  MANUAL_DEADLINE_MS, findEligibleTarget, getR2ReleaseConfig, getR2ReleaseLastRun,
  parseR2ReleaseConfig, previewR2Release, runAndRecordR2Release, saveR2ReleaseConfig,
} from "../../utils/r2Release";
import { r2MonthlyStorageUsd } from "../../../../shared/r2Pricing";
import type { User } from "../../types/entities";

export const r2ReleaseRoutes = new Hono<{ Bindings: Env; Variables: { user: User } }>();

r2ReleaseRoutes.get("/sources/r2Release", permissionMiddleware("manage_sources"), async (c) => {
  return c.json({ ok: true, config: await getR2ReleaseConfig(c.env), lastRun: await getR2ReleaseLastRun(c.env) });
});

r2ReleaseRoutes.post("/sources/r2Release", permissionMiddleware("manage_sources"), async (c) => {
  const config = parseR2ReleaseConfig(await c.req.json().catch(() => null));
  if (!config) return c.json({ ok: false, error: "Invalid R2 release settings" }, 400);
  if (config.enabled && !await findEligibleTarget(c.env, config.targetSourceId)) {
    return c.json({ ok: false, error: "The target must be an enabled S3 or WebDAV library source" }, 400);
  }
  await saveR2ReleaseConfig(c.env, config);
  return c.json({ ok: true });
});

r2ReleaseRoutes.get("/sources/r2Release/preview", permissionMiddleware("manage_sources"), async (c) => {
  const { count, bytes } = await previewR2Release(c.env, await getR2ReleaseConfig(c.env));
  return c.json({ ok: true, count, bytes, monthlySavingUsd: r2MonthlyStorageUsd(bytes, 0) });
});

r2ReleaseRoutes.post("/sources/r2Release/run", permissionMiddleware("manage_sources"), async (c) => {
  const result = await runAndRecordR2Release(c.env, MANUAL_DEADLINE_MS);
  if (result.error) return c.json({ ok: false, error: result.error }, 400);
  return c.json({ ok: true, result });
});
