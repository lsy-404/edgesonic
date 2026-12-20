
<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import { shouldAutoStartSso } from "../utils/sso";

const { t } = useI18n();
const { login, guestLogin, demoLogin, completeSsoLogin, isLoggedIn, getLoginConfig, probeGuestEnabled } = useAuth();
const router = useRouter();
const route = useRoute();

const username = ref("");
const password = ref("");
const error = ref("");
const loading = ref(false);
const guestEnabled = ref(false);
const checkingConfig = ref(true);

// System-level login page customization (Settings → email sub-section) +
// self-service entry points, hydrated from the public /auth/loginConfig
// endpoint (no session required — it must render before login).
const noticeText = ref("");
const backgroundUrl = ref("");
const registrationEnabled = ref(false);
const passwordResetEnabled = ref(false);
const isDemo = ref(false);
const ssoMode = ref<"disabled" | "optional" | "required">("disabled");
const ssoAvailable = ref(false);
const ssoProviderName = ref("SSO");
const ssoConfigurationError = ref("");
const authenticationBlocked = ref(false);

// Demo deployments show a login-hint fallback when the operator hasn't set
// a custom notice — self-hosters see nothing until they configure one.
const displayNotice = computed(() => noticeText.value || (isDemo.value ? t("login.demoNotice") : ""));
const backgroundStyle = computed(() =>
  backgroundUrl.value ? { backgroundImage: `url(${backgroundUrl.value})` } : undefined,
);
const showLocalAuthentication = computed(() => !authenticationBlocked.value && ssoMode.value !== "required");
const ssoModeLabel = computed(() => t(`login.ssoModes.${ssoMode.value}`));

if (isLoggedIn.value) router.push("/");

async function submit() {
  error.value = "";
  loading.value = true;
  try {
    const result = await login(username.value, password.value);
    if (result.ok) router.push("/");
    else error.value = result.error || t("login.failed");
  } catch {
    error.value = t("login.failed");
  } finally {
    loading.value = false;
  }
}

async function loginAsGuest() {
  error.value = "";
  loading.value = true;
  try {
    const result = await guestLogin();
    if (result.ok) router.push("/");
    else error.value = result.error || t("login.failed");
  } catch {
    error.value = t("login.failed");
  } finally {
    loading.value = false;
  }
}

function startSso() {
  if (!ssoAvailable.value || loading.value) return;
  window.location.assign("/edgesonic/auth/sso/start");
}

