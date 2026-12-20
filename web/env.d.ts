// SPDX-License-Identifier: LicenseRef-AGPLNC-1.0

/// <reference types="vite/client" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}
