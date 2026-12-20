// SPDX-License-Identifier: LicenseRef-AGPL-3.0-NC

/// <reference types="vite/client" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}
