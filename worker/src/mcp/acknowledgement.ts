import { nonAnthropicNotice } from "@platform-kit/non-anthropic";
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { isClaudeClient } from "../../../shared/mcpClient";

export function requiresAcknowledgement(details: ConsentDescription): boolean {
  return isClaudeClient(details.clientName) || [details.clientDomain, details.redirectHost].some(
    host => host && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)\.?$/i.test(host)
  );
}

export const acknowledgement = `
<style>
body{max-width:48rem;margin:clamp(12px,4vh,48px) auto;padding:0 12px;background:var(--fluent-bg,#fff);color:var(--fluent-text,#182638);font:16px/1.55 var(--fluent-font,system-ui)}
form{padding:clamp(16px,4vw,32px);border:1px solid var(--fluent-border,#ddd);border-radius:var(--fluent-panel-radius,6px);background:var(--fluent-surface,#fff)}
h1{font-size:1.6rem;line-height:1.25;margin:0 0 1rem;font-weight:600}
#summary:not([hidden]),.non-anthropic:not([hidden]){display:contents}
#summary label{display:inline-block;padding:.25rem 0}
input{accent-color:var(--fluent-accent,auto)}
form button{margin:.5rem .5rem 0 0;min-width:6rem}
@layer consent-base {
  button{font:inherit;padding:.5rem 1rem;cursor:pointer}
  button[value=approve]{background:#164694;color:white;border:2px solid #164694}
}
</style>
<script>
{
  let lang = "zh-CN";
  let theme = "dark";
  try {
    if (localStorage.getItem("edgesonic_lang") === "en") lang = "en";
    if (localStorage.getItem("edgesonic_theme") === "white") theme = "light";
  } catch {}
  document.documentElement.dataset.fluentTheme = theme;
  document.documentElement.lang = lang;
  const summary = document.getElementById("summary");
  const approve = summary.querySelector('[value="approve"]');
  if (lang === "zh-CN") {
    approve.textContent = "允许";
    document.addEventListener("DOMContentLoaded", () => {
      document.querySelector('[value="deny"]').textContent = "拒绝";
    });
  }
  document.addEventListener("non-anthropic-confirmed", () => {
    summary.hidden = approve.disabled = false;
    summary.querySelector("h1").focus();
    window.scrollTo(0, 0);
  }, { once: true });
}
</script>
${nonAnthropicNotice}`;
