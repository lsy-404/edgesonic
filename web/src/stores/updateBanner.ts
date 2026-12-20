// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

//
// The poller in main.ts calls notify() with the latest deployed version. On
// the first call we capture the baseline; later, only a newer stable release
// triggers one automatic refresh. Development, malformed, equal, and older
// version values are not update signals.
//
// The "already auto-refreshed" flag is kept in sessionStorage so it survives a
// single reload but is cleared when the tab closes; a fresh session can still
// auto-refresh on a real deploy.
//
// Dismissal is per-session: clicking "Later" sets dismissed=true; we stay
// silent until the user navigates away or refreshes. We deliberately do NOT
// persist dismissal in localStorage — if they ignore the banner and reload
// for any reason, that's the desired outcome (load latest bundle).
import { defineStore } from "pinia";
import { ref, computed } from "vue";
import { isNewerStableRelease } from "../../../shared/autoupdate";

interface VersionPayload {
  version: string;
}

const AUTO_REFRESH_KEY = "edgesonic:auto-refreshed";

function hasUpdate(initial: VersionPayload, latest: VersionPayload): boolean {
  return isNewerStableRelease(initial.version, latest.version);
}

export const useUpdateBanner = defineStore("updateBanner", () => {
  const initial = ref<VersionPayload | null>(null);
  const latest = ref<VersionPayload | null>(null);
  const dismissed = ref(false);
  // True after we've already auto-refreshed once this session. Survives
  // reload via sessionStorage so a persistently-mismatched server cannot
  // loop the page forever.
  const autoRefreshed = ref(
    typeof sessionStorage !== "undefined" && sessionStorage.getItem(AUTO_REFRESH_KEY) === "1"
  );

  const available = computed(() => {
    if (!initial.value || !latest.value) return false;
    if (dismissed.value) return false;
    return hasUpdate(initial.value, latest.value);
  });

  // Shown when a newer stable release still remains after the one automatic
  // refresh, so the user can choose to retry without creating a reload loop.
  const showStale = computed(() => {
    if (!initial.value || !latest.value) return false;
    if (dismissed.value) return false;
    return autoRefreshed.value && hasUpdate(initial.value, latest.value);
  });

  function notify(payload: VersionPayload) {
    if (!initial.value) {
      initial.value = payload;
      latest.value = payload;
      return;
    }
    latest.value = payload;
    if (hasUpdate(initial.value, payload) && !autoRefreshed.value) {
      markAutoRefreshed();
      refresh();
    }
  }

  function markAutoRefreshed() {
    autoRefreshed.value = true;
    try { sessionStorage.setItem(AUTO_REFRESH_KEY, "1"); } catch { /* private mode */ }
  }

  function dismiss() {
    dismissed.value = true;
  }

  function refresh() {
    // Manual click: always allow, regardless of autoRefreshed.
    window.location.reload();
  }

  return { initial, latest, dismissed, autoRefreshed, available, showStale, notify, dismiss, refresh };
});
