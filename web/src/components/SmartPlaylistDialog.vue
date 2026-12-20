<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { formatDuration, useAuth } from "../api";
import { SMART_PLAYLIST_PRESETS, type SmartPlaylistRules } from "../../../shared/smartPlaylists";

const props = defineProps<{ initial?: { id: string; name: string; rules: SmartPlaylistRules }; preset?: keyof typeof SMART_PLAYLIST_PRESETS }>();
const emit = defineEmits<{ close: []; saved: [id: string] }>();
const { locale } = useI18n();
const { edgesonicPost } = useAuth();
const zh = computed(() => locale.value === "zh-CN");
const label = (cn: string, en: string) => zh.value ? cn : en;
const dialog = ref<HTMLDialogElement>();
const presetNames = computed(() => ({ neverPlayed: label("从未听过", "Never played"), forgottenFavorites: label("久未播放的收藏", "Forgotten favorites"), recentlyAdded: label("最近入库", "Recently added") }));
const name = ref(props.initial?.name ?? (props.preset ? presetNames.value[props.preset] : ""));
const rules = ref<SmartPlaylistRules>({ ...(props.initial?.rules ?? (props.preset ? SMART_PLAYLIST_PRESETS[props.preset] : { sort: "added", descending: true, limit: 100 })) });
const busy = ref(false);
const error = ref("");
interface PreviewSong { id: string; title: string; artist?: string; album?: string; duration?: number }
const previewSongs = ref<PreviewSong[] | null>(null);
const previewBusy = ref(false);
const previewError = ref("");
const previewPanel = ref<HTMLElement>();
let previewController: AbortController | null = null;
let previewGeneration = 0;
const previewDuration = computed(() => (previewSongs.value ?? []).reduce((sum, song) => sum + (typeof song.duration === "number" && Number.isFinite(song.duration) && song.duration > 0 ? song.duration : 0), 0));
const previewMissingDuration = computed(() => (previewSongs.value ?? []).some((song) => typeof song.duration !== "number" || !Number.isFinite(song.duration) || song.duration < 0));
watch(rules, () => {
  previewGeneration++;
  previewController?.abort();
  previewSongs.value = null;
  previewBusy.value = false;
  previewError.value = "";
}, { deep: true, flush: "sync" });
async function preview() {
  previewController?.abort();
  const controller = new AbortController();
  previewController = controller;
  const generation = ++previewGeneration;
  previewBusy.value = true;
  previewSongs.value = null;
  previewError.value = "";
  try {
    const result = JSON.parse(await edgesonicPost("smart-playlists/preview", { rules: rules.value }, controller.signal)) as { songs?: PreviewSong[]; error?: string };
    if (!Array.isArray(result.songs)) throw new Error(result.error || "Preview failed");
    if (controller.signal.aborted || generation !== previewGeneration) return;
    previewSongs.value = result.songs;
    await nextTick();
    previewPanel.value?.scrollIntoView({ block: "nearest" });
  } catch {
    if (!controller.signal.aborted && generation === previewGeneration) {
      previewError.value = label("无法预览，请检查规则后重试。", "Could not preview. Check the rules and try again.");
      await nextTick();
      previewPanel.value?.scrollIntoView({ block: "nearest" });
    }
  } finally {
    if (previewController === controller) previewController = null;
    if (generation === previewGeneration) previewBusy.value = false;
  }
}
onBeforeUnmount(() => { previewGeneration++; previewController?.abort(); });
const favorite = computed({ get: () => rules.value.starred === undefined ? "any" : rules.value.starred ? "yes" : "no", set: (value: string) => { rules.value.starred = value === "any" ? undefined : value === "yes"; } });
function setNumber(key: "ratingMin" | "playCountMin" | "playCountMax" | "lastPlayedWithinDays" | "lastPlayedBeforeDays" | "addedWithinDays", event: Event) {
  const value = (event.target as HTMLInputElement).value;
  rules.value[key] = value === "" ? undefined : Number(value);
}
function usePreset(key: keyof typeof SMART_PLAYLIST_PRESETS) {
  rules.value = { ...SMART_PLAYLIST_PRESETS[key] };
  if (!props.initial) name.value = presetNames.value[key];
}
async function save() {
  if (!name.value.trim()) { error.value = label("请输入名称。", "Enter a name."); return; }
  busy.value = true;
  error.value = "";
  try {
    const response = JSON.parse(await edgesonicPost("smart-playlists", { id: props.initial?.id, name: name.value, rules: rules.value })) as { id?: string; error?: string };
    if (!response.id) throw new Error(response.error || "Save failed");
    emit("saved", response.id);
  } catch {
    error.value = label("保存失败，请检查规则后重试。", "Could not save. Check the rules and try again.");
  } finally { busy.value = false; }
}
onMounted(async () => { await nextTick(); dialog.value?.showModal(); });
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="modal-backdrop smart-dialog" :aria-label="label('智能歌单', 'Smart playlist')" @cancel.prevent="emit('close')" @click.self="emit('close')">
      <form class="modal smart-form" @submit.prevent="save">
        <div class="smart-scroll">
        <h2 class="modal-title">{{ initial ? label("编辑智能歌单", "Edit smart playlist") : label("新建智能歌单", "New smart playlist") }}</h2>
        <p>{{ label("歌曲会随曲库和个人收听记录自动更新。所有条件同时生效。", "Songs update automatically as your library and listening history change. All conditions must match.") }}</p>
        <div class="preset-row">
          <button v-for="(presetName, key) in presetNames" :key="key" type="button" class="btn-secondary btn-sm" @click="usePreset(key)">{{ presetName }}</button>
        </div>
        <label>{{ label("名称", "Name") }}<input v-model="name" class="form-input" maxlength="200" required /></label>
        <div class="fields">
          <label>{{ label("收藏", "Favorite") }}<select v-model="favorite" class="form-input"><option value="any">{{ label("不限", "Any") }}</option><option value="yes">{{ label("已收藏", "Favorite") }}</option><option value="no">{{ label("未收藏", "Not favorite") }}</option></select></label>
          <label>{{ label("最低评分（1–5）", "Minimum rating (1–5)") }}<input :value="rules.ratingMin ?? ''" type="number" min="1" max="5" class="form-input" @input="setNumber('ratingMin', $event)" /></label>
          <label>{{ label("最少播放次数", "Minimum plays") }}<input :value="rules.playCountMin ?? ''" type="number" min="0" max="1000000" class="form-input" @input="setNumber('playCountMin', $event)" /></label>
          <label>{{ label("最多播放次数", "Maximum plays") }}<input :value="rules.playCountMax ?? ''" type="number" min="0" max="1000000" class="form-input" @input="setNumber('playCountMax', $event)" /></label>
          <label>{{ label("最近播放于（天内）", "Played within (days)") }}<input :value="rules.lastPlayedWithinDays ?? ''" type="number" min="1" max="36500" class="form-input" @input="setNumber('lastPlayedWithinDays', $event)" /></label>
          <label>{{ label("未播放超过（天，含从未播放）", "Not played for (days, including never)") }}<input :value="rules.lastPlayedBeforeDays ?? ''" type="number" min="1" max="36500" class="form-input" @input="setNumber('lastPlayedBeforeDays', $event)" /></label>
          <label>{{ label("入库于（天内）", "Added within (days)") }}<input :value="rules.addedWithinDays ?? ''" type="number" min="1" max="36500" class="form-input" @input="setNumber('addedWithinDays', $event)" /></label>
          <label>{{ label("流派（完整匹配）", "Genre (exact match)") }}<input :value="rules.genre ?? ''" class="form-input" maxlength="200" @input="rules.genre = ($event.target as HTMLInputElement).value || undefined" /></label>
          <label>{{ label("排序", "Sort") }}<select v-model="rules.sort" class="form-input"><option value="title">{{ label("标题", "Title") }}</option><option value="added">{{ label("入库时间", "Date added") }}</option><option value="lastPlayed">{{ label("最近播放", "Last played") }}</option><option value="playCount">{{ label("播放次数", "Play count") }}</option><option value="rating">{{ label("评分", "Rating") }}</option><option value="random">{{ label("随机", "Random") }}</option></select></label>
          <label>{{ label("顺序", "Order") }}<select v-model="rules.descending" class="form-input"><option :value="true">{{ label("降序", "Descending") }}</option><option :value="false">{{ label("升序", "Ascending") }}</option></select></label>
          <label>{{ label("最多歌曲数", "Maximum songs") }}<input v-model.number="rules.limit" type="number" min="1" max="1000" required class="form-input" /></label>
        </div>
        <section v-if="previewSongs !== null || previewError" ref="previewPanel" class="preview-panel" aria-live="polite">
          <p v-if="previewError" role="alert" class="error">{{ previewError }}</p>
          <template v-else-if="previewSongs">
            <strong>{{ label("预览结果", "Preview") }}</strong>
            <p>{{ previewSongs.length }} {{ label("首", "songs") }} · {{ formatDuration(previewDuration) }}<template v-if="previewMissingDuration"> {{ label("（部分歌曲时长未知）", "(some durations unavailable)") }}</template></p>
            <p class="preview-hint">{{ label("按当前歌曲数上限显示。", "Results respect the current song limit.") }}<template v-if="rules.sort === 'random'"> {{ label("随机结果每次可能不同。", "Random results may differ on each request.") }}</template></p>
            <ul v-if="previewSongs.length"><li v-for="song in previewSongs.slice(0, 5)" :key="song.id"><span>{{ song.title }}</span><small>{{ song.artist || "—" }}</small></li></ul>
            <p v-else>{{ label("没有匹配的歌曲。", "No songs match these rules.") }}</p>
          </template>
        </section>
        <p v-if="error" role="alert" class="error">{{ error }}</p>
        </div>
        <div class="modal-actions smart-actions"><button type="button" class="btn-secondary preview-button" :disabled="busy || previewBusy" @click="preview">{{ previewBusy ? label("预览中…", "Previewing…") : label("预览", "Preview") }}</button><button type="button" class="btn-secondary" @click="emit('close')">{{ label("取消", "Cancel") }}</button><button class="btn-primary" :disabled="busy">{{ busy ? label("保存中…", "Saving…") : label("保存", "Save") }}</button></div>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.smart-dialog { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0; padding: 16px; }
