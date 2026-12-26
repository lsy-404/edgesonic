import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { nonAnthropicNotice } from "@platform-kit/non-anthropic";
import { isClaudeClient } from "../../../shared/mcpClient";

export function requiresAcknowledgement(details: ConsentDescription): boolean {
  return isClaudeClient(details.clientName) || [details.clientDomain, details.redirectHost].some(
    host => host && /(^|\.)claude\.(ai|com)\.?$/i.test(host)
  );
}

const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const label = (zh: string, en: string) => `<span lang="zh-CN">${zh}</span><span lang="en">${en}</span>`;
const scopeLabels: Record<string, string> = {
  "mcp:read": label("搜索、查看和下载音乐（必选）", "Search, inspect and download music (required)"),
  "mcp:upload": label("上传文件和提交标签", "Upload files and submit tags"),
  "mcp:write": label("修改元数据、整理文件和转码", "Edit metadata, organize files and transcode"),
  "mcp:delete": label("删除或覆盖文件", "Delete or overwrite files"),
  "mcp:admin": label("管理用户、激活、权限、设置和服务器操作", "Manage users, activation, permissions, settings and server operations"),
};

const head = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>EdgeSonic · MCP</title><link rel="stylesheet" href="/mcp-fluent.css">
<script>
{
  let theme = "dark";
  try {
    if (localStorage.getItem("edgesonic_lang") === "en") document.documentElement.lang = "en";
    if (localStorage.getItem("edgesonic_theme") === "white") theme = "light";
  } catch {}
  document.documentElement.dataset.fluentTheme = theme;
}
</script>
<style>
[hidden]{display:none!important}
html[lang=en] span[lang=zh-CN],html[lang=zh-CN] span[lang=en]{display:none}
body{max-width:48rem;margin:clamp(12px,5vh,56px) auto;padding:0 12px;background:var(--fluent-bg,#fff);color:var(--fluent-text,#182638);font:16px/1.55 var(--fluent-font,system-ui)}
form,main{max-width:34rem;margin:auto;padding:clamp(16px,4vw,32px);border:1px solid var(--fluent-border,#ddd);border-radius:var(--fluent-panel-radius,6px);background:var(--fluent-surface,#fff);overflow-wrap:anywhere}
form:has(.non-anthropic:not([hidden])){max-width:none}
h1{font-size:1.6rem;line-height:1.3;margin:0 0 1rem;font-weight:600}
.non-anthropic:not([hidden]){display:contents}
.account{display:flex;justify-content:space-between;gap:1rem;background:var(--fluent-selection,#eee);padding:.75rem 1rem;border-radius:var(--fluent-radius,4px)}
fieldset{min-width:0;margin:1.5rem 0 1rem;border:0;padding:0}
legend{font-weight:600;padding:0 0 .5rem}
fieldset label{display:flex;align-items:center;gap:.75rem;padding:.65rem 0;border-top:1px solid var(--fluent-border,#ddd);cursor:pointer}
input{accent-color:var(--fluent-accent,auto);width:1.1rem;height:1.1rem;flex:none}
small{display:block;color:var(--fluent-muted,#555)}
button{margin:.6rem .5rem 0 0;min-width:6rem;cursor:pointer}
@layer consent-base {button{font:inherit;padding:.5rem 1rem}}
</style>`;

export function loginPage(): Response {
  return new Response(`${head}<main><h1>EdgeSonic · MCP</h1>
<p>${label("登录后，确认当前账号和应用可访问的权限。", "Sign in to review your account and the requested permissions.")}</p>
<button class="fluent-button fluent-button--primary" type="button">${label("登录 EdgeSonic", "Sign in to EdgeSonic")}</button>
</main><script>
document.querySelector("button").onclick = () => {
  sessionStorage.setItem("edgesonic_mcp_request", JSON.stringify({ query: location.search, expires: Date.now() + 600000 }));
  localStorage.removeItem("edgesonic_logged_in");
  location.replace("/#/login");
};
</script>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" } });
}

export function consentPage(details: ConsentDescription, handle: string, username: string): string {
  const gated = requiresAcknowledgement(details);
  return `${head}
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
${gated ? nonAnthropicNotice : ""}
<section id="summary"${gated ? " hidden" : ""}>
<h1 tabindex="-1">${label("授权访问 EdgeSonic", "Authorize access to EdgeSonic")}</h1>
<p><strong><bdi>${escape(details.clientName)}</bdi></strong> ${label("请求通过 MCP 访问你的账号。", "requests access to your account via MCP.")}</p>
<div class="account">${label("当前账号", "Current account")}<strong><bdi>${escape(username)}</bdi></strong></div>
<fieldset><legend>${label("允许此应用执行以下操作", "Allow this app to")}</legend>
${details.scope.map(s => `<label><input type="checkbox" name="scope"${s === "mcp:read" ? " checked disabled" : ""} value="${escape(s)}">${scopeLabels[s]}</label>`).join("")}
</fieldset>
<input type="hidden" name="scope" value="mcp:read">
<small>${details.clientDomain ? escape(details.clientDomain) : label("应用名称未经验证", "Unverified app name")} · ${label("授权回调", "Redirect to")} <bdi>${escape(details.redirectHost)}</bdi></small>
${details.redirectIsLoopback ? `<small>${label("此应用在本机运行。仅在你本人发起请求时确认。", "Only continue if you started this request on this computer.")}</small>` : ""}
</section>
<button name="decision" value="approve" class="fluent-button fluent-button--primary"${gated ? " hidden disabled" : ""}>${label("确认授权", "Authorize")}</button>
<button name="decision" value="deny" class="fluent-button" formnovalidate>${label("取消", "Cancel")}</button>
</form>
${gated ? `<script>
document.addEventListener("non-anthropic-confirmed", () => {
  const summary = document.getElementById("summary");
  const approve = document.querySelector('[value="approve"]');
  summary.hidden = approve.hidden = approve.disabled = false;
  summary.querySelector("h1").focus();
  window.scrollTo(0, 0);
}, { once: true });
</script>` : ""}`;
}
