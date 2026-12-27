<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { discardListeningReports } from "../lib/listeningReports";
import { listeningRevision } from "../lib/listeningRevision";
import Icon from "../components/Icon.vue";
import ListeningRankings from "../components/ListeningRankings.vue";
import ListeningTrend from "../components/ListeningTrend.vue";
import { DAY_MS, periodOf, reportPeriod, type ReportKind, type TrendBucket, type RankedArtist, type RankedAlbum, type RankedTrack } from "../../../shared/listeningPeriod";
import { usePlayerStore, type Track } from "../stores/player";

interface HistoryEvent { id: number; songId: string | null; playedAt: number; title: string; artist: string; album: string; playable: boolean; source: "browser" | "client" | "unknown"; userAgent: string | null }
interface Cursor { beforeTime: number; beforeId: number }
interface Stats { plays7: number; plays30: number; artist7: { artist: string; plays: number } | null; artist30: { artist: string; plays: number } | null }
interface Analysis {
  period: string;
  plays: number;
  activeDays: number;
  tracks: number;
  artists: number;
  albums: number;
  topArtists: RankedArtist[];
  topAlbums: RankedAlbum[];
  topTracks: RankedTrack[];
  trend: TrendBucket[];
  previous: { period: string; plays: number; trend: TrendBucket[] };
  partial: boolean;
  peak: { date: string; plays: number } | null;
  longestStreak: number;
}
interface HistoryResponse { enabled: boolean; events: HistoryEvent[]; next: Cursor | null; stats: Stats }
const { locale, t } = useI18n();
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
const periods = ["week", "month", "year"] as const;
const periodType = ref<ReportKind>("month");
const anchor = ref(new Date());
const period = computed(() => periodOf(anchor.value, periodType.value));
const range = computed(() => reportPeriod(period.value)!);
const currentPeriod = computed(() => period.value === periodOf(new Date(), periodType.value));
const dateAt = (day: number) => new Date(day * DAY_MS);
const reportLabel = computed(() => {
  if (periodType.value === "week") {
    const from = period.value.replaceAll("-", "/");
    const to = dateAt(range.value.end - 1).toISOString().slice(0, 10).replaceAll("-", "/");
    return from + " – " + (from.slice(0, 4) === to.slice(0, 4) ? to.slice(5) : to);
  }
  return new Intl.DateTimeFormat(locale.value, {
    timeZone: "UTC", year: "numeric", month: periodType.value === "month" ? "long" : undefined,
  }).format(anchor.value);
});
function move(direction: -1 | 1) {
  const target = dateAt(direction === -1 ? range.value.previous : range.value.end);
  if (target.getUTCFullYear() >= 1000 && target.getTime() <= Date.now()) anchor.value = target;
}
function choosePeriod(kind: ReportKind) {
  anchor.value = new Date();
  periodType.value = kind;
}
const analysis = ref<Analysis | null>(null);
const analysisLoading = ref(false);
const analysisError = ref(false);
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
  analysisLoading.value = false;
  analysisError.value = false;
  const controller = new AbortController();
  analysisAbort = controller;
  analysisLoading.value = true;
  try {
    const result = JSON.parse(await edgesonicFetch("listening-history/analysis", { period: period.value }, controller.signal)) as Analysis;
    if (!Array.isArray(result.previous?.trend) || !Array.isArray(result.trend) || !Array.isArray(result.topArtists) || !Array.isArray(result.topAlbums) || !Array.isArray(result.topTracks)) throw new Error("Analysis unavailable");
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
function sourceText(source: HistoryEvent["source"]) {
  if (source === "browser") return label("浏览器", "Browser");
  if (source === "client") return label("客户端", "Client");
  return label("未知来源", "Unknown source");
}
const shortDate = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: "medium", timeStyle: "short" }));
const exactDate = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: "medium", timeStyle: "long" }));
function dateText(seconds: number, exact = false) {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "—" : (exact ? exactDate : shortDate).value.format(date);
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
      <h1>{{ t("app.menu.listeningReport") }}</h1>
      <button v-if="canRecord" class="btn-secondary" :disabled="busy || loading" @click="setEnabled(!enabled)">
        {{ enabled ? label("暂停记录", "Pause recording") : label("开启记录", "Enable recording") }}
      </button>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section class="analysis" :aria-busy="analysisLoading">
      <div class="controls">
        <div class="period-tabs" role="group" :aria-label="label('听歌报告', 'Listening reports')">
          <button v-for="kind in periods" :key="kind" :aria-pressed="periodType === kind" @click="choosePeriod(kind)">
            {{ kind === "week" ? label("周报", "Weekly") : kind === "month" ? label("月报", "Monthly") : label("年报", "Yearly") }}
          </button>
        </div>
        <div class="pager">
          <button :aria-label="label('上一期', 'Previous period')" @click="move(-1)"><Icon name="left" /></button>
          <button class="date" :title="label('回到本期', 'Current period')" @click="anchor = new Date()">{{ reportLabel }}</button>
          <button :aria-label="label('下一期', 'Next period')" :disabled="currentPeriod" @click="move(1)"><Icon name="right" /></button>
        </div>
      </div>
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
        <div v-if="analysis.peak" class="highlights">
          <span><Icon name="headphones" /> {{ label("播放最多的一天", "Busiest day") }} <b>{{ analysis.peak.date.slice(5).replace("-", "/") }} · {{ analysis.peak.plays }} {{ label("次", "plays") }}</b></span>
          <span><Icon name="clock" /> {{ label("最长连续收听", "Longest streak") }} <b>{{ analysis.longestStreak }} {{ label("天", analysis.longestStreak === 1 ? "day" : "days") }}</b></span>
        </div>
        <ListeningTrend :key="period" :kind="periodType" :current="analysis.trend" :previous="analysis.previous.trend"
          :length="periodType === 'year' ? 12 : range.end - range.start" :plays="analysis.plays" :partial="analysis.partial"
          :previous-plays="analysis.previous.plays" />
        <ListeningRankings :top-artists="analysis.topArtists" :top-albums="analysis.topAlbums" :top-tracks="analysis.topTracks" />
      </template>
    </section>
    <section class="recent-stats">
      <span v-for="days in ([7, 30] as const)" :key="days">
        {{ label("近 " + days + " 天", "Last " + days + " days") }} · {{ stats[days === 7 ? "plays7" : "plays30"] }} {{ label("次", "plays") }}
        <b>{{ stats[days === 7 ? "artist7" : "artist30"]?.artist }}</b>
      </span>
    </section>
    <section class="history-list" :aria-busy="loading">
      <div class="list-heading"><h2>{{ label("播放记录", "Play history") }}</h2><button v-if="canRecord && events.length" class="btn-secondary" :disabled="busy" @click="openClear">{{ label("清空历史", "Clear history") }}</button></div>
      <p v-if="loading && !events.length" class="hint">{{ label("正在加载…", "Loading…") }}</p>
      <p v-else-if="!events.length && !error" class="hint">{{ label("还没有记录。", "No plays recorded yet.") }}</p>
      <div v-for="event in events" :key="event.id" class="history-row">
        <button class="play" :disabled="!event.playable || !hasPerm('stream')" :aria-label="label('播放 ', 'Play ') + event.title" @click="play(event)"><Icon name="play" :size="16" /></button>
        <details class="record">
          <summary>
            <span class="track">
              <strong>{{ event.title }}</strong>
              <span>{{ event.artist }}<template v-if="event.album"> · {{ event.album }}</template></span>
            </span>
            <span class="event-meta"><time>{{ dateText(event.playedAt) }}</time>{{ sourceText(event.source) }}</span>
            <Icon class="expand" name="chevronDown" :size="16" />
          </summary>
          <dl class="record-detail">
            <div><dt>{{ label("歌曲", "Track") }}</dt><dd>{{ event.title }}</dd></div>
            <div><dt>{{ label("歌手", "Artist") }}</dt><dd>{{ event.artist || "—" }}</dd></div>
            <div><dt>{{ label("专辑", "Album") }}</dt><dd>{{ event.album || "—" }}</dd></div>
            <div><dt>{{ label("播放时间", "Played at") }}</dt><dd>{{ dateText(event.playedAt, true) }}</dd></div>
            <div><dt>{{ label("来源", "Source") }}</dt><dd>{{ sourceText(event.source) }}</dd></div>
            <div class="agent"><dt>User-Agent</dt><dd>{{ event.userAgent || label("未记录", "Not recorded") }}</dd></div>
          </dl>
        </details>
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
.analysis { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; margin-top: 1.4rem; }
.controls, .pager, .period-tabs, .highlights, .highlights span, .recent-stats { display: flex; align-items: center; }
.controls { justify-content: space-between; gap: .6rem; flex-wrap: wrap; }
.period-tabs { background: var(--color-bg-secondary); padding: .25rem; border-radius: 2rem; }
.controls button { display: grid; place-items: center; min-height: 2rem; min-width: 2rem; padding: 0; background: transparent; border: 0; color: inherit; cursor: pointer; }
.controls button:disabled { opacity: .35; cursor: default; }
.period-tabs button { padding-inline: 1.2rem; border-radius: 2rem; color: var(--color-text-secondary); }
.period-tabs button[aria-pressed=true] { background: var(--color-accent-primary); color: var(--color-text-inverse); font-weight: 650; }
.pager .date { font-weight: 650; font-variant-numeric: tabular-nums; padding-inline: .5rem; }
.pager button:enabled:hover { color: var(--color-accent-primary); }
.highlights, .recent-stats { gap: .65rem 1.5rem; flex-wrap: wrap; color: var(--color-text-secondary); font-size: .83rem; }
.highlights span { gap: .4rem; }
.highlights b, .recent-stats b { font-weight: 600; color: var(--color-text-primary); }
.recent-stats { margin-top: 1.5rem; overflow-wrap: anywhere; }
.recent-stats b { margin-inline-start: .4rem; }
.hint { font-size: .9rem; }
.list-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-top: 2rem; }
.list-heading h2 { font-size: 1.15rem; }
.history-row { display: flex; align-items: flex-start; gap: .75rem; padding: 0 .2rem; border-bottom: 1px solid var(--color-border-subtle); }
.play { margin-top: .85rem; display: inline-grid; place-items: center; padding: 0; box-sizing: border-box; line-height: 0; width: 2rem; height: 2rem; flex: 0 0 2rem; border: 0; border-radius: 50%; background: var(--color-bg-tertiary); color: var(--color-text-primary); cursor: pointer; }
.play .es-icon { display: block; }
.play:disabled { opacity: .4; cursor: default; }
.track { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .2rem; }
.track strong, .track span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.track span, time { color: var(--color-text-secondary); font-size: .85rem; }
.more { margin-top: 1rem; }
.error { color: #d43b3b; }
.history-dialog { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; border: 0; padding: 16px; }
.analysis-stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: .5rem; }
.analysis-stats > div { display: flex; flex-direction: column; gap: .25rem; padding: .8rem; border-radius: .75rem; background: var(--color-bg-secondary); }
.analysis-stats strong { font-size: 1.4rem; }
.analysis-stats span { color: var(--color-text-secondary); font-size: .85rem; }
.event-meta { display: flex; min-width: 0; flex-direction: column; align-items: flex-end; gap: .2rem; color: var(--color-text-secondary); font-size: .85rem; }
.record { flex: 1; min-width: 0; }
.record summary { display: flex; align-items: center; gap: .75rem; cursor: pointer; list-style: none; min-height: 3.7rem; }
.record summary::-webkit-details-marker { display: none; }
.expand { color: var(--color-text-secondary); }
.record[open] .expand { transform: rotate(180deg); }
.record summary:hover .expand { color: var(--color-accent-primary); }
.record-detail {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .85rem 1.25rem;
  margin: 0 0 .8rem; border-radius: .65rem; padding: 1rem; background: var(--color-bg-secondary);
  font-size: .85rem; user-select: text;
}
.record-detail dt { color: var(--color-text-secondary); font-size: .78rem; }
.record-detail dd { margin: .2rem 0 0; overflow-wrap: anywhere; }
.record-detail .agent { grid-column: 1 / -1; }
.record-detail .agent dd { font-family: ui-monospace, monospace; font-size: .8rem; }
.analysis-stats > div:first-child { background: var(--color-accent-dim); color: var(--color-accent-primary); }
@container (max-width: 560px) {
  .controls { justify-content: center; flex-direction: column; }
  .period-tabs button { padding-inline: .9rem; }
  .record summary { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .25rem .5rem; padding-block: .65rem; }
  .event-meta { flex-flow: row wrap; gap: .25rem .6rem; font-size: .75rem; }
  .expand { grid-column: 2; grid-row: 1 / 3; }
  .record-detail { grid-template-columns: 1fr; padding: .8rem; gap: .6rem; }
  .record-detail > div { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr); }
  .record-detail dd { margin: 0; }
  .analysis-stats { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .analysis-stats > div { grid-column: span 2; padding: .55rem; }
  .analysis-stats > div:nth-child(-n+2) { grid-column: span 3; }

  .analysis-stats span { font-size: .77rem; }

  .list-heading { flex-wrap: wrap; }
}
</style>
