# MusicFlow 面向 AI 编程的完整技术契约规范（SPEC）

> 本文件是 MusicFlow 仓库内 **AI 协作者必须遵守的技术契约**。任何改动（新功能 / 修 bug / 重构）都必须：
>
> 1. 先对照「第 6 章 负面清单」划定边界；
> 2. 按「第 5 章 AC 格式」写明验收；
> 3. 交付前逐项勾选「第 9 章 AI 自检清单」。
>
> 核心理念：Spec 不是普通 PRD，而是 AI 可读、可验证的技术契约——把「做什么、不做什么、怎么验证」全部落成强制项，防止 AI 幻觉乱加功能、改错边界、留下不可验证的半成品。
>
> 版本：v1（2026-08-19，基线 v1.13.42）｜ 维护：ray（仓库 owner）｜ AI 改动本文档需经 ray 确认

***

## 一、技术栈与工程约束

### 1.1 技术栈（实测确认，禁止脑补）

| 层       | 选型                                                                                                                          | 版本/备注                                                                                                                                             |
| ------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语言      | TypeScript                                                                                                                  | `strict` 模式；target ES2022；module ESNext；moduleResolution bundler                                                                                  |
| 后端框架    | Node.js + Hono + @hono/node-server                                                                                          | 部署基线 Node 22（Docker node:22-alpine，musl）                                                                                                          |
| 数据库     | SQLite（better-sqlite3 单连接）+ drizzle-orm                                                                                     | 迁移工具 drizzle-kit；**每进程一个** **`new Database`（db/index.ts）**：批量任务跑在一次性子进程（`child_process.fork`），子进程自带独立 SQLite 连接，WAL + busy\_timeout=5000 支撑多进程并发写。设备推流由 mf-ma sidecar 承担（§1.9），MF 进程不再 fork 渲染器子进程 |
| 前端      | Vue 3 + Vite + Element Plus + Pinia + Vue Router + Howler（音频）                                                               | 构建产物 `frontend/dist`，**gitignore，不入库**；后端仅当静态资源吐给浏览器。**大列表虚拟滚动已在** **`components/SongTable.vue`** **内置**（桌面端 >200 首自动窗口化，行高 68px，无需新依赖）           |
| 插件运行时   | quickjs-emscripten（WASM 沙箱，主线程常驻 VM）+ worker\_threads（`manifest.longRunning` 方法按需起、空闲 5min 释放）+ **批量任务子进程（`child_process.fork`，一次性，跑完** **`process.exit(0)`）** | 每启用插件一份主线程沙箱（`pluginSandboxes`），外置插件采用懒加载 + 空闲驱逐（默认 10min）；批量任务（每日推荐/扫描/导入/同步/匹配/清理/刮削/下载）一律在隔离子进程执行，峰值内存随进程销毁归还。**MA-Only：设备发现与推流/解码由 mf-ma sidecar 执行（§1.9），MF 进程不承载推流运行时，也不再 fork 渲染器子进程** |
| 网络      | ws（WebSocket）、undici（HTTP/代理）、bonjour-service（mDNS/DLNA）、sharp（图像）、music-metadata（音频标签）                                     | <br />                                                                                                                                            |
| 认证      | jsonwebtoken + md5                                                                                                          | 密码 md5+盐 / pass\_enc 加密；API key 存 hash                                                                                                            |
| 测试      | vitest                                                                                                                      | `pool: "forks"`、每文件独立 DATA\_DIR、`sequence.shuffle`                                                                                                |
| 规范/观测基建 | `utils/logger.ts`（零依赖结构化日志）、`utils/errors.ts`（统一错误码）、`middleware/metrics.ts`（慢请求+端点计数）、`middleware/auth.ts`（鉴权缓存）           | 新代码一律使用，禁止裸 console 裸错误体                                                                                                                          |

### 1.2 硬性工程约束

- **依赖管理**：严禁引入未授权的新第三方库、严禁升级现有依赖版本。缺能力 → 先说明理由，等确认。

- **命名规范**：

  - 文件/目录：**小驼峰**（`playlistSync.ts`、`streamFallback.ts`、`dailyRecommend.ts`）；目录同（`plugin/renderers/`、`source/online/`）。**实测仓库内没有任何下划线文件名**，新增一律沿用驼峰

  - 类/接口/枚举：大驼峰（`QueueController`、`PlaybackState`）

  - 函数/变量：小驼峰（`registerDlnaDevice`、`isIdle`）

  - 常量：全大写 + 下划线（`ASYNC_TASK_KEEP_MAX`、`CACHE_TTL`）

- **代码位置**：后端 `backend/src/**`（约 304 个 TS 文件；HTTP 端点全量编译入堆）；前端 `frontend/src/**`；测试 `backend/tests/**/*.test.ts`（497 个测试文件）。

- **脚本**：`dev`（tsx watch src/index.ts）｜ `build`（tsc）｜ `start`（node dist/index.js）｜ `test`（vitest run）｜ `db:generate/migrate/push`（drizzle-kit）。

- **内存红线**：新增任何常驻 `Map`/`Set`/数组缓存，**必须**带上限（FIFO/LRU/字节预算）或清理机制（TTL/定期驱逐/孤儿回收），禁止只增不删（见 6.8）。

- **批量任务红线（v1.13.42+，见 1.3）**：所有批量任务必须在一次性子进程执行（`runBatchJob`），**禁止**在主进程内联跑批量重活；子进程峰值内存不计入主进程常驻 RSS。

- **国际化红线（见第十一章）**：任何面向用户的新增文案**必须**接入 i18n（前端 `t()` / 后端 `errors.*` / 插件 `i18n.en`），禁止裸中文硬编码；zh/en 键集合必须完全一致。

### 1.3 批量子进程契约（方案3，v1.13.42+）

> 目标：批量任务峰值内存随一次性子进程退出归还操作系统，主进程常驻 RSS 不被批量任务拉高。
> 实现：`backend/src/batch/`（types.ts 协议 / jobs.ts 处理器 / child.ts 子进程引导 / runner.ts 父进程运行器）。验证基线见第 8 章：`[BATCH]` 日志输出「子进程峰值 + 主进程前后 RSS」。

**A. 白名单：这些 kind 必须走** **`runBatchJob(kind, args)`，禁止在主进程内联执行其逻辑**

| kind                                                                    | 语义                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------- |
| `daily-jobs`                                                            | 每日推荐全管线（推荐插件 runDailyJob + 组合歌单 + 平台推荐同步 + 网页歌清理） |
| `maintenance`                                                           | 6h 维护（playlistSync.runSyncJob 全部 + 新歌手信息刮削）       |
| `plugin-job`                                                            | 单插件后台方法（手动刷新 / 聚合同步 Path B）                       |
| `scan`                                                                  | 媒体源扫描（webdav/local）+ 扫描后新增歌手刮削                    |
| `playlist-import` / `playlist-sync`                                     | URL 歌单导入 / 手动同步一张歌单                               |
| `playlist-search-import` / `album-search-import` / `song-search-import` | 搜索「加入库」                                           |
| `match-playlist` / `match-playlists`                                    | 在线匹配一张 / 批量匹配全部含占位条目歌单                            |
| `recommend-sync-all`                                                    | 路径 A：平台每日推荐全量重导                                   |
| `purge-web-songs`                                                       | 过期未引用网页歌曲清理                                       |
| `scrape-artists`                                                        | 批量歌手信息刮削                                          |
| `backfill`                                                              | 歌词/封面批量补全（C 按钮：候选查询 + 逐首补全，峰值随子进程退出归还）            |
| `recommend-refresh`                                                     | 推荐手动刷新默认路径（每日/本地/漫游，异步 202+轮询）                    |
| `fetch`                                                                 | 网络音源下载入库（取链择优 → 下载 → 校验/探针 → 写标签 → 转码 → 原子落盘 → 点名增量入库；按 chunk 分片，跨片进度落 `fetch_jobs`） |

> **迁移说明（MusicFetch · `fetch_jobs`，v4.4.x）**
>
> 本次唯一 DDL 变更：**新增一张** `fetch_jobs` 表（及其 1 条索引）。
>
> - **唯一入口**：`backend/src/db/index.ts` 建表段
>   `CREATE TABLE IF NOT EXISTS fetch_jobs (...)` +
>   `CREATE INDEX IF NOT EXISTS idx_fetch_jobs_status_created ON fetch_jobs(status, created_at DESC)`；
>   drizzle 侧镜像为 `backend/src/db/schema.ts` 的 `fetchJobs`。
> - **幂等**：两条语句都是 `IF NOT EXISTS`，每次进程启动都会执行一遍，重复执行零副作用。
> - **不动老表**：对 `media_sources` / `songs` / `playlists` / `settings` 等既有表
>   **零 ALTER、零 DROP、零数据搬迁**。老库升级后只是多出一张空表，行为与升级前完全一致。
> - **前向兼容**：`fetch_jobs` 只被 MusicFetch 链路（下载任务的状态/审计）读写；
>   表不存在时（老代码读新库）不影响任何既有功能；新代码读老库时该表为空，
>   表现为「没有历史下载任务」，不报错。
> - **回滚**：`DROP TABLE fetch_jobs;` 即完整回滚 —— 无其它组件依赖该表，
>   `songs` / `media_sources` 不受影响，不产生孤儿数据（落盘文件与入库结果独立于本表）。
> - **保洁**：保留最近 200 条终态任务，超限按 `created_at` 升序删除（不设常驻无界增长）。

新增批量任务类型：先在此表补一行，并在 `batch/types.ts`（jobKinds）/ `batch/jobs.ts`（batchJobHandlers）注册。

**B. 边界（禁止违反）**

- **一次性子进程**：`child_process.fork`，每个子进程**只跑一个 job**，跑完 `sendAndExit`（`process.send` 回调后再 `process.exit`，防终结消息丢失）。

- **全局串行（默认，可并行）**：`runBatchJob` 先持 `acquireBatchLock`（FIFO），**默认同一时刻最多 1 个批量子进程**（全部任务排队串行）；某插件在配置页打开「允许并行执行」（`batchParallel`）后，并发上限 = 已开启该开关的插件数（利用多核，各任务跑在自己的批量 worker 上），默认关 → 1。批量档位/交互让行对子进程生效——主进程交互窗口经 `pace` 消息同步给子进程。

- **args 必须 JSON 可序列化**：只传最小入参（id/url/mode/list…），**禁止**传函数/实例；子进程从自身注册表/DB 重建 provider/config/plugin（`getConfiguredProvider` / `getPluginConfig` / `getEnabledByCapability`）。

- **子进程引导序列（child.ts，固定）**：`registerBuiltinPlugins()` → `initDatabase()` → `backfillGenres()` → `discoverExternalPlugins(APP_VERSION)`，然后上报 `ready`。子进程**不启动** HTTP/WS/播放器/DLNA/热重载/内存回收/调度器。

