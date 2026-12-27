
<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { ref, computed, watch, onBeforeUnmount, onMounted, nextTick } from "vue";
import { useRouter, useRoute } from "vue-router";
import { useI18n } from "vue-i18n";
import { OverlayScrollbars } from "overlayscrollbars";
import "overlayscrollbars/overlayscrollbars.css";
import { offlineOwner, useAuth } from "./api";
import PlayerBar from "./components/PlayerBar.vue";
import UpdateBanner from "./components/UpdateBanner.vue";
import MessageCenter from "./components/MessageCenter.vue";
import Icon from "./components/Icon.vue";
import MobileNavigation from "./components/MobileNavigation.vue";
import DetailHost from "./components/DetailHost.vue";
import KeptPage from "./components/KeptPage.vue";
import { useDetailStore } from "./stores/detail";
import { FluentButton, FluentTheme } from "@platform-kit/fluent/vue";
import { usePlayerStore } from "./stores/player";
import { useDemoMode } from "./stores/demoMode";
import { activeTheme, resetTheme, restoreSavedTheme } from "./theme";
import { getTheme } from "./themes/registry";
import { ensureBuiltinThemeLoaded } from "./themes/builtin";
import { activeToast, dismissToast } from "./stores/toast";
import { createPlayerKeyboardShortcutHandler } from "./lib/playerKeyboardShortcuts";

const router = useRouter();
const route = useRoute();
// Routes that opt out of the app shell entirely — no sidebar, no player bar,
// no theme background layer. See the /work route in main.ts.
const isBare = computed(() => route.meta?.bare === true);
const { t } = useI18n();
const {
  isLoggedIn, level, logout, hasPerm, fetchMe, refreshSsoSession, authSource, displayName, activation, probeGuestEnabled,
  subsonicMasterPasswordNotice, dismissSubsonicMasterPasswordNotice,
} = useAuth();
const player = usePlayerStore();
const detail = useDetailStore();
const mainRegion = ref<HTMLElement | null>(null);
const sidebarScroll = ref<HTMLElement | null>(null);
const selectionStyle = ref<Record<string, string>>({ opacity: "0" });
function updateSidebarSelection() {
  const container = sidebarScroll.value;
  const selected = container?.querySelector<HTMLElement>(".side-link.active");
  if (!container || !selected || !container.clientWidth) {
    selectionStyle.value = { opacity: "0" };
    return;
  }
  const bounds = container.getBoundingClientRect();
  const target = selected.getBoundingClientRect();
  const top = target.top - bounds.top + container.scrollTop;
  if (target.top < bounds.top) container.scrollTop = top - 12;
  else if (target.bottom > bounds.bottom) container.scrollTop = top + target.height - container.clientHeight + 12;
  selectionStyle.value = {
    opacity: "1",
    transform: `translateY(${top}px)`,
    left: `${target.left - bounds.left}px`,
    width: `${target.width}px`,
    height: `${target.height}px`,
  };
}
watch(sidebarScroll, (viewport, _, onCleanup) => {
  if (!viewport?.parentElement) return;
  const bars = OverlayScrollbars({ target: viewport.parentElement, elements: { viewport } }, {
    overflow: { x: "hidden", y: "scroll" },
    scrollbars: { theme: "sidebar-bar", autoHide: "move", autoHideDelay: 1100, clickScroll: "instant", dragScroll: true },
  });
  const observer = new ResizeObserver(updateSidebarSelection);
  observer.observe(viewport);
  updateSidebarSelection();
  onCleanup(() => {
    observer.disconnect();
    bars.destroy();
  });
}, { flush: "post" });
let ssoRefreshTimer: number | undefined;
function refreshOfflinePermissions() {
  if (isLoggedIn.value && offlineOwner.value) void fetchMe();
}
onMounted(() => {
  window.addEventListener("online", refreshOfflinePermissions);
  ssoRefreshTimer = window.setInterval(() => {
    if (isLoggedIn.value && authSource.value === "sso") void refreshSsoSession();
  }, 4 * 60 * 1000);
});
onBeforeUnmount(() => {
  window.removeEventListener("online", refreshOfflinePermissions);
  if (ssoRefreshTimer !== undefined) window.clearInterval(ssoRefreshTimer);
});
const demoMode = useDemoMode();
const fluentThemeMode = ref<"light" | "dark">("dark");
watch(activeTheme, async () => {
  await nextTick();
  fluentThemeMode.value = getComputedStyle(document.documentElement).colorScheme.includes("light")
    ? "light"
    : "dark";
}, { immediate: true, flush: "post" });

