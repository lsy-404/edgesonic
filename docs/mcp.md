# MCP setup

EdgeSonic provides a remote MCP endpoint at `/mcp` and a local stdio bridge. The bridge exposes the remote tools and adds local metadata search, file tag reading, and streaming uploads. It runs without the web interface. Local provider searches work without an EdgeSonic server.

Enable **Settings → System → Feature Flags → MCP server** (`mcp_enabled`). It is off by default. No additional keys or resource bindings are required; clients sign in through the existing EdgeSonic account. Turning it off blocks MCP access and new authorization; existing grants can still be viewed and revoked.

## 连接与授权

在 **设置 → 系统 → 功能开关 → MCP 服务** 中启用服务，复制开关下显示的地址。在客户端选择 Streamable HTTP、OAuth 和该地址。远程客户端只需要服务地址，例如 `https://your-edgesonic.example/mcp`。不要把浏览器 Cookie 或密码填入客户端。

客户端通过 OAuth 发现端点、动态注册和 PKCE 完成授权。未登录时，在授权页点击登录，完成后回到原请求。Claude 客户端需先手动确认声明。核对当前账号、客户端名称和回调目标，勾选所需权限后点击“确认授权”，或点击“取消”。读取权限必选，其他权限默认不勾选。授权后运行 `tools/list` 检查可见工具。服务关闭时返回 404，启用后未授权请求返回 401。确认期间切换账号或登录过期时，从客户端重新发起授权。

| 授权范围 | 可执行的操作 |
| --- | --- |
| `mcp:read` | 搜索、读取、列出缺失字段和疑似重复、下载，浏览艺人、专辑、流派、歌词、相似歌曲、收藏、歌单和收听记录，并通过 `call_api` 调用 Subsonic 只读端点。普通账号即可授予；候选查询还需标签编辑权限。 |
| `mcp:upload` | 上传文件、提交本地解析的标签、请求上传后转码。 |
| `mcp:write` | 修改标签、移动、复制、整理文件、请求已入库歌曲转码；收藏、评分、创建和编辑歌单、播放队列、书签、分享和收听记录设置。 |
| `mcp:delete` | 将 R2 文件、文件夹移入回收站或授权上传时覆盖文件。默认不勾选，需要管理员和删除权限。 |
| `mcp:admin` | 管理用户、激活与激活码、权限矩阵，并通过 `call_api` 调用其余管理和 Subsonic 端点。默认不勾选，仅等级 2 及以上的管理员账号可获得，演示模式下不可用。 |

每个工具还受当前账号权限约束。已登录的用户可通过同源会话调用 `GET /edgesonic/mcp/grants` 查看授权，并向 `POST /edgesonic/mcp/grants/revoke` 提交 JSON `{"grantId":"…"}` 撤销指定授权。

## 个人曲库

普通账号授予 `mcp:read` 后可用 `get_artist`、`list_albums`、`list_genres`、`get_lyrics`、`get_similar_songs`、`get_starred`、`list_playlists`、`get_playlist` 和 `get_listening_history`。再授予 `mcp:write` 后可用 `star_items`、`set_rating`、`create_playlist`、`update_playlist` 和 `remove_playlist`。`list_api_endpoints` 按当前授权列出 `call_api` 可调用的其余端点，例如播放队列、书签、分享和智能歌单；Subsonic 的重复参数以数组传入。每次调用仍受账号自身权限约束。

## 服务器管理

授予 `mcp:admin` 后可用以下工具，每次调用都按当前管理员账号执行，与网页设置的限制相同：管理员级账号只能由超级管理员修改，不能提升自己或修改自己的激活状态。

- `list_users`、`get_user`、`update_user`：查看账号，修改等级（0 访客、1 用户、2 管理员、3 超级管理员）、启用状态和邮箱。
- `set_user_activation`：设为 `permanent`、`until`（Unix 秒）或 `disabled`。`revoke_user_access` 注销该账号全部会话（`sessions`）或删除其 Subsonic 密码和 API 密钥（`credentials`）。
- `list_activation_codes`、`create_activation_code`、`revoke_activation_code`：激活码类型为 `permanent`、`duration`（`durationDays`）或 `window`（`windowStart`/`windowEnd`），`maxUses` 默认 1。
- `list_permissions`、`update_permissions`：读取和修改等级 0–2 的权限矩阵。
- `list_api_endpoints`、`call_api`：在 `mcp:admin` 下可调用其余全部 `/edgesonic`、`/storage`、`/tag` 和 `/rest` 端点。登录、凭据、OAuth 授权和已存密钥相关端点不可调用。二进制响应只返回大小。