- **IPC 协议**：父→子 `run{jobId,kind,args}` / `abort{jobId}` / `pace{active}`；子→父 `ready{pid}` / `heartbeat{pid}`（30s，unref）/ `progress{jobId,payload}` / `result{jobId,result,rss}` / `error{jobId,error,sandboxCode,hint}`。

- **看门狗**：子进程 15min 无任何消息（心跳/progress/result 皆算）→ SIGKILL + `BatchJobError`；父进程 `abort` 发 `abort` 消息，宽限期 30s 后未退 → SIGKILL。

- **收尾（成功与失败都必须）**：`clearLibraryIndex()` + `touch()`（子进程改了库 → 主进程缓存失效、标记活动），并记录子进程峰值 RSS 与主进程前后 RSS。

- **状态/进度**：任务状态 Map 全部留在主进程（scanJobs/scrapeJobs/matchJobs/asyncTasks/jobRunner），子进程只回报 `progress`；前端轮询端点不变。

- **异步入口契约（v1.13.42+）**：`POST /v1/recommend/refresh`（默认路径，不带 pluginId）与 `POST /v1/{lyrics,covers}/backfill` 均为异步。刷新返回 202 + taskId，前端轮询 `GET /v1/tasks/:id`，`task.result` = `{success, seedSalt, results}`（能力缺失仍同步 503）；批量补全沿用 `GET /v1/{lyrics,covers}/backfill/status` 轮询（`startBackfill` 契约不变：同步 `COUNT` 出 total，全量候选 + 逐首补全在子进程内跑）。

- **插件调用仍经沙箱（边界不因子进程而削弱）**：子进程内调 `reg.impl[method]` 走与主进程相同的沙箱代理——外置插件权限授权（permissions）照常生效；单次调用预算由沙箱 `timeoutForMethod()` 落地（`manifest.longRunning` 或默认 20s / `INVOKE_TIMEOUT_MS`），longRunning 方法路由到 worker 线程（软看门狗）。子进程不绕过沙箱、不写死 provider id、不直接 import 插件实现（`scripts/check-core.mts` 覆盖 `batch/` 目录）。

- **错误透传**：子进程失败携带 `sandboxCode`/`hint`（`BatchJobError`），jobRunner 的 PluginJobState 错误字段照常填充。

**C. 例外（允许留在主进程，量小或需前台同步返回）**

- 在线搜索等同步前台小操作（search 端点、`importOnlineSongs` 同步路由）。

- native 文件歌单导入（量小）。

- `cleanupPlayHistory`（定时小清理）。

- `matchPlaylistInBackground`（shared.ts）：父进程侧持 `acquireBatchLock` 排队，串行在批量子进程之后，不另 fork。

**D. 测试契约**

- runner 单测用 `_setForkImplForTest` 注入假子进程（不真实 fork）；路由/插件测试用 `_setBatchRunnerForTest` / `_setPluginJobExecForTest` / `_setBackfillRunnerForTest` 注入进程内直调。**这些钩子仅供测试，生产禁止。**

- 内存验证基线：`[BATCH] <kind> 完成: 子进程峰值 X MB, 主进程 A MB → B MB`，要求批量执行期间主进程 RSS 平稳（B ≤ A + 5MB 或下降）。

### 1.4 播放器双协议互斥契约（v1.13.42+，方案 A；MA-Only 后移交 MA）

> ⚠️ **适用性（2026-12-10，见 §1.9）**：原契约落地在 MF native 渲染栈
> （`castToDevice` / `startSession` 等，随 `services/dlna`、`services/airplay` 一起删除）。
> MA-Only 后 AirPlay / DLNA 的会话互斥由 **MA 侧**负责，MF 不再保留 native 互斥实现；
> MF 仅保留同设备双协议身份映射供跨设备流转使用（`routes/api/peers.ts::isSamePhysicalDevice`，
> 判据 = AirPlay host 与 DLNA location hostname 相同；`services/ma/airplayPeerStatus.ts::
> hasActiveMaAirPlayOnSameDevice` 为 MA 侧同设备输出判定辅助）。

- **背景（历史）**：Linkplay/HiVi 类设备同时暴露 DLNA + AirPlay（音频输入互斥）。双协议会话若不互斥，残留会话会抢占音频通道 → 设备「显示在播但无声」。
- **现行约束**：MA 统一编排协议会话互斥（同设备多协议归属由 MA player 对象承担）；**MF 侧任何新增协议路径不得自行维护 native 互斥逻辑**，也不得与 MA 的会话归属判定冲突。跨设备流转（`/v1/peers`）仍按同 host 判同一物理设备，在互斥前定格源端落点。
- **历史实现（已删除，勿引用）**：DLNA cast 前 `stopAirPlaySessionsForHost(host)`、AirPlay cast 前 `dlnaPeerOfAirPlay` → `stopDevicePlayback` 等钩子，以及音量/静音跨协议转发，均在已删除的 `services/dlna/control.ts`、`services/airplay/control.ts` 内。

### 1.5 内置插件永久启用契约（2026-12-29 校正）

> 历史注记：v1.13.42+ 曾规定「内置插件均可停用」，v4.15.15 曾统一为「渲染器/播放器页/
> 预取判官/监控不可停用，core 行为插件仍可停用」；2026-12-29 用户裁决：**内置插件全部
> 去掉插件开关，永久启用禁止关闭**。

- **全部 30 个内置插件永久启用、无插件级开关**（含渲染器、playerPage、core 行为插件、
  推荐/导入/同步/标签/艺人插件；`playlist-cleaner` 无例外）：
  - `PUT /v1/plugins/:id/toggle` 对内置行一律返回 400（`errors.common.builtinPluginAlwaysEnabled`），
    不改 DB、不联动任何服务启停。
  - `PUT /v1/plugins/:id` 对内置行传 `enabled=false/0` 返回 400；不传或传 `true` 时正常保存配置并保持 `enabled=1`。
  - `seedPluginRows` 每次启动把所有内置行 `enabled` 拉回 1；缺失内置行一律以 `enabled=1` 插入。
    外置插件仍按 manifest `defaultEnabled` 初始化、保留启停开关。
  - 管理页内置分区的状态列只显示只读「已启用」标签（已安装列表 + 市场页已安装行），
    外置插件保留开关。
- **配置子开关保留**：插件「配置」弹窗中的功能子开关（如换源兜底、预探测、搜索兜底、
  运行监控开关，以及阈值/算法参数与定时开关）不受影响，仍可单独关闭对应功能。
- **插件身份保留**：渲染器与 playerPage 继续住在插件契约侧（manifest / 配置 / `/v1/plugins/renderers` 等发现接口）。
- **禁止**：停用状态下任何代码路径注册设备或启停服务（MA 模式下设备发现 / 会话由 MA 负责，MF 侧端点只读视图）。

### 1.6 首页推荐展示与歌曲处理解耦契约（v1.13.42+，根治方案）

> **问题**：榜单插件（QQ/酷狗/网易云）的 `recommend()` 曾做完整抓歌+匹配+在线补全（酷狗 TOP500 一次处理 500 首），但 `/v1/recommend` 首页只用到了 `id/name/cover/count`，处理出的 `songs` 被后端丢弃。于是**首页展示延迟被绑定在"插件处理了多少首歌"上**——冷启动下多个频道累积的几百次匹配/补全轻松超过前端默认 15s 超时，`/v1/recommend` 整单被中止 → go-music-dl 的频道与榜单频道一起消失。这是逻辑错误：首页只需元数据，却被设计成了"迷你同步"。
>
> **目标**：首页展示任何歌单（封面+数量+点击进入）都**不得依赖插件处理歌曲数**；歌曲只在**每日一次** `runDailyJob` 或**点击卡片时按需**拉取；其余时间一律复用"每日更新后的"数据，不重新刷新平台歌单。

**A. 责任切分（禁止合职责）**

| 时机                       | 谁去做                                                                                                | 做什么                                                                  | 是否访问上游 |
| ------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------ |
| 首页展示（每次 `/v1/recommend`） | 插件 `recommend()`                                                                                   | 只返回**轻量元数据**：`{ id, name, cover, creator }`；不 grep、不匹配、不补全、不做任何歌曲级处理 | **否**  |
| 每日一次（调度器）                | 插件 `runDailyJob()`                                                                                 | 抓全量歌单→逐首匹配/补全→`host.playlists.upsert` 写入本地库                          | 是      |
| 点击卡片/进入歌单                | 既有 `/v1/online/:providerId/recommend/import`（`importRecommendPlaylist` → `provider.playlistSongs`） | 按需拉取该歌单歌曲并导入本地库                                                      | 是（按需）  |

**B. 数据契约（`/v1/recommend`** **返回）**

- 频道：`{ source, name, count, sortOrder, _pluginId, playlists }`。

- 歌单卡片字段：

  - `id`：`pl-<plugin>-<rankid>`，与 `runDailyJob` upsert 的本地歌单 id 一致；

  - `name` / `cover` / `creator`：插件轻量元数据；

  - `trackCount` / `imported`：**由后端用每日同步入库的本地歌单（`local.songCount`** **/ 是否存在）覆盖**，不来自插件；

  - 未入库（每日同步还没跑）时 `imported=false`、`trackCount=""`（首页显示"歌单"占位，点击即按需拉取）。

- 聚合仍需并行（`Promise.all`，各插件独立 `try/catch`）并走后端 `recommendCache`；因各插件 `recommend()` 已零网络，冷缓存首次也秒级。

**C. 插件侧硬约束（对 recommendPlaylist 能力插件）**

- `recommend()` 不得调用上游、不得调用 `host.songs.search` / `host.sources.complete`、不得逐首处理歌曲——**只允许**基于配置（rankIds/chartIds + homeCount + sortOrder）拼装歌单元数据返回。

- 单次 `recommend()` 必须是纯本地、同步秒回；若某频道失败，仅跳过该频道，不影响其它插件与 go-music-dl 主频道。

- 严禁在 `recommend()` 内完成 `runDailyJob` 的职责；两方法职责不可互相侵入。

- 明确每个发布版本保留 `manifest.longRunning.recommend` 预算即可，但实现上不应再触发长耗时逻辑。

**D. 核心侧硬约束**

- `/v1/recommend` 的 recommendPlaylist 聚合分支：`trackCount`/`imported` 一律以 `findLocalRemotePlaylist(id, source, name)` 的本地行为准；禁止回落到插件返回的歌曲数（插件不应再返回 song 级数据）。

- 禁止因单插件慢而让整个响应超时/失败：聚合必须并行 + 独立 catch，任何一频道失败都不能吞掉 go-music-dl 主频道。

**E. 边界（禁止违反）**

- 不在首页链路里触发每日同步或歌曲拉取；首页与"爬取歌曲"彻底解耦。

- 不新增缓存层，沿用既有 `recommendCache` 与并行聚合。

