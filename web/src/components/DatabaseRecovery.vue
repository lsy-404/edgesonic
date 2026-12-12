<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { useAuth } from "../api";
import Icon from "./Icon.vue";

defineProps<{ configured: boolean }>();
const { t } = useI18n();
const { edgesonicPost, username, authSource, logout } = useAuth();
const router = useRouter();
const label = (key: string, params: Record<string, string> = {}) => t(`settings.common.cf.database.${key}`, params);
type Action = "preview" | "export" | "restore";
interface Preview { name: string; bookmark: string; timestamp: string }

const when = ref("");
const confirmation = ref("");
const preview = ref<Preview>();
const download = ref<string>();
const previous = ref<string>();
const error = ref("");
const busy = ref<Action>();
const bookmarkKey = computed(() => `edgesonic:restore:${username.value}`);
watch(bookmarkKey, key => {
  when.value = "";
  preview.value = undefined;
  confirmation.value = "";
  download.value = undefined;
  error.value = "";
  try { previous.value = sessionStorage.getItem(key) || undefined; }
  catch { previous.value = undefined; }
}, { immediate: true });
function dismissBookmark() {
  try { sessionStorage.removeItem(bookmarkKey.value); } catch { /* storage may be disabled */ }
  previous.value = undefined;
}
async function signInAgain() {
  const sso = authSource.value === "sso";
  await logout();
  if (!sso) await router.replace("/login");
}
const confirmText = computed(() => preview.value ? `RESTORE ${preview.value.name}` : "");
watch(when, () => {
  preview.value = undefined;
  confirmation.value = "";
  error.value = "";
});

async function run(action: Action) {
  if (busy.value || previous.value) return;
  if (action === "export" && !window.confirm(label("exportConfirm"))) return;
  if (action === "restore" && (!preview.value || confirmation.value !== confirmText.value)) return;
  busy.value = action;
  const key = bookmarkKey.value;
  error.value = "";
  const body: Record<string, string> = { action };
  if (action === "export") download.value = undefined;
  if (action === "preview") {
    preview.value = undefined;
    confirmation.value = "";
  }
  try {
    if (action === "preview") {
      const date = new Date(when.value);
      if (!Number.isFinite(date.getTime()) || date.getTime() > Date.now()) {
        error.value = "timestamp";
        return;
      }
      body.timestamp = date.toISOString();
    }
    if (action === "restore" && preview.value) {
      body.timestamp = preview.value.timestamp;
      body.bookmark = preview.value.bookmark;
      body.confirmation = confirmation.value;
    }
    const data = JSON.parse(await edgesonicPost("cf/database", body));
    if (key !== bookmarkKey.value && (action !== "restore" || !data.ok)) return;
    if (!data.ok) {
      error.value = data.error || "request";
      return;
    }
    if (action === "preview") preview.value = data;
    if (action === "export") download.value = data.url;
    if (action === "restore") {
      // The restored database may no longer contain the current login session.
      try { sessionStorage.setItem(key, data.previousBookmark); } catch { /* keep the visible bookmark */ }
      if (key === bookmarkKey.value) previous.value = data.previousBookmark;
    }
  } catch {
    if (key === bookmarkKey.value) error.value = action === "restore" ? "restore" : "request";
  } finally {
    if (action === "restore") {
      preview.value = undefined;
      confirmation.value = "";
    }
    busy.value = undefined;
  }
}
</script>

<template>
  <section class="database-recovery" :aria-label="label('title')" :aria-busy="!!busy">
    <h3 class="mono-label">{{ label("title") }}</h3>
    <p>{{ label("scope") }}</p>
    <p v-if="!previous && !configured">{{ label("configuration") }}</p>
    <template v-else-if="!previous">
      <div class="actions">
        <button type="button" class="btn-secondary btn-sm" :disabled="!!busy" @click="run('export')">
          <Icon name="download" size="15" />{{ label("exportSql") }}
        </button>
        <a v-if="download" :href="download" rel="noreferrer noopener" target="_blank" referrerpolicy="no-referrer">
          {{ label("download") }}
        </a>
      </div>
      <details>
        <summary>{{ label("timeTravel") }}</summary>
        <p>{{ label("restoreScope") }}</p>
        <form class="actions" @submit.prevent="run('preview')">
          <label>{{ label("localTime") }}
            <input v-model="when" required type="datetime-local" class="form-input" :disabled="!!busy" />
          </label>
          <button type="submit" class="btn-secondary btn-sm" :disabled="!!busy || !when">{{ label("preview") }}</button>
        </form>
        <div v-if="preview" class="review">
          <strong>{{ label("target", { name: preview.name, date: new Date(preview.timestamp).toLocaleString() }) }}</strong>
          <p>{{ label("nearest") }} <code>{{ preview.bookmark }}</code></p>
          <p class="danger">{{ label("warning") }}</p>
          <label>{{ label("type", { phrase: confirmText }) }}
            <input v-model="confirmation" class="form-input" autocomplete="off" :disabled="!!busy" />
          </label>
          <button type="button" class="btn-secondary btn-sm danger" :disabled="!!busy || confirmation !== confirmText"
            @click="run('restore')">{{ label("restoreNow") }}</button>
        </div>
      </details>
    </template>
    <div v-else class="review" role="status">
      <strong>{{ label("success") }}</strong>
      <p>{{ label("undo") }}</p>
      <code>{{ previous }}</code>
      <div class="actions">
        <a :href="'data:text/plain;charset=utf-8,' + encodeURIComponent(previous)"
          download="edgesonic-pre-restore-bookmark.txt">{{ label("saveBookmark") }}</a>
        <button type="button" class="btn-secondary btn-sm" @click="signInAgain">{{ label("signIn") }}</button>
        <button type="button" class="btn-secondary btn-sm" @click="dismissBookmark">{{ label("dismiss") }}</button>
      </div>
    </div>
    <p v-if="busy" role="status">{{ label(busy === "export" ? "exporting" : "working") }}</p>
    <p v-if="error" class="danger" role="alert">{{ label(error) }}</p>
  </section>
</template>

<style scoped>
.database-recovery { margin: 1rem 0; padding-block: 1rem; border-block: 1px dashed var(--color-border-subtle); font-size: var(--fs-sm); }
.database-recovery h3 { margin: 0; }
.database-recovery p { color: var(--color-text-secondary); margin: .5rem 0; line-height: 1.55; }
.actions { display: flex; align-items: flex-end; gap: .7rem; flex-wrap: wrap; }
.actions > a { align-self: center; color: var(--color-accent-primary); }
details { margin-top: .85rem; }
summary { cursor: pointer; width: fit-content; }
label { display: grid; gap: .35rem; max-width: 100%; }
input { min-width: 0; max-width: 100%; }
.review { display: grid; justify-items: start; gap: .5rem; padding-block: .9rem 0; overflow-wrap: anywhere; }
.review p { margin: 0; }
code { white-space: normal; overflow-wrap: anywhere; user-select: all; }
.database-recovery .danger { color: var(--color-status-error); }
</style>