## Skills

服务器按 MCP Skills 扩展（`io.modelcontextprotocol/skills`）提供技能，客户端可通过 `skills/list` 发现并读取 `skill://edgesonic/<name>/SKILL.md`：

- `library-curation`：检索、补全歌词和封面、复核重复、上传和整理文件的流程。
- `server-administration`：账号、激活码、权限和通用端点的管理流程，仅在授予 `mcp:admin` 时列出。

## 给音乐库代理的指令示例

> 从已连接的网易云来源或导出的收藏清单读取曲目，按标题、歌手、专辑和版本与 EdgeSonic 比对。跳过已存在的曲目。把能取得的音频保存在本地音乐目录，上传原件并请求 MP3 128 kbps 播放副本。列出未取得的歌曲。检查全库，只补缺失的歌词和封面，版本不确定的单独列出。汇报入库、转码请求、写回失败和待确认的重复组，不要删除文件。

1. 网易云元数据源只提供候选信息。私人收藏和音频需要另一个已授权的来源或本地文件。用 `search_library` 比对，用 `upload_local_file` 上传，例如 `{"localPath":"imports/song.flac","path":"music/imports","applyUploadMetadata":true,"profiles":["mp3-128k"]}`。先配置下方本地桥接。若无需播放副本，省略 profiles。
2. 调用 `list_missing_metadata` 并传入 `{"fields":["lyrics","cover"],"limit":100,"offset":0}`。命中任意所选缺失项即返回。先按 nextOffset 取完所有页，再逐曲修改，避免修改后分页跳项。按入库歌词与曲目或专辑封面判断，未解析的文件不会计入。
3. 用 `search_metadata_candidates` 和 `resolve_metadata_candidate` 核对版本。只将已确认的缺失字段传给 `update_metadata`。歌词用 tags.lyrics，封面用候选的 coverUrl。只改封面时传空对象 tags。检查 files 中的写回结果，再次查询缺失项。
4. `list_duplicate_candidates` 分页返回候选组、置信度和音频数据比对结果。逐组核实原版、现场版和伴奏等差异。`organize_files` 默认预览。删除不会随查询或整理自动执行。

首次检查或曲库有变动时，`list_missing_metadata` 和 `list_duplicate_candidates` 会分批构建索引。工具返回 `status: 503` 且 `details.ready: false` 时，重复请求同一页以继续。若比对过程中曲库变更并返回 `409`，从 `offset: 0` 重新收集。取得全部结果再修改曲库。

`delete_file` 和 `delete_folder` 返回回收站记录的 `id`。可在网页的 R2 文件管理中恢复或彻底删除。移入回收站仍占用存储空间。上传时指定 `overwrite` 会覆盖原件，不经过回收站。

## Local bridge

From a source checkout, install the workspace dependencies with `pnpm install`. Configure your MCP client to launch the bridge with Node and the checkout's `tsx` CLI. For example, replace the paths with absolute paths on your computer:

```json
{
  "mcpServers": {
    "edgesonic": {
      "command": "node",
      "args": ["/path/to/edgesonic/tools/mcp/node_modules/tsx/dist/cli.mjs", "/path/to/edgesonic/tools/mcp/main.ts"],
      "env": {
        "EDGESONIC_URL": "https://your-edgesonic.example",
        "EDGESONIC_LOCAL_ROOT": "/path/to/music"
      }
    }
  }
}
```

Enable MCP in the EdgeSonic settings, then connect the bridge. On first connection, open the authorization URL printed to stderr and approve access in the browser. The bridge saves the resulting login credentials locally and refreshes them automatically. `EDGESONIC_URL` can be omitted for standalone local provider searches. Remote URLs require HTTPS, except for localhost. Local file operations require an explicitly configured `EDGESONIC_LOCAL_ROOT`; resolved paths and symbolic links must stay inside it. For Windows paths use JSON escaping, such as `C:\\Music`.

