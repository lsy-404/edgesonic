// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// endpoints require a web-session credential (enforced at auth.ts prefix level).
import { Hono } from "hono";
import { sourcesRoutes } from "./sources";
import { r2ReleaseRoutes } from "./r2Release";
import { r2StorageClassRoutes } from "./r2StorageClass";
import { filesRoutes } from "./files";
import { browseRoutes } from "./browse";
import { scanRoutes } from "./scan";
import { migrationRoutes } from "./migrate";

export const storageRoutes = new Hono();

storageRoutes.route("/", sourcesRoutes);
storageRoutes.route("/", r2ReleaseRoutes);
storageRoutes.route("/", r2StorageClassRoutes);
storageRoutes.route("/", filesRoutes);
storageRoutes.route("/", browseRoutes);
storageRoutes.route("/", scanRoutes);
storageRoutes.route("/", migrationRoutes);
