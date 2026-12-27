<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { ReportKind, TrendBucket } from "../../../shared/listeningPeriod";

const props = defineProps<{
  kind: ReportKind;
  current: TrendBucket[];
  previous: TrendBucket[];
  length: number;
  partial: boolean;
  plays: number;
  previousPlays: number;
}>();
const { locale } = useI18n();
const label = (zh: string, en: string) => locale.value === "zh-CN" ? zh : en;
const selected = ref<number | null>(null);
const size = computed(() => Math.max(props.length, props.previous.length));
const ceiling = computed(() => Math.ceil(Math.max(1, ...[...props.current, ...props.previous].map(b => b.plays)) / 4) * 4);
const x = (index: number) => (index + .5) * 1000 / size.value;
const y = (count: number) => 160 - count * 160 / ceiling.value;
const points = (data: TrendBucket[]) => data.map((b, i) => x(i) + "," + y(b.plays)).join(" ");
const difference = computed(() => props.plays - props.previousPlays);
const comparison = computed(() => {
  const base = props.kind === "week" ? label("上周", "last week") : props.kind === "month" ? label("上月", "last month") : label("去年", "last year");
  return label("较" + base + (props.partial ? "同期" : ""), "vs " + (props.partial ? "same days " : "") + base);
});
const tick = (i: number) => {
  if (props.kind === "week") return label("一二三四五六日"[i], ["M", "Tu", "W", "Th", "F", "Sa", "Su"][i]);
  if (props.kind === "year") return i + 1;
  return i === 0 || (i + 1) % 5 === 0 ? i + 1 : "";
};
function describe(i: number) {
  return [props.current[i], props.previous[i]].filter(Boolean).map(b => b.bucket + " · " + b.plays + label(" 次", " plays")).join("   /   ");
}
</script>

<template>
  <section class="trend-panel">
    <header>
      <h2>{{ label("播放趋势", "Listening trend") }}</h2>
      <span class="delta">{{ comparison }} {{ difference > 0 ? "+" : "" }}{{ difference }} {{ label("次", "plays") }}</span>
      <div class="legend"><span>{{ label("本期", "Selected") }}</span><span>{{ label("上期", "Previous") }}</span></div>
    </header>
    <div class="plot">
      <div v-for="step in 5" :key="step" class="grid-line" :style="{ top: (step - 1) * 25 + '%' }">
        <span>{{ (5 - step) * ceiling / 4 }}</span>
      </div>
      <svg viewBox="0 0 1000 160" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="listening-fill" x1="0" y1="0" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".26" /><stop offset="1" stop-color="currentColor" stop-opacity=".02" />
        </linearGradient></defs>
        <polygon v-if="current.length" :points="x(0) + ',160 ' + points(current) + ' ' + x(current.length - 1) + ',160'" fill="url(#listening-fill)" />
        <polyline class="previous" :points="points(previous)" />
        <polyline :points="points(current)" />
      </svg>
      <button v-for="n in size" :key="n" type="button" :aria-label="describe(n - 1)" :class="{ active: selected === n - 1 }"
        @mouseenter="selected = n - 1" @focus="selected = n - 1" @click="selected = n - 1" @blur="selected = null" @mouseleave="selected = null">
        <i v-if="previous[n - 1] && selected === n - 1" class="previous" :style="{ top: y(previous[n - 1].plays) / 1.6 + '%' }" />
        <i v-if="current[n - 1] && (selected === n - 1 || n === current.length)" :style="{ top: y(current[n - 1].plays) / 1.6 + '%' }" />
        <span>{{ tick(n - 1) }}</span>
      </button>
    </div>
    <output aria-live="polite">{{ selected === null ? "" : describe(selected) }}</output>
  </section>
</template>

<style scoped>
.trend-panel { background: var(--color-bg-secondary); border-radius: 1rem; padding: 1.1rem 1.25rem .4rem; font-variant-numeric: tabular-nums; }
header, .legend, .legend span { display: flex; align-items: center; gap: .65rem; flex-wrap: wrap; }
h2 { margin: 0; font-size: 1rem; }
.delta, .legend, output { font-size: .8rem; color: var(--color-text-secondary); }
.legend { margin-left: auto; gap: 1rem; }
.legend span { gap: .35rem; }
.legend span::before { content: ""; width: 1.2rem; border-top: 3px solid var(--color-accent-primary); }
.legend span + span::before { border-top: 2px dashed var(--color-text-muted); }
.plot { position: relative; display: flex; height: clamp(8rem, 17cqw, 13rem); margin: 1.8rem 0 1.7rem 2rem; color: var(--color-accent-primary); }
.grid-line, svg { position: absolute; width: 100%; pointer-events: none; }
.grid-line { border-top: 1px solid var(--color-border-subtle); }
.grid-line span, button span { position: absolute; font-size: .7rem; color: var(--color-text-secondary); }
.grid-line span { right: calc(100% + .6rem); transform: translateY(-50%); }
svg { height: 100%; overflow: visible; }
polyline { stroke: currentColor; stroke-width: 2.5; stroke-linejoin: round; fill: none; vector-effect: non-scaling-stroke; }
.previous { color: var(--color-text-muted); stroke-dasharray: 5 5; stroke-width: 2; }
button { flex: 1; position: relative; border: 0; padding: 0; min-width: 0; background: transparent; color: inherit; cursor: crosshair; }
button.active { background: var(--color-accent-dim); }
button span { top: calc(100% + .4rem); left: 50%; transform: translateX(-50%); }
i { position: absolute; left: 50%; transform: translate(-50%,-50%); width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
output { display: block; min-height: 1.4rem; text-align: center; }
</style>