.smart-form { display: flex; flex-direction: column; width: min(720px, calc(100vw - 32px)); max-width: 720px; max-height: calc(100dvh - 32px); padding: 0; overflow: hidden; }
.smart-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 1.5rem 1.5rem 0; overscroll-behavior: contain; }
.smart-actions { flex: 0 0 auto; flex-wrap: wrap; margin: 0; padding: 1rem 1.5rem; border-top: 1px solid var(--color-border-subtle); background: var(--color-bg-secondary); }
.preview-button { margin-right: auto; }
.preview-panel { margin-top: 1rem; padding: .8rem; border: 1px solid var(--color-border-subtle); border-radius: 6px; background: var(--color-bg-tertiary); }
.preview-panel p { margin: .35rem 0; }
.preview-hint, .preview-panel small { font-size: .8rem; color: var(--color-text-secondary); }
.preview-panel ul { list-style: none; padding: 0; margin: .5rem 0 0; }
.preview-panel li { display: flex; justify-content: space-between; gap: 1rem; padding: .25rem 0; }
.preview-panel li span, .preview-panel li small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 480px) {
  .smart-scroll { padding: 1rem 1rem 0; }
  .smart-actions { padding: .75rem 1rem; gap: .5rem; }
  .smart-actions button { flex: 1 1 auto; }
  .preview-button { margin-right: 0; }
  .fields { grid-template-columns: minmax(0, 1fr); }
}
.smart-form p { color: var(--color-text-secondary); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0.75rem; margin-top: 0.75rem; }
label { display: flex; flex-direction: column; gap: 0.3rem; }
.preset-row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.75rem 0; }
.error { color: #d43b3b !important; }
</style>
