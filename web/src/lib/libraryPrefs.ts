import { ref, watch } from "vue";
import type { LibraryLoadMode } from "./librarySearch";

const LOAD_MODE_KEY = "edgesonic_library_load_mode";

export const libraryLoadMode = ref<LibraryLoadMode>(localStorage.getItem(LOAD_MODE_KEY) === "manual" ? "manual" : "automatic");

watch(libraryLoadMode, (mode) => localStorage.setItem(LOAD_MODE_KEY, mode));