- 不改变 `/v1/recommend` 的路径/返回结构/`success`/`providerId` 语义（遵守 3.5 行为契约）。

### 1.6.1 首页歌单接口分流规则（v1.13.42+，根治「已入库仍被当作远程导入」）

> **问题**：三个榜单插件（QQ音乐榜单 / 酷狗榜单 / 网易云榜单）虽已把歌单同步入库（`runDailyJob` → `host.playlists.upsert`），但此前仍声明 `recommendPlaylist` 能力、走 `/v1/recommend` 首页链路。前端据此把卡片当作"待 go-music-dl 导入的远程歌单"，点击走 `importRecommendPlaylist` 导入路线 → 「已入库却仍被远程导入」→ 导入失败、无法播放。

> **根治**：按"歌单数据是否已在本地库"把首页接口彻底分成两路，任何歌单只属于其一，禁止混淆。

| 歌单状态                                    | 首页接口（能力）                 | 端点                        | 数据来源                                                                                                            | 点击行为                                  |
| --------------------------------------- | ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **已入库**（`runDailyJob` 已把歌单 upsert 到本地库） | `localPlatformRecommend` | `GET /v1/local-recommend` | 插件 `recommendLocal()` 直接 `host.playlists.get(id)` 读**本地库真实字段**（`name`/`cover_art`/`song_count`），`imported:true` | 三端（Web/客户端/HA）经本地歌单 id 直接播放，**绝不走导入** |
| **需实时导入**（歌单不在本地库，如 go-music-dl 私人歌单）   | `recommendPlaylist`      | `GET /v1/recommend`       | 插件 `recommend()` 返回轻量元数据，后端按需 `importRecommendPlaylist` 导入                                                      | 点击按需拉取并导入本地库                          |

**硬约束**

- 三个榜单插件**必须**声明 `localPlatformRecommend`（已入库 → 走本地接口），**禁止**退回 `recommendPlaylist`。

- `recommendLocal()` 只读本地库、零网络、同步秒回；未同步入库的榜单不展示（后端不兜底远程导入）。

- go-music-dl 及任何"每次需导入"的播放源继续走 `recommendPlaylist`；两边能力、方法、端点互不复用、不混淆。

- 后端 `CAP_METHODS` / `VALID_CAPS` / 每日调度器 / 插件校验脚本（`check.mjs`）必须同时识别 `localPlatformRecommend`（`recommendLocal` + `runDailyJob`），否则插件无法加载/被每日调度/通过校验。

### 1.6.2 导入命中门禁（v2.3.0+，根治元数据冒名假源混入）

> **问题**：QQ 私人歌单直通导入把元数据冒名的假源（如《我们的歌》/K情歌 5 合辑翻唱）带进曲库并经指纹去重扩散到 26 个歌单。旧链路五条导入道松紧不一：auto-match 只查标题+歌手、宿主补全 `host.sources.complete` 盲取搜索第一条、平台 id 直通与上游歌单整单导入零验证。

> **根治**：所有在线歌曲导入/匹配统一经过「导入命中门禁」（`core-import-gate` 内置插件，配置独立）：候选必须同时命中 **规范化标题 + 规范化歌手（强制，不可关）+ 专辑一致（开关，默认开）+ 时长差 ≤ 容差（可设，默认 1s）** 才允许落库；任何一条不中，条目保持未匹配占位。

| 导入道 | 旧行为 | 新行为 |
| --- | --- | --- |
| 歌单 auto-match / 单曲匹配（`match.ts searchBestMatch`） | 标题+歌手+score≥15 | 全门禁（`passesImportGate`），score 仅排序 + 专辑加分 |
| 平台 id 直通（`onlineSongFromExternalId`） | 免搜索直接导入（**已废除**） | 一律在线搜索 + 门禁交叉比对，以搜索验证过的候选落库 |
| 宿主补全（`host.sources.complete` → `completeFromSources`） | 盲取 `songs[0]` | 门禁过滤全部候选，取时长最接近命中者；插件透传 album/duration |
| 上游歌单整单导入（每日推荐 / 歌单专辑「加入库」/ `/v1/online/import`） | 直接 `importOnlineSongs` | `crossVerifySongs` 逐首搜索交叉比对（批内缓存 + 节流；交互式直通不节流），拒导计数上报 |
| 歌单/专辑「加入库」入库前库内匹配（`remoteImport` → `libraryMatch.matchSongsToLibrary`，v2.3.8+） | 门禁核实后直接 `importOnlineSongs` 入库——同一首歌(已在曲库)因指纹含平台外部 id(榜单/歌单两接口 id 不同)重复插一行 source=本平台 的 web 行 | 门禁核实后先 `matchSongsToLibrary` 在曲库找已有行(归一化标题精确 + 歌手互相包含[硬] + 时长±5s/专辑一致[软]，同榜单同步 matchLocal 阈值；同分并列本地/WebDAV 优先、时长差最小次之)，命中的歌单条目直接绑旧行、不再插新行；未命中的才入库。与榜单同步「先匹配库、缺了才进」行为对齐，曲库不涨重复行。仅 `group_key` 非空的行可被匹配(同曲多源组默认开启，关闭分组的存量行回退原行为) |
| 播放换源兜底（`streamFallback.ts findFallbackStream`，v2.3.4+） | 仅「歌名严格相等 + 歌手首位名分」两维（无专辑/时长，且命中的替换 URL 被 `updateSongUrl` 持久化写回 `songs.url`） | 全门禁（`passesImportGate`，与导入同套断言）：候选须命中专辑一致 + 时长容差，期望侧缺字段维度跳过。**配置面（v2.3.5+，`core-stream-fallback` config-only 内置插件）**：`enabled` 总开关（关=原链失效即播放失败，不搜替代源）、`durationTolerance` 时长容差覆写（0=沿用导入门禁容差，>0 仅放宽时长维度，标题/歌手/专辑不可放宽）。**背景**：《恋人-李荣浩》QQ 原链 404 后被兜底换成网易云「李荣浩-、Montagem」funk remix（歌名相等、`'李荣浩-'.includes('李荣浩')` 恒真、旧两维拦不住）并持久化污染 `songs.url`——兜底是与导入并列的独立代码路径，同样必须绑门禁；兜底逻辑留在核心（播放可靠性契约），插件化需新增 `host.songs.url` 写回 API 反而扩大攻击面 |
| 空直链 web 行（v2.3.6，纯曲库核实源导入，如 huawei-chart） | 不存在该形态：`importOnlineSongs` 无条件调 `provider.streamUrl`，缺该方法的 provider 逐首抛 `streamUrl is not a function` 整单失败 | `streamUrl` 降为**可选能力**：缺方法时回落候选自带 url（通常为空）→ 合法落库为空直链 web 行；播放首触发兜底解析（`resolveEmptyUrlStream`：跳过原链探测直接多源换源，命中回写 `songs.url`）。全链路打通：`/rest/stream`、转码 `resolveTranscodeInput`、`/v1/stream/probe`（不再把无 url 的 web 行误报为可播本地歌）、DLNA cast（`ensurePlayableStream`）、`/rest/stream-remote`（未入库远程歌曲按元数据兜底，不落库）。兜底 provider 缺 stream/search 能力时自动回退首个齐备源插件（`resolveStreamProvider`），不写死插件 id。**来源显示语义（v2.3.10）**：换源命中回写 `songs.url` 时同步落 `source_data.extra.streamSource`=实际出流平台，`songSourceInfo` 序列化时该值优先于登记来源——歌曲行角标/来源列（前端、OpenSubsonic Child）展示「当前真正出流的源」；`provider/source/remoteId` 指纹字段不动，去重不受影响 |

**硬约束**

- 规范化统一用 `normalizeTitleStrict`（中英文归一、剔除符号空白；版本词 live/remix 保留），标题维度「全串相等」语义与旧 auto-match 一致。
- **归一化盲区原文回退（v2.3.1+）**：`normalizeTitleStrict` 只保留英数字与汉字——假名/谚文/纯符号标题归一为空串，混合文字（如「サントラ盤」）会丢信息（只剩「盤」）。所有标题/专辑/歌手比对统一走 `strictNormEquals`（`shared.ts`）：原文全等即等；任一侧含会被剥离的字母数字（`\p{L}\p{N}` 判定）→ 归一化有损，按不等处理（宁可拒，不可错）；否则归一化比较容忍空白/符号/全半角差异。`searchBestMatch` 结果缓存键用原文 trim+lowercase（归一键会让所有假名歌共享同一缓存条目）。
- 期望侧缺字段（无专辑/无歌手/无时长）→ 对应维度跳过；候选侧缺字段 → 视为无法核实，不命中（宁可拒导，不可错导）。
- 直通废除后带平台 id 的歌单条目匹配耗时增加属预期（批内缓存 + batchConcurrency + sleepBetweenBatch 兜底）；宿主补全/测试桩必须回显与期望元数据全命中的候选才能通过门禁。
- 用户亲选搜索结果的入库路径（`song-search import`）视为已验证，不重复比对。**可选二次门禁（v2.3.5+）**：`core-import-gate.reverifyUserPicked`（默认关）开启后，亲选歌入库前后台静默重验一次，未命中的仍入库（尊重亲选语义，不删）但在任务结果中标注未命中清单供人工甄别。
- **入库函数自身设防（v2.3.5+）**：`importOnlineSong(s)` 默认 `gate:"verify"`——函数体内先跑 `crossVerifySongs`，只有过门禁的候选才落库；未来新增调用方即使忘了挂门禁，运行时也兜得住。调用方已核实过的路径显式传 `gate:"verified"`（避免双倍网络搜索）；仅用户亲选契约豁免道显式传 `gate:"skip"`（审计 grep `"gate: \"skip"` 即枚举全部豁免点）。provider 无 search 能力时 verify 降级放行并记警告（无比对对象无从核实）。
- **新增任何在线导入/匹配路径必须绑定门禁**：一律经 `passesImportGate` 或 `crossVerifySongs`，禁止「只搜不验」「盲取第一条」「平台 id 直通」形态；review 时把「该路径的候选是否全量过门禁」当作必查项（本条为 §1.6.2 根治契约的准入条件，违者按架构回退处理；v2.3.5 起该约束已下沉为运行时默认，见上条）。
- **CI 强制（三层闭环）**：① 运行时——宿主 `crossVerifySongs`/`passesImportGate` 是唯一咽喉，插件无法绕过；② 主仓库 `build.yml` 的 `build` job `needs: test`（vitest 全量含门禁契约用例，不过则不出镜像/不出 Release——tag 发版链此前不经过 ci.yml 的 test，此为补齐）；③ 插件仓库 `scripts/gate-check.mjs` 挂进 ci.yml 与 release.yml 发版循环——所有 `host.sources.complete` 调用必须透传 `album` + `duration`（秒），缺失即失败（宿主门禁会整批拒导且无报错）。

