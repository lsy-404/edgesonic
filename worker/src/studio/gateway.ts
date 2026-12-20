// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Workers RPC entrypoint for a trusted sibling Worker on the same account.
// Named entrypoints are reachable only through a service binding that names
// them (`entrypoint = "StudioGateway"`), never from the public internet.
// The logic lives in ./operations so tests can run it without the runtime.

import { WorkerEntrypoint } from "cloudflare:workers";
// index.ts re-exports this class; the default export is only read at call
// time, so the import cycle is harmless.
import edgesonic from "../index";
import { relayStudioRequest, studioPermissions, type StudioPermissions } from "./operations";

export class StudioGateway extends WorkerEntrypoint<Env> {
  permissions(subject: string): Promise<StudioPermissions | null> {
    return studioPermissions(this.env, subject);
  }

  relay(subject: string, request: Request): Promise<Response> {
    return relayStudioRequest(this.env, this.ctx, subject, request, edgesonic.fetch);
  }
}