// Inactive-session handling: with guest access on, the account degrades to
// guest caps and we show a persistent "activation expired" banner; with guest
// off, every non-public route is confined to /activation (mirrors the router
// guard, which only sees cached state — this watcher covers fresh /auth/me
// results and the async guest probe).
const guestEnabled = ref<boolean | null>(
  localStorage.getItem("edgesonic_guest_enabled") === "1" ? true
    : localStorage.getItem("edgesonic_guest_enabled") === "0" ? false : null,
);
const activationExpired = computed(() =>
  isLoggedIn.value && activation.value.enabled && !activation.value.active);
const showActivationBanner = computed(() => activationExpired.value && guestEnabled.value === true);
watch(activationExpired, (now) => {
  if (!now) return;
  void probeGuestEnabled().then((enabled) => {
    guestEnabled.value = enabled;
    if (!enabled && !route.meta.public && route.path !== "/activation") {
      void router.replace("/activation");
    }
  });
}, { immediate: true });
function goRenewActivation() {
  void router.push({ path: "/settings", query: { section: "activation" } });
}
function openSubsonicClients() {
  dismissSubsonicMasterPasswordNotice();
  void router.push("/subsonic-clients");
}
watch(isLoggedIn, (now) => {
  if (now) {
    // Refresh real effective permissions so nav gates by capability, not just
    // level (covers reloads where login()'s fetchMe never ran this session).
    void fetchMe();
    void restoreSavedTheme();
    player.resumePlaybackIfNeeded();
  } else {
    resetTheme();
  }
}, { immediate: true });

const pageOrder = ["/", "/library", "/starred", "/playlists", "/videos", "/radio", "/podcasts", "/shares", "/offline", "/listening-history", "/dashboard", "/files", "/sources", "/users", "/tools", "/settings", "/subsonic-clients", "/about"];
const pageTransitionName = ref("page-next");
watch(() => route.path, (to, from) => {
  pageTransitionName.value = pageOrder.indexOf(to) < pageOrder.indexOf(from) ? "page-previous" : "page-next";
  detail.close();
});
watch(() => route.path, () => nextTick(updateSidebarSelection));

function resetPageScroll() {
  if (mainRegion.value) mainRegion.value.scrollTop = 0;
}

// Kept-alive pages come back with their data, so they also get their scroll position back.
const savedPageScroll = new Map<string, number>();
const removeScrollGuard = router.beforeEach((_to, from) => {
  if (from.meta.keepAlive && mainRegion.value) savedPageScroll.set(from.path, mainRegion.value.scrollTop);
});
onBeforeUnmount(removeScrollGuard);
function restorePageScroll() {
  const saved = route.meta.keepAlive ? savedPageScroll.get(route.path) : undefined;
  if (saved !== undefined && mainRegion.value) mainRegion.value.scrollTop = saved;
}

const globalSearchInput = ref<HTMLInputElement | null>(null);
const globalSearchQuery = ref("");

async function focusGlobalSearch() {
  await nextTick();
  globalSearchInput.value?.focus();
  globalSearchInput.value?.select();
}

function submitGlobalSearch() {
  const q = globalSearchQuery.value.trim();
  if (!q) return;
  detail.close();
  void router.push({ path: "/library", query: { q } });
}