### 1.6.3 插件通用能力契约（v2.3.9+，禁止插件复制核心能力）

> **原则**：凡属「横切能力」（多个插件都需要、且与核心数据/播放正确性相关的逻辑），实现一律放核心并经 host API / capability 暴露；**插件侧禁止复制核心实现**——复制品会随核心语义演进腐化（门禁收紧、匹配规则调整时插件侧仍是旧逻辑），历史上已两次踩坑（huawei-chart 缺 `search` 整单拒导；6 个插件各自复制 `matchLocal` 四维评分）。插件侧本地实现仅允许作为**旧宿主回退**存在，且必须先尝试 host API。

**已收敛为通用契约的能力**（新增同类型插件直接声明能力/调用 host API，零前端/核心改动接入）：

| 通用能力 | 核心单点 | 插件接入方式 |
| --- | --- | --- |
| 歌曲搜索 + 导入门禁核实 | `crossVerifySongs`/`passesImportGate` | manifest 声明 `search` 能力 + 实现 `search(config, params)` |
| 歌单/专辑/歌曲搜索聚合 | `playlistSearch`/`albumSearch`/`songSearch` capability | manifest 声明 + 实现对应方法,自动进「聚合」+单独搜索 |
| 歌单导入 | `remoteImport`（门禁 → **库内匹配** → 入库） | manifest 声明 `playlistSongs`；无直链的源插件**无需** `streamUrl`（空直链 web 行合法落库,首播自动换源,v2.3.6+） |
| 本地库匹配（先匹配库、缺了才进） | `libraryMatch.matchSongsToLibrary`（四维评分单点维护,带失效探针的索引缓存） | **`host.songs.match(songs[])`**（v2.3.9+,入参/返回等长对齐,未命中为 null;直连宿主与 QuickJS 沙箱 worker 双通道,需 `songs:read`） |
| 播放换源兜底 | `streamFallback.findFallbackStream`（绑全门禁） | 核心自动,插件零接入 |
| 歌单官方封面 | `upsertPluginPlaylist` 封面单点 | `host.playlists.upsert` 传 **`coverUrl`**（v2.3.12+,官方榜单/歌单封面直链,核心下载缓存为 `pl-<id>`;失败回退歌内确定性选封）,不传保持歌内选封行为 |
| 前端平台角标/标签 | PlatformBadge/SongTable 静态映射 + manifest `platformLabels` 动态层 | manifest 声明 `platforms` + `platformLabels` 即显示,无需改前端 |

**CI 强制**：① 主仓库 vitest `hostApiParity.test.ts`——新增 host API 必须**三处同步**（直连宿主 discovery.ts、沙箱类型+接线 sandbox.ts、后台 worker 通道 sandboxWorker.ts），缺一处即红；② 插件仓库 `check.mjs`——index.js 自带 `matchLocal` 却未接 `host.songs.match` 即红（复制检测）。

### 1.7 统一音源裁决与取流抽象（`resolveAudio`，所有播放链路强制入口）

> 单点模块 `backend/src/services/source/resolveAudio.ts` 是全系统「这一首歌最终播哪个行、字节从哪来」的**唯一真相源（唯一权威）**。它把此前各链路分散、口径不一致的裁决收敛为一条固定序列：
> **快缓存 → 本行探测 → 优选换行（含验证）→ 本行复核**，每一步都带 `reason` 便于定位判死位置；只返回可播行，字节统一走 `fetchRowBytes`。

- **抽离后的公共接口（已抽成所有链路共用，禁止各自内联复刻）**：
  - `resolvePlayableRow(songId, opts?) -> PlayableRowResult`：裁决某首歌的可播行（本地行失败会换组内 web 兄弟行）；`row` 为可播行；`reason` 标记判定路径（`reuse-active/fresh-cache/ensure-ok/local-probe-ok/preferred-swap/reverify-ok/...-failed`）；`definitive:true` = 确定无源（本地文件确死）可判 skip，`false` = 未知（网络抖动/缓存过期）调用方须**宽容放行**、不可判死。
    - `opts.preferRowId`（可选，**只有主动维护该记账的调用方式才许传** —— 现为 sendspin pump）：复用「上一轮实际出流的源行」。命中即零成本直返该行（`reason=reuse-active`），**整段播放优选被跳过**。动机：seek 重建只带 `songId`，同一首歌内反复拖进度条会每次重跑 `resolvePreferredSong` → 逐候选 `probeLocalSourceOk` → `verifyRow`（240 实测 1.85~2.53s/次，且 web 行结果恒定地 swap 到组内核心曲库行）。**失效兜底由调用方负责**（清记账 + 回退完整裁决一次），本函数不自行重试；judge、DLNA 拉流等一次性裁决路径不传，行为不变。
  - `fetchRowBytes(row) -> Buffer|null`：与 `/rest/stream` **同口径**取行字节（web 行走 `url`+`cachePath`、webdav 按 `path` 解析并带源鉴权、local 读文件）。
- **强制接入点（现有链路）**：
  - 切歌前裁决：`QueueController.judgePlayable` → `resolvePlayableRow`；
  - sendspin 源交付：`sendspin/streamEngine.ts` → `resolvePlayableRow` + `fetchRowBytes`（产出 `/rest/membuf` 原始源交给 MA，编码与推流由 MA 负责，见 §1.9）；
  - DLNA 取源 `/rest/stream`、`/rest/stream-remote`、`/rest/dlna/stream/:token`：换源/取签与 `/rest/stream` **同口径**（共用决策层 `preferredSource.resolvePreferredSong`）。**MA-Only：设备不再直拉这些端点，改由 MA 取原始源后自行编码推流（§1.9）；端点保留给 local 与 MF 内部 ffmpeg 喂料。**
- **⚠️ 硬性约束（防回归）**：**以后开发不同的播放器或新增出流/取流链路，一律复用 `resolvePlayableRow`/`fetchRowBytes`（或其上层统一决策），不得把换源/取字节逻辑内联重写。** 否则同一首歌在 judge / pump / stream 之间的判死口径会再度漂移——历史「周深小美满案」：歌单引用无 `url` 本地行、WebDAV 明明可达，sendspin 却判死跳歌，根因正是各链路各自实现、口径不一致。任何新链路都要回归「同一首歌在各链路 verdict 一致」这一验收点。

***

### 1.8 ffmpeg 子进程取流契约（2026-09-19 事故沉淀，硬性不变量）

> ⚠️ **适用范围收窄（2026-12-10，见 §1.9）**：本节描述的「输出侧统一走服务端实时管道」现在**只适用于 `local` 通路**（浏览器 / Flutter 客户端 / Subsonic `/rest/stream`）。AirPlay / DLNA / Sendspin 的解码、DSP、编码与传输已整体移交 MA，MF 对这三者只提供原始源。

所有 ffmpeg 子进程（`local` 通路的服务端转码 `serveTranscodedSong`、MF 内部探测/预取等；Sendspin 的 `PcmWindow` 与 AirPlay 解码已随 §1.9 移交 MA，其 ffmpeg 在 MA 容器内运行、不受本节约束）的输入**只允许两类**：

1. 本地文件路径（local 行 / 已下载缓存）；
2. 本进程回环 token URL：`http://127.0.0.1:${PORT}/rest/dlna/stream/<token>?raw=1`
   （songs 表内歌曲走 `createCastSession`（`services/castSession.ts`）；
   插件直链等虚拟行走 `mintRawStreamToken`（`services/source/loopbackStream.ts`）注册表，见 `routes/api/dlna.ts`）。

> 🔴 该回环端点是 **ffmpeg 的专用喂料口**，**不是给播放器/设备的直连出流路径**。
> 自音频流水线改造（D9）起，**任何对端（客户端 / Web / DLNA / 音箱）都不再直连这个端点拿原始字节**，
> 一律走服务端实时管道出流；DLNA 的 `?raw=1` 直透出流分支删除。
>
> **例外（2026-12-10，见 §1.9）**：`/rest/membuf/<stableToken>` 是「MF 交给 MA 的原始源端点」。
> MA 取源属于**服务端内部取源**，不算对端直连；这不是把出流搬回 MF，而是把「解码 → DSP → 编码 → 推流」整体交给 MA。

**为什么（三个结构性坑；AirPlay 早已用 token URL 绕开前两个，其余链路 2026-09-19 起对齐）**：

- 静态 ffmpeg（ffmpeg-static）是 glibc 静态构建，在 Alpine(musl) 容器里 NSS/DNS
  不可用 → 任何带域名的输入（**含跟随 302 跳出的 CDN 域名**）一律
  `Failed to resolve hostname ...: System error`，exit 251；
- ffmpeg 跟随 302 时会把 `Authorization` 头原样带给跳转目标（curl/fetch 跨主机
  跳转会自动剥头，ffmpeg 不会）→ openlist 的 Basic 头打到天翼 OBS 返回
  400 `InvalidAuthType`（Unsupported Authorization Type）；
- **回环 token 的注册表必须跨进程可见**：Sendspin 生产默认 fork 模式，
  `streamEngine` 在**子进程**里 mint、`/rest/dlna/stream/:token` 路由在
  **主进程**里 resolve —— 进程内存 Map 互相看不见 → ffmpeg 恒收 403
  `Invalid or expired cast token`。注册表因此落 SQLite `raw_stream_tokens`
  表（WAL 多进程安全）；⚠️ vitest 恒 in-proc，这类跨进程 bug **测试发现不了**，
  只在线上炸。同理：任何「A 进程写、B 进程读」的运行时状态都必须落库或走 IPC，
  不能放进程内存。

因此 Dockerfile 用 ffmpeg-static（不装系统 ffmpeg、不设 `FFMPEG_PATH`）；鉴权、
302、播放优选全部由 Node 在 `?raw=1` 分支内完成（**该分支只服务 ffmpeg 喂料**：
直透原始字节、不嗅探不转码 —— 这是「取源」侧行为，与下条「输出侧一律走管道」不冲突）。
违反本契约的症状对照：`System error` = 域名输入；`400 InvalidAuthType` = 直链跨 302；
`403 Invalid or expired cast token` = token 注册表跨进程不可见（必须落库）。
新代码给 ffmpeg 喂输入前先对照本节；`serveTranscodedSong` 入口有回环护栏日志。

