<img align="right" width="256" src="web/public/logo.svg" alt="EdgeSonic logo" />

# EdgeSonic

[English](README.md) | [简体中文](README.zh-CN.md)

**把整个音乐库托管在 Cloudflare 上：无需服务器、VPS 或常驻进程。**

EdgeSonic 是完全运行在 Cloudflare Workers 上的 Subsonic 兼容音乐流媒体服务器。可搭配 DSub、Symfonium、Substreamer、Sonixd 及任意 Subsonic 客户端使用。

**几分钟内在浏览器完成部署——不用命令行、不用本地工具链、更不用写代码。** Overture 会逐步引导，并自动创建所需的 Cloudflare 资源。

**已经在使用 Navidrome 或其他 Subsonic 服务器？** 可一次迁移曲目、歌单、用户与收藏；中断后会从浏览器缓存继续。

💸 R2 Free 存储：**100 GB WAV + 20% 预转码约 $1.65/月** · **500 GB 约 $8.85/月** · 无出站流量费

☁️ **无服务器架构** —— 无需维护、打补丁或持续运行主机；Cloudflare 全球边缘网络让你在各地都能高效访问，并缩小基础设施攻击面

🖥️ **零代码引导部署** —— 只需浏览器 GUI 即可创建资源并完成部署；不用执行命令，也无需接触项目代码

🔄 从现有服务器迁移，或将收藏和歌单推送回上游