onMounted(async () => {
  // Demo/share links may prefill credentials with either short (`u` / `p`)
  // or descriptive (`username` / `password`) query keys. This only fills the
  // form; login still requires the visitor to press the submit button.
  const queryUsername = route.query.u ?? route.query.username;
  const queryPassword = route.query.p ?? route.query.password;
  if (typeof queryUsername === "string") username.value = queryUsername;
  if (typeof queryPassword === "string") password.value = queryPassword;
  if (route.query.sso === "complete") {
    loading.value = true;
    const result = await completeSsoLogin();
    loading.value = false;
    if (result.ok) {
      await router.replace("/");
      return;
    }
    error.value = t("login.ssoCallbackFailed");
  } else if (typeof route.query.sso_error === "string") {
    error.value = route.query.sso_error === "unavailable"
      ? t("login.ssoUnavailable")
      : t("login.ssoCallbackFailed");
  }
  const [guest, config] = await Promise.all([probeGuestEnabled(), getLoginConfig()]);
  guestEnabled.value = guest;
  noticeText.value = config.noticeText;
  backgroundUrl.value = config.backgroundUrl;
  registrationEnabled.value = config.registrationEnabled;
  passwordResetEnabled.value = config.passwordResetEnabled;
  isDemo.value = config.isDemo;
  ssoMode.value = config.ssoMode;
  ssoAvailable.value = config.ssoAvailable;
  ssoProviderName.value = config.ssoProviderName;
  ssoConfigurationError.value = config.ssoError;
  authenticationBlocked.value = config.authenticationBlocked;
  checkingConfig.value = false;
  if (shouldAutoStartSso({
    mode: ssoMode.value,
    available: ssoAvailable.value,
    loading: loading.value,
    hasCallbackResult: route.query.sso === "complete",
    hasCallbackError: typeof route.query.sso_error === "string",
    optedOut: route.query.no_auto_sso === "1",
  })) {
    startSso();
    return;
  }
  if (!config.isDemo || isLoggedIn.value) return;
  loading.value = true;
  try {
    const result = await demoLogin();
    if (result.ok) await router.replace("/");
    else error.value = result.error || t("login.failed");
  } catch {
    error.value = t("login.failed");
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <div class="login-view" :style="backgroundStyle">
    <div class="login-main">
    <div class="login-card">
      <div class="login-header">
        <div class="login-logo">
          <img src="/logo.svg" alt="EdgeSonic" class="login-logo-img" />
          <span class="logo-text">EDGESONIC</span>
        </div>
      </div>

      <p v-if="displayNotice" class="login-notice">{{ displayNotice }}</p>

      <div v-if="ssoMode !== 'disabled'" class="sso-mode-row">
        <span>{{ t("login.ssoMode") }}</span>
        <strong>{{ ssoModeLabel }}</strong>
      </div>

      <div v-if="error" class="login-error login-top-error" role="alert">
          <span class="login-error-mark" aria-hidden="true">!</span>
          <span>{{ error }}</span>
      </div>

      <div v-if="checkingConfig" class="login-form">
        <p class="login-config-hint">{{ t("common.loading") }}</p>
      </div>

      <div v-else class="login-form">
        <button
          v-if="ssoMode !== 'disabled'"
          type="button"
          class="btn-primary login-btn"
          :disabled="loading || !ssoAvailable"
          @click="startSso"
        >
          {{ t("login.ssoContinue") }}
        </button>
        <p v-if="ssoMode !== 'disabled'" class="login-config-hint login-sso-provider">
          {{ t("login.ssoProvider", { provider: ssoProviderName }) }}
        </p>
        <p v-if="ssoMode !== 'disabled' && ssoConfigurationError" class="login-config-hint login-config-error">
          {{ t("login.ssoConfigurationError") }}
        </p>

        <form v-if="showLocalAuthentication" @submit.prevent="submit" class="local-login-form">

        <div class="form-group">
          <label class="form-label">{{ t("login.username") }}</label>
          <input v-model="username" maxlength="64" class="form-input" autocomplete="username" autocapitalize="none" spellcheck="false" :disabled="loading" />
        </div>
        <div class="form-group">
          <div class="form-label-row">
            <label class="form-label">{{ t("login.password") }}</label>
            <router-link v-if="passwordResetEnabled" to="/forgot-password" class="login-inline-link">
              {{ t("login.forgotPassword") }}
            </router-link>
          </div>
          <input v-model="password" type="password" maxlength="256" class="form-input" autocomplete="current-password" :disabled="loading" />
        </div>
        <button type="submit" class="btn-primary login-btn" :disabled="loading || !username || !password">
          {{ loading ? t("login.submitting") : t("login.submit") }}
        </button>
        <button v-if="guestEnabled" type="button" class="btn-secondary login-btn" :disabled="loading" @click="loginAsGuest">
          {{ t("login.guest") }}
        </button>
        </form>
      </div>

      <p v-if="showLocalAuthentication && registrationEnabled" class="login-register-hint">
        {{ t("login.noAccount") }} <router-link to="/register">{{ t("login.registerLink") }}</router-link>
      </p>

      <div class="corner corner-tl"></div>
      <div class="corner corner-tr"></div>
      <div class="corner corner-bl"></div>
      <div class="corner corner-br"></div>
    </div>
    </div>

    <!-- AGPL-3.0 under Responsible Source §13 compliance: this line must stay visible and unconditional —
         it is how a visitor to a modified/hosted instance finds the source. -->
    <div class="login-powered-by">
      {{ t("login.poweredBy") }}
      <a href="https://github.com/lsy-404/edgesonic" target="_blank" rel="noopener noreferrer">EdgeSonic</a>
    </div>
  </div>
</template>

<style scoped>
.login-view {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-primary);
  background-image:
    linear-gradient(var(--color-border-subtle) 1px, transparent 1px),
    linear-gradient(90deg, var(--color-border-subtle) 1px, transparent 1px);
  background-size: 64px 64px;
  background-position: center;
  background-repeat: no-repeat;
}

.login-main {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.login-card {
  position: relative;
  width: 100%;
  max-width: 400px;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border-subtle);
  border-radius: 2px;
}

.login-header {
  padding: 2rem 2rem 1rem;
  text-align: center;
  border-bottom: 1px solid var(--color-border-subtle);
}

.login-logo {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 0.5rem;
}
.login-logo-img {
  height: 96px;
  width: 96px;
  object-fit: contain;
}
.login-logo .logo-text {
  font-family: var(--font-mono);
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--color-accent-primary);
  letter-spacing: 0.15em;
}

.login-notice {
  margin: 1rem 2rem 0;
  padding: 0.6rem 0.8rem;
  border: 1px dashed var(--color-border-subtle);
  background: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  text-align: center;
}

.login-form {
  padding: 1.5rem 2rem 2rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.local-login-form {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.sso-mode-row {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  margin: 1rem 2rem 0;
  color: var(--color-text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-xs, 0.75rem);
}

.sso-mode-row strong { color: var(--color-text-primary); }
.login-top-error { margin: 1rem 2rem 0; }
.login-config-hint { margin: 0; color: var(--color-text-secondary); text-align: center; font-size: var(--fs-sm); }
.login-config-error { color: var(--color-status-error); }

.login-error {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  background: var(--color-bg-elevated);
  border: 1px solid var(--color-status-error);
  box-shadow: inset 3px 0 var(--color-status-error), 0 8px 18px rgba(0, 0, 0, 0.18);
  color: var(--color-text-primary);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 600;
  padding: 0.7rem 0.8rem;
  border-radius: 2px;
}
.login-error-mark {
  display: grid;
  width: 1.2rem;
  height: 1.2rem;
  place-items: center;
  flex: 0 0 auto;
  border: 1px solid currentColor;
  color: var(--color-status-error);
  font-weight: 700;
}

.form-label-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
}
.login-inline-link {
  font-size: var(--fs-xs, 0.75rem);
  color: var(--color-accent-primary);
  text-decoration: none;
}
.login-inline-link:hover { text-decoration: underline; }

.login-btn { width: 100%; margin-top: 0.5rem; }

.login-register-hint {
  padding: 0 2rem 1.5rem;
  margin: 0;
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--color-text-secondary);
}
.login-register-hint a {
  color: var(--color-accent-primary);
  text-decoration: none;
}
.login-register-hint a:hover { text-decoration: underline; }

.login-powered-by {
  flex: 0 0 auto;
  text-align: center;
  padding: 0.5rem 1rem 1rem;
  font-family: var(--font-mono);
  font-size: var(--fs-xs, 0.75rem);
  color: var(--color-text-tertiary, #888);
}
.login-powered-by a {
  color: var(--color-accent-primary);
  text-decoration: none;
}
.login-powered-by a:hover { text-decoration: underline; }
</style>
