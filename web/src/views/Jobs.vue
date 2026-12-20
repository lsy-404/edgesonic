<script setup lang="ts">
// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useAuth } from "../api";
import Icon from "../components/Icon.vue";

interface Job { kind: "work" | "scan" | "transcode"; ref: number; createdAt: number; status: string; failure: string | null; type?: string; attempts?: number; maxAttempts?: number; canCancel?: boolean; scanned?: number; total?: number; engine?: string | null }
interface Device { types: string[]; inFlight: number; capacity: number }
interface JobsResponse { ok: boolean; jobs: Job[]; errors: string[]; devices: Device[] | null; permissions: { work: boolean; scan: boolean } }
const { locale } = useI18n();
const { edgesonicFetch, edgesonicPost, hasPerm } = useAuth();
const zh = computed(() => locale.value === "zh-CN");
const tr = (cn: string, en: string) => zh.value ? cn : en;
const kind = ref("all");
const state = ref("all");
const rows = ref<Job[]>([]);
const errors = ref<string[]>([]);
const devices = ref<Device[] | null>(null);
const permissions = ref({ work: false, scan: false });
const loading = ref(false);
const busy = ref(false);
const failure = ref("");
let generation = 0;
let controller: AbortController | null = null;

const kindName = (value: string) => ({ work: tr("工作队列", "Work queue"), scan: tr("来源扫描", "Source scan"), transcode: tr("转码", "Transcode") }[value] || tr("任务", "Job"));
const typeName = (value: string | undefined) => ({ metadata: tr("读取元数据", "Read metadata"), scrape: tr("获取元数据", "Fetch metadata"), transcode: tr("转码", "Transcode"), lossless: tr("无损压缩", "Lossless compression") }[value || ""] || tr("其他任务", "Other task"));
const stateName = (value: string) => ({ queued: tr("等待中", "Queued"), pending: tr("等待中", "Pending"), claimed: tr("进行中", "In progress"), running: tr("进行中", "In progress"), processing: tr("进行中", "In progress"), completed: tr("已完成", "Completed"), failed: tr("失败", "Failed"), canceled: tr("已取消", "Canceled") }[value] || tr("未知", "Unknown"));
const engineName = (value: string | null | undefined) => ({ sandbox: tr("沙盒", "Sandbox"), external: tr("外部引擎", "External engine"), browser_pool: tr("浏览器设备", "Browser pool") }[value || ""] || "—");
const failureAdvice = (value: string | null) => ({
  timeout: tr("任务超时。检查设备或来源响应后重试。", "Timed out. Check the worker or source response, then retry."),
  permission: tr("访问被拒绝。检查来源或服务的访问权限。", "Access was denied. Check source or service permissions."),
  rate: tr("请求受到限流。稍后再重试。", "The service is rate limited. Retry later."),
  format: tr("文件格式或编解码无法处理。检查文件与工作设备支持情况。", "The file format or codec could not be processed. Check the file and worker support."),
  network: tr("连接失败。检查网络与来源状态后重试。", "Connection failed. Check the network and source, then retry."),
  missing: tr("所需文件或来源不存在。检查来源并重新扫描。", "A required file or source was not found. Check the source and scan again."),
  storage: tr("存储操作失败。检查可用空间与来源状态。", "Storage failed. Check available space and source status."),
  other: tr("任务未完成。检查工作模式或来源管理中的状态后重试。", "The job did not complete. Check Work Mode or source management before retrying."),
}[value || "other"] || tr("任务未完成。", "The job did not complete."));
function dateText(sec: number) {
  const date = new Date(sec * 1000);
  return sec > 0 && !Number.isNaN(date.getTime()) ? new Intl.DateTimeFormat(locale.value, { dateStyle: "medium", timeStyle: "short" }).format(date) : "—";
}
async function load() {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  const token = ++generation;
  loading.value = true;
  failure.value = "";
  try {
    const data = JSON.parse(await edgesonicFetch("jobs", { kind: kind.value, state: state.value }, current.signal)) as JobsResponse;
    if (!data.ok || !Array.isArray(data.jobs)) throw new Error("Unavailable");
    if (token !== generation || current.signal.aborted) return;
    rows.value = data.jobs;
    errors.value = data.errors;
    devices.value = data.devices;
    permissions.value = data.permissions;
  } catch {
    if (token === generation && !current.signal.aborted) failure.value = tr("无法加载任务。请检查连接后重试。", "Could not load jobs. Check the connection and try again.");
  } finally { if (token === generation) loading.value = false; }
}
async function cancel(job: Job) {
  if (!job.canCancel || busy.value || !confirm(tr("取消这个尚未开始的任务？", "Cancel this queued job?"))) return;
  busy.value = true;
  failure.value = "";
  try {
    const data = JSON.parse(await edgesonicPost("jobs/cancel", { ref: job.ref, createdAt: job.createdAt, type: job.type })) as { ok?: boolean };
    if (!data.ok) throw new Error("Unavailable");
    await load();
  } catch { failure.value = tr("无法取消任务；它可能已经开始。请刷新后查看。", "Could not cancel the job; it may have started. Refresh to check."); }
  finally { busy.value = false; }
}
async function retryFailed() {
  if (busy.value || !confirm(tr("重新排队所有失败的工作队列任务？", "Requeue all failed work queue jobs?"))) return;
  busy.value = true;
  failure.value = "";
  try {
    const data = JSON.parse(await edgesonicPost("maintenance/resetFailedWork", {})) as { ok?: boolean };
    if (!data.ok) throw new Error("Unavailable");
    await load();
  } catch { failure.value = tr("无法重新排队失败任务。", "Could not requeue failed jobs."); }
  finally { busy.value = false; }
}
onMounted(() => void load());
onBeforeUnmount(() => { generation++; controller?.abort(); });
</script>