function clearGlobalSearch() {
  globalSearchQuery.value = "";
  if (route.path === "/library" && typeof route.query.q === "string") {
    const nextQuery = { ...route.query };
    delete nextQuery.q;
    void router.replace({ query: nextQuery });
  }
  globalSearchInput.value?.blur();
}

function onGlobalSearchShortcut(event: KeyboardEvent) {
  if (isBare.value || route.meta.ktv) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    void focusGlobalSearch();
  }
}

watch(() => route.query.q, (q) => {
  globalSearchQuery.value = typeof q === "string" ? q : "";
}, { immediate: true });
window.addEventListener("keydown", onGlobalSearchShortcut);
const onPlayerKeyboardShortcut = createPlayerKeyboardShortcutHandler({
  hasTrack: () => isLoggedIn.value && !isBare.value && !route.meta.ktv && !route.meta.media && player.hasTrack,
  currentTime: () => player.currentTime,
  duration: () => player.duration,
  volume: () => player.volume,
  toggle: player.toggle,
  previous: player.prev,
  next: player.next,
  seek: player.seek,
  setVolume: player.setVolume,
});
window.addEventListener("keydown", onPlayerKeyboardShortcut);

const levelKeys: Record<number, string> = { 0: "guest", 1: "user", 2: "admin", 3: "super" };
const levelLabel = computed(() => levelKeys[level.value] ? t(`app.levels.${levelKeys[level.value]}`) : String(level.value));

interface NavItem { label: string; path: string; minLevel: number; perm?: string | string[]; icon: string; }
interface NavGroup { label: string; items: NavItem[]; }

function permitted(perm?: string | string[]): boolean {
  if (!perm) return true;
  return Array.isArray(perm) ? perm.some(hasPerm) : hasPerm(perm);
}

const groups = computed<NavGroup[]>(() => {
  const defs: NavGroup[] = [
    {
      label: t("app.groups.library"),
      items: [
        { label: t("app.menu.home"), path: "/", minLevel: 0, icon: "home" },
        { label: t("app.menu.library"), path: "/library", minLevel: 0, icon: "library" },
        { label: t("app.menu.starred"), path: "/starred", minLevel: 0, icon: "heart" },
        { label: t("app.menu.playlists"), path: "/playlists", minLevel: 0, icon: "playlist" },
        { label: t("app.menu.videos"), path: "/videos", minLevel: 0, icon: "note" },
        { label: t("app.menu.radio"), path: "/radio", minLevel: 0, icon: "radio" },
        { label: t("app.menu.podcasts"), path: "/podcasts", minLevel: 0, icon: "podcast" },
        { label: t("app.menu.shares"), path: "/shares", minLevel: 0, icon: "share" },
        ...(offlineOwner.value ? [{ label: t("offline.title"), path: "/offline", minLevel: 1, icon: "download" }] : []),
        { label: t("app.menu.listeningReport"), path: "/listening-history", minLevel: 0, perm: "browse", icon: "trending" },
      ],
    },
    {
      label: t("app.groups.management"),
      items: [
        { label: t("app.menu.dashboard"), path: "/dashboard", minLevel: 0, icon: "dashboard" },
        { label: t("app.menu.files"), path: "/files", minLevel: 1, perm: "manage_files", icon: "folder" },
        { label: t("app.menu.sources"), path: "/sources", minLevel: 1, perm: "manage_sources", icon: "library" },
        { label: t("app.menu.users"), path: "/users", minLevel: 1, perm: "manage_users", icon: "users" },
        { label: t("app.menu.tools"), path: "/tools", minLevel: 1, icon: "tools" },
        { label: t("app.menu.settings"), path: "/settings", minLevel: 0, icon: "gear" },
        { label: t("app.menu.subsonicClients"), path: "/subsonic-clients", minLevel: 0, perm: "manage_credentials", icon: "music" },
        { label: t("app.menu.about"), path: "/about", minLevel: 0, icon: "help" },
      ],
    },
  ];
  return defs
    .map((g) => ({ ...g, items: g.items.filter((i) => level.value >= i.minLevel && permitted(i.perm)) }))
    .filter((g) => g.items.length > 0);
});
watch(groups, () => nextTick(updateSidebarSelection));

