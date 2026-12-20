// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { createApp } from "vue";
import { createPinia } from "pinia";
import { i18n } from "./i18n";
import App from "./App.vue";
import "./theme";
import "./style.css";

const app = createApp(App);
app.use(createPinia());
app.use(i18n);
app.mount("#app");