> ⚠️ **本条约束的是「取源」环节**（Node 从远端取字节时不自行解码/转码），**不等于
> 「服务端永不转码」**。输出侧自音频流水线改造起统一走服务端实时管道：
> **① 解码 → PCM buffer → ② 出流 ffmpeg（响度标准化 → DSP → 交叉淡入 → 限制器）→ ⑥ 按通道编码**。
> 关闭开关只等于「滤镜链为空」，**不回到绕过管道**。
>
> 🔄 **适用范围变更（2026-12-10，见 §1.9）**：该「输出侧实时管道」现在**只服务 `local` 通路**
> （浏览器 / Flutter 客户端 / Subsonic `/rest/stream`）。AirPlay / DLNA / Sendspin 的解码、DSP、
> 响度归一化、交叉淡入与编码**已整体移交 MA**：MF 对这三者只提供原始源（`/rest/membuf`），
> **不得**再在这三条链路上挂 ffmpeg 滤镜链。原先「客户端 / Web / DLNA 三条链路都经过该管道」
> 的表述自本条起作废。
> 权威定义见 `audio-pipeline-plan.md`（旧文档已清理）（§0、§3.1、§4、D9/D10）；两者冲突时以后者为准。
> 分阶段任务与实时进度见 `audio-pipeline-progress.md`（旧文档已清理）（唯一任务真相源，每完成一小项即回填状态）。

### 1.9 MF / MA 职责边界（架构铁律，2026-12-10 定稿）

**一句话：MF 管源，MA 管播。**

MA（Music Assistant，经 `mf-ma` shim 部署）是**唯一**的播放器推流后端。MF 不做「把音频推给设备」这件事。

| 层 | 归属 | 具体内容 |
| --- | --- | --- |
| 媒体库 | **MF** | 扫描 / 入库 / 元数据 / 封面 / 歌词 / 多源（本地、SMB、WebDAV、在线源） |
| 队列权威 | **MF** | 队列内容、播放模式、当前曲目、进度上报、组定义与成员编排、延迟标定 |
| 源交付 | **MF** | 只提供**原始媒体字节**：`/rest/membuf/<stableToken>`（支持 Range、跨重启稳定的签名地址） |
| 解码 | **MA** | 按设备与协议能力解码原始字节 |
| DSP / 音效 | **MA** | `config/players/dsp/*`：ParametricEQ、ToneControl、Gain、Balance、Convolution、HighLowPass、StereoWidth、Crossfeed、Transpose、SafetyLimiter、Compressor |
| 编码 | **MA** | AirPlay→ALAC/PCM，DLNA→设备声明格式，Sendspin→FLAC |
| 传输 | **MA** | RAOP / AirPlay 2、UPnP AVTransport、Sendspin WebSocket |
| 设备发现 / 唤醒 / 重连 | **MA** | mDNS / SSDP / 协议级重试 |
| 组内同步 | **MA** | `sync_group`，leader 由 MA 判定 |

**硬性推论（违反即架构倒挂；需求与本条冲突时先问）**

1. MF **不得**对 AirPlay / DLNA / Sendspin 做解码、DSP、响度归一化、编码或交叉淡入 —— 这些一律在 MA 侧。
2. MF 交给上述三协议的 URL **只能**是原始源直出端点（`/rest/membuf`），不得是已处理过的流 —— **含 `sync_group` 的 leader**：组的 mint 与单设备同口径，不得因 leader 是 AirPlay 就走旧栈。`/rest/airplay/stream` 与 `/rest/dlna/stream` 属旧栈出流端，2026-12-10 起已无任何 MA 拉取路径，随 native 整树删除一并移除。
3. 播放器音效配置（音色 / 采样率 / 响度）的前端与真相源可留在 MF，但**执行必须在 MA**：保存时经 `config/players/dsp/save` 下发。MF 侧不得再用 ffmpeg 滤波器实现同一功能，避免双层 EQ 与曲线漂移。
4. **唯一例外是 `local` 通路** —— 浏览器 / Flutter 客户端 / Subsonic `/rest/stream` 不经过 MA，仍由 MF 实时管道出流。**§1.8 自本条起只适用于 local 通路**。
5. MF **不得**自建「连续流拼接」喂给三协议设备（队列无缝 / 交叉淡入应由 MA 的队列与 `CrossfadeMode` 承担）；MF 只逐首提供原始源。
6. 组内成员按协议产生的到达延迟差异（AP1 / AP2 / Sendspin）由 MA 同步层处理；MF 的延迟补偿只对 local 与 MF 内部计时有效。
7. **native 回退永久移除（2026-12-10 决策）**：不得以"回退路径""降级方案""离线兜底"等任何名义恢复 MF 自带的 AirPlay / DLNA / Sendspin 渲染实现。MA 不可用时的正确表现是"没有渲染后端"，不是"退回 native"。相应地，`services/airplay`、`services/dlna`、`services/sendspin` 已按阶段二整树删除（MA 编排与设备视图在 `services/ma/`，渲染器插件在 `services/plugin/renderers/`），删除后不得重建。

**判定口径（动代码前先回答这一句）**

> 这个播放端是不是 MA 管的协议（AirPlay / DLNA / Sendspin）？
> - **是** → 音频处理归 MA，MF 只出原始源。
> - **否**（local）→ 归 MF，走 §1.8 实时管道。

**迁移状态（2026-12-10，B 方案已落地）**

- 已完成：AirPlay / DLNA / Sendspin 的 mint **全部**指向 `/rest/membuf/<stableToken>`，含 MA `sync_group` 的 AirPlay leader（此前该分支仍铸 `/rest/airplay/stream`，组的音色会绕过 MA）；`mf-ma` 的 passthrough 补丁已撤除；音色经 `services/ma/dsp.ts` 下发 MA `config/players/dsp/save`。
- 已完成：`/rest/airplay/stream` 已删除，`/rest/dlna/stream/:token?raw=1` 仅保留给 Flutter 客户端 DLNA 投屏
  （`routes/api/dlna.ts` 的 `/v1/dlna/stream-url` 签发）与 MF 内部 ffmpeg 回环取源，不在 MA 拉取路径上。
- **2026-12-10 决策：彻底放弃 native 回退。** 插件页把 MA `control` 改 `off` 不再意味着"回退到 MF 自带渲染栈"，而是"没有渲染后端"；原生实现不做保留，按阶段二整树删除。
- 跨仓定义见 mf-ma 仓库 `SPEC.md`；迁移细节见 `docs/MA渲染器复用-最终迁移方案.md`（该文档 §6 的"原生实现仍保留/阶段二删除"表述以本条为准）。

## 二、数据模型契约（SQLite）

> 定义在 `backend/src/db/schema.ts`。**改表必须**走 drizzle-kit 迁移，并评估既有库兼容（启动时是真实存量库）。**禁止**在 AI 交付物中私自 `ALTER TABLE` 或内联建表（测试除外）。

### 2.1 表清单与关键约束

| 表                                                 | 主键                            | 关键字段 / 硬约束                                                                                                                                        |
| ------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                                           | id(text uuid)                 | username **unique notNull**；password/salt/subsonicSalt notNull；isAdmin/isActive 0/1；passwordV2（scrypt 哈希，可空时回退旧 MD5）、tokenVersion（整数，JWT 失效版本号，默认 0）；原 apiKey 系列列已随 2027-01-01 登录安全加固移除 |
| `songs`                                           | id(text uuid)                 | title/path notNull；type 默认 `"local"`（在线音源歌曲带 url/pluginEntry/sourceData/streamHeaders）；duration/bitRate/track/discNumber/size 为整数秒/字节；coverArt 可空 |
| `albums` / `artists`                              | id(text uuid)                 | name notNull；playCount/songCount/duration 整数；coverArt/bio 可空                                                                                      |
| `album_artists`                                   | (albumId, artistId) 复合        | role 默认 participant                                                                                                                               |
| `playlists`                                       | id(text uuid)                 | name/ownerId notNull；isPublic/favorite/syncEnabled 0/1；sourcePlatform/sourcePlugin/externalId 为平台歌单同步字段                                           |
| `playlist_songs`                                  | id(自增 integer)                | playlistId notNull；position 整数；external\* 字段存平台侧元数据；playable 0/1                                                                                  |
| `user_favorite_songs`                             | (userId, songId) 复合           | 收藏                                                                                                                                                |
| `play_history`                                    | id(自增 integer)                | userId+songId+playedAt；写入去重窗口 10 分钟（HISTORY\_DEDUPE\_WINDOW\_MS）                                                                                  |
| `user_ratings`                                    | (userId, itemType, itemId) 复合 | itemType ∈ song\|album\|artist；rating 0–5（0=删除评分）                                                                                                 |
| `user_play_queues`                                | userId                        | OpenSubsonic get/savePlayQueue 持久化；entryIdsJson 存 songId\[]                                                                                       |
| `media_sources`                                   | id                            | type 默认 local；config 存 JSON 文本                                                                                                                    |
| `plugins` / `plugin_registries`                   | id                            | manifest/config 存 JSON 文本；enabled 0/1                                                                                                             |
| `settings`                                        | key                           | value 文本；**禁止新增表**，设置项直接加 key                                                                                                                     |
| `recommend_pool`                                  | id(自增)                        | sourceType ∈ playlist\|favorites；每日推荐池                                                                                                            |
| `dlna_devices`                                    | id(=UDN uuid)                 | 持久化设备（**离线/禁用设备保留**，供用户管理）；alias 用户自定义名                                                                                                           |
| `device_queues` / `group_queues` / `local_queues` | device\_id/group\_id/peer\_id | itemsJson 存 QueueItem\[]；playMode ∈ order\|one\|all\|shuffle；local\_queues.lastActiveAt 驱动 10 分钟失效清理                                              |
| `player_groups`                                   | id                            | memberIds 存命名空间 id\[]（airplay:<deviceId> / sendspin:<clientId>；裸 id 仅历史数据；**DLNA 禁入组、组不能套组**）；name 限 50 字符                                                                                |
| `genres`                                          | id                            | name unique                                                                                                                                       |
| `flows`                                           | id                            | token **unique**（免登录 webhook 凭据）；lastRunStatus ∈ waiting\|playing\|success\|error\|timeout                                                        |
| `player_webhook_tokens`                           | id                            | token unique；enabled 0/1；ownerUserId                                                                                                              |
| `wishes`                                          | id                            | status 默认 pending（枚举扩展需 spec 明确）                                                                                                      |
| `audio_analysis`                                  | row\_id(=`songs.id`)          | 每**源行**一条响度/节奏/频谱测量值（对齐 MA `AudioAnalysisData`）；序列列 `beats`/`downbeats`/`rms_energy`/`spectral_centroid` 存 JSON 文本；**仅 local/webdav 行回写，网络源不入库**（D8）；删 `songs` 行由业务侧同事务清理（外键无 CASCADE） |