function doLogout() {
  detail.close();
  player.clear();
  logout();
  router.push("/login");
}

const loadedThemeDef = ref<ReturnType<typeof getTheme>>();
const activeThemeDef = computed(() => getTheme(activeTheme.value) ?? loadedThemeDef.value);
let themeLoadId = 0;
watch(
  activeTheme,
  async (theme) => {
    const loadId = ++themeLoadId;
    await ensureBuiltinThemeLoaded(theme);
    if (loadId === themeLoadId) loadedThemeDef.value = getTheme(theme);
  },
  { immediate: true },
);

const bgHostEl = ref<HTMLElement | null>(null);
let bgCleanup: (() => void) | null = null;
watch(
  [activeThemeDef, bgHostEl],
  ([def, host]) => {
    bgCleanup?.();
    bgCleanup = null;
    if (def?.mountBackground && host) bgCleanup = def.mountBackground(host);
  },
  { immediate: true, flush: "post" },
);
onBeforeUnmount(() => {
  bgCleanup?.();
  bgCleanup = null;
  window.removeEventListener("keydown", onGlobalSearchShortcut);
  window.removeEventListener("keydown", onPlayerKeyboardShortcut);
});
</script>

<template>
  <FluentTheme curve="easy-ease-max" :mode="fluentThemeMode" class="edgesonic-fluent-theme">
  <template v-if="!isBare">
    <component :is="activeThemeDef?.background" v-if="activeThemeDef?.background" />
    <div v-else-if="activeThemeDef?.mountBackground" ref="bgHostEl" aria-hidden="true"></div>
  </template>

  <UpdateBanner />

  <div
    v-if="demoMode.enabled"
    class="demo-badge"
    :class="{ 'demo-badge-authenticated': isLoggedIn }"
    role="status"
    aria-live="polite"
  >
    <span class="demo-badge-text">{{ t("demo.badge") }}</span>
    <a
      class="demo-badge-deploy"
      href="https://overture.voidcarve.com/?src=lsy-404%2Fedgesonic"
      target="_blank"
      rel="noopener noreferrer"
    >{{ t("demo.easyDeploy") }}</a>
  </div>

  <button
    v-if="showActivationBanner"
    type="button"
    class="activation-banner"
    role="alert"
    @click="goRenewActivation"
  >
    <span aria-hidden="true"><Icon name="info" /></span>
    <span>{{ t("activation.banner") }}</span>
  </button>

  <div
    v-if="subsonicMasterPasswordNotice"
    class="subsonic-password-notice-backdrop"
    @click.self="dismissSubsonicMasterPasswordNotice"
  >
    <section class="card subsonic-password-notice" role="dialog" aria-modal="true" :aria-label="t('subsonicPasswordNotice.title')">
      <h2>{{ t("subsonicPasswordNotice.title") }}</h2>
      <p v-if="subsonicMasterPasswordNotice === 'create_client_password'">
        {{ t("subsonicPasswordNotice.createClientPasswordPrefix") }}
        <button type="button" class="subsonic-password-notice-link" @click="openSubsonicClients">{{ t("subsonicPasswordNotice.clientsLink") }}</button>
      </p>
      <p v-else>{{ t("subsonicPasswordNotice.clientsNotEnabled") }}</p>
      <div class="subsonic-password-notice-actions">
        <button
          v-if="subsonicMasterPasswordNotice === 'create_client_password'"
          type="button"
          class="btn-primary"
          @click="openSubsonicClients"
        >{{ t("subsonicPasswordNotice.openClients") }}</button>
        <button type="button" class="btn-secondary" @click="dismissSubsonicMasterPasswordNotice">{{ t("common.close") }}</button>
      </div>
    </section>
  </div>

  <Transition name="toast">
    <button
      v-if="activeToast"
      type="button"
      :class="['toast', `toast-${activeToast.type}`, 'app-toast']"
      role="alert"
      @click="dismissToast"
    >
      <span aria-hidden="true"><Icon :name="activeToast.type === 'error' ? 'cross' : activeToast.type === 'success' ? 'check' : 'info'" /></span>
      {{ activeToast.message }}
    </button>
  </Transition>

  <!-- 未登录：全屏渲染（Login）；bare 路由同样全屏，不套框架 -->
  <router-view v-if="!isLoggedIn || isBare" :key="route.path === '/k' ? route.fullPath : undefined" />

  <div
    v-else
    class="shell"
    :class="{
      'details-open': detail.isOpen,
      'demo-shell': demoMode.enabled,
      'media-shell': route.meta.ktv || route.meta.media,
      'ktv-shell': route.meta.ktv,
    }"
  >
    <nav class="navbar">
      <div class="nav-left">
        <router-link to="/" class="nav-logo" :aria-label="t('app.menu.home')" @click="detail.close()">
          <img src="/logo.svg" alt="" class="nav-logo-img" />
          <span class="logo-text">EdgeSonic</span>
        </router-link>
      </div>

      <form class="nav-global-search" role="search" @submit.prevent="submitGlobalSearch">
        <label class="sr-only" for="global-library-search">{{ t("app.globalSearch.label") }}</label>
        <input
          id="global-library-search"
          ref="globalSearchInput"
          v-model="globalSearchQuery"
          class="form-input"
          type="search"
          :placeholder="t('app.globalSearch.placeholder')"
          :aria-keyshortcuts="'Meta+K Control+K'"
          @keydown.enter.prevent="submitGlobalSearch"
          @keydown.esc.prevent="clearGlobalSearch"
        />
        <button type="submit" class="nav-global-search-submit" :aria-label="t('app.globalSearch.submit')" :title="t('app.globalSearch.shortcut')">
          <Icon name="search" />
        </button>
      </form>

      <div class="nav-user">
        <span class="nav-username">{{ displayName }}</span>
        <span class="status-badge" :class="level >= 3 ? 'accent' : level >= 2 ? 'info' : 'muted'">{{ levelLabel }}</span>
        <MessageCenter :is-super-admin="level >= 3" :can-manage-users="hasPerm('manage_users')" />
        <FluentButton class="nav-logout" tone="subtle" :title="t('app.logout')" :aria-label="t('app.logout')" @click="doLogout"><Icon name="logout" :size="18" /><span>{{ t("app.logout") }}</span></FluentButton>
      </div>

    </nav>

    <aside id="main-sidebar" class="sidebar" :aria-label="t('app.primaryNavigation')">
      <div class="sidebar-scroll-host" data-overlayscrollbars-initialize>
        <nav ref="sidebarScroll" class="sidebar-scroll" tabindex="0" :aria-label="t('app.primaryNavigation')" @keydown.space.self.stop>
          <div class="sidebar-selection" :style="selectionStyle" aria-hidden="true"></div>
          <div class="sidebar-items">
            <div v-for="g in groups" :key="g.label" class="nav-group">
              <div class="nav-group-label">{{ g.label }}</div>
              <router-link
                v-for="item in g.items"
                :key="item.path"
                :to="item.path"
                class="side-link"
                :class="{ active: item.path === '/' ? route.path === '/' : route.path.startsWith(item.path) }"
                @click="detail.close()"
              >
                <Icon :name="item.icon" :size="20" /><span>{{ item.label }}</span>
              </router-link>
            </div>
          </div>
        </nav>
      </div>

      <div
        class="sidebar-footer-spacer"
        :style="{ height: `${activeThemeDef?.sidebarFooterHeight ?? 0}px` }"
        aria-hidden="true"
      ></div>
    </aside>

    <main ref="mainRegion" class="main" tabindex="-1" :inert="detail.isOpen">
      <router-view v-slot="{ Component, route: activeRoute }">
        <Transition :name="pageTransitionName" mode="out-in" @before-enter="resetPageScroll" @enter="restorePageScroll">
          <KeepAlive include="KeptPage">
            <KeptPage v-if="activeRoute.meta.keepAlive" :key="activeRoute.path">
              <component :is="Component" />
            </KeptPage>
            <div v-else :key="activeRoute.path" class="page-view">
              <component :is="Component" />
            </div>
          </KeepAlive>
        </Transition>
      </router-view>
    </main>

    <DetailHost />
    <PlayerBar v-if="!route.meta.ktv && !route.meta.media" />
    <MobileNavigation v-if="!route.meta.ktv" :groups="groups" @navigate="detail.close()" />
  </div>
  </FluentTheme>
