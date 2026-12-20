// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { callCfJson } from "../relay";

export async function pushSecret(token: string, accountId: string, script: string, name: string, text: string): Promise<void> {
  await callCfJson(
    token,
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/secrets`,
    { method: "PUT", body: JSON.stringify({ name, text, type: "secret_text" }) },
    "Workers Scripts Edit",
  );
}
