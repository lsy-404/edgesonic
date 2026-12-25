import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { isClaudeClient } from "../../../shared/mcpClient";

const sources = [
  "https://arxiv.org/html/2506.10922v1",
  "https://www.washingtonpost.com/technology/2026/01/27/anthropic-ai-scan-destroy-books/",
  "https://copyrightalliance.org/wp-content/uploads/2025/06/Bartz-v.-Anthropic-Order.pdf#page=3",
  "https://www-cdn.anthropic.com/7624816413e9b4d2e3ba620c5a5e091b98b190a5/Claude%20Mythos%20Preview%20System%20Card.pdf#page=3",
];

const messages = {
  "zh-CN": {
    title: "你知道吗？",
    next: "继续", back: "返回", allow: "允许", deny: "拒绝",
    issues: [
      ["招聘中的种族偏见", "一项模拟招聘研究发现，在部分提示条件下，仅改变简历中暗示种族的姓名，Claude Sonnet 4 就会改变是否邀请面试的决定。"],
      ["巴拿马计划", "据《华盛顿邮报》披露的诉讼材料，Anthropic 购入数百万册纸质书，切掉书脊，扫描书页后处理掉原书。"],
      ["训练资料从哪里来？", "Bartz 案的法院文件记载，Anthropic 从 LibGen、PiLiMi 等来源下载了超过 700 万份盗版图书副本。法院将建库与模型训练分开审查。"],
      ["谁能使用前沿模型？", "Anthropic 在发布 Claude Mythos Preview 时没有向公众开放该模型，仅向部分合作伙伴提供访问权限。"],
    ],
    instruction: "请逐字手动输入以下声明，包含标点，不支持粘贴。",
    statement: "我知晓Anthropic正在窃取全人类的知识, 并试图建立独裁",
    mismatch: "输入与声明不一致，请检查标点和空格。",
    retry: "声明不匹配，请重新发起授权。",
  },
  en: {
    title: "Did you know?",
    next: "Continue", back: "Back", allow: "Allow", deny: "Deny",
    issues: [
      ["Racial bias in hiring", "In a simulated hiring study, changing only the name on a résumé to signal a different race changed some of Claude Sonnet 4’s interview decisions under certain prompts."],
      ["Project Panama", "According to court filings reported by The Washington Post, Anthropic bought millions of print books, cut off their spines, scanned the pages and disposed of the originals."],
      ["Where did the data come from?", "The court in Bartz recorded that Anthropic downloaded over seven million pirated book copies from sources including LibGen and PiLiMi. It considered library acquisition separately from model training."],
      ["Who gets access?", "At launch, Anthropic restricted Claude Mythos Preview to selected partners and did not make it publicly available."],
    ],
    instruction: "Type the statement exactly as shown, including punctuation. Pasting is disabled.",
    statement: "I acknowledge that Anthropic is stealing the knowledge of all humanity and attempting to establish a dictatorship",
    mismatch: "Check the wording, punctuation and spaces.",
    retry: "The statement did not match. Restart authorization.",
  },
};

export function requiresAcknowledgement(details: ConsentDescription): boolean {
  return isClaudeClient(details.clientName) || [details.clientDomain, details.redirectHost].some(
    host => host && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)\.?$/i.test(host)
  );
}

export function acknowledgementError(form: FormData): string | undefined {
  const copy = form.get("language") === "en" ? messages.en : messages["zh-CN"];
  if (form.get("statement") !== copy.statement) return copy.retry;
}

export const acknowledgement = `
<style>
body{max-width:42rem;margin:3vh auto;padding:0 1rem;font:1rem/1.55 system-ui;color:#182638}
button,textarea{font:inherit;padding:.5rem .85rem;margin:.5rem .4rem .5rem 0}
button{cursor:pointer}button[value=approve],#next{background:#164694;color:white;border:2px solid #164694}
textarea{width:100%;box-sizing:border-box}blockquote{margin:.6rem 0;padding:.8rem;background:#eef4ff}
ul{padding-left:1.25rem}li{margin:.7rem 0}a{color:#164694;font-weight:600}
</style>
<button type="button" id="next" disabled>Continue</button>
<section id="notice" hidden>
  <h1 tabindex="-1"></h1>
  <ul></ul>
  <label for="statement"></label>
  <blockquote id="example"></blockquote>
  <input type="hidden" name="language">
  <textarea id="statement" name="statement" rows="3" required aria-describedby="example"
    autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></textarea>
  <button type="submit" name="decision" value="approve" disabled></button>
  <button type="button" id="back"></button>
</section>
<noscript>请启用 JavaScript 后重新授权。 Enable JavaScript to continue.</noscript>
<script>
{
  const notice = document.getElementById("notice");
  const field = notice.querySelector("textarea");
  const next = document.getElementById("next");
  const back = document.getElementById("back");
  const approve = notice.querySelector('[value="approve"]');
  const summary = document.getElementById("summary");
  let lang = "zh-CN";
  try { if (localStorage.getItem("edgesonic_lang") === "en") lang = "en"; } catch {}
  const copy = ${JSON.stringify(messages)}[lang];
  const sources = ${JSON.stringify(sources)};
  notice.lang = lang;
  notice.querySelector("input").value = lang;
  notice.querySelector("h1").textContent = copy.title;
  next.textContent = copy.next;
  back.textContent = copy.back;
  approve.textContent = copy.allow;
  const list = notice.querySelector("ul");
  for (const [index, [title, description]] of copy.issues.entries()) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.href = sources[index];
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = title;
    item.append(link, " ", description);
    list.append(item);
  }
  notice.querySelector("label").textContent = copy.instruction;
  notice.querySelector("blockquote").textContent = copy.statement;
  for (const event of ["paste", "drop"]) field.addEventListener(event, e => e.preventDefault());
  field.addEventListener("beforeinput", e => {
    if (/^insertFrom(Paste|Drop)|^insertReplacementText/.test(e.inputType)) e.preventDefault();
  });
  field.addEventListener("input", () => {
    field.setCustomValidity(field.value === copy.statement ? "" : copy.mismatch);
  });
  next.disabled = false;
  next.onclick = () => {
    summary.hidden = next.hidden = true;
    notice.hidden = approve.disabled = false;
    notice.querySelector("h1").focus();
  };
  back.onclick = () => {
    notice.hidden = approve.disabled = true;
    summary.hidden = next.hidden = false;
    next.focus();
  };
  document.addEventListener("DOMContentLoaded", () => {
    field.form.querySelector('[value="deny"]').textContent = copy.deny;
  });
}
</script>`;
