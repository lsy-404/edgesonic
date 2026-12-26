// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getBuildInfo } from "../scripts/build-info.mjs";

const { version, buildTime } = getBuildInfo();

export default defineConfig({
  build: {
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        ktv: fileURLToPath(new URL("./ktv/index.html", import.meta.url)),
      },
    },
  },
  plugins: [
    vue(),
    {
      name: "edgesonic-build-info",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "mcp-fluent.css",
          source: readFileSync(new URL(import.meta.resolve("@platform-kit/fluent/style.css"))),
        });
        this.emitFile({
          type: "asset",
          fileName: "build-info.json",
          source: JSON.stringify({ version, buildTime }),
        });
      },
    },
  ],
  // fs.allow reaches the repo-root shared/ module, which the SPA imports for
  // release-eligibility rules it computes alongside the Worker.
  server: { port: 5173, fs: { allow: [".."] } },
  define: {
    __EDGESONIC_VERSION__: JSON.stringify(version),
    __EDGESONIC_BUILD_TIME__: JSON.stringify(buildTime),
  },
});
