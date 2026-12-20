<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { useDetailStore } from "../stores/detail";
import { showInfo } from "../stores/toast";
import type { Track } from "../stores/player";

interface SongFileLocation {
  locationKey: string;
  entryId: string | null;
  source: string;
  sourceName: string;
  path: string;
  name: string;
}
const { storageFetch, hasPerm } = useAuth();
const { t } = useI18n();
const router = useRouter();
const detail = useDetailStore();
const dialog = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;
const picker = ref<{ action: "view" | "delete"; locations: SongFileLocation[] } | null>(null);

watch(picker, async (value) => {
  if (value) {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    dialog.value?.querySelector<HTMLButtonElement>("button")?.focus();
  } else {
    previousFocus?.focus({ preventScroll: true });
    previousFocus = null;
  }
});

function onDialogKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    picker.value = null;
  } else if (event.key === "Tab") {
    const buttons = Array.from(dialog.value?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") || []);
    if (!buttons.length) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
}

async function request(song: Track, action: "view" | "delete") {
  if (!hasPerm("manage_files")) return;
  try {
    if (action === "view" && song.fileLocation) {
      await navigate(song.fileLocation, action);
      return;
    }
    const data = JSON.parse(await storageFetch("files/song-locations", { songId: song.libraryId || song.id })) as { ok: boolean; locations?: SongFileLocation[] };
    const locations = (data.ok ? data.locations || [] : []).filter((location) => action !== "delete" || location.source === "r2");
    if (!locations.length) {
      showInfo(t(action === "delete" ? "library.fileDeleteUnavailable" : "library.fileLocationUnavailable"));
    } else if (locations.length > 1) {
      picker.value = { action, locations };
    } else {
      await navigate(locations[0], action);
    }
  } catch {
    showInfo(t(action === "delete" ? "library.fileDeleteUnavailable" : "library.fileLocationUnavailable"));
  }
}

async function navigate(location: Pick<SongFileLocation, "path" | "name" | "source">, action: "view" | "delete") {
  const folder = location.path.includes("/") ? location.path.slice(0, location.path.lastIndexOf("/")) : "";
  await router.push({ path: "/files", query: { source: location.source, path: folder, file: location.name, ...(action === "delete" ? { delete: "true" } : {}) } });
  picker.value = null;
  detail.close();
}
defineExpose({ request });
</script>

<template>
  <Teleport to="body">
    <div v-if="picker" class="modal-backdrop" @click.self="picker = null" @keydown="onDialogKeydown">
      <div ref="dialog" class="modal location-modal" role="dialog" aria-modal="true" :aria-label="t('library.chooseFileLocation')">
        <div class="modal-title">{{ t('library.chooseFileLocation') }}</div>
        <div class="location-list">
          <button v-for="location in picker.locations" :key="location.entryId || location.locationKey" class="location-row" @click="navigate(location, picker!.action)">
            <span class="location-name">{{ location.sourceName }}</span>
            <span class="mono-label">{{ location.path }}</span>
          </button>
        </div>
        <div class="modal-actions"><button class="btn-secondary" @click="picker = null">{{ t('common.cancel') }}</button></div>
        <div class="corner corner-tl"></div><div class="corner corner-br"></div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.location-modal { min-width: 0; width: min(480px, calc(100vw - 32px)); max-width: 480px; }
.location-list { max-height: 320px; overflow-y: auto; border: 1px solid var(--color-border-subtle); background: var(--color-bg-secondary); }
.location-row { display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding: .5rem .7rem; width: 100%; color: inherit; font: inherit; text-align: left; background: transparent; border: 0; border-bottom: 1px solid var(--color-border-subtle); cursor: pointer; }
.location-row:last-child { border-bottom: 0; }
.location-row:hover { background: var(--color-bg-tertiary); }
.location-row .mono-label { min-width: 0; overflow-wrap: anywhere; }
.location-name { color: var(--color-text-primary); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