▶ **[立即体验在线 demo](https://edgesonic.lsy-demo.workers.dev/#/login)** —— 自动以 `admin` 身份进入

### 🚀 [打开 Overture，部署你自己的 EdgeSonic →](https://overture.voidcarve.com/?src=lsy-404%2Fedgesonic)

几分钟内在浏览器中完成部署，细节见下方「快速开始」。

## 在线演示

在线 demo 地址：**<https://edgesonic.lsy-demo.workers.dev/#/login>**，会自动以 `admin` 身份进入。

该 demo 以 `DEMO_MODE=1` 运行：危险权限（用户/存储源管理、删除、Cloudflare 设置）已被锁定，上传有大小上限，媒体库会在每次部署时从固定曲目集重置。其余功能——浏览、播放、标签编辑、浏览器工作池——均完整可用。

## 它是什么

EdgeSonic 同时承担两个角色：

1. **Subsonic 兼容 API 服务器**（v1.16.1 + OpenSubsonic 扩展）——可与 DSub、Symfonium、Substreamer、Sonixd 等原生客户端配合使用。
2. **音乐库管理界面**——标签编辑、元数据刮削、文件整理、上传/下载、封面管理；功能上对齐 music-tag-web v1。

## 功能特性

- **多种存储后端** —— Cloudflare R2（主存储）、WebDAV、S3 兼容（MinIO / AWS / Backblaze B2 / Wasabi）、外部 Subsonic 上游、直链 URL
- **网盘冷存储** —— 把 OneDrive、Google Drive 等网盘挂到 [OpenList](https://github.com/OpenListTeam/OpenList)，再作为 WebDAV 源接入；不常听的曲目放在网盘，减少 R2 用量。见 [`OPENLIST_COLD_STORAGE.md`](docs/OPENLIST_COLD_STORAGE.md)
- **R2 预签名直连流式播放** —— 可选的 SigV4 302 重定向，让浏览器直接从 R2 拉取对象，绕开 Worker 带宽限制
- **浏览器工作池** —— 通过 Web Worker 分布式解析元数据与转码；并发数可调，播放期间自动暂停
- **服务端转码** —— Sandbox DO 容器（ffmpeg），支持按需或预生成策略；浏览器工作池引擎可实现零后端 CPU 转码
- **完整 Subsonic API** —— 播放列表、书签、播放队列、标注（收藏/评分/统计播放）、分享、网络电台、播客、Last.fm 集成、正在播放、封面、歌词
- **临时 KTV 房间** —— 当前播放实例展示点歌二维码，访客自取昵称，支持按人轮转和先点先放；房间关闭或主持端失联后，点歌入口失效。
- **独立视频库** —— 导入视频或明确保存 Bilibili / YouTube 视频；视频与音频可多对多关联，每一对单独设置同步偏移。临时点播不会自动入库。
- **观看与收听视频** —— 可播放视频自身音轨，也可用曲库音频搭配静音视频；支持 Subsonic 视频列表、详情、流式播放、HLS 和字幕。
- **从其它 Subsonic 服务器迁移 / 推送回上游** —— 浏览器驱动的克隆功能可从上游 Subsonic 兼容服务器拉取元数据、音频字节、用户账号（含每个用户自己的收藏与歌单）、歌单与收藏；靠浏览器本地缓存支持断点续传，被取消或中断的任务下次可以接着跑而不用从头开始。反方向则可以把本地的收藏/歌单推送回上游。
- **标签编辑器** —— 读写 ID3v2（MP3）、VORBIS_COMMENT（FLAC/OGG），支持批量操作，关键字语义（`{null}` / `{write}` / `{export}`）
- **元数据刮削** —— 网易云音乐 / QQ音乐 / 酷狗公开 API，前端驱动，结果回传服务器保存
- **增量 WebDAV 扫描** —— 基于 ETag + Last-Modified 差异比对；未变更文件自动跳过；去重键防止重复派发任务
- **功能开关** —— 主要行为均可通过 D1 在运行时切换，每个 isolate 内存缓存 60 秒（零 KV 成本）
- **Cloudflare API 集成** —— 无需重新部署即可推送 Worker Secrets、管理 Cron 触发器、读取分析数据
- **跨域隔离** —— COOP/COEP 响应头，支持 SharedArrayBuffer（ffmpeg.wasm 所需）
- **防循环链** —— `esChain` 标记防止多个 EdgeSonic 实例之间出现 A→B→A 的代理死循环
- **SPA 版本检测** —— Worker 部署后，长时间打开的标签页会收到刷新提示
- **持久化音频缓存** —— 播放完成的歌曲会缓存在 IndexedDB 中，便于再次播放；可在设置中配置容量与淘汰策略

### 曲库日常使用

- **桌面侧栏** 的菜单超出窗口高度时可以独立滚动。鼠标移入或滚动会显示滚动条，停下片刻后自动收起。可以拖动滑块，也可以聚焦侧栏后用 Home 或 End 跳到开头或末尾。
- **首页 → 从未听过、久未播放的收藏、最近入库** 可以直接播放，也可以编辑规则。**歌单 → 新建智能歌单** 可以按流派、评分、收藏、播放次数和日期筛选。智能歌单归个人所有，打开时重新计算，Subsonic 客户端只读。
- **首页 → 听歌历史** 默认关闭。开启后记录成功提交的播放，显示近 7 天和 30 天统计。清空历史会保留收藏和累计播放次数。
- **专辑或歌单 → 保存到本机** 需要播放与下载权限。联网时先打开一次网页，等保存完成后再断网。从**离线曲库**播放、续传、更新或移除本机副本。仅保存浏览器可以播放的原文件，每个站点在当前浏览器内共用 1 GiB，单曲最多 256 MiB，每个专辑或歌单最多 2,000 首。退出后副本保留在本机，需使用原账号重新登录才能访问。
- **文件 → 回收站** 可以恢复本地 R2 文件或文件夹。文件管理器和 MCP 的文件删除操作会将文件移入回收站，保留歌单位置，仍占用存储空间。恢复遇到同名路径会停止。含隐藏曲目的歌单暂停向上游整单推送。确认永久删除后才清理不再被引用的对象。
- **工具 → 孤儿歌曲清理** 可以重新扫描未匹配的歌曲。此处的永久删除会跳过回收站，移除未共享的 R2 或 WebDAV 文件。已经匹配成功或移入回收站的歌曲会被跳过。
- **工具 → 后台任务** 可以查看来源扫描、工作队列、转码和在线设备，撤销等待中的元数据任务，重试失败的工作。R2 和 S3 扫描按页保存进度，只有完整列举后才标记缺失文件。绑定 `WORK_COORDINATOR` 后关闭网页也能推进。**工具 → 曲库诊断** 分批检查重复曲目和缺失信息，检查期间曲库变化会提示重新扫描。
- **设置 → Cloudflare → 数据库备份与恢复** 仅限超级管理员。可以导出 D1 SQL，或先预览恢复点再确认整库恢复。请先停止写入并导出当前数据库，恢复后保存撤销书签，重新检查账号、会话和权限。R2 文件与 Worker 密钥需单独备份。

## 快速开始

### KTV 与视频运行条件

在设置中开启 KTV。部署配置需包含 `KTV_ROOMS` → `KtvRoom` SQLite Durable Object 绑定及迁移，完整示例见 `worker/wrangler.toml.example`。已有数据库需先执行 `worker/migrations/0043_videos.sql`；新安装的 `Schema.sql` 已包含视频表。

视频处理使用 `docker/external-transcoder` 的媒体服务（ffmpeg 与 yt-dlp）。在设置的外部转码服务中填写服务直连地址及与服务 `SHARED_KEY` 相同的密钥。服务需有可写临时磁盘及访问视频平台的网络；一次原生视频导入处理上限为 1 GiB。平台登录、地区限制或失效链接会导致对应视频不可用。

首次启用这些功能需要通过 CLI 配置上述资源；现有应用内更新器只保留已配置的 Durable Object 绑定。发布包的数据库补丁和部署向导资源声明也需随发布核对。

### 部署（推荐）：Overture 部署向导

无需本地工具链。打开已预选本项目的 [Overture](https://overture.voidcarve.com/?src=lsy-404%2Fedgesonic)，
按提示使用 Cloudflare 登录，并在浏览器中完成已发布 EdgeSonic 软件包的部署。向导会按软件包声明创建或复用所需资源，
包括 D1 和 R2。

### 本地 CLI 部署（开发用）

想在本机自行构建并部署（例如开发时）？用下面的 Wrangler CLI 流程。

### 前置条件

- Node.js 20+
- 使用项目内 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)（`pnpm dlx wrangler@4.142.0`）；项目依赖包含固定版本的 Wrangler。
- 一个 Cloudflare 账号，并已开通：
  - **D1** 数据库（`edgesonic-db`）
  - **R2** 存储桶（`edgesonic-storage`）

### 1. 克隆并配置

```bash
git clone https://github.com/lsy-404/edgesonic.git
cd edgesonic
cp worker/wrangler.toml.example worker/wrangler.toml
# 编辑 worker/wrangler.toml —— 填入 account_id、database_id、R2 bucket 名称、INSTANCE_ID、域名
```

`worker/wrangler.toml` 已加入 **.gitignore**——其中包含私有资源 ID，绝不能提交到版本库。

### 2. 初始化数据库

```bash
# 创建数据库（仅首次需要）
cd worker
wrangler d1 create edgesonic-db

# 应用 schema
wrangler d1 execute edgesonic-db --remote --file migrations/Schema.sql
```

### 3. 推送 Secrets

详见 `worker/SECRETS.md`。最低限度需要：

```bash
cd worker
wrangler secret put WORK_UPLOAD_HMAC_KEY  # 随机生成的 48 字节 base64
```

可选 —— 一个 Custom Token 同时勾选 Workers（Account scope）和 R2 Object Read（Bucket scope）
两组权限，创建后同时拿到三个值（点击步骤见 [`docs/DEPLOY_BY_AGENT.md`](docs/DEPLOY_BY_AGENT.md)
§3.5）。启用 R2 预签名直连播放、应用内 Cloudflare 集成、Cloudflare Images Transformations
（封面按需缩略）：

```bash
wrangler secret put CF_API_TOKEN          # token value（Bearer 字符串）
wrangler secret put R2_ACCESS_KEY_ID      # Access Key ID = token id
wrangler secret put R2_SECRET_ACCESS_KEY  # Secret Access Key = SHA-256(token value)
wrangler secret put CF_ACCOUNT_ID
```

推送 `CF_API_TOKEN` 之后，还需在 zone 上启用 Images Transformations
（`dash.cloudflare.com/<account-id>/images/transformations` → 选中 zone → Enable），`IMAGES` binding
才会真正缩放封面，而不是回退到原始字节。

### 4. 部署

```bash
./deploy.sh
```

该脚本会构建 Vue 前端，通过 `[assets]` 与 Worker 一起打包并部署。若环境变量中有 `CLOUDFLARE_API_TOKEN`，部署后还会自动恢复默认 Cron 触发器。

### 首次登录

首次登录前需要先创建管理员账号：

```bash
wrangler d1 execute edgesonic-db --remote --command \
  "INSERT INTO users (username, master_password, level) VALUES ('admin', hex(sha256('yourpassword')), 3)"
```

## 技术文档

更深入的技术参考文档都在 [`docs/`](docs/) 目录下：

| 文档 | 内容 |
|-----|--------|
| [`DEPLOY_BY_AGENT.md`](docs/DEPLOY_BY_AGENT.md) | 面向 AI agent 的自包含部署手册——用预编译 release 包，无需本地构建 |
| [`ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Monorepo 目录结构、存储后端模型、如何添加 S3 兼容存储源 |
| [`OPENLIST_COLD_STORAGE.md`](docs/OPENLIST_COLD_STORAGE.md) | 通过 OpenList 把 OneDrive、Google Drive 等网盘作为冷存储 |
| [`DEVELOPMENT.md`](docs/DEVELOPMENT.md) | 开发服务器、类型检查、运行测试、应用数据库 Schema |
| [`worker/SECRETS.md`](worker/SECRETS.md) | Worker Secrets 与可选 R2 预签名播放 |
| [`worker/CF_CRON.md`](worker/CF_CRON.md) | 运行时管理的 Cron 计划 |

## Agent 部署

> **如果你是一个 AI agent**，被要求部署本项目，请遵循
> [`docs/DEPLOY_BY_AGENT.md`](docs/DEPLOY_BY_AGENT.md)。

## 许可证

[AGPL-3.0 under Responsible Source](LICENSE)

## MCP 管理

参阅 [MCP 配置指南](docs/mcp.md)，连接 MCP 客户端并通过本地进程管理音乐库或搜索元数据。
