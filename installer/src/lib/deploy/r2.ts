// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { callCfJson } from "../relay";

interface R2Bucket {
  name?: string;
}

interface R2ListResult {
  buckets?: R2Bucket[];
}

export async function listBucketNames(token: string, accountId: string): Promise<string[]> {
  const result = await callCfJson<R2ListResult>(token, `/accounts/${accountId}/r2/buckets`, undefined, "R2 Edit");
  return (result.buckets || []).map((b) => b.name || "").filter(Boolean);
}

export async function getOrCreateBucket(token: string, accountId: string, name: string): Promise<void> {
  const names = await listBucketNames(token, accountId);
  if (names.includes(name)) return;
  await callCfJson(
    token,
    `/accounts/${accountId}/r2/buckets`,
    { method: "POST", body: JSON.stringify({ name }) },
    "R2 Edit",
  );
}