> **上表只列核心表 —— 全库共 59 张**（`db/schema.ts` 45 张 drizzle 定义 + 其余由 `db/index.ts` 与各模块 `CREATE TABLE IF NOT EXISTS` 自建，含插件相关 6 张：`plugins` / `plugin_registries` / `plugin_storage` / `plugin_health` / `plugin_notices` / `plugin_catalog_meta`）。其余按用途归组，细节以 `db/schema.ts` 与建表 SQL 为准：
> 收藏扩展 `user_favorite_albums` / `user_favorite_artists` / `playlist_favorites`；权限与授权 `user_permissions` / `user_renderer_grants`；
> 播放器 `player_name_overrides` / `player_prefs`；渲染器 `sendspin_device_state` / `airplay_devices`；
> 固定推荐歌单封面锁 `playlist_cover_claims`（唯一索引 date_key+cover_ref）；外置插件 KV `plugin_storage`（**不在** `db/index.ts` 建表清单里，由 `plugins/storage.ts` 自建）；
> ffmpeg 回环取流凭证 `raw_stream_tokens`（短 TTL，token→url+headers，**主/子进程共享**，见 §1.8 第三坑）。
>
> ⚠️ `sendspin_device_state.esphome_psk` 是**明文密钥**：排查时只查 `LENGTH(esphome_psk)`，勿 `SELECT *`；查 `plugins.config` 同理用 `LIKE` 探字段，别把整行打出来。                                                                                                           |

### 2.2 全库硬性约束（边界条件）

- **时间格式**：一律 ISO 8601 文本 `new Date().toISOString()`（`yyyy-MM-ddTHH:mm:ss.sssZ`）。

- **布尔**：integer `0|1`，禁止存 `true/false` 字符串。

- **JSON 字段**：text 列存 JSON 序列化（config/manifest/itemsJson/memberIds/definitionJson），解析时 `try/catch` 容错。

- **数值**：duration/size/位次等非负整数；rating 0–5；volume 0–100。

- **NULL 纪律**：声明 notNull 的列不得写 NULL；可空列读取后必须容错（`?? ""` / `|| 0`）。

### 2.3 状态流转（必须穷举，禁止非法路径）

**任务/扫描状态**（内存态，重启清零）：

```
startAsyncTask:  running ──成功──▶ ok
                        └──失败──▶ error
scanJobs:        running ──完成──▶ completed
                        ├──中止──▶ stopped
                        └──失败──▶ failed
```

**播放器状态机**（`services/player/types.ts` 的 PlaybackState）：

```
IDLE ⇄ PLAYING ⇄ PAUSED ⇄ BUFFERING
（BUFFERING 由 DLNA TRANSITIONING 映射；PlaybackTracker 负责瞬态屏蔽与去抖迁移判断）
```

**队列播放模式**：`order | one | all | shuffle`（切换只允许在这 4 值间进行）。

**shuffle 起播归属（2026-09-14）**：洗牌唯一权威在服务端；起播位置按「整列表播放 vs 指定居中某首」区分——
- 整列表播放（未给起点，或 `startIndex≤0`）且 shuffle 且多于 1 首 → 服务端**随机挑首**（与纯 web 前端一致）；
- 指定居中某首（`startIndex` 为正整数，如音流/HA 投歌单第 N 首）或恢复断点（`currentIndex` 续播）→ 严格尊重，不随机。
后续自动切歌一律沿服务端 `shuffleOrder`（一轮不重复），经 `snapshot().shuffleOrder` 下发镜像。

***

## 三、API 接口契约

### 3.1 路由挂载（实测确认，写新路由必须对齐）

| 前缀                             | 归属                                            | 鉴权                                                        |               |
| ------------------------------ | --------------------------------------------- | --------------------------------------------------------- | ------------- |
| `POST /rest/api/v1/auth/login` | authRoutes                                    | 无（登录本身）                                                   |               |
| `/rest/api/*`                  | apiRoutes（管理/业务 API）                          | `authMiddleware` 全挂；`/v1/admin/*` 再叠 `adminMiddleware`    |               |
| `/rest/*`                      | restRoutes（OpenSubsonic/Subsonic 兼容，51 个端点） | authMiddleware（Bearer / OpenSubsonic u+t+s / u+p / token） |               |
| `/api/*`                       | navidromeRoutes                               | authMiddleware                                            |               |
| `/rest/dlna/*`                 | DLNA 控制/事件                                    | 设备回调/事件无需登录（NOTIFY）                                       |               |
| `/ws`                          | WebSocket（HTTP upgrade）                       | \`?token=\<apiKey                                         | jwt>\`，401 拒绝 |

**新端点默认挂** **`/rest/api/v1/...`**，除非 spec 明确是 OpenSubsonic 兼容端点（挂 `/rest/...` 并遵循 subsonic 返回格式）。

### 3.2 响应与错误格式（禁止发明第三种格式）

- 业务 API：`{ "success": true, ...data }` 或 `{ "success": false, "code": <BusinessErrorCode>, "error": "中文可读信息" }`

- **错误码（必带）**：所有业务错误响应必须带 `code` 字段，枚举定义在 `utils/errors.ts`：

| code             | 语义           | 典型场景              |
| ---------------- | ------------ | ----------------- |
| `INVALID_PARAM`  | 入参缺失/类型错误/越界 | 空值、非法枚举、数值范围      |
| `NOT_FOUND`      | 资源不存在        | id 查不到行           |
| `CONFLICT`       | 状态冲突         | 重复扫描、重复导入         |
| `BUSY`           | 资源占用/超并发     | 批量锁被占、任务已在跑       |
| `FORBIDDEN`      | 权限不足         | 跨用户访问、非 admin     |
| `UPSTREAM_ERROR` | 外部依赖失败       | 插件/上游/网络          |
| `INTERNAL`       | 未预期异常        | 兜底(必须伴随 error 日志) |

新代码/新端点一律用 `apiError(code, message)` 构造错误体；禁止裸造 `{ success:false, error }`。

- OpenSubsonic：`{ "subsonic-response": { "status": "ok"|"failed", "version": "1.16.1", "type": "MusicFlow", ...payload } }`

- 鉴权失败 401：`code 40 Unauthorized`；无权限 403：`code 50 Admin required`（格式同 subsonic-response failed，**不归 BusinessErrorCode 管**）

- **错误码纪律**：业务错误码不动态生成；错误信息中文、含可操作提示；沙箱类错误附 `sandboxCode`（如 `SANDBOX_TIMEOUT`）与 `hint`。

### 3.3 鉴权链（顺序固定，禁止跳过）

```
IP 登录限流 → Cookie mf_token（写请求需 X-MF-Requested-With: web，OpenSubsonic 变更端点不接受 Cookie）
→ Authorization: Bearer(JWT) → X-ND-Authorization: Bearer →
OpenSubsonic 参数(u+t+s 仅 valid2=md5(md5(明文)+salt) / u+p) → token 参数(session 任意路径；media 票据仅 /rest/stream|download|getCoverArt|getAvatar|getLyrics)
```

中间件：`backend/src/middleware/auth.ts`（另有 `authRateLimit.ts` 登录失败限流、`securityHeaders.ts` 安全响应头、`restExempt.ts` 豁免路径前缀匹配）。
JWT 固定 HS256 + `issuer:"ND"`（24h），载荷含 `uid/sub/adm/tv/typ`；验签后必须校验 `isActive` 与 `tokenVersion`，改密递增 `tokenVersion` 使旧 JWT 全部失效。WS 用 `authenticateWsToken`（仅 `typ:"session"`，token 可来自 `?token=` 或 `mf_token` Cookie）。

**鉴权缓存（v1.13.42+）**：JWT 用户查库带 60s TTL 缓存，替代每请求全表扫。用户资料/改密/改状态写操作后必须调用 `invalidateAuthCaches()`，否则缓存最多 60s 内过期收敛。

### 3.4 幂等与并发（必须遵守，防止重复副作用）

| 场景                   | 机制                                                                                   | 位置                                                  |
| -------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| 异步任务（歌单导入/搜索导入/同步）   | 同 kind+key 在跑 → `alreadyRunning`（runningKeys 去重）                                     | `services/plugin/asyncTasks.ts`                     |
| 媒体源扫描                | 同媒体源 running → 拒绝重复扫描                                                                | `routes/api/index.ts` scanJobs                      |
| 全进程批量任务（同步/匹配/导入/推荐） | `acquireBatchLock` 全局 FIFO 锁，**必须 finally release**；由 `runBatchJob` 持有并串行化批量子进程（1.3） | `services/plugin/batchPacer.ts` + `batch/runner.ts` |
| scrobble 派发          | 10min（scrobble）/ 60s（play）窗口去重                                                       | `plugins/scrobblers.ts`                             |
| 播放历史写入               | 10 分钟窗口去重                                                                            | rest 路由 HISTORY\_DEDUPE\_WINDOW\_MS                 |

### 3.5 入参/出参纪律

- 入参**必须**做空值/类型校验（`c.req.param/json/query` 均可能缺失）；非法入参返回 `success:false` 而非抛 500。

- 数组/列表入参注意 SQLite `IN` 上限与空数组边界（空 → 直接返回空结果，不构造 `IN ()`）。

- 分页/列表端点：不强制分页，但**禁止**一次加载全表后在前端过滤（大曲库红线）。

***

## 四、异常处理与安全

- **统一兜底**：Hono `app.use("*")` 链已含错误兜底；**新增路由不得裸抛**，业务错误转 `success:false` 返回，未捕获异常由兜底转 500。

- **SQL 注入**：**必须**用 drizzle 绑定变量 / better-sqlite3 `prepare` 参数，**严禁**字符串拼接 SQL（历史教训：所有 `?` 参数位）。

- **敏感字段**：日志**禁止**打印密码明文、`JWT_SECRET`、`apiKey`、`pass_enc`；错误信息不得回显完整密钥。

- **XSS**：前端用 Vue 模板插值（自动转义）；**禁止** `v-html` 直插未净化内容。

- **插件沙箱**：插件只能经能力门面（capability/permission）交互，业务逻辑**不得侵入核心**；长任务必须经 `jobRunner`（longRunning 预算），禁止在主线程沙箱跑重活。

- **沙箱宿主文件约束**：`plugins/sandbox.ts` 被 worker 线程以 **node 原生 ESM** 加载（不认 `.js→.ts` 映射），**禁止**在其中新增任何 import 依赖（如 utils/logger），保持零新依赖；需要日志用 `console.error`（存量豁免）。

- **连接/资源**：新增 socket/fetch/定时器必须考虑关闭路径（异常时 finally）；`AbortSignal.timeout` 是既有约定。

***

## 五、验收标准（AC）格式

所有验收场景用 **Given-When-Then** 三句式，且必须覆盖：主流程 / 异常流程 / 边界值。

示例（歌单导入）：

```
Given 用户已登录、目标歌单 URL 合法、同 key 无进行中任务
When  发起导入请求 POST /rest/api/v1/playlists/import
Then  立即返回 taskId；任务完成后歌单出现在歌单列表；再次触发同 URL 返回 alreadyRunning

