<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { fileTrashMessages, type FileTrashItem } from "../lib/fileTrash";

const emit = defineEmits<{ close: []; restored: [] }>();
const { t } = useI18n({ useScope: "local", messages: fileTrashMessages, missingWarn: false, fallbackWarn: false });
const { storageFetch, storagePost } = useAuth();
const dialog = ref<HTMLDialogElement>();
const confirmCancel = ref<HTMLButtonElement>();
const items = ref<FileTrashItem[]>([]);
const nextCursor = ref<string | null>(null);
const confirmItem = ref<FileTrashItem | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");

type TrashResponse = { ok: boolean; code?: string; done?: boolean };

async function load(cursor?: string) {
  if (loading.value) return;
  loading.value = true;
  try {
    const text = await storageFetch("files/trash", cursor ? { cursor } : undefined);
    const data = JSON.parse(text) as TrashResponse & { items: FileTrashItem[]; nextCursor: string | null };
    if (!data.ok) throw new Error();
    items.value = cursor ? [...items.value, ...data.items] : data.items;
    nextCursor.value = data.nextCursor;
  } catch {
    error.value ||= t("fileTrash.loadError");
  } finally {
    loading.value = false;
  }
}

function refresh() {
  error.value = "";
  void load();
}

function forget(id: string) {
  items.value = items.value.filter(item => item.id !== id);
}

async function restore(item: FileTrashItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const data = JSON.parse(await storagePost(`files/trash/${item.id}/restore`, {})) as TrashResponse;
    if (data.ok) {
      forget(item.id);
      notice.value = t("fileTrash.restored");
      emit("restored");
    } else if (data.code === "trash_item_missing") {
      forget(item.id);
      notice.value = t("fileTrash.itemMissing");
    } else if (data.code === "trash_purge_started") {
      item.purging = true;
      error.value = t("fileTrash.purgePending");
    } else {
      error.value = t(data.code === "trash_restore_conflict" ? "fileTrash.restoreConflict" : "fileTrash.restoreError");
    }
  } catch {
    error.value = t("fileTrash.restoreError");
  } finally {
    busy.value = false;
  }
}

async function confirmPurge(item: FileTrashItem) {
  confirmItem.value = item;
  await nextTick();
  confirmCancel.value?.focus();
}

async function purge() {
  const item = confirmItem.value;
  if (!item || busy.value) return;
  confirmItem.value = null;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    let data: TrashResponse;
    do {
      data = JSON.parse(await storagePost(`files/trash/${item.id}/purge`, { confirm: true })) as TrashResponse;
      if (!data.ok) break;
      item.purging = true;
    } while (!data.done);
    if (data.ok || data.code === "trash_item_missing") {
      forget(item.id);
      notice.value = t(data.ok ? "fileTrash.purged" : "fileTrash.itemMissing");
    } else {
      error.value = t("fileTrash.purgeError");
      await load();
    }
  } catch {
    error.value = t("fileTrash.purgeError");
    await load();
  } finally {
    busy.value = false;
  }
}

function close() {
  if (busy.value) return;
  dialog.value?.close();
  emit("close");
}

function cancel() {
  if (confirmItem.value) confirmItem.value = null;
  else close();
}

onMounted(() => {
  dialog.value?.showModal();
  void load();
});
</script>

<template>
  <dialog ref="dialog" class="trash-dialog" aria-labelledby="r2-trash-title" @cancel.prevent="cancel" @click.self="close">
    <div class="trash-panel">
      <header class="trash-header">
        <h2 id="r2-trash-title">{{ t("fileTrash.title") }}</h2>
        <div class="trash-actions">
          <button class="btn-secondary" :disabled="busy || loading || !!confirmItem" @click="refresh">{{ t("files.refresh") }}</button>
          <button class="btn-secondary" :disabled="busy" @click="close">{{ t("common.close") }}</button>
        </div>
      </header>
      <p v-if="error" class="trash-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="trash-notice" role="status">{{ notice }}</p>
      <div v-if="confirmItem" class="trash-confirm">
        <p>{{ t("fileTrash.purgeConfirm", { path: confirmItem.path }) }}</p>
        <div class="trash-actions">
          <button ref="confirmCancel" class="btn-secondary" @click="confirmItem = null">{{ t("common.cancel") }}</button>
          <button class="btn-danger" @click="purge">{{ t("fileTrash.purge") }}</button>
        </div>
      </div>
      <ul v-if="items.length" class="trash-list">
        <li v-for="item in items" :key="item.id" class="trash-row">
          <div class="trash-item">
            <span class="trash-path">{{ item.path }}</span>
            <span class="trash-details">
              {{ new Date(item.deletedAt * 1000).toLocaleString() }}
              <template v-if="item.kind === 'folder'"> · {{ t("fileTrash.fileCount", item.fileCount) }}</template>
              <template v-if="item.purging"> · {{ t("fileTrash.purgePending") }}</template>
            </span>
          </div>
          <div class="trash-actions">
            <button v-if="!item.purging" class="btn-secondary" :disabled="busy || loading || !!confirmItem" @click="restore(item)">
              {{ t("fileTrash.restore") }}
            </button>
            <button class="btn-danger" :disabled="busy || loading || !!confirmItem" @click="confirmPurge(item)">
              {{ t(item.purging ? "fileTrash.purgeRetry" : "fileTrash.purge") }}
            </button>
          </div>
        </li>
      </ul>
      <p v-if="loading || busy" class="trash-status" role="status">{{ t("common.loading") }}</p>
      <p v-else-if="!items.length && !error" class="trash-status">{{ t("fileTrash.empty") }}</p>
      <button
        v-if="nextCursor"
        class="btn-secondary trash-more"
        :disabled="busy || loading || !!confirmItem"
        @click="load(nextCursor)"
      >{{ t("fileTrash.loadMore") }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.trash-dialog {
  width: min(46rem, calc(100vw - 2rem));
  max-height: calc(100dvh - 2rem);
  padding: 0;
  color: var(--color-text-primary);
  background: var(--color-bg-surface, var(--color-bg-primary));
  border: 1px solid var(--color-border-default);
}
.trash-dialog::backdrop { background: rgb(0 0 0 / 65%); }
.trash-panel { padding: 1.25rem; }
.trash-header, .trash-row, .trash-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.65rem;
}
.trash-header, .trash-row { justify-content: space-between; }
.trash-header h2 { margin: 0; font-size: var(--fs-lg); }
.trash-list { margin: 1rem 0 0; padding: 0; list-style: none; }
.trash-row { padding: 0.8rem 0; border-top: 1px solid var(--color-border-subtle); }
.trash-item { display: grid; gap: 0.2rem; min-width: 0; }
.trash-path { overflow-wrap: anywhere; }
.trash-details, .trash-status, .trash-notice { color: var(--color-text-secondary); font-size: var(--fs-sm); }
.trash-confirm {
  margin-top: 1rem;
  padding: 0.75rem;
  border: 1px solid var(--color-status-error);
  overflow-wrap: anywhere;
}
.trash-confirm p { margin-top: 0; }
.trash-error { color: var(--color-status-error); }
.trash-more { margin-top: 0.75rem; }
</style>
