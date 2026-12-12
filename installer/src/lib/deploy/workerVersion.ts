// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import { callCfJson, callCfMultipart } from "../relay";

type Binding = Record<string, unknown>;

interface FreshBindingsInput {
  databaseId: string;
  bucketName: string;
  workerName: string;
  version: string;
  buildTime: string;
  instanceId: string;
  sso: SsoRuntimeBindings;
}

export interface SsoRuntimeBindings {
  mode: "disabled" | "optional" | "required";
  issuer: string;
  clientId: string;
  providerName: string;
}

function ssoBindings(input: SsoRuntimeBindings): Binding[] {
  return [
    { type: "plain_text", name: "SSO_MODE", text: input.mode },
    { type: "plain_text", name: "SSO_ISSUER", text: input.issuer },
    { type: "plain_text", name: "SSO_CLIENT_ID", text: input.clientId },
    { type: "plain_text", name: "SSO_PROVIDER_NAME", text: input.providerName },
  ];
}

// New scripts have no prior bindings to inherit through keep_bindings.
export function freshBindings(input: FreshBindingsInput): Binding[] {
  return [
    { type: "d1", name: "DB", database_id: input.databaseId },
    { type: "r2_bucket", name: "MUSIC_BUCKET", bucket_name: input.bucketName },
    { type: "durable_object_namespace", name: "WORK_COORDINATOR", class_name: "WorkCoordinator" },
    // The R2 binding does not expose the bucket name needed for signing.
    { type: "plain_text", name: "R2_BUCKET_NAME", text: input.bucketName },
    { type: "plain_text", name: "INSTANCE_ID", text: input.instanceId },
    { type: "plain_text", name: "MAX_PROXY_DEPTH", text: "3" },
    { type: "plain_text", name: "WORKER_VERSION", text: input.version },
    { type: "plain_text", name: "EDGESONIC_VERSION", text: input.version },
    { type: "plain_text", name: "EDGESONIC_BUILD_TIME", text: input.buildTime },
    { type: "plain_text", name: "WORKER_NAME", text: input.workerName },
    ...ssoBindings(input.sso),
    { type: "images", name: "IMAGES" },
    { type: "assets", name: "ASSETS" },
  ];
}

const KEEP_BINDING_TYPES = ["plain_text", "json", "secret_text", "secret_key", "kv_namespace", "d1", "r2_bucket", "durable_object_namespace", "images", "assets"];

interface UploadVersionInput {
  token: string;
  accountId: string;
  script: string;
  workerModule: string;
  workerBytes: Uint8Array;
  assetJwt: string;
  assetHeaders?: string;
  bucketName: string;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mode: "fresh" | "overwrite";
  declareContainer?: boolean;
  declareMediaContainer?: boolean;
  fresh?: FreshBindingsInput;
  overwriteVersion?: { version: string; buildTime: string };
  sso: SsoRuntimeBindings;
}

export async function uploadWorkerVersion(input: UploadVersionInput): Promise<string> {
  const bindings: Binding[] =
    input.mode === "fresh"
      ? freshBindings(input.fresh as FreshBindingsInput)
      : [
          { type: "plain_text", name: "WORKER_VERSION", text: input.overwriteVersion?.version },
          { type: "plain_text", name: "EDGESONIC_VERSION", text: input.overwriteVersion?.version },
          { type: "plain_text", name: "EDGESONIC_BUILD_TIME", text: input.overwriteVersion?.buildTime },
          { type: "plain_text", name: "WORKER_NAME", text: input.script },
          { type: "plain_text", name: "R2_BUCKET_NAME", text: input.bucketName },
          ...ssoBindings(input.sso),
          { type: "assets", name: "ASSETS" },
        ];

  // Header rules also apply to assets that were deduplicated before upload.
  const assets: Record<string, unknown> = { jwt: input.assetJwt };
  if (input.assetHeaders) assets.config = { _headers: input.assetHeaders };

  const metadata: Record<string, unknown> = {
    main_module: input.workerModule,
    bindings,
    compatibility_date: input.compatibilityDate || "2025-05-24",
    compatibility_flags: input.compatibilityFlags || ["nodejs_compat"],
    assets,
  };
  const containers = [...(input.declareContainer ? [{ class_name: "Sandbox" }] : []), ...(input.declareMediaContainer ? [{ class_name: "MediaContainer" }] : [])];
  if (containers.length) metadata.containers = containers;
  if (input.mode === "overwrite") {
    metadata.keep_bindings = KEEP_BINDING_TYPES;
  } else {
    for (const { class_name } of containers) {
      bindings.push({ type: "durable_object_namespace", name: class_name, class_name });
    }
    metadata.exports = Object.fromEntries(
      bindings.filter((b) => b.type === "durable_object_namespace").map((b) => [b.class_name, { type: "durable-object", storage: "sqlite" }]),
    );
  }

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata");
  form.append(input.workerModule, new Blob([input.workerBytes.buffer as ArrayBuffer], { type: "application/javascript+module" }), input.workerModule);

  const result = await callCfMultipart<{ id?: string }>(
    input.token,
    `/accounts/${input.accountId}/workers/scripts/${encodeURIComponent(input.script)}/versions`,
    form,
    "Workers Scripts Edit",
  );
  if (!result.id) throw new Error("Cloudflare did not return a Worker version id");
  return result.id;
}

export async function switchTraffic(token: string, accountId: string, script: string, versionId: string): Promise<void> {
  await callCfJson(
    token,
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/deployments`,
    { method: "POST", body: JSON.stringify({ strategy: "percentage", versions: [{ percentage: 100, version_id: versionId }] }) },
    "Workers Scripts Edit",
  );
}

export async function scriptExists(token: string, accountId: string, script: string): Promise<boolean> {
  return (await listScriptNames(token, accountId)).includes(script);
}

export async function listScriptNames(token: string, accountId: string): Promise<string[]> {
  const list = await callCfJson<Array<{ id?: string }>>(token, `/accounts/${accountId}/workers/scripts`, undefined, "Workers Scripts Edit");
  return list.map((entry) => entry.id || "").filter(Boolean);
}

export async function readCrons(token: string, accountId: string, script: string): Promise<string[]> {
  const result = await callCfJson<{ schedules?: Array<{ cron?: string }> }>(
    token,
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/schedules`,
    undefined,
    "Workers Scripts Edit",
  );
  return (result.schedules || []).map((row) => row.cron || "").filter(Boolean);
}