<template>
  <main class="jobs-page">
    <header class="heading"><div><p class="eyebrow">{{ tr("管理", "MANAGEMENT") }}</p><h1>{{ tr("后台任务", "Background jobs") }}</h1><p>{{ tr("查看工作队列、来源扫描和转码的最新状态。", "Review recent work queue, source scan and transcode activity.") }}</p></div><button class="btn-secondary" :disabled="loading" @click="load"><Icon name="refresh" />{{ tr("刷新", "Refresh") }}</button></header>
    <div v-if="failure" class="notice error" role="alert">{{ failure }}</div>
    <div v-if="errors.length" class="notice" role="status">{{ tr("部分任务暂时不可用：", "Some jobs are unavailable: ") }}{{ errors.map(kindName).join('、') }}</div>
    <section v-if="permissions.work && (kind === 'all' || kind === 'work')" class="devices"><div><h2>{{ tr("工作设备", "Workers") }}</h2><p>{{ tr("在线设备的当前占用；不显示账户信息。", "Current load on connected workers.") }}</p></div><div v-if="devices === null" class="muted">{{ tr("设备状态暂不可用", "Worker status unavailable") }}</div><div v-else-if="!devices.length" class="muted">{{ tr("没有在线设备", "No connected workers") }}</div><ul v-else><li v-for="(device, index) in devices" :key="index"><strong>{{ tr("设备", "Worker") }} {{ index + 1 }}</strong><span>{{ device.inFlight }} / {{ device.capacity }} {{ tr("任务", "jobs") }}</span><small>{{ device.types.map(typeName).join(' · ') || '—' }}</small></li></ul></section>
    <div class="toolbar">
      <label>{{ tr("类别", "Category") }}<select v-model="kind" class="form-input" @change="load"><option value="all">{{ tr("全部", "All") }}</option><option v-if="hasPerm('dispatch_work')" value="work">{{ kindName('work') }}</option><option v-if="hasPerm('manage_sources')" value="scan">{{ kindName('scan') }}</option><option v-if="hasPerm('manage_sources')" value="transcode">{{ kindName('transcode') }}</option></select></label>
      <label>{{ tr("状态", "Status") }}<select v-model="state" class="form-input" @change="load"><option value="all">{{ tr("全部", "All") }}</option><option value="active">{{ tr("进行中", "Active") }}</option><option value="failed">{{ tr("失败", "Failed") }}</option><option value="completed">{{ tr("已结束", "Finished") }}</option></select></label>
      <button v-if="permissions.work && hasPerm('maintenance_reset')" class="btn-secondary" :disabled="busy" @click="retryFailed">{{ tr("重试全部失败的工作任务", "Retry all failed work jobs") }}</button>
      <RouterLink v-if="permissions.scan" to="/sources" class="source-link">{{ tr("管理和续跑扫描", "Manage and resume scans") }} →</RouterLink>
    </div>
    <p class="muted note">{{ tr("每类最多显示最近 50 项，合计最多 100 项。状态不会自动刷新。", "Showing up to 50 recent jobs per category and 100 in total. Refresh to update.") }}</p>
    <div v-if="loading && !rows.length" class="empty">{{ tr("正在加载…", "Loading…") }}</div>
    <div v-else-if="!rows.length && !failure" class="empty">{{ tr("没有符合条件的任务。", "No jobs match these filters.") }}</div>
    <div v-else class="job-list" :aria-busy="loading">
      <article v-for="job in rows" :key="`${job.kind}-${job.ref}`" class="job-row">
        <div class="job-main"><div class="job-title"><strong>{{ job.kind === 'work' ? typeName(job.type) : kindName(job.kind) }}</strong><span :class="['status', job.status]">{{ stateName(job.status) }}</span></div><div class="job-meta"><span>{{ kindName(job.kind) }}</span><span>{{ dateText(job.createdAt) }}</span><span v-if="job.kind === 'work'">{{ tr("尝试", "Attempts") }} {{ job.attempts }} / {{ job.maxAttempts }}</span><span v-if="job.kind === 'transcode'">{{ engineName(job.engine) }}</span></div><div v-if="job.kind === 'scan'" class="progress-text">{{ tr("已扫描", "Scanned") }} {{ job.scanned }}<template v-if="job.total"> / {{ job.total }}</template><template v-else> · {{ tr("总量未知", "total unknown") }}</template></div><p v-if="job.failure" class="failure">{{ failureAdvice(job.failure) }}</p></div>
        <button v-if="job.canCancel" class="btn-secondary" :disabled="busy || loading" @click="cancel(job)">{{ tr("取消", "Cancel") }}</button>
      </article>
    </div>
  </main>