Given 目标 URL 已失效
When  发起导入
Then  任务最终状态为 error，error 含可读信息；前端轮询可见
```

示例（内存边界）：

```
Given 连续启动超过 50 个已完成异步任务
When  查询最早的任务 id
Then  getAsyncTask 返回 null（FIFO 修剪生效）；最近 50 条仍可查
```

***

## 六、负面清单（边界划定，优先级最高，防幻觉核心）

> AI 在动手前逐条默读；交付时逐条确认「未违反」。**本清单的优先级高于任何口头需求**——需求与本清单冲突时，先问。

1. **禁止**引入未授权新依赖或升级依赖版本。
2. **禁止**修改现有数据库表结构 / 新增表，除非 spec 明确写迁移方案。
3. **禁止**重构未指明的模块（换框架、重命名 Utils、大规模抽公共层）；重构必须由 ray 显式下达。
4. **禁止**新增缓存层 / 消息队列 / 新中间件 / 新的全局状态。
5. **禁止**改变既有行为契约：路由路径、返回结构、错误码、`success` 字段语义、OpenSubsonic 兼容格式。
6. **禁止**改动与任务无关的文件；"顺手修复"一律先报备。
7. **禁止**在 AI 交付物中新增无上限 / 无清理的常驻 Map、Set、数组、定时器（内存红线，见 1.2）。
8. **禁止**吞异常：所有 catch 必须打 Error 日志且含关键入参（见第八章）。
9. **禁止**碰 `.workbuddy/`、`node_modules/`、`dist/`、`backend/data/`、`.test-data/` 等目录；不删用户数据。
10. **禁止**私自提交 / push / 打 tag / 发版（提交与发布流程由 ray 控制；发布走既有规范：仅推 ray5378 自有仓库、release notes 注明升级步骤、README 不维护版本映射）。
11. **禁止**把插件仓库（MusicFlow-plugins）的改动混入本仓库；核心与插件边界不可互相侵入。
12. **禁止**在代码注释中编造不存在的 API / 配置项 / 环境变量 / 端点——写前先 grep 确认。
13. **禁止**在 MF 侧对 AirPlay / DLNA / Sendspin 实现解码、DSP、响度归一化、编码或交叉淡入（架构倒挂，见 §1.9）；这些处理只允许出现在 `local` 通路。
14. **禁止**恢复或保留 native 渲染回退（§1.9 推论 7）：不得新增 native 渲染分支、不得以 feature flag 形式"先留着"、不得为 native 实现加新测试或新守卫。删除 native 实现是单向操作。

***

## 七、文件索引与调用链

### 7.1 目录地图（后端 `backend/src/`）

| 目录                  | 职责                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes/api/`       | 业务 API（index.ts 聚合 + 35 个模块：online.ts / playlistSearch.ts / entitySearch.ts / stream.ts / playerPage.ts / plugins.ts / 曲库/播放/设置/下载/学习等）                                                                                      |
| `routes/rest/`      | OpenSubsonic 兼容（51 个端点）                                                                                                                                     |
| `routes/auth/`      | 登录                                                                                                                                                            |
| `routes/navidrome/` | Navidrome 兼容路由                                                                                                                                                |
| `services/ma/`      | MA sidecar 客户端与设备/组/音量台账（`client` `devices` `groups` `player` `dsp` `airplayDeviceView` `dlnaDeviceView` `subsonicProvider` 等；设备发现/推流由 mf-ma 承担，§1.9） |
| `services/deviceRegistry/` | 设备记录与状态台账（airplay/dlna/sendspin 记录、音量状态）                                                                                              |
| `services/plugin/`  | 插件编排与内置插件实现：`core/*`（10 个 core 插件）、`renderers/{ma,dlna,airplay,sendspin}.ts`、`importers/*`、`jobRunner`、`asyncTasks`、`batchPacer`、`scheduleFields`、`tagProvider` 等 |
| `services/player/`  | PlayerController（去抖决策）、QueueController（队列/切歌）、UniversalPlayer、PlaybackTracker、preProbeScheduler、types                                                                            |
| `services/group/`   | 播放器组（SyncGroup）、watchdog                                                                                                                       |
| `services/memory/`  | reclaim（空闲回收）、pruneOrphans（孤儿清理）                                                                                                                              |
| `services/source/`  | scanner（本地/WebDAV 扫描）、online/（在线搜索/匹配/导入/streamFallback）                                                                                                      |
| `services/fetch/`   | 下载/洗版/标签修复管线（candidates / upgrade / tagRepair 等）                                                                                                              |
| `batch/`            | 批量子进程（1.3）：types.ts（kind + IPC 协议）、jobs.ts（处理器映射）、child.ts（子进程引导）、runner.ts（父进程运行器：锁/看门狗/abort/pace/收尾）                                                       |
| `services/`         | 其余服务（lyrics / covers / coverCache / coverImage / proxy / peer / ws / flows / discovery / playlist / playerPage / scraper / audio / study / system / memory 等） |
| `plugins/`          | 插件框架：类型清单（`types.ts`）、内建插件注册（`builtins.ts` **23 个**）、注册表/快照（`registry.ts`）、发现/沙箱（`discovery.ts` `sandbox.ts` `sandboxWorker.ts`）、权限（`host.ts`）、`health.ts`、`notices.ts`、`storage.ts`、`comm.ts`、`providers.ts`、`renderers.ts`、`scrobblers.ts`、`registryCatalog.ts`、`hotReload.ts`、`pluginCrypto.ts` |
| `utils/`            | auth（JWT/scrypt/md5）、env（JWT_SECRET/PASS_ENC_KEY/CORS_ORIGINS/TRUST_PROXY）、errors（BusinessErrorCode/apiError/apiOk）、logger（createLogger 结构化日志）                                                              |
| `middleware/`       | auth（鉴权链 + 缓存）、authRateLimit（登录失败限流）、securityHeaders（安全响应头）、restExempt（OpenSubsonic 鉴权豁免路径）、metrics（慢请求 + 端点计数，挂 app.use("\*")）                                                                                                            |
| `db/`               | schema.ts + 连接（唯一 `new Database`）                                                                                                                             |
| `scripts/`          | e2e.sh（本地一键 e2e：临时 DATA\_DIR 起服 + 关键契约验证 + 自动清理）                                                                                                              |

前端 `frontend/src/`：`api/`（axios 封装）、`stores/`（pinia）、`views/`、`components/`、`composables/`、`router/`、`utils/`、`layouts/`。

### 7.2 典型调用链（改动前先画清上下游）

```
Web/HA → /rest/stream → authMiddleware → rest 路由 → 源插件(stream 能力) → streamFallback(换源) → 客户端
WS 推送: eventing GENA → PlayerController(reportState/去抖) → QueueController(切歌决策) → WS peer/queue 事件
任务: 前端 POST 导入 → startAsyncTask(立即返回 taskId) → runBatchJob(kind, args) 持全局闸 fork 一次性子进程 → 子进程 bootstrap 后跑 handler → 进度经 IPC 回报主进程 → 前端轮询 GET /v1/tasks/:id
内存: 启动 index.ts → startIdleReclaimer(60s) + startOrphanPruner(10min) + peer.startCleanup(60s)
```

**交付时**：在提交说明列出「本次涉及文件 + 上下游影响面」。

***

## 八、可观测性规范

- **日志基础设施（v1.13.42+，新代码必须用）**：统一走 `utils/logger.ts` 的 `createLogger(prefix)`，禁止裸 `console.log/console.error`。

  - 级别：`debug < info < warn < error`，`LOG_LEVEL` 环境变量控制（默认 info）。

  - 结构化：`log.error("任务失败", { pluginId, taskId, err })` → 输出 `[ERROR] [PLUGIN-JOB] 任务失败 pluginId=x taskId=y err=z`。等级永远在行首，前缀只标识来源；消息里与前缀同名的旧 `[TAG]` 由输出层去重。

  - **输出格式铁律（v4.15.13+，全后端统一）**：`[LEVEL] [PREFIX] message key=value ...`。等级必须是**第一段**，grep/告警规则可直接按行首 `^\[(DEBUG|INFO|WARN|ERROR)\]` 过滤；前缀第二段只标识来源，不再夹带等级。四级 `debug/info/warn/error` 全部遵守，子进程输出层（沙箱 `emit`、`[PLUGIN-WORKER]` stdout 桥、`[sniff]` 零依赖调试）同样以行首等级开头。旧格式 `[PREFIX] LEVEL message` 已废弃，禁止回流。

  - **强制**：所有 catch 块按影响分级——可恢复降级用 `warn`，失败/不可恢复用 `error`，且**必须包含关键入参**（userId/songId/deviceId/playerId/pluginId/taskId/url 之一或多个），禁止吞异常、禁止仅 `console.error(e)` 无上下文。

  - **裸 console 白名单（仅四处输出层，其余一律 `createLogger`）**：`utils/logger.ts`（统一输出层）、`plugins/sandbox.ts`（按 pluginId 动态建 logger 的 emit）、`plugins/sandboxWorker.ts`（插件 `log()` → 子进程 stdout 桥，协议上不能走主进程 logger）、`services/fetch/sniff.ts`（刻意零依赖、仅 `MF_SNIFF_DEBUG` 下输出）。新增输出层出口须在 `scripts/check-log-format.mjs` 的 `ALLOWED_BARE_CONSOLE` 登记理由，并同步本条。

- **豁免条款（仅限以下场景，必须配注释）**：① 纯解析容错（`JSON.parse` 失败回落默认值）；② 幂等清理（`ALTER TABLE` 迁移失败跳过、socket/资源 close 失败）；③ 高频轮询兜底（设备状态/组状态查询失败走默认值，如 DLNA poll 失败继续轮询）。以上场景允许静默或 `log.debug`，**禁止**在关键业务路径（播放/导入/同步/鉴权）吞异常。

- **回归守卫与测试（v4.15.13+）**：`backend/scripts/check-log-format.mjs`（L1–L9，挂 `ci.yml` 的 `log-format-guard` job）钉住行首等级格式、四级映射、裸 console 白名单、子进程输出层顺序、SPEC 条款、等级常量顺序与「关键路径无空 catch」；`backend/tests/utils/utils.test.ts` 用 `^\[LEVEL\] \[PREFIX\]` 锚定行首格式并测去重与四级映射。改日志格式/等级/输出出口，守卫与单测必须同步更新。

- **日志前缀**（沿用既有标签习惯，新增标签先查重）：`[MEMORY-RECLAIM]`、`[ORPHAN-PRUNE]`、`[PLUGIN-JOB]`、`[PLUGIN-WORKER]`、`[PLUGIN-HOTRELOAD]`、`[SCANNER]`、`[DAILY-RECOMMEND]`、`[LOCAL-RECOMMEND]`、`[DAILY-SCHEDULER]`、`[ARTIST-SCRAPE]`、`[AUTO-SYNC]`、`[REGISTRY]`、`[batch-runner]`（批量子进程完成：`[BATCH] <kind> 完成: 子进程峰值 X MB, 主进程 A MB → B MB`）、`[batch-child]`（子进程引导/异常）、`[batch-job]`（子进程 handler 侧）、`[DLNA]`、`[peer]`、`[group]`、`[QueueController]`、`[SECRET]`、`[FATAL]`、`[SECURITY]`、`[PLAY-HISTORY]`、`[HTTP]`（慢请求）。

