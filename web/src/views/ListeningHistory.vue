<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import Icon from "../components/Icon.vue";
import { usePlayerStore, type Track } from "../stores/player";

interface HistoryEvent { id: number; songId: string | null; playedAt: number; title: string; artist: string; album: string; playable: boolean }
interface Cursor { beforeTime: number; beforeId: number }
interface Stats { plays7: number; plays30: number; artist7: { artist: string; plays: number } | null; artist30: { artist: string; plays: number } | null }
interface HistoryResponse { enabled: boolean; events: HistoryEvent[]; next: Cursor | null; stats: Stats }
const { locale } = useI18n();
const { edgesonicFetch, edgesonicPost, hasPerm } = useAuth();
const player = usePlayerStore();
const zh = computed(() => locale.value === "zh-CN");
const label = (cn: string, en: string) => zh.value ? cn : en;
const enabled = ref(false);
const events = ref<HistoryEvent[]>([]);
const stats = ref<Stats>({ plays7: 0, plays30: 0, artist7: null, artist30: null });
const cursor = ref<Cursor | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const clearStage = ref<0 | 1 | 2>(0);
const dialog = ref<HTMLDialogElement>();
let request = 0;
let abort: AbortController | null = null;
let clearAbort: AbortController | null = null;
let returnFocus: HTMLElement | null = null;
const canRecord = computed(() => hasPerm("edit_annotations"));

async function load(append = false) {
  if (append && (!cursor.value || loading.value)) return;
  abort?.abort();
  const controller = new AbortController();
  abort = controller;
  const generation = ++request;
  const params = append && cursor.value ? { beforeTime: String(cursor.value.beforeTime), beforeId: String(cursor.value.beforeId) } : undefined;
  loading.value = true;
  error.value = "";
  try {
    const result = JSON.parse(await edgesonicFetch("listening-history", params, controller.signal)) as HistoryResponse & { error?: string };
    if (!Array.isArray(result.events) || !result.stats) throw new Error(result.error || "History unavailable");
    if (generation !== request || controller.signal.aborted) return;
    enabled.value = result.enabled;
    events.value = append ? [...events.value, ...result.events] : result.events;
    cursor.value = result.next;
    stats.value = result.stats;
  } catch {
    if (generation === request && !controller.signal.aborted) error.value = label("无法加载听歌历史。", "Could not load listening history.");
  } finally { if (generation === request) loading.value = false; }
}
async function setEnabled(value: boolean) {
  busy.value = true;
  error.value = "";
  try {
    const result = JSON.parse(await edgesonicPost("listening-history/settings", { enabled: value })) as { ok?: boolean; enabled?: boolean };
    if (!result.ok) throw new Error("Setting unavailable");
    enabled.value = result.enabled === true;
  } catch { error.value = label("无法更改记录设置。", "Could not update recording."); }
  finally { busy.value = false; }
}
async function openClear() {
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  clearStage.value = 1;
  await nextTick();
  dialog.value?.showModal();
}
function closeClear() {
  if (busy.value) return;
  dialog.value?.close();
  clearStage.value = 0;
  const focus = returnFocus;
  returnFocus = null;
  void nextTick(() => focus?.focus({ preventScroll: true }));
}
async function clearHistory() {
  busy.value = true;
  error.value = "";
  const controller = new AbortController();
  clearAbort = controller;
  try {
    let done = false;
    let cutoff: number | undefined;
    while (!done) {
      const result = JSON.parse(await edgesonicPost("listening-history/clear", { cutoff }, controller.signal)) as { ok?: boolean; done?: boolean; deleted?: number; cutoff?: number };
      if (!result.ok || typeof result.done !== "boolean" || typeof result.deleted !== "number" || !Number.isSafeInteger(result.cutoff) || (!result.done && result.deleted === 0)) throw new Error("Clear failed");
      cutoff = result.cutoff;
      done = result.done;
    }
    busy.value = false;
    closeClear();
    await load();
  } catch { if (!controller.signal.aborted) error.value = label("无法清空听歌历史。", "Could not clear listening history."); }
  finally { if (clearAbort === controller) clearAbort = null; busy.value = false; }
}
function dateText(seconds: number) {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(locale.value, { dateStyle: "medium", timeStyle: "short" }).format(date);
}
function play(event: HistoryEvent) {
  if (!event.songId || !event.playable) return;
  const track: Track = { id: event.songId, title: event.title, artist: event.artist, album: event.album, coverArt: event.songId, duration: 0 };
  player.setQueue([track], 0);
}
onMounted(() => void load());
onBeforeUnmount(() => { request++; abort?.abort(); clearAbort?.abort(); });
</script>

