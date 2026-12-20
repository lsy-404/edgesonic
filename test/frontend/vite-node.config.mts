// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

// Config for the tests that import .vue components directly (tsx cannot
// compile single-file components). Dependency pre-bundling is off: these runs
// are one-shot, and the optimizer's cache races the run from the repo root.
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  root: new URL("../..", import.meta.url).pathname,
  plugins: [vue()],
  optimizeDeps: { noDiscovery: true, include: [] },
});
