<!-- SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS -->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { currentOfflineOwner, offlineOwner } from "../api";
import OfflineCollectionAction from "../components/OfflineCollectionAction.vue";
import Icon from "../components/Icon.vue";
import { offlineCatalog, offlineError, refreshOfflineCatalog, type OfflineCollection } from "../lib/offlineLibrary";
import { OFFLINE_MAX_BYTES } from "../lib/offlineMediaDb";
import { checkOfflineShell, offlineShellReady } from "../lib/offlineShell";
import { usePlayerStore } from "../stores/player";

const { t, n } = useI18n();
const player = usePlayerStore();
const loading = ref(true);
onMounted(async () => {
  void checkOfflineShell();
  await refreshOfflineCatalog();
  loading.value = false;
});
function formatStorage(bytes: number): string {
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  return t(["offline.b", "offline.kib", "offline.bytes", "offline.gib"][unit], {
    n: n(bytes / (1024 ** unit), { maximumFractionDigits: 1 }),
  });
}

function playable(collection: OfflineCollection) {
  return collection.tracks.filter((track) => offlineCatalog.value.savedTracks.has(track.id));
}

function play(collection: OfflineCollection, from = 0) {
  const owner = currentOfflineOwner();
  if (!owner || owner !== collection.owner) return;
  const tracks = playable(collection).map((track) => ({
    ...track,
    offline: { owner, key: collection.key },
  }));
  if (tracks.length) player.setQueue(tracks, from);
}
</script>

<template>
  <section class="page offline-library">
    <div class="page-header">
      <h1 class="page-title">{{ t("offline.title") }}</h1>
      <div v-if="offlineOwner && !loading && offlineError?.key !== ''" class="offline-storage">
        <Icon name="download" />
        <span>{{ t("offline.storageUsed", { used: formatStorage(offlineCatalog.bytes), total: formatStorage(OFFLINE_MAX_BYTES) }) }}</span>
      </div>
    </div>
    <p v-if="offlineOwner && offlineShellReady === false" class="offline-message">{{ t("offline.shellUnavailable") }}</p>
    <p v-if="!offlineOwner" class="offline-message">{{ t("offline.signIn") }}</p>
    <p v-else-if="loading" class="offline-message">{{ t("common.loading") }}</p>
    <p v-else-if="offlineError?.key === ''" class="offline-message" role="status">{{ t(`offline.errors.${offlineError.failure}`) }}</p>
    <p v-else-if="offlineCatalog.collections.length === 0" class="offline-message">{{ t("offline.empty") }}</p>
    <div v-else class="offline-collections">
      <article v-for="collection in offlineCatalog.collections" :key="collection.key" class="offline-collection">
        <header class="offline-header">
          <div class="offline-emblem"><Icon :name="collection.kind" :size="20" /></div>
          <div class="offline-heading">
            <span class="offline-kind">{{ t(`offline.${collection.kind}`) }}</span>
            <h2>{{ collection.title }}</h2>
            <p>
              <template v-if="collection.kind === 'album' && collection.tracks[0]?.artist">{{ collection.tracks[0].artist }} · </template>
              {{ t("offline.tracksSaved", { saved: playable(collection).length, total: collection.tracks.length }) }}
            </p>
          </div>
          <button class="btn-primary btn-sm" type="button" :disabled="playable(collection).length === 0" @click="play(collection)">
            <Icon name="play" /> {{ t("offline.play") }}
          </button>
        </header>
        <OfflineCollectionAction :kind="collection.kind" :id="collection.id" :title="collection.title" :tracks="collection.tracks" />
        <details v-if="playable(collection).length">
          <summary>{{ t("offline.trackList", { n: playable(collection).length }) }}</summary>
          <ol class="offline-tracks">
            <li v-for="(track, index) in playable(collection)" :key="`${track.id}:${index}`">
              <button class="offline-track" type="button" @click="play(collection, index)">
                <span>{{ track.title }}</span>
                <span>{{ track.artist }}</span>
              </button>
            </li>
          </ol>
        </details>
      </article>
    </div>
  </section>
</template>

<style scoped>
.offline-library { max-width: 66rem; }
.offline-collections { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 23rem), 1fr)); gap: 1rem; }
.offline-collection { min-width: 0; display: grid; gap: 0.8rem; align-content: start; padding: 1rem; border: 1px solid var(--color-border); border-radius: 0.7rem; background: var(--color-bg-surface); }
.offline-header { display: flex; align-items: center; gap: 0.65rem; }
.offline-emblem { display: grid; place-items: center; flex: 0 0 2.6rem; height: 2.6rem; border: 1px solid var(--color-border); border-radius: 0.5rem; color: var(--color-accent); }
.offline-heading { flex: 1; min-width: 0; }
.offline-storage { display: flex; align-items: center; gap: 0.4rem; padding: 0.4rem 0.65rem; border: 1px solid var(--color-border); border-radius: 0.45rem; color: var(--color-text-secondary); font-size: 0.85rem; }
.offline-heading h2 { overflow-wrap: anywhere; margin: 0.2rem 0; font-size: 1.15rem; }
.offline-heading p, .offline-kind, .offline-message { color: var(--color-text-secondary); }
.offline-heading p, .offline-kind { margin: 0; font-size: 0.85rem; }
.offline-tracks { margin: 0.4rem 0 0; padding-inline-start: 1.6rem; }
.offline-track { background: transparent; border: 0; color: var(--color-text-primary); cursor: pointer; text-align: start; display: flex; width: 100%; justify-content: space-between; gap: 0.6rem; padding: 0.4rem; border-radius: 0.25rem; }
.offline-track:hover { background: var(--color-bg-hover); }
.offline-track span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.offline-track span + span { color: var(--color-text-secondary); }
summary { cursor: pointer; }
</style>