- **请求 metrics（v1.13.42+）**：`middleware/metrics.ts` 已挂载全链路——`≥1000ms` 请求打 `[WARN] [HTTP] 慢请求 {method, route, ms}`；`GET /rest/api/v1/admin/metrics` 返回总请求数/慢请求数/按端点计数（key=路由模板，**禁止用真实 URL 计数**防无界 Map）。

- **内存观测（v1.13.42+）**：`GET /rest/api/v1/admin/memory-settings` 返回 `rssMB/heapUsedMB/externalMB/arrayBuffersMB/isIdle/isBatchBusy/lastReclaimAt/lastReclaim`；`POST /rest/api/v1/admin/memory/reclaim` 返回回收前后内存快照。发版后先看 `rssMB` 曲线定论（稳定高位=正常；持续上涨=查泄漏）。

- **批量子进程内存观测（v1.13.42+）**：批量任务完成时 `[batch-runner]` 必打 `[BATCH] <kind> 完成: 子进程峰值 X MB, 主进程 A MB → B MB`（新增 `backfill` / `recommend-refresh` 等 kind 前缀同构）。验收基线：子进程峰值归一次性子进程所有（退出即归还 OS）；主进程 B ≤ A + 5MB（或下降）。批量执行期间抽样主进程 RSS 应平稳，不得随子进程工作增长。

- 入口/出口关键动作打 Info（含耗时可选）；分支判断 Debug。

***

## 九、测试映射策略与 AI 自检清单

### 9.1 测试纪律

- 测试框架 vitest（`pool: forks`、每文件独立 DATA\_DIR、shuffle）。

- **单元测试**：核心业务逻辑（player/memory/plugins/group/source）必须覆盖；新增/修改逻辑**必须**附测试或更新既有测试。

- **批量子进程测试（v1.13.42+）**：`tests/batch/` 覆盖 runner IPC 编排（假子进程注入 `_setForkImplForTest`）与 jobs 处理器注册契约；路由/插件测试用 `_setBatchRunnerForTest` / `_setPluginJobExecForTest` / `_setBackfillRunnerForTest` 进程内直调（测试专用钩子，生产禁止）。

- **插件沙箱测试（v5.1.x）**：`tests/plugins/`（63 文件 / 792 用例）覆盖注册表缓存/快照（`registryCache.test.ts`）、沙箱与 worker（`sandbox*.test.ts`）、发现与宿主（`discovery*.test.ts`）、权限/存储/通信/健康（`host/storage/comm/health.test.ts`）、资源治理（`resourceGovernance.test.ts`）、三通道 host API 一致性（`hostApiParity.test.ts`）、热重载（`pluginHotReloadFiles.test.ts`）、真实外置插件源码桩（`sandboxPlugins.test.ts`）。沙箱单测用短超时/小内存注入环境变量（`SANDBOX_MEMORY_LIMIT` / `SANDBOX_CPU_IDLE_MS` / `SANDBOX_WORKER_*`）。

- **集成/冒烟**：行为类改动（新路由/新流程）用本地隔离实例实测（临时 DATA\_DIR + 桩插件，跑通后端直连/代理/真浏览器三层），或至少补集成测试。

- **一键 e2e（v1.13.42+）**：`bash scripts/e2e.sh` —— 临时 DATA\_DIR 起服 + 登录 + 验证 `users/me`、`peers`、`groups`、`memory-settings`、`metrics`、OpenSubsonic 错误凭据契约，自动清理。交付前跑一遍。

- **交付门槛**：`tsc --noEmit` 0 错误 + 相关测试全绿 + 无回归；未附冒烟用例视为未完成。

### 9.2 AI 自检清单（交付前逐项勾选）

```
□ 1. 负面清单（第六章）12 条逐条确认未违反
□ 2. 仅修改了任务指定文件；未波及无关代码（git status 核对）
□ 3. tsc --noEmit 通过
□ 4. 新增/修改逻辑的测试已编写并通过；相关回归全绿
□ 5. 未引入新依赖、未升级依赖版本
□ 6. 新增常驻 Map/Set/缓存均带上限或清理机制
□ 7. 所有 catch 均打 error 日志（createLogger）且含关键入参，无吞异常
□ 8. 未改变既有行为契约（路径/返回结构/错误码/格式）
□ 9. 入参 NULL/空字符串边界已处理；SQL 全部绑定变量
□ 10. 未提交/未 push/未打 tag（除非 ray 明确要求走发布流程）
□ 11. 新代码/新端点使用 apiError(code, message) 与 createLogger()，未裸造错误体/裸 console
□ 12. 鉴权写操作（apiKey/密码/用户名变更）已调用 invalidateAuthCaches()
□ 13. 面向用户的文案已接入 i18n（前端 t() / 后端 errors.* / 插件 i18n.en），无裸中文硬编码，zh/en 键对齐
□ 14. 新增任何在线歌曲导入/匹配路径必须绑定导入命中门禁（passesImportGate / crossVerifySongs，见 §1.6.2）；标题/专辑/歌手比对用 strictNormEquals（勿裸用 normalizeTitleStrict 相等比较——假名/谚文/纯符号归一化有损，会误判）。**播放换源兜底（findFallbackStream）同属此契约**（v2.3.4 起已挂全门禁，含专辑/时长维度与歌手包含判断收紧；v2.3.5 起兜底开关/时长容差覆写在 core-stream-fallback 配置）。**v2.3.5 起 importOnlineSong(s) 默认 gate:"verify" 运行时兜底**——新调用方要么直接不传（吃默认门禁），要么已核实传 `gate:"verified"`，仅用户亲选道可显式 `gate:"skip"`（每加一个 skip 点都要在 §1.6.2 留痕）
□ 15. 插件侧**禁止复制核心横切能力**（库内匹配/门禁/换源/角标等,见 §1.6.3）——必须经 host API / capability / manifest 字段接入；新增 host API 必须三处同步（discovery.ts 直连 + sandbox.ts 类型/接线 + sandboxWorker.ts worker 通道,hostApiParity 测试强制）,并同步补进 §1.6.3 通用能力表
```

***

## 十、需求对齐流程（动手前强制，防理解偏差）

> 收到新需求（新功能 / 修 bug / 重构）后，**禁止直接动手写代码**。必须先走完下面四步对齐流程，等开发者确认后再执行：
>
> 1. **复述理解**：用中文、大白话，把需求复述一遍——**是做什么的、给谁用、期望什么结果**。有不清楚的地方，**必须先列出来问，不许猜**；宁可多问一句，也不许带偏理解往下走。
> 2. **查看代码**：阅读对应实现，说清现状与需求的关系，标注**涉及文件 + 上下游影响面**（对齐第七章 7.2）。
> 3. **提出方案**：给出实现步骤、关键取舍、需要开发者拍板的点，仍用大白话，不堆术语。
> 4. **等待确认**：停在方案阶段，等人明确说「理解无误 / 可以动手」才算数。**开发者确认前不得改动任何代码**；若开发者修改或补充需求，重新走一遍再执行。
>
> 执行阶段仍须遵守其余章节（负面清单 / AC / 测试纪律 / 提交发布管控）。

***

## 十一、国际化（i18n）契约（强制）

> 语言方向：**中文默认 + English**。任何面向用户的新增文案必须接入 i18n，禁止裸中文硬编码；CI 守卫强制（未接入即红）。

### 11.1 实现方式（各端总结）

| 端      | 机制                                                                                                                                                                                                                              | 用法                                                                                           | CI 守卫                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 前端 Web | vue-i18n 基座，默认中文 `zh-CN`，`en-US` 为英文包；`t()` 模板插值                                                                                                                                                                                | 模板 `{{ t('...') }}` / 脚本 `t('...')`，含 `{var}` 参数                                             | `backend/scripts/check-i18n.mjs`（zh/en 键集合完全一致 + 残留扫描）           |
| 后端     | 响应层错误统一 catalog（`errors.*`，约 140 键，含模板参数插值）                                                                                                                                                                                     | 用户可见错误一律走 catalog 键，禁止裸 `throw new Error("中文")`                                              | `check-i18n.mjs` + `check-core.mts`（平台名耦合黑名单）                    |
| 插件机制   | `PluginManifest.i18n`（`{ zh?, en? }`，默认中文、**zh 可省略只须补 en**），覆盖 `name / description / platformLabels / groups / configSchema` 的 `label / help / options` + `documentation` + 注入开关（`scheduleEnabled / runOnBoot / batchParallel`） | 前端经 `pluginI18n.ts`（`resolvePluginI18n / resolveField / localName / localDesc / localDoc`）渲染 | `backend/scripts/check-frontend-plugins.mjs`（弹窗渲染 manifest 声明内容） |

### 11.2 硬性规定（新增功能必须遵守）

- 前端新增面向用户文案：必须同时进 `zh-CN.json` + `en-US.json` 双语言包并用 `t()` 引用；禁止在模板/脚本硬编码中文。

- 后端新增用户可见错误：必须进 `errors.*` catalog（zh + en 各一），禁止裸 `throw new Error("中文")`。

- 插件 manifest：新增字段必须补 `i18n.en`（`label / help / options`）；**外置插件必须同时写入** **`plugin.json`** **与** **`index.js`** **的 manifest——沙箱以** **`index.js`** **的** **`__mfPlugin.manifest`** **为权威，只写 plugin.json 英文界面读不到**。

- zh/en 键集合必须完全一致（缺失即 CI 红）；默认中文保证向后兼容。

### 11.3 已知边界（记录在案，不视为待办）

- 内部错误 `throw new Error("中文")`（`group/flows/playerWebhook` 等深度 throw）：非用户可见，不翻译。

- HASS 集成侧 `BrowseMedia.title` 动态标题等 HASS 无标准本地化机制的内容：见 `hass-musicflow` 仓库说明。

***

## 附：新功能开发时的 Spec 最小模板（喂给 AI 前先填）

```markdown
## 需求一句话
## 1 技术栈与约束（对齐本文档第一章）
## 2 数据模型（若涉及：表/字段/状态流转，否则"不涉及"）
## 3 API 契约（路径/Method/入参 JSON/出参/错误/幂等）
## 4 异常与安全（敏感字段/注入/资源关闭）
## 5 验收 AC（Given-When-Then × 主流程/异常/边界）
## 6 负面清单（明确本次禁止做的事，覆盖第六章 + 本次特例）
## 7 文件索引与调用链（改动文件 + 上下游）
## 8 可观测性（新增日志前缀/级别）
## 9 测试计划（单测/集成/冒烟步骤）
## 10 自检清单（勾选第九章 9.2）
## 11 i18n（面向用户文案的本地化方案：zh + en 键、调用点，必须）
```

