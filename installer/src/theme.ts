// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import { ref } from "vue";

export const SUPPORTED_THEME_MODES = ["light", "dark", "auto"] as const;
export type ThemeMode = (typeof SUPPORTED_THEME_MODES)[number];

const THEME_KEY = "edgesonic_installer_theme";

function applyTheme(mode: ThemeMode) {
  document.documentElement.classList.remove("theme-light", "theme-dark");
  if (mode !== "auto") document.documentElement.classList.add(`theme-${mode}`);
}

function initialTheme(): ThemeMode {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "light" || saved === "dark" || saved === "auto") return saved;
  return "auto";
}

export const themeMode = ref<ThemeMode>(initialTheme());
applyTheme(themeMode.value);

export function setThemeMode(mode: ThemeMode) {
  themeMode.value = mode;
  localStorage.setItem(THEME_KEY, mode);
  applyTheme(mode);
}