<template>
  <main class="history-page">
    <header class="heading"><div><p class="eyebrow">{{ label("个人", "PERSONAL") }}</p><h1>{{ label("听歌历史", "Listening history") }}</h1><p>{{ label("只记录开启后成功提交的播放，不影响收藏或已有累计次数。", "Only plays submitted after you enable recording are saved. Your favorites and existing totals stay unchanged.") }}</p></div></header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section class="setting" :aria-label="label('记录设置', 'Recording setting')">
      <div><strong>{{ enabled ? label("正在记录", "Recording on") : label("记录已暂停", "Recording paused") }}</strong><p>{{ enabled ? label("新提交的播放会加入个人历史。", "New submitted plays will be added to your history.") : label("开启后开始记录，不会补录过去的播放。", "Turn on to start recording; earlier plays will not be added.") }}</p></div>
      <button v-if="canRecord" class="btn-secondary" :disabled="busy || loading" @click="setEnabled(!enabled)">{{ enabled ? label("暂停记录", "Pause recording") : label("开启记录", "Enable recording") }}</button>
    </section>
    <section class="summary" :aria-label="label('个人统计', 'Personal statistics')">
      <div><span>{{ label("最近 7 天", "Last 7 days") }}</span><strong>{{ stats.plays7 }}</strong><small>{{ label("次播放", "plays") }}</small><p>{{ label("最常听：", "Top artist: ") }}{{ stats.artist7?.artist || "—" }}<template v-if="stats.artist7"> · {{ stats.artist7.plays }}</template></p></div>
      <div><span>{{ label("最近 30 天", "Last 30 days") }}</span><strong>{{ stats.plays30 }}</strong><small>{{ label("次播放", "plays") }}</small><p>{{ label("最常听：", "Top artist: ") }}{{ stats.artist30?.artist || "—" }}<template v-if="stats.artist30"> · {{ stats.artist30.plays }}</template></p></div>
    </section>
    <p class="hint">{{ label("统计按最近连续 7 天和 30 天计算；时间以本地时区显示。", "Statistics use rolling 7- and 30-day windows; times use your local time zone.") }}</p>
    <section class="history-list" :aria-busy="loading">
      <div class="list-heading"><h2>{{ label("最近播放", "Recent plays") }}</h2><button v-if="canRecord && events.length" class="btn-secondary" :disabled="busy" @click="openClear">{{ label("清空历史", "Clear history") }}</button></div>
      <p v-if="loading && !events.length" class="hint">{{ label("正在加载…", "Loading…") }}</p>
      <p v-else-if="!events.length && !error" class="hint">{{ label("还没有记录。", "No plays recorded yet.") }}</p>
      <div v-for="event in events" :key="event.id" class="history-row">
        <button class="play" :disabled="!event.playable || !hasPerm('stream')" :aria-label="label('播放 ', 'Play ') + event.title" @click="play(event)"><Icon name="play" /></button>
        <div class="track"><strong>{{ event.title }}</strong><span>{{ event.artist }}<template v-if="event.album"> · {{ event.album }}</template></span></div>
        <time>{{ dateText(event.playedAt) }}</time>
      </div>
      <button v-if="cursor" class="btn-secondary more" :disabled="loading" @click="load(true)">{{ loading ? label("正在加载…", "Loading…") : label("加载更多", "Load more") }}</button>
    </section>
    <Teleport to="body"><dialog v-if="clearStage" ref="dialog" class="modal-backdrop history-dialog" :aria-label="label('清空听歌历史', 'Clear listening history')" @cancel.prevent="closeClear" @click.self="closeClear"><div class="modal"><h2>{{ label("清空听歌历史？", "Clear listening history?") }}</h2><p v-if="clearStage === 1">{{ label("这会删除你的所有听歌事件。收藏和累计播放次数不会改变。", "This removes all of your listening events. Favorites and cumulative play counts will not change.") }}</p><p v-else>{{ label("请再次确认，删除后无法恢复。", "Confirm again. Deleted history cannot be restored.") }}</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="modal-actions"><button class="btn-secondary" :disabled="busy" @click="closeClear">{{ label("取消", "Cancel") }}</button><button v-if="clearStage === 1" class="btn-danger" @click="clearStage = 2">{{ label("继续", "Continue") }}</button><button v-else class="btn-danger" :disabled="busy" @click="clearHistory">{{ label("确认清空", "Clear history") }}</button></div></div></dialog></Teleport>
  </main>
</template>

<style scoped>
.history-page { max-width: 1000px; margin: auto; color: var(--color-text-primary); }
.heading { margin-bottom: 1.5rem; }.heading h1 { margin: 0 0 .4rem; }.heading p, .hint, .setting p { color: var(--color-text-secondary); }.eyebrow { color: var(--color-accent-primary) !important; font-size: .8rem; font-weight: 650; }
.setting { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 1rem; border: 1px solid var(--color-border-subtle); border-radius: 8px; background: var(--color-bg-secondary); }.setting p { margin: .35rem 0 0; }.setting button { flex-shrink: 0; }
.summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; margin-top: 1rem; }.summary > div { padding: 1rem; border-left: 3px solid var(--color-accent-primary); background: var(--color-bg-secondary); }.summary span { display: block; color: var(--color-text-secondary); }.summary strong { display: inline-block; margin: .3rem .35rem 0 0; font-size: 1.8rem; }.summary small, .summary p { color: var(--color-text-secondary); }.summary p { margin: .3rem 0 0; overflow-wrap: anywhere; }
.hint { font-size: .9rem; }.list-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-top: 2rem; }.list-heading h2 { font-size: 1.15rem; }.history-row { display: flex; align-items: center; gap: .75rem; padding: .7rem .2rem; border-bottom: 1px solid var(--color-border-subtle); }.play { width: 2rem; height: 2rem; flex: 0 0 2rem; border: 0; border-radius: 50%; background: var(--color-bg-tertiary); color: var(--color-text-primary); cursor: pointer; }.play:disabled { opacity: .4; cursor: default; }.track { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .2rem; }.track strong, .track span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }.track span, time { color: var(--color-text-secondary); font-size: .85rem; }.more { margin-top: 1rem; }.error { color: #d43b3b; }.history-dialog { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0; padding: 16px; }
@media (max-width: 600px) { .setting { align-items: flex-start; flex-direction: column; }.summary { gap: .5rem; }.summary > div { padding: .75rem; }.history-row { flex-wrap: wrap; }.history-row time { flex-basis: 100%; padding-left: 2.75rem; } }
</style>
