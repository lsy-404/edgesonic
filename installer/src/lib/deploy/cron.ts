// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { callCfJson } from "../relay";

export const DEFAULT_CRON = "0 */1 * * *";

// wrangler.toml.example deliberately declares no static [triggers] block (CF
// cron state is runtime-managed, see worker/CF_CRON.md), and every Worker
// version upload clears whatever schedule was live before it — this always
// runs after the version switch, restoring either the crons read before the
// upload (overwrite) or the project default (fresh install).
export async function setCron(token: string, accountId: string, script: string, crons: string[]): Promise<void> {
  if (crons.length === 0) return;
  await callCfJson(
    token,
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/schedules`,
    { method: "PUT", body: JSON.stringify(crons.map((cron) => ({ cron }))) },
    "Workers Scripts Edit",
  );
}