The additional local tools are:

- `search_metadata_local`: search providers directly from the local computer, optionally choosing sources.
- `resolve_metadata_local`: resolve a result returned by local search.
- `read_local_metadata`: read recognized tags from a local file.
- `download_local_file` saves a song or instance by `id` to a new `localPath` beneath the configured root. The parent must exist. Set `profile` for a converted copy of a song. A queued response creates no local file.
- `upload_local_file`: stream a local file to the server. Set `applyUploadMetadata` to submit recognized local tags as part of the upload. The response reports upload and metadata submission separately, so an upload is not mistaken for a failure if metadata submission fails.

The bridge accepts upload tickets only for the configured server's `/mcp/upload/` endpoint and does not follow redirects. File deletion, when available, requires the corresponding remote permission.

## Remote tools and cloud queries

Run the protocol and permission tests with `pnpm run test:mcp`. The real local Worker smoke check is documented in `test/mcp-runtime/README.md`.

Use `download_file` for an original and `transcode_file` for a converted copy. Send the returned method (GET or POST) to downloadUrl with the same bearer token. Transcoding needs a song ID, download and source management permissions, and an enabled engine. A browser pool may return a queued job instead of audio. For uploads, pass optional profiles such as ["mp3-128k"] to create_upload or upload_local_file. The original is preserved. requestedProfiles records requested conversions, not completion.

Use `list_missing_metadata` and `list_duplicate_candidates` with limit and offset. The former accepts fields from title, artist, album, lyrics and cover. A provider coverUrl in update_metadata must be an HTTPS JPEG or PNG from an allowed provider, at most 200,000 bytes. Use coverData and coverMime for inline artwork instead.

The first check and later catalog changes may require several indexing passes. When a tool returns `status: 503` with `details.ready: false`, repeat the same page to continue. On a catalog conflict (`409`), restart at `offset: 0`. Collect all pages before editing.

`delete_file` and `delete_folder` move the item to the R2 trash and return its `id`. Restore or permanently delete it in the web file manager. Trashed files still consume storage. Uploads with the explicit `overwrite` policy bypass the trash.

Other remote tools include `search_library`, `get_metadata`, `get_album`, `list_files`, `get_song_files`, `search_metadata_candidates`, `resolve_metadata_candidate`, `update_metadata`, `batch_update_metadata`, `organize_files`, `create_folder`, `move_file`, `copy_file`, `move_folder`, `create_upload`, `finish_upload`, and `submit_upload_metadata`. They are listed according to both granted scopes and current EdgeSonic permissions. `delete_file` and `delete_folder` additionally require explicitly granted `mcp:delete`, delete permission, and an administrator account. Upload policy `overwrite` also requires deletion access; the default policy is `error`.

`organize_files` defaults to a preview (`dryRun: true`); set `dryRun: false` to apply. Single-file and directory moves use logical R2 paths. Template organization also supports WebDAV servers with MOVE support and refuses destination conflicts. Deletion is currently R2-only.

Cloud metadata queries also accept authenticated JSON `POST /mcp/metadata/search` with `{ "query": "artist title", "sources": ["lrc", "netease"], "limit": 10 }`, or `POST /mcp/metadata/resolve` with `{ "result": <candidate> }`. They require `mcp:read` and `edit_tags`, run on the server, and return provider errors alongside results. Queries never apply candidates automatically. Use `update_metadata` with selected fields, or `batch_update_metadata` for one patch across multiple tracks. Embedded tag write results are separate from catalog updates; currently MP3/FLAC/WAV/M4A/MP4 up to 80 MiB on writable R2/WebDAV support rewriting.

Uploads use `create_upload` → authenticated PUT with the exact `Content-Length` → `finish_upload`. Tickets expire after one hour and permit one transfer. `submit_upload_metadata` accepts the upload ID and parsed fields, including duration and audio properties. The local bridge submits these when `applyUploadMetadata` is true. A queued upload metadata status is not complete until an executor processes it; metadata query tools themselves never need that executor.