</template>

<style>
@import "./assets/palette.css";
@import "./assets/decor.css";
@import "@platform-kit/fluent/style.css";
@import "./assets/fluent.css";

/* === App shell === */
.shell,
.login-view {
  position: relative;
  z-index: 1;
}
.shell { min-height: 100vh; }
.media-shell { --player-h: 0px; }
.ktv-shell { --bottom-nav-space: 0px; }
.app-toast {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  max-width: min(28rem, calc(100vw - 2rem));
  text-align: left;
  cursor: pointer;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
}
.subsonic-password-notice-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgb(0 0 0 / 70%);
}
.subsonic-password-notice { width: min(460px, 100%); padding: 1.25rem; }
.subsonic-password-notice h2 { margin: 0; font-size: 1.1rem; }
.subsonic-password-notice p { margin: 0.8rem 0 1.1rem; color: var(--color-text-secondary); line-height: 1.55; }
.subsonic-password-notice-link {
  display: inline;
  padding: 0;
  border: 0;
  color: var(--color-accent);
  background: transparent;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 0.15em;
  cursor: pointer;
}
.subsonic-password-notice-actions { display: flex; justify-content: flex-end; gap: 0.55rem; }
.toast-enter-active, .toast-leave-active { transition: opacity 0.2s, transform 0.2s; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(0.5rem); }
:root {
  --nav-h: 64px;
  --sidebar-w: 224px;
  --mobile-nav-h: 64px;
  --safe-bottom: env(safe-area-inset-bottom, 0px);
  --bottom-nav-space: 0px;
}
.shell { height: 100dvh; min-height: 0; overflow: hidden; z-index: auto; }
.navbar {
  position: fixed;
  inset: 0 0 auto;
  z-index: 200;
  height: var(--nav-h);
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 24px;
  padding: 0 24px;
  background: color-mix(in srgb, var(--color-bg-secondary) 92%, transparent);
  backdrop-filter: blur(24px) saturate(140%);
  border-bottom: 1px solid var(--color-border-subtle);
}
.nav-left { display: flex; flex: 0 0 calc(var(--sidebar-w) - 24px); align-items: center; }
.nav-logo { display: inline-flex; align-items: center; gap: 10px; color: var(--color-text-primary); text-decoration: none; white-space: nowrap; font: 600 18px/1.2 var(--font-body); letter-spacing: -0.025em; }
.nav-logo-img { width: 32px; height: 32px; object-fit: contain; }
.nav-global-search { position: relative; display: flex; align-items: center; flex: 0 1 440px; min-width: 0; }
.nav-global-search .form-input { width: 100%; min-width: 0; padding-right: 40px; }
.nav-global-search-submit { position: absolute; right: 4px; display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--color-text-secondary); cursor: pointer; }
.nav-global-search-submit:hover { background: var(--color-bg-tertiary); color: var(--color-text-primary); }
.nav-global-search-submit svg { width: 17px; height: 17px; }
.nav-user { display: flex; align-items: center; justify-content: flex-end; gap: 10px; margin-left: auto; min-width: 0; }
.nav-username { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: var(--color-text-secondary); }
.nav-logout { display: inline-flex; align-items: center; justify-content: center; gap: 7px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.icon-button { display: inline-flex; align-items: center; justify-content: center; min-width: 36px; min-height: 36px; padding: 7px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--color-text-secondary); cursor: pointer; }
.icon-button:hover { color: var(--color-text-primary); background: var(--color-bg-tertiary); }
.icon-button:focus-visible, .side-link:focus-visible, .nav-logo:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: -2px; }
.sidebar {
  position: fixed;
  top: var(--nav-h);
  bottom: var(--player-h);
  left: 0;
  width: var(--sidebar-w);
  z-index: 150;
  display: flex;
  flex-direction: column;
  background: color-mix(in srgb, var(--color-bg-secondary) 94%, transparent);
  border-right: 1px solid var(--color-border-subtle);
}
.sidebar-scroll-host { position: relative; flex: 1; min-height: 0; }
.sidebar-scroll { position: relative; min-height: 0; overflow-y: auto; overscroll-behavior-y: contain; scroll-padding-block: 12px; }
.sidebar-scroll-host .sidebar-scroll:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: -2px; }
.sidebar-items { display: flex; flex-direction: column; gap: 28px; padding: 20px 12px; }
.sidebar-scroll-host .sidebar-bar {
  --os-size: 12px;
  --os-padding-perpendicular: 2px;
  --os-padding-axis: 6px;
  --os-track-border-radius: 8px;
  --os-track-bg-hover: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  --os-track-bg-active: var(--os-track-bg-hover);
  --os-handle-border-radius: 8px;
  --os-handle-bg: color-mix(in srgb, var(--color-text-primary) 47%, transparent);
  --os-handle-bg-hover: var(--color-text-secondary);
  --os-handle-bg-active: var(--color-text-primary);
  --os-handle-perpendicular-size: 4px;
  --os-handle-perpendicular-size-hover: 8px;
  --os-handle-perpendicular-size-active: 8px;
}
.sidebar-scroll-host .os-scrollbar-vertical.os-scrollbar-visible { animation: sidebar-scroll-hint 1.6s ease-out; }
.sidebar-scroll-host:has(:focus-visible) .os-scrollbar-visible { opacity: 1; visibility: visible; }
@keyframes sidebar-scroll-hint {
  0%, 72% { opacity: 1; visibility: visible; }
}
@media (prefers-reduced-motion: reduce) {
  .sidebar-scroll-host .os-scrollbar-vertical.os-scrollbar-visible,
  .sidebar-scroll-host .os-scrollbar-handle { animation: none; transition: none; }
}
@media (forced-colors: active) {
  .sidebar-scroll-host .sidebar-bar {
    --os-handle-bg: ButtonText;
    --os-handle-bg-hover: Highlight;
    --os-handle-bg-active: Highlight;
  }
}
.nav-group { position: relative; display: flex; flex-direction: column; gap: 4px; }
.nav-group-label { color: var(--color-text-muted); font-size: 12px; font-weight: 600; padding: 0 14px 6px; }
.side-link { position: relative; display: flex; align-items: center; gap: 14px; min-height: 40px; padding: 8px 14px; box-sizing: border-box; border-radius: 4px; color: var(--color-text-secondary); font-size: 14px; text-decoration: none; transition: background var(--fluent-fast) var(--fluent-ease), color var(--fluent-fast) var(--fluent-ease); }
.side-link:hover { color: var(--color-text-primary); background: var(--color-bg-tertiary); }
.side-link.active { color: var(--color-text-primary); background: transparent; font-weight: 600; }
.sidebar-selection { position: absolute; top: 0; pointer-events: none; border-radius: 4px; background: var(--navigation-selection-fill); transition: transform var(--fluent-normal) var(--fluent-ease), height var(--fluent-normal) var(--fluent-ease), opacity var(--fluent-faster) var(--fluent-ease); }
.sidebar-selection::before { content: ""; position: absolute; left: 0; top: 12px; bottom: 12px; width: 3px; border-radius: 2px; background: var(--color-accent-primary); }
@media (prefers-reduced-motion: reduce) { .sidebar-selection { transition: none; } }
.side-link.active .es-icon { color: var(--color-accent-primary); }
.sidebar-footer-spacer { flex-shrink: 0; }
.main {
  position: absolute;
  inset: var(--nav-h) 0 calc(var(--player-h) + var(--bottom-nav-space)) var(--sidebar-w);
  min-width: 0;
  padding: 28px 32px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  outline: none;
  scrollbar-gutter: stable;
}
.page-view { min-width: 0; min-height: 100%; }
.page-next-enter-active, .page-previous-enter-active { transition: transform var(--fluent-normal) var(--fluent-ease), opacity var(--fluent-fast) var(--fluent-ease); }
.page-next-leave-active, .page-previous-leave-active { transition: transform var(--fluent-fast) var(--fluent-ease), opacity var(--fluent-faster) var(--fluent-ease); }
.page-next-enter-from, .page-previous-leave-to { transform: translateX(48px); opacity: 0; }
.page-next-leave-to, .page-previous-enter-from { transform: translateX(-48px); opacity: 0; }
@media (max-width: 1150px) {
  .nav-user .status-badge { display: none; }
  .nav-username { max-width: 84px; }
}
@media (max-width: 960px) {
  :root { --bottom-nav-space: calc(var(--mobile-nav-h) + var(--safe-bottom)); }
  .navbar { gap: 12px; padding: 0 16px; }
  .nav-left { flex: 0 0 auto; }
  .nav-global-search { flex: 1 1 auto; }
  .nav-user { flex: 0 0 auto; gap: 4px; }
  .nav-username, .nav-logout span { display: none; }
  .sidebar { display: none; }
  .main { left: 0; padding: 20px; }
  .nav-logout { min-width: 36px; padding: 8px; }
}
@media (max-width: 600px) {
  .navbar { gap: 10px; padding: 0 12px; }
  .nav-logo .logo-text { display: none; }
  .nav-logo-img { width: 28px; height: 28px; }
  .main { padding: 20px 16px; scrollbar-gutter: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .page-next-enter-active, .page-next-leave-active, .page-previous-enter-active, .page-previous-leave-active { transition-duration: 1ms; }
}

/* --- Activation expired banner (persistent, click → Settings) --- */
.activation-banner {
  position: fixed;
  top: calc(var(--nav-h) + 0.5rem);
  left: 50%;
  transform: translateX(-50%);
  z-index: 1900;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.4rem 0.9rem;
  background: var(--color-bg-elevated);
  border: 1px solid var(--color-status-warning);
  box-shadow: inset 3px 0 var(--color-status-warning), 0 8px 18px rgba(0, 0, 0, 0.3);
  color: var(--color-text-primary);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  max-width: calc(100vw - 2rem);
  overflow: hidden;
  text-overflow: ellipsis;
}
.activation-banner:hover { border-color: var(--color-status-error); }

/* --- Demo mode badge --- */
.demo-badge {
  position: fixed;
  top: 0.5rem;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2000;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  max-width: calc(100vw - 1rem);
  padding: 0.25rem 0.6rem;
  background: rgba(255, 165, 0, 0.85);
  color: #1a1a1a;
  font-size: 0.72rem;
  font-weight: 600;
  border-radius: 999px;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}
.demo-badge-text { white-space: nowrap; text-align: center; }
.demo-badge-deploy {
  pointer-events: auto;
  white-space: nowrap;
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.demo-badge-authenticated { top: calc(var(--nav-h) + 0.45rem); }
@media (max-width: 480px) {
  .demo-badge { gap: 0.25rem; padding: 0.2rem 0.45rem; font-size: 0.68rem; }
  .demo-badge-text, .demo-badge-deploy { white-space: normal; }
}
</style>
