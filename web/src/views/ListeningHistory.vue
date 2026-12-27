<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { discardListeningReports } from "../lib/listeningReports";
import { listeningRevision } from "../lib/listeningRevision";
import Icon from "../components/Icon.vue";
import BudgetedImage from "../components/BudgetedImage.vue";
import { useDetailStore } from "../stores/detail";
import { usePlayerStore, type Track } from "../stores/player";

interface HistoryEvent { id: number; songId: string | null; playedAt: number; title: string; artist: string; album: string; playable: boolean; source: "browser" | "client" | "unknown"; userAgent: string | null }
interface Cursor { beforeTime: number; beforeId: number }
interface Stats { plays7: number; plays30: number; artist7: { artist: string; plays: number } | null; artist30: { artist: string; plays: number } | null }
interface RankedArtist { id: string | null; artist: string; coverArt: string | null; plays: number }
interface RankedAlbum { id: string | null; album: string; artist: string; coverArt: string | null; plays: number }
interface RankedTrack { id: string | null; title: string; artist: string; album: string; coverArt: string | null; plays: number; playable: boolean }
interface Analysis { period: string; plays: number; activeDays: number; tracks: number; artists: number; albums: number; topArtists: RankedArtist[]; topAlbums: RankedAlbum[]; topTracks: RankedTrack[]; trend: { bucket: string; plays: number }[] }
interface HistoryResponse { enabled: boolean; events: HistoryEvent[]; next: Cursor | null; stats: Stats }
const { locale } = useI18n();
const { edgesonicFetch, edgesonicPost, hasPerm, coverArtUrl } = useAuth();
const player = usePlayerStore();
const detail = useDetailStore();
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
const utcNow = new Date().toISOString();
const periodType = ref<"month" | "year">("month");
const month = ref(utcNow.slice(0, 7));
const year = ref(utcNow.slice(0, 4));
const period = computed(() => periodType.value === "month" ? month.value : year.value);
const analysis = ref<Analysis | null>(null);
const ranking = ref<"artists" | "albums" | "tracks">("artists");
const failedCovers = ref(new Set<string>());
const rankingItems = computed(() => {
  if (!analysis.value) return [];
  if (ranking.value === "artists") return analysis.value.topArtists.map(item => ({ ...item, name: item.artist, subtitle: "", playable: false, album: "" }));
  if (ranking.value === "albums") return analysis.value.topAlbums.map(item => ({ ...item, name: item.album, subtitle: item.artist, playable: false }));
  return analysis.value.topTracks.map(item => ({ ...item, name: item.title, subtitle: item.artist }));
});
function openRanking(item: (typeof rankingItems.value)[number]) {
  if (!item.id) return;
  if (ranking.value === "artists") detail.openArtist(item.id);
  else if (ranking.value === "albums") detail.openAlbum(item.id);
  else if (item.playable && hasPerm("stream")) player.setQueue([{ id: item.id, title: item.name, artist: item.artist, album: item.album, coverArt: item.coverArt || item.id, duration: 0 }], 0);
}
function failCover(key: string) { failedCovers.value.add(key); }
watch(ranking, () => { failedCovers.value = new Set(); });
const analysisLoading = ref(false);
const analysisError = ref(false);
const selectedBucket = ref<{ bucket: string; plays: number } | null>(null);
const maxTrendPlays = computed(() => Math.max(1, ...(analysis.value?.trend.map(item => item.plays) ?? [])));
let analysisRequest = 0;
let analysisAbort: AbortController | null = null;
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
async function loadAnalysis() {
  analysisAbort?.abort();
  const generation = ++analysisRequest;
  analysis.value = null;
  failedCovers.value = new Set();
  selectedBucket.value = null;
  analysisLoading.value = false;
  analysisError.value = false;
  if (!/^[1-9]\d{3}(-(0[1-9]|1[0-2]))?$/.test(period.value)) return;
  const controller = new AbortController();
  analysisAbort = controller;
  analysisLoading.value = true;
  try {
    const result = JSON.parse(await edgesonicFetch("listening-history/analysis", { period: period.value }, controller.signal)) as Analysis;
    if (!Array.isArray(result.trend) || !Array.isArray(result.topArtists) || !Array.isArray(result.topAlbums) || !Array.isArray(result.topTracks)) throw new Error("Analysis unavailable");
    if (generation === analysisRequest && !controller.signal.aborted) analysis.value = result;
  } catch {
    if (generation === analysisRequest && !controller.signal.aborted) analysisError.value = true;
  } finally { if (generation === analysisRequest) analysisLoading.value = false; }
}
watch(period, () => void loadAnalysis());
async function setEnabled(value: boolean) {
  busy.value = true;
  error.value = "";
  try {
    const result = JSON.parse(await edgesonicPost("listening-history/settings", { enabled: value })) as { ok?: boolean; enabled?: boolean };
    if (!result.ok) throw new Error("Setting unavailable");
    enabled.value = result.enabled === true;
    if (!enabled.value) discardListeningReports();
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
    discardListeningReports();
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
    await Promise.all([load(), loadAnalysis()]);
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
watch(listeningRevision, () => {
  if (enabled.value && !busy.value) { void load(); void loadAnalysis(); }
});
onMounted(() => { void load(); void loadAnalysis(); });
onBeforeUnmount(() => { request++; analysisRequest++; abort?.abort(); clearAbort?.abort(); analysisAbort?.abort(); });
</script>

<template>
  <main class="history-page">
    <header class="heading">
      <h1>{{ label("听歌历史", "Listening history") }}</h1>
      <button v-if="canRecord" class="btn-secondary" :disabled="busy || loading" @click="setEnabled(!enabled)">
        {{ enabled ? label("暂停记录", "Pause recording") : label("开启记录", "Enable recording") }}
      </button>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section class="analysis" :aria-busy="analysisLoading">
      <div class="list-heading"><h2>{{ label("听歌分析", "Listening analysis") }}</h2><div class="period-controls">
        <label><span class="sr-only">{{ label("统计周期", "Period") }}</span><select v-model="periodType"><option value="month">{{ label("按月", "Monthly") }}</option><option value="year">{{ label("按年", "Yearly") }}</option></select></label>
        <label v-if="periodType === 'month'"><span class="sr-only">{{ label("选择月份", "Select month") }}</span><input v-model="month" type="month" /></label>
        <label v-else><span class="sr-only">{{ label("选择年份", "Select year") }}</span><input v-model="year" type="text" inputmode="numeric" pattern="[1-9][0-9]{3}" maxlength="4" :aria-invalid="!/^[1-9]\d{3}$/.test(year)" /></label>
      </div></div>
      <p v-if="analysisLoading" class="hint">{{ label("正在加载…", "Loading…") }}</p>
      <p v-else-if="analysisError" class="error" role="alert">{{ label("无法加载听歌分析。", "Could not load listening analysis.") }}</p>
      <template v-else-if="analysis">
        <div class="analysis-stats">
          <div><strong>{{ analysis.plays }}</strong><span>{{ label("次播放", "Plays") }}</span></div>
          <div><strong>{{ analysis.activeDays }}</strong><span>{{ label("活跃天数", "Active days") }}</span></div>
          <div><strong>{{ analysis.tracks }}</strong><span>{{ label("首歌曲", "Tracks") }}</span></div>
          <div><strong>{{ analysis.albums }}</strong><span>{{ label("张专辑", "Albums") }}</span></div>
          <div><strong>{{ analysis.artists }}</strong><span>{{ label("位歌手", "Artists") }}</span></div>
        </div>
        <div class="analysis-content">
          <div class="trend-panel">
            <h3>{{ label("播放趋势", "Listening trend") }}</h3>
            <p v-if="!analysis.plays" class="hint">{{ label("所选时段没有播放记录。", "No plays in this period.") }}</p>
            <template v-else>
              <div class="trend" :aria-label="label('播放趋势', 'Listening trend')">
                <button v-for="item in analysis.trend" :key="item.bucket" class="trend-item" :aria-label="`${item.bucket}: ${item.plays} ${label('次播放', 'plays')}`" :title="`${item.bucket}: ${item.plays}`" @click="selectedBucket = item" @focus="selectedBucket = item" @mouseenter="selectedBucket = item"><span class="bar" :style="{ height: `${item.plays / maxTrendPlays * 100}%` }"></span><span class="bucket-label">{{ item.bucket.slice(-2) }}</span></button>
              </div>
              <p class="trend-detail" aria-live="polite">{{ selectedBucket ? `${selectedBucket.bucket} · ${selectedBucket.plays} ${label('次播放', 'plays')}` : " " }}</p>
            </template>
            <section class="summary" :aria-label="label('个人统计', 'Personal statistics')">
              <div><span>{{ label("最近 7 天", "Last 7 days") }}</span><strong>{{ stats.plays7 }}</strong><small>{{ label("次播放", "plays") }}</small><p>{{ label("最常听：", "Top artist: ") }}{{ stats.artist7?.artist || "—" }}<template v-if="stats.artist7"> · {{ stats.artist7.plays }}</template></p></div>
              <div><span>{{ label("最近 30 天", "Last 30 days") }}</span><strong>{{ stats.plays30 }}</strong><small>{{ label("次播放", "plays") }}</small><p>{{ label("最常听：", "Top artist: ") }}{{ stats.artist30?.artist || "—" }}<template v-if="stats.artist30"> · {{ stats.artist30.plays }}</template></p></div>
            </section>
          </div>
          <div class="ranking-panel">
            <div class="ranking-heading">
              <h3>{{ label("排行榜", "Rankings") }}</h3>
              <div class="ranking-tabs" role="group" :aria-label="label('榜单类型', 'Ranking type')">
                <button v-for="tab in (['artists', 'albums', 'tracks'] as const)" :key="tab" :class="{ active: ranking === tab }" :aria-pressed="ranking === tab" @click="ranking = tab">{{ tab === 'artists' ? label('歌手', 'Artists') : tab === 'albums' ? label('专辑', 'Albums') : label('歌曲', 'Tracks') }}</button>
              </div>
            </div>
            <p v-if="!rankingItems.length" class="hint">{{ label("暂无记录。", "No plays yet.") }}</p>
            <ol :key="ranking" class="ranking-list">
              <li v-for="(item, index) in rankingItems" :key="JSON.stringify([item.id, item.name, item.artist, item.album])">
                <span class="rank-number">{{ index + 1 }}</span>
                <button class="ranking-item" :disabled="!item.id || (ranking === 'tracks' && (!item.playable || !hasPerm('stream')))" @click="openRanking(item)">
                  <span class="ranking-cover" :class="{ artist: ranking === 'artists' }">
                    <BudgetedImage v-if="item.coverArt && !failedCovers.has(`${ranking}:${index}`)" :key="`${ranking}:${item.coverArt}`" :src="coverArtUrl(item.coverArt, 96)" alt="" @error="failCover(`${ranking}:${index}`)" />
                    <Icon v-else :name="ranking === 'artists' ? 'users' : ranking === 'albums' ? 'album' : 'music'" />
                  </span>
                  <span class="ranking-name"><strong>{{ item.name }}</strong><small v-if="item.subtitle">{{ item.subtitle }}</small></span>
                  <span class="ranking-plays">{{ item.plays }}{{ label(" 次", item.plays === 1 ? " play" : " plays") }}</span>
                </button>
              </li>
            </ol>
          </div>
        </div>
      </template>
    </section>
    <section class="history-list" :aria-busy="loading">
      <div class="list-heading"><h2>{{ label("最近播放", "Recent plays") }}</h2><button v-if="canRecord && events.length" class="btn-secondary" :disabled="busy" @click="openClear">{{ label("清空历史", "Clear history") }}</button></div>
      <p v-if="loading && !events.length" class="hint">{{ label("正在加载…", "Loading…") }}</p>
      <p v-else-if="!events.length && !error" class="hint">{{ label("还没有记录。", "No plays recorded yet.") }}</p>
      <div v-for="event in events" :key="event.id" class="history-row">
        <button class="play" :disabled="!event.playable || !hasPerm('stream')" :aria-label="label('播放 ', 'Play ') + event.title" @click="play(event)"><Icon name="play" /></button>
        <div class="track"><strong>{{ event.title }}</strong><span>{{ event.artist }}<template v-if="event.album"> · {{ event.album }}</template></span></div>
        <div class="event-meta"><time>{{ dateText(event.playedAt) }}</time><span>{{ event.source === "browser" ? label("浏览器", "Browser") : event.source === "client" ? label("客户端", "Client") : label("未知来源", "Unknown source") }}</span><span v-if="event.userAgent" class="user-agent" :title="event.userAgent">{{ event.userAgent }}</span></div>
      </div>
      <button v-if="cursor" class="btn-secondary more" :disabled="loading" @click="load(true)">{{ loading ? label("正在加载…", "Loading…") : label("加载更多", "Load more") }}</button>
    </section>
    <Teleport to="body"><dialog v-if="clearStage" ref="dialog" class="modal-backdrop history-dialog" :aria-label="label('清空听歌历史', 'Clear listening history')" @cancel.prevent="closeClear" @click.self="closeClear"><div class="modal"><h2>{{ label("清空听歌历史？", "Clear listening history?") }}</h2><p v-if="clearStage === 1">{{ label("这会删除你的所有听歌事件。收藏和累计播放次数不会改变。", "This removes all of your listening events. Favorites and cumulative play counts will not change.") }}</p><p v-else>{{ label("请再次确认，删除后无法恢复。", "Confirm again. Deleted history cannot be restored.") }}</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="modal-actions"><button class="btn-secondary" :disabled="busy" @click="closeClear">{{ label("取消", "Cancel") }}</button><button v-if="clearStage === 1" class="btn-danger" @click="clearStage = 2">{{ label("继续", "Continue") }}</button><button v-else class="btn-danger" :disabled="busy" @click="clearHistory">{{ label("确认清空", "Clear history") }}</button></div></div></dialog></Teleport>
  </main>
</template>

<style scoped>
.history-page { container-type: inline-size; max-width: 1120px; margin: auto; color: var(--color-text-primary); }
.heading { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; }
.heading h1 { margin: 0; }
.hint { color: var(--color-text-secondary); }
.summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; margin-top: 1rem; }
.summary > div { padding: 1rem; border-radius: .75rem; background: var(--color-bg-secondary); }
.summary span { display: block; color: var(--color-text-secondary); }
.summary strong { display: inline-block; margin: .3rem .35rem 0 0; font-size: 1.8rem; }
.summary small, .summary p { color: var(--color-text-secondary); }
.summary p { margin: .3rem 0 0; overflow-wrap: anywhere; }
.hint { font-size: .9rem; }
.list-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-top: 2rem; }
.list-heading h2 { font-size: 1.15rem; }
.history-row { display: flex; align-items: center; gap: .75rem; padding: .7rem .2rem; border-bottom: 1px solid var(--color-border-subtle); }
.play { width: 2rem; height: 2rem; flex: 0 0 2rem; border: 0; border-radius: 50%; background: var(--color-bg-tertiary); color: var(--color-text-primary); cursor: pointer; }
.play:disabled { opacity: .4; cursor: default; }
.track { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .2rem; }
.track strong, .track span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.track span, time { color: var(--color-text-secondary); font-size: .85rem; }
.more { margin-top: 1rem; }
.error { color: #d43b3b; }
.history-dialog { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0; padding: 16px; }
.period-controls { display: flex; gap: .5rem; }
.period-controls select, .period-controls input { color: var(--color-text-primary); background: var(--color-bg-secondary); border: 1px solid var(--color-border-subtle); border-radius: 6px; padding: .45rem; }
.period-controls input[type=text] { width: 6rem; }
.analysis-stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: .5rem; }
.analysis-stats > div { display: flex; flex-direction: column; gap: .25rem; padding: .8rem; border-radius: .75rem; background: var(--color-bg-secondary); }
.analysis-stats strong { font-size: 1.4rem; }
.analysis-stats span { color: var(--color-text-secondary); font-size: .85rem; }
.analysis h3 { font-size: 1rem; margin: 0 0 .7rem; }
.trend { display: flex; align-items: stretch; gap: 2px; height: 14rem; border-bottom: 1px solid var(--color-border-subtle); }
.trend-item { display: flex; flex: 1; min-width: 0; flex-direction: column; align-items: center; justify-content: flex-end; padding: 0 1px; border: 0; background: transparent; color: var(--color-text-secondary); cursor: pointer; }
.trend-item:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: 2px; }
.bar { display: block; width: 100%; flex-shrink: 1; background: var(--color-accent-primary); border-radius: 3px 3px 0 0; }
.bucket-label { font-size: .65rem; margin-top: .25rem; }
.trend-item:nth-child(even) .bucket-label { visibility: hidden; }
.trend-detail { min-height: 1.2em; color: var(--color-text-secondary); font-size: .85rem; }
.event-meta { display: flex; min-width: 0; flex-direction: column; align-items: flex-end; gap: .2rem; color: var(--color-text-secondary); font-size: .85rem; }
.user-agent { max-width: min(18rem, 80cqw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.analysis-content { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr); margin-top: 1rem; gap: 1rem; }
.trend-panel, .ranking-panel { min-width: 0; border: 1px solid var(--color-border-subtle); border-radius: .9rem; padding: 1rem; }
.ranking-item:not(:disabled):hover { color: var(--color-accent-primary); }
.ranking-item:focus-visible { outline-offset: -2px; }
.ranking-heading h3 { margin: 0; }
.ranking-heading { margin-bottom: .75rem; flex-wrap: wrap; display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
.ranking-tabs { display: flex; padding: .2rem; border-radius: 999px; background: var(--color-bg-secondary); }
.ranking-tabs button { padding: .4rem .7rem; border: 0; border-radius: 999px; background: transparent; color: var(--color-text-secondary); cursor: pointer; }
.ranking-tabs button.active { background: var(--color-accent-primary); color: var(--color-accent-text, var(--color-text-inverse)); }
.ranking-list { max-height: 24rem; overflow-y: auto; list-style: none; padding: 0; margin: 0; }
.ranking-list li { display: flex; align-items: center; gap: .65rem; }
.rank-number { width: 1.2rem; flex: 0 0 1.2rem; text-align: right; color: var(--color-text-secondary); font-size: .85rem; }
.ranking-item { display: flex; align-items: center; flex: 1; min-width: 0; gap: .7rem; padding: .4rem 0; border: 0; background: transparent; color: var(--color-text-primary); text-align: left; cursor: pointer; }
.ranking-item:disabled { cursor: default; }
.ranking-cover { display: grid; width: 2.75rem; height: 2.75rem; flex: 0 0 2.75rem; place-items: center; overflow: hidden; border-radius: .4rem; background: var(--color-bg-tertiary); color: var(--color-text-secondary); }
.ranking-cover.artist { border-radius: 50%; }
.ranking-cover img { width: 100%; height: 100%; object-fit: cover; }
.ranking-name { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .15rem; }
.ranking-name strong, .ranking-name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ranking-name small, .ranking-plays { color: var(--color-text-secondary); }
.ranking-plays { margin-left: auto; font-size: .85rem; white-space: nowrap; }
@container (max-width: 815px) {
  .analysis-content { grid-template-columns: 1fr; }
  .trend { height: 9rem; }
}
@container (max-width: 560px) {
  .summary { gap: .5rem; }
  .summary > div { padding: .75rem; }
  .history-row { flex-wrap: wrap; }
  .history-row .event-meta { flex-basis: 100%; align-items: flex-start; padding-left: 2.75rem; }
  .analysis-stats { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .analysis-stats > div { padding: .55rem; }
  .analysis-stats span { font-size: .77rem; }

  .list-heading { flex-wrap: wrap; }
}
</style>
