<!-- SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { offlineOwner, useAuth } from "../api";
import {
  makeOfflineSelection, offlineCatalog, offlineError, offlineTransfer, reloadOfflineSelection,
  removeOfflineCollection, refreshOfflineCatalog, saveOfflineCollection, stopOfflineSave,
  type OfflineKind, type OfflineTrack,
} from "../lib/offlineLibrary";
import { offlineCollectionKey } from "../lib/offlineMediaDb";
import { checkOfflineShell, offlineShellReady } from "../lib/offlineShell";
import Icon from "./Icon.vue";

const props = defineProps<{
  kind: OfflineKind;
  id: string;
  title: string;
  tracks: ReadonlyArray<OfflineTrack>;
  loading?: boolean;
}>();
const { t, n } = useI18n();
const { fetchMe, downloadUrl, authFetch } = useAuth();
const key = computed(() => offlineCollectionKey(props.kind, props.id));
const entry = computed(() => offlineCatalog.value.collections.find((collection) => collection.key === key.value));
const transfer = computed(() => offlineTransfer.value?.key === key.value ? offlineTransfer.value : null);
const error = computed(() => (offlineError.value?.key === key.value ? offlineError.value.failure : null)
  ?? entry.value?.failure ?? null);
const online = ref(navigator.onLine);
const canTransfer = computed(() => online.value && !offlineTransfer.value && !props.loading);
const fraction = computed(() => {
  const task = transfer.value;
  if (!task) return 0;
  return task.completed + (task.length ? Math.min(task.received / task.length, 1) : 0);
});
const mib = (bytes: number) => n(bytes / (1024 * 1024), { maximumFractionDigits: 1 });

function updateNetwork() { online.value = navigator.onLine; }
onMounted(() => {
  window.addEventListener("online", updateNetwork);
  window.addEventListener("offline", updateNetwork);
  void refreshOfflineCatalog();
  void checkOfflineShell();
});
onBeforeUnmount(() => {
  window.removeEventListener("online", updateNetwork);
  window.removeEventListener("offline", updateNetwork);
});

function save(action: "save" | "update" | "continue") {
  const selection = makeOfflineSelection(props.kind, props.id, props.title, props.tracks);
  void saveOfflineCollection(selection, { verify: (signal) => fetchMe(true, signal), downloadUrl }, action,
    action === "update" ? (signal) => reloadOfflineSelection(selection, authFetch, signal) : undefined);
}
</script>

<template>
  <div v-if="offlineOwner && (tracks.length || entry || transfer)" class="offline-actions">
    <template v-if="transfer">
      <div class="offline-progress">
        <span role="status">{{ transfer.total ? t("offline.progress", { done: transfer.completed, total: transfer.total }) : t("offline.preparing") }}</span>
        <progress v-if="transfer.total" :value="fraction" :max="transfer.total" :aria-label="t('offline.save')" />
        <small v-if="transfer.currentTrack" class="offline-bytes">
          {{ transfer.currentTrack }}
          <template v-if="transfer.received"> · {{
            transfer.length
              ? t("offline.bytesOf", { done: mib(transfer.received), total: mib(transfer.length) })
              : t("offline.bytes", { n: mib(transfer.received) })
          }}</template>
        </small>
      </div>
      <button class="btn-secondary btn-sm" type="button" @click="stopOfflineSave(key)">{{ t("offline.stop") }}</button>
    </template>
    <template v-else-if="entry">
      <span class="offline-status">{{ t(entry.pending.length ? "offline.incomplete" : "offline.saved") }}</span>
      <button v-if="entry.pending.length" class="btn-secondary btn-sm" type="button" :disabled="!canTransfer" @click="save('continue')">
        {{ t("offline.continue") }}
      </button>
      <button class="btn-secondary btn-sm" type="button" :disabled="!canTransfer" @click="save('update')">{{ t("offline.update") }}</button>
      <button class="btn-secondary btn-sm" type="button" :disabled="!!offlineTransfer" @click="removeOfflineCollection(key)">
        {{ t("offline.remove") }}
      </button>
    </template>
    <button v-else class="btn-secondary btn-sm" type="button" :disabled="!canTransfer" @click="save('save')">
      <Icon name="download" /> {{ t("offline.save") }}
    </button>
    <small v-if="error && !transfer" class="offline-message" role="status">{{ t(`offline.errors.${error}`) }}</small>
    <small v-else-if="entry && !entry.pending.length && offlineShellReady === false" class="offline-message">
      {{ t("offline.shellUnavailable") }}
    </small>
  </div>
</template>

<style scoped>
.offline-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 0.45rem; }
.offline-progress { display: grid; gap: 0.25rem; min-inline-size: 9rem; max-inline-size: 18rem; }
.offline-progress progress { width: 100%; height: 0.3rem; accent-color: var(--color-accent); }
.offline-status, .offline-bytes { color: var(--color-text-secondary); }
.offline-bytes { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.offline-message { width: 100%; color: var(--color-text-secondary); }
</style>
