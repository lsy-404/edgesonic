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
body{max-width:42rem;margin:3vh auto;padding:0 1rem;font:1rem/1.55 system-ui;color:#182638}
button{font:inherit;padding:.5rem 1rem;margin:.5rem .4rem .5rem 0;cursor:pointer}
#summary:not([hidden]),.non-anthropic:not([hidden]){display:contents}
h1:focus{outline:none}
button[value=approve]{background:#164694;color:white;border:2px solid #164694}
</style>
<script>
{
  let lang = "zh-CN";
  try { if (localStorage.getItem("edgesonic_lang") === "en") lang = "en"; } catch {}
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