</template>

<style scoped>
.jobs-page { max-width: 1080px; margin: auto; color: var(--color-text-primary); }.heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; }.heading h1 { margin: 0 0 .4rem; }.heading p, .devices p, .muted { color: var(--color-text-secondary); }.heading button { display: flex; align-items: center; gap: .4rem; }.eyebrow { color: var(--color-accent-primary) !important; font-size: .8rem; font-weight: 650; }.notice { padding: .7rem; margin: .75rem 0; border-left: 3px solid var(--color-accent-primary); background: var(--color-bg-secondary); }.notice.error { border-color: #d43b3b; }.devices { padding: 1rem; margin: 1rem 0; border: 1px solid var(--color-border-subtle); border-radius: 8px; background: var(--color-bg-secondary); }.devices h2 { font-size: 1.1rem; margin: 0; }.devices p { margin: .35rem 0 .8rem; font-size: .9rem; }.devices ul { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0; padding: 0; list-style: none; }.devices li { display: grid; gap: .2rem; min-width: 130px; padding: .6rem .7rem; border: 1px solid var(--color-border-subtle); border-radius: 6px; }.devices small { color: var(--color-text-secondary); }.toolbar { display: flex; align-items: end; flex-wrap: wrap; gap: .65rem; margin-top: 1rem; }.toolbar label { display: flex; flex-direction: column; gap: .3rem; font-size: .85rem; }.toolbar select { min-width: 130px; }.source-link { padding: .55rem; color: var(--color-accent-primary); }.note { font-size: .85rem; }.empty { padding: 3rem 1rem; text-align: center; color: var(--color-text-secondary); }.job-list { border-top: 1px solid var(--color-border-subtle); }.job-row { display: flex; align-items: center; gap: 1rem; padding: .85rem .25rem; border-bottom: 1px solid var(--color-border-subtle); }.job-main { flex: 1; min-width: 0; }.job-title, .job-meta { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem; }.job-meta, .progress-text { margin-top: .35rem; color: var(--color-text-secondary); font-size: .85rem; }.status { padding: .15rem .45rem; border-radius: 3px; background: var(--color-bg-tertiary); font-size: .75rem; }.status.failed { color: #d43b3b; }.status.completed { color: var(--color-accent-primary); }.failure { margin: .5rem 0 0; color: var(--color-text-secondary); font-size: .86rem; }@media (max-width: 600px) { .heading { flex-direction: column; }.toolbar { align-items: stretch; }.toolbar label { flex: 1 1 40%; }.toolbar button, .source-link { flex: 1 1 100%; }.job-row { align-items: flex-start; flex-wrap: wrap; }.job-row button { margin-left: auto; } }
</style>
