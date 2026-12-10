<script setup lang="ts" generic="T">
import { computed, onActivated, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useVirtualizer } from "@tanstack/vue-virtual";

const props = withDefaults(defineProps<{
  items: T[];
  itemKey: (item: T) => string;
  /** false renders every item in normal flow (paged mode). */
  virtual?: boolean;
  /** Grid layout: each virtual row is an element with this class holding `cols` items. */
  gridClass?: string;
  /** List: row height in px. Grid: row height from the measured column width. */
  estimateSize: number | ((columnWidth: number) => number);
  hasMore?: boolean;
  loading?: boolean;
  /** How many items before the end of the loaded list to request more. */
  prefetch?: number;
}>(), { virtual: true, hasMore: false, loading: false });

const emit = defineEmits<{ (e: "loadMore"): void }>();
defineSlots<{ item(slot: { item: T; index: number }): unknown; end?(): unknown }>();

const root = ref<HTMLElement | null>(null);
const probe = ref<HTMLElement | null>(null);
const scroller = ref<HTMLElement | null>(null);
const scrollMargin = ref(0);
const cols = ref(1);
const columnWidth = ref(190);
const isGrid = computed(() => !!props.gridClass);

function findScroller(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if (overflow === "auto" || overflow === "scroll") return p;
  }
  return document.documentElement;
}

function measureLayout() {
  const el = root.value;
  if (!el || !el.isConnected) return;
  const host = scroller.value ?? (scroller.value = findScroller(el));
  const top = el.getBoundingClientRect().top;
  const margin = host === document.documentElement
    ? top + host.scrollTop
    : top - host.getBoundingClientRect().top + host.scrollTop;
  if (Math.abs(margin - scrollMargin.value) > 1) scrollMargin.value = margin;
  const track = probe.value ? getComputedStyle(probe.value).gridTemplateColumns.split(" ").filter(Boolean) : [];
  if (track.length) {
    cols.value = track.length;
    const width = parseFloat(track[0]);
    if (Number.isFinite(width) && width > 0) columnWidth.value = width;
  }
}

const rowCount = computed(() => isGrid.value ? Math.ceil(props.items.length / cols.value) : props.items.length);
const rowHeight = computed(() => typeof props.estimateSize === "function" ? props.estimateSize(columnWidth.value) : props.estimateSize);

const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(computed(() => ({
  count: props.virtual ? rowCount.value : 0,
  getScrollElement: () => scroller.value,
  estimateSize: () => rowHeight.value,
  scrollMargin: scrollMargin.value,
  overscan: isGrid.value ? 3 : 10,
  getItemKey: (index: number) => {
    const item = props.items[isGrid.value ? index * cols.value : index];
    return item === undefined ? index : props.itemKey(item);
  },
})));

const virtualRows = computed(() => virtualizer.value.getVirtualItems());
const padTop = computed(() => virtualRows.value.length ? Math.max(0, virtualRows.value[0].start - scrollMargin.value) : 0);
const padBottom = computed(() => {
  const rows = virtualRows.value;
  if (!rows.length) return 0;
  return Math.max(0, virtualizer.value.getTotalSize() - (rows[rows.length - 1].end - scrollMargin.value));
});

function rowItems(rowIndex: number): { item: T; index: number }[] {
  if (!isGrid.value) return [{ item: props.items[rowIndex], index: rowIndex }];
  const start = rowIndex * cols.value;
  return props.items.slice(start, start + cols.value).map((item, i) => ({ item, index: start + i }));
}

function measure(el: unknown) {
  if (el instanceof HTMLElement) virtualizer.value.measureElement(el);
}

const lastCoveredItem = computed(() => {
  const rows = virtualRows.value;
  if (!rows.length) return 0;
  const last = rows[rows.length - 1].index + 1;
  return isGrid.value ? last * cols.value : last;
});

watch([lastCoveredItem, () => props.items.length, () => props.hasMore, () => props.loading, () => props.virtual], () => {
  if (!props.virtual || !props.hasMore || props.loading) return;
  const ahead = props.prefetch ?? (isGrid.value ? cols.value * 4 : 30);
  if (props.items.length - lastCoveredItem.value <= ahead) emit("loadMore");
}, { flush: "post" });

function scrollToItem(index: number) {
  if (!props.virtual) return;
  virtualizer.value.scrollToIndex(isGrid.value ? Math.floor(index / cols.value) : index, { align: "center" });
}
defineExpose({ scrollToItem });

let resizeObserver: ResizeObserver | null = null;
let scrollFrame = 0;
function onScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; measureLayout(); });
}

onMounted(() => {
  measureLayout();
  scroller.value?.addEventListener("scroll", onScroll, { passive: true });
  resizeObserver = new ResizeObserver(measureLayout);
  if (root.value) resizeObserver.observe(root.value);
  if (probe.value) resizeObserver.observe(probe.value);
});
onActivated(measureLayout);
onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  scroller.value?.removeEventListener("scroll", onScroll);
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
});
</script>

<template>
  <div ref="root" class="virtual-list">
    <div v-if="isGrid" ref="probe" :class="gridClass" class="virtual-probe" aria-hidden="true"></div>
    <template v-if="!virtual">
      <div v-if="isGrid" :class="gridClass">
        <template v-for="(item, index) in items" :key="itemKey(item)"><slot name="item" :item="item" :index="index" /></template>
      </div>
      <template v-else>
        <template v-for="(item, index) in items" :key="itemKey(item)"><slot name="item" :item="item" :index="index" /></template>
      </template>
    </template>
    <template v-else>
      <div :style="{ paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` }">
        <div
          v-for="row in virtualRows"
          :key="String(row.key)"
          :ref="measure"
          :data-index="row.index"
          :class="isGrid ? [gridClass, 'virtual-grid-row'] : 'virtual-row'"
        >
          <template v-for="entry in rowItems(row.index)" :key="itemKey(entry.item)">
            <slot name="item" :item="entry.item" :index="entry.index" />
          </template>
        </div>
      </div>
      <div v-if="hasMore || loading" class="virtual-end"><slot v-if="loading" name="end" /></div>
    </template>
  </div>
</template>

<style>
.virtual-probe { height: 0; overflow: hidden; visibility: hidden; margin: 0; padding: 0; }
.virtual-grid-row { padding-bottom: 1rem; }
.virtual-row > .table-row:last-child { border-bottom: 1px solid var(--color-border-subtle); }
.virtual-end { display: flex; align-items: center; justify-content: center; height: 3.5rem; }
</style>
