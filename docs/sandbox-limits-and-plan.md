# 沙箱限制全景与插件能力增强方案（sandbox-limits-and-plan）

> 适用：**当前主线 v5.1.x**（本次校对基线 **v5.1.27**）。
> 本文上半部分（§0–§2）是**现行沙箱限制与资源治理清单**（与 `backend/src/plugins/sandbox.ts` / `discovery.ts` / `sandboxWorker.ts` 逐项核对）；下半部分（§3–§5）保留 2026-09 的设计方案、版本计划与待办状态，**仅作历史记录**。
> 配套：写插件见 [`PLUGIN_DEV.md`](./PLUGIN_DEV.md)；架构总览见 [`PLUGIN_ARCHITECTURE.md`](./PLUGIN_ARCHITECTURE.md)。

---

## 0. 沙箱方法暴露白名单（capabilities → impl 方法）

外置插件沙箱在 `makeImpl()`（`backend/src/plugins/sandbox.ts`）阶段**只从 `manifest.capabilities` 派生 impl 对象**：对每个声明的 capability 列 `CAP_METHODS[cap]` 中的方法，再与 `create(host)` 实际返回的方法取交集。**未声明某 capability，对应方法就不会出现在 impl 上**（即使 `create(host)` 里写了该方法）。

现行 `CAP_METHODS`（22 项）完整映射：

| capability | 暴露的 impl 方法 |
|---|---|
| `search` | `search` |
| `playlistSearch` | `searchPlaylists` |
| `songSearch` | `searchSongs` |
| `artistSearch` | `searchArtists` |
| `albumSearch` | `searchAlbums` |
| `recommend` | `recommend` |
| `playlistSongs` | `playlistSongs` |
| `stream` | `streamUrl`, `resolveStream`, `inspectSong` |
| `autoMatch` | `search` |
| `lyricProvider` | `searchLyrics` |
| `coverProvider` | `searchCover` |
| `scrobbler` | `onPlay`, `onScrobble` |
| `artistInfo` | `fetchArtistInfo` |
| `playlistImport` | `canHandle`, `fetchPlaylist` |
| `playlistFile` | `canHandleFile`, `parseFile` |
| `dailyPlaylist` | `runDailyJob` |
| `localPlaylist` | `runDailyJob` |
| `recommendPlaylist` | `runDailyJob`, `recommend` |
| `localPlatformRecommend` | `runDailyJob`, `recommendLocal` |
| `playlistCleanup` | `runDailyJob` |
| `playlistSync` | `runSyncJob` |
| `qrLogin` | `startBind`, `pollBind`, `cancelBind`, `status` |

- `source` 类型额外自动纳入 `test`（`EXTRA_METHODS = new Set(["test"])`）；可选 `health()` 供健康探测。
- `manifest.jobs[].method`（插件自定义 cron 定时，见 E1）也纳入 impl 门面：非能力方法，`create(host)` 必须实际返回该方法（加载期 `checkCapabilityConsistency` fail-fast），否则到点调用必然失败。
- 同步契约方法（`streamUrl` / `canHandle` / `canHandleFile` 等）严格同步，不得发起网络。
- `STRIP_HOST_FIRST = { searchLyrics, searchCover, onPlay, onScrobble }`：这四个方法核心调用时第一个参数是 `host`，沙箱门面会剥掉，插件用 `create(host)` 闭包即可。
- 内置专用能力（`comboPlaylist` `metadataProvider` `renderer` `songGroup` `importGate` `streamFallback` `searchFallback` `preProbe` `playPreference` `playerPage`）外置不可声明（`validateManifest` 拒绝），其方法也不在 `CAP_METHODS` 里。
- 遗留标记能力 `lyrics` / `webRotation` 不在 `CAP_METHODS` 中（声明不暴露任何方法）：歌词请用 `lyricProvider`，轮换由核心 purge 触发。

**必记结论**

- 播放类插件**必须声明 `stream`**，否则 impl 上没有 `streamUrl`，`/rest/stream-remote` 调用会抛 `streamUrl is not a function`。测试桩同样受此约束（须在 `capabilities` 含 `stream` 且 `create(host)` 返回 `streamUrl`）。
- 能力与方法必须成对声明：声明了能力但 `create(host)` 没返回对应方法 → 运行时调用失败；有方法但没声明能力 → 方法不会暴露。
- 插件仓库 `scripts/check.mjs` 会反向警告「有方法但未声明能力」，但不会拦截「声明能力却因未实现方法而失败」。

---

## 1. 现行限制与资源治理清单（v5.1.27）

> 不合理度标记为 2026-09 审计时点评估，数字已按现网代码校正。

### A. 调用预算类

| # | 项 | 现状 | 说明 |
|---|---|---|---|
| A1 | 单次调用超时 | `INVOKE_TIMEOUT_MS = 20000`（20s） | 方法可在 `manifest.longRunning` 声明更长预算（1000–600000ms；封顶默认 `JOB_TIMEOUT_CAP_MS = 600000`，可经 `manifest.limits.longRunningCapMs` 放宽到 1800000），否则 20s；`invokeSync` 同样在预算内。2026-12-29 起交互超时/长任务封顶/CPU 空闲看门狗/在途上限均可按插件以 `manifest.limits` 调整 |
| A2 | 超时/看门狗模型 | 墙钟 + `longRunning` 方法走**软看门狗**：连续 `SANDBOX_CPU_IDLE_MS`（默认 60000ms）无任何 host 调用完成才判 CPU 空转/死循环中断 | 等网络期间不误杀；CPU 空转仍会被切断 |
| A3 | 同步方法 | `invokeSync`（`streamUrl`/`canHandle`/`canHandleFile` 等）必须纯同步 | 契约合理 |
| A4 | 定时器 | 沙箱**未注入** `setTimeout` / `fetch` / `AbortController`（仅有标准 JS + 注入 `URL`/`URLSearchParams`/`btoa`/`atob`） | 轮询/退避需在 host 调用或调度侧完成；插件内忙等会占 CPU 预算 |

### B. 资源限额类

| # | 项 | 现状 | 说明 |
|---|---|---|---|
| B1 | 内存 | `MEMORY_LIMIT = 256MB` / 插件 VM | `SANDBOX_MEMORY_LIMIT` 可覆盖；触顶 OOM 自动重建沙箱。2026-12-29 起可按插件以 `manifest.limits.memoryMb`（16~1024）调整,默认仍 256MB |
| B2 | 栈 | `STACK_LIMIT = 1MB` | — |
| B3 | 在途 host 调用 | `MAX_DEFERS = 256`（每波最多泵 `MAX_JOBS_PER_PUMP = 64`） | 超过即拒「并发 host 调用过多」 |
| B4 | HTTP 响应体积 | `MAX_BODY = 20MB`，超限取消读取 | 防大响应打爆 VM 内存 |
| B5 | HTTP 超时 | 默认 20s（`HTTP_TIMEOUT_DEFAULT_MS`）；短接口正则（搜索/歌词/歌曲详情等）10s、显式上限 12s；显式上限 60s | 不再「无上限」 |
| B6 | 429 限流 | 指数退避：base 默认 10s（`MF_PLUGIN_HTTP_429_BASE_MS`），上限 10min，尊重 `Retry-After`；冷却期快速失败；写 `plugin_notices` 的 `http_rate_limited`，恢复后清除 | 防止插件被上游风控后持续锤 |
| B7 | 命令进程 | `host.command` 并发上限默认 8（`MF_MAX_PLUGIN_PROCS`）；`exec` 默认 30s、maxBuffer 16MB、`execFile` 不经 shell；`start` 的 `spawn` 用 `stdio:"ignore"`；`stop`/`dispose` SIGKILL 全部 | 进程随插件 dispose 回收 |
| B8 | 网络 socket | `host.net` 与 `host.ws` 共用并发上限 32（`MF_MAX_PLUGIN_SOCKETS`）；TCP 连接默认 10s 超时；`dispose` 关闭全部 | — |
| B9 | jsenv 子环境 | 每插件最多 32 个（`MF_MAX_JSENV_ENVS`，2026-12-17 由 16 上调）；每个子环境内存 64MB；`disposeAll` 随插件 dispose 联动 | 子环境只有标准 JS，无 `host.*` |
| B10 | 长任务子进程/驱逐 | 每插件最多 1 条批量 worker（2026-12-22 起为 **fork 子进程**，独立堆、空闲默认 5min 释放，`SANDBOX_WORKER_IDLE_MS`；`SANDBOX_WORKER_DISABLE=1` 整体关闭并回退主线程）；外置插件空闲驱逐默认 10min（`MF_PLUGIN_IDLE_EVICT_MS`，下限 60s） | 控制常驻资源 |
| B11 | 按插件资源上限 | `manifest.limits`（`memoryMb`/`stackKb`/`invokeTimeoutMs`/`longRunningCapMs`/`maxDefers`/`cpuIdleMs`） | 2026-12-29 新增（内联于 `plugins/sandbox.ts`）：默认值=历史硬上限，可在绝对范围内按插件放宽/收紧；越界/非法由 `validatePluginLimits` 拒绝；`SANDBOX_MEMORY_LIMIT`/`SANDBOX_CPU_IDLE_MS` 仍优先 |
| B12 | 交互调用串行 | 同插件非 `longRunning` 调用排队执行（一次一个） | 2026-12-29 新增：避免多个交互调用在单线程 VM 内交错推进；`longRunning` 方法不进队列（默认已路由独立子进程） |

### C. 数据接口限额类

| # | 项 | 现状 | 说明 |
|---|---|---|---|
| C1 | `host.songs.list` | limit 上限 **2000**（默认 200） | 大库分页 |
| C2 | `host.songs.search` | limit 上限 **200** | — |
| C3 | `host.storage` | JSON KV 无大小配额（落 `plugin_storage`，按 `plugin_id` 隔离） | 大对象应自控容量，避免膨胀 DB |
| C4 | `host.command.exec` | 默认 30s / 16MB（见 B7） | — |
| C5 | `host.playlists.upsert` / `replaceEntries` | **无硬上限**（受沙箱内存/预算约束）；超出阈值（默认 500，`MF_PLUGIN_UPSERT_CHUNK` 钳制 100~2000）自动走分块路径：块间写影子暂存表 `playlist_songs_stage`（每块独立短事务 + `setImmediate` 让出事件循环），最后单短事务原子切换（删落选旧行→`UPDATE` 匹配行保留原 id→`INSERT` 新行→清本 token 暂存）；**不设硬上限**，超阈值只 warn | 每次 upsert 开头清理本歌单遗留暂存行与 >1h 僵尸暂存行；≤阈值仍走原单事务路径（行为不变）；`replaceEntries` 经同一路径自动受益并保留既有歌单名/描述/来源元数据 |
| C6 | `host.songs.match` | 数组 ≤2000；走 `matchSongsToLibrary` 统一库内匹配 | 三通道同步（直连/沙箱/worker） |

### D. 网络与代理

| # | 项 | 现状 |
|---|---|---|
| D1 | 慢外网请求 | 由 `host.http` 超时（默认 20s、可显式调整）+ `longRunning` 方法预算 + 前端 axios 超时共同约束；手动刷新/批量补全走异步任务通道（见 E3） |
| D2 | 代理 | `proxyFetch` 统一按**系统设置**的代理配置走代理/直连（per-request 覆盖开关已删除）；插件无需也不能自行指定代理 |

### E. 调度 / 任务类

| # | 项 | 现状 |
|---|---|---|
| E1 | 调度节律 | 宿主管线三档：每日 `daily-jobs`（每日定点，可由插件注入的 `scheduleEnabled` / `runOnBoot` 门控）+ 6h `maintenance`（`playlistSync` / `artistInfo` 等维护类）+ **插件自定义 cron**（`manifest.jobs?: [{ method, cron }]`，标准 5 段 cron、服务器本地时区、分钟粒度；自研零依赖解析器 `utils/cron.ts`）。调度器 `services/plugin/jobScheduler.ts` 每 60s tick（启动后延迟 15s 首轮），每 `(pluginId, method)` 在 `plugin_job_state` 持久化 `last_fired_at` 游标：`(last, now]` 跨过匹配分钟点触发一次 `runPluginJob`（**停机跨多个匹配点只补跑一次**），**首次观察只登记基线不触发**；同插件已有任务在跑则跳过（warn，不排队不堆积）；DOM 与 DOW 同时受限取「或」；`jobs[].method` 禁止 `runDailyJob`（由每日定时同步 `schedules` 通道统一调度）；只调度已启用插件。`longRunning` 仅决定方法预算与是否路由 worker |
| E2 | 批量任务并发 | 全局批量子进程默认串行（FIFO，并发 1）；插件配置注入 `batchParallel` 开关（默认关），开启的插件计入全局并发上限（`batchPacer`） |
| E3 | 异步任务通道 | `POST /v1/recommend/refresh`（默认路径）与 `POST /v1/{lyrics,covers}/backfill` 返回 202 + taskId，轮询 `GET /v1/tasks/:id`；单插件后台方法 `GET /v1/plugins/:id/job`（`jobRunner` per-plugin 串行锁 + 最近结果）；批量补全轮询 `GET /v1/{lyrics,covers}/backfill/status`。2026-12-29：运行记录落库 `plugin_task_runs`（`GET /v1/tasks`、`GET /v1/tasks/:id` 内存未命中回退落库、`GET /v1/plugins/:id/task-runs`）；进度/终态经 `/ws` 推送 `task_progress`/`task_finished`；`jobRunner` 瞬时失败指数退避自动重试（默认 1 次，`MF_PLUGIN_JOB_MAX_ATTEMPTS`/`MF_PLUGIN_JOB_RETRY_BASE_MS`） |
| E4 | 单插件单例 | `jobRunner` 保证同一插件同时只跑一个后台方法；`matchJobs` 等有 per-playlist 锁 |
| E5 | 插件自调度 | 插件不能自建定时器，只能被调度器/路由触发（设计如此） |

### F. 运行模型类

| # | 项 | 现状 |
|---|---|---|
| F1 | 跨调用状态 | 只有 `host.storage`（`plugin_storage` KV）与插件私有 `files/`；中间态需自行持久化 |
| F2 | `host.comm` | 进程内事件总线；`send/broadcast` 需 `inter-plugin`，接收方不额外鉴权；回调异常不外扩 |
| F3 | 热重载 | `fs.watch` 800ms 去抖；**增量只重载变更插件 id**；隐藏路径忽略；插件私有 `files/` 写入不触发 |
| F4 | scrobble 派发 | `notifyScrobble` fire-and-forget（不阻塞播放）；`onPlay`/`onScrobble` 走沙箱，慢上报受默认预算约束；10min（scrobble）/60s（play）去重窗口 |
| F5 | 健康/熔断 | `plugin_health` 记录成功/失败（成功去抖 800ms、失败即时落库、落库失败退避重试 2s→60s）；`isCircuitOpen` 连续失败 ≥3 且 2min 内；`pingAllHealth` 主动探测 60s 缓存/5s 超时；`plugin_notices` 承载用户可见提醒 |

### G. 前端联动类

| # | 项 | 现状 |
|---|---|---|
| G1 | axios 全局超时 | `frontend/src/api/index.ts` 的 `API_TIMEOUT_MS = 6000`（6s）；耗时接口需走异步任务（E3）或调用点单独覆盖 timeout |
| G2 | 慢插件调用 | 路由内同步 `await` 插件方法仍会阻塞 HTTP，长耗时操作应走 jobRunner / 异步任务；刷新/补全前端按任务轮询展示 |

---

## 2. 背景：为什么做这些限制（2026-09 事故复盘）

- 早期 `INVOKE_TIMEOUT_MS = 15000` 对所有方法一刀切，批量化歌单同步（分钟级）与交互调用共用同一预算，被迫靠游标分批；
- 前端 axios 超时与后端返回答复叠加，用户看到 `timeout of 15000ms exceeded`；
- 旧实现无异步任务通道：`refresh` 路由直接 `await impl.runDailyJob()` 阻塞 HTTP；
- 结论：不是插件实现问题，而是「交互时延看门狗被误用成任务预算」+ 调度/并发/接口限额多处错配。由此提出 P0–P3 增强方案（§3，历史记录）。

---

## 3. 历史方案：P0–P3（2026-09 起草，按现状标注落地状态）

### P0 — 方法级长耗时预算 + 异步任务通道（✅ 已落地）

| 项 | 方案 | 现状 |
|---|---|---|
| P0-1 | manifest 新增 `longRunning?: Record<string, number>`；方法级预算上限 600000ms | ✅ 已落地（默认预算现为 20s），并被 `longRunningInMain` 拆分「进 worker 线程」语义 |
| P0-2 | `services/plugin/jobRunner.ts`：per-plugin 串行锁 + 最近结果；`GET /v1/plugins/:id/job` | ✅ 已落地；并扩展异步任务通道（202 + `GET /v1/tasks/:id`）与批量补全 status 轮询 |
| P0-3 | 每日 `runDailyJobs` / 6h 维护改走 jobRunner 与批量子进程 | ✅ 已落地；批量子进程契约见 `SPEC.md` §1.3 |
| P0-4 | 沙箱限制错误可辨识化：`sandboxCode` / `hint`（`SANDBOX_TIMEOUT` / `SANDBOX_PERMISSION` / `SANDBOX_CONCURRENCY` / `SANDBOX_VM` 等）；路由/前端透传 | ✅ 已落地（`sandboxError`；错误体透传 `sandboxCode` + `hint`） |

### P1 — 并发 / 数据接口 / 网络卫生（✅ 已落地）

| 项 | 目标 | 现状 |
|---|---|---|
| P1-1 | `MAX_DEFERS` 64 → 256 | ✅ 现为 256 |
| P1-2 | `host.songs.list` 上限 500 → 2000 | ✅ 现为 2000（默认 200） |
| P1-3 | `host.http` 响应体上限 20MB | ✅ 已加 `MAX_BODY` 20MB |
| P1-4 | 软中断（有在途 await 时不判超时） | ✅ `longRunning` 软看门狗（CPU 空转判定），且 `longRunning` 方法路由 worker 线程 |
| P1-5 | 修 `playlistSync` 单例陷阱 | ✅ 已按插件 id 取 impl |

### P2 — 中期（部分落地）

| 项 | 状态 |
|---|---|
| P2-1 manifest 声明任务节律（`jobs:[{method,cron}]`） | ✅ 已落地（2026-12-29：标准 5 段 cron + 每 60s tick 调度 + 游标持久化 `plugin_job_state`；不做 `intervalMs` 简写；详细语义见 E1） |
| P2-2 大 upsert 分块/流式 | ✅ 已落地（2026-12-29：超阈值自动分块 → 影子暂存表 `playlist_songs_stage` + 最终单事务原子切换；阈值默认 500，`MF_PLUGIN_UPSERT_CHUNK` 钳制 100~2000；无硬上限；详见 C5） |
| P2-3 job 进度事件（WS 推送） | ✅ 已落地（2026-12-29：`plugin_task_runs` 落库 + `/ws` 推送 `task_progress`/`task_finished`，见 E3） |

### P3 — 长期（部分落地）

| 项 | 状态 |
|---|---|
| 市场 UI `longRunning` 徽标 | ✅ 已落地（2026-12-29：`RegistryEntry.longRunning` 顶层字段 + 市场页桌面表格/移动卡片徽标与 tooltip） |
| 任务失败自动重试（指数退避） | ✅ 已落地（2026-12-29：`jobRunner` 瞬时失败指数退避自动重试，默认 1 次，`MF_PLUGIN_JOB_MAX_ATTEMPTS`/`MF_PLUGIN_JOB_RETRY_BASE_MS`；沙箱限制/权限类不重试，熔断打开时跳过） |
| 可长驻的 worker **进程**替代线程 | ❌ 未做（`longRunning` 方法已挪入 **worker 线程**；批量子进程为一次性 fork；「常驻 worker 进程」仍未落地） |

---

## 4. 历史版本计划与发版流程（2026-09 时点，仅存档）

- P0 随 v1.7.39 落地（go-music-dl v1.2.9 / listenbrainz v1.5.5），P1 随后随 v1.7.40 等落地；后续版本见根 `CHANGELOG.md`。
- 当前发版流程（以 `CONTRIBUTING.md` 与 `.github/workflows/build.yml` 为准）：推 `main` 或打 `v*` tag → CI（`tsc --noEmit` + 全量 vitest + 守卫 + 构建镜像 + GitHub Release）；纯文档提交（`**/*.md`、`docs/**`）不触发镜像构建。
- 插件仓发版：`MusicFlow-plugins` 的 `scripts/check.mjs` → `pack.sh` → commit/tag/双端推送/Release 资产。

---

## 5. 风险与回退（历史记录）

| 风险 | 对策 | 现状备注 |
|---|---|---|
| 长任务占沙箱 | `longRunning` 上限 600s + jobRunner per-plugin 串行锁 | 已生效 |
| 软中断导致墙钟失效 | 仅对 `longRunning` 方法生效，续期总上限 = 预算；CPU 空转仍按预算/CPU 空闲看门狗杀 | 已以 CPU 空闲看门狗实现 |
| jobRunner 状态膨胀 | 只存最近结果（Map 单条）+ 定期清理 | 已实现 |
| 老后端忽略 `longRunning` | 插件 bump `minAppVersion`，老后端拒绝加载 | 已生效 |
| 回退 | 各阶段改动独立可逆 | v5.1.27 优化项回退方式见任务文档 |

---

## 6. 现行待办（按需排期）

> 2026-12-29 复核：P2-3（任务进度 WS 推送）、任务级失败自动重试、常驻 worker 进程化沙箱并入「沙箱插件后续治理（主线2）」实施；P2-1、P2-2、市场 UI 长任务徽标已落地（同日）。

- [x] P2-1 manifest 声明任务节律（`jobs` 定时）——已完成（2026-12-29：`utils/cron.ts` 5 段 cron 解析 + `services/plugin/jobScheduler.ts` 60s tick + `plugin_job_state` 游标）
- [x] P2-2 大 upsert 自动分块/流式——已完成（2026-12-29：超阈值自动分块写入 `playlist_songs_stage` + 单事务原子切换）
- [x] P2-3 任务进度 WS 事件推送——已完成（2026-12-29：`plugin_task_runs` 落库 + `/ws` 推送 `task_progress`/`task_finished` + `GET /v1/tasks` 历史）
- [x] P3 市场 UI 长任务徽标——已完成（2026-12-29：`RegistryEntry.longRunning` + 市场页桌面/移动徽标与 tooltip）
- [x] 任务级失败自动重试——已完成（2026-12-29：`jobRunner` 瞬时错误指数退避重试,默认 1 次重试;沙箱限制/权限类错误不重试;熔断打开时跳过重试）
- [x] 常驻 worker 进程化沙箱——已完成（2026-12-22 已由 `SandboxedPluginRemote` fork 子进程承载 `longRunning` 方法,空闲释放、崩溃自动重建;2026-12-29 复核确认并补回归说明）

---

## 7. 沙箱插件后续治理（主线 2,2026-12-29 落地）

| # | 项 | 落地内容 | 主要文件 |
|---|---|---|---|
| 1 | 资源默认硬上限 + 按插件放宽 | `manifest.limits` 6 项上限 + `validatePluginLimits`/`resolvePluginLimits`;沙箱运行期内存/栈/超时/看门狗/在途上限全部读实例 limits | `plugins/sandbox.ts`（资源上限/指标实现内联）、`plugins/discovery.ts`、`plugins/types.ts` |
| 2 | 同插件交互调用串行 + 长任务子进程 | `SandboxedPlugin.invoke` 对非 `longRunning` 调用加插件级串行队列;`longRunning` 仍走 fork 子进程(`SandboxedPluginRemote`)不进队列 | `plugins/sandbox.ts` |
| 3 | 任务结果落库 + WS 进度 + 失败重试 | 新增表 `plugin_task_runs`(落库/查询/裁剪);`taskEvents` 事件总线 → `/ws` 广播;`jobRunner` 瞬时错误指数退避重试(consult `isCircuitOpen`) | `services/plugin/taskStore.ts`、`services/plugin/taskEvents.ts`、`services/plugin/jobRunner.ts`、`services/plugin/asyncTasks.ts`、`services/ws/index.ts` |
| 4 | 插件级日志/指标/单方法试运行 | 每插件日志环形缓冲(200 条)+ 调用指标(次数/失败/耗时/OOM/超时/分方法);`GET /v1/plugins/:id/logs`、`/metrics`、`POST /v1/plugins/:id/dry-run` | `plugins/sandbox.ts`（日志环形缓冲/调用指标内联）、`routes/api/plugins.ts` |
| 5 | 能力↔方法↔权限一致性 fail-fast + 配置钩子收敛 | `checkCapabilityConsistency`(声明能力无实现/能力权限未覆盖 → 拒绝加载;方法未声明能力 → 告警);智能随机/内容判官配置预处理与保存后副作用收敛到钩子表,路由不再写死插件 id | `plugins/manifestConsistency.ts`、`plugins/discovery.ts`、`plugins/configHooks.ts`、`routes/api/plugins.ts` |
| 6 | 市场安装 sha256(有则校验) | `RegistryEntry.sha256` 取自 plugin.json `sha256`;`installPlugin(url, { expectedSha256 })` 不一致拒绝、格式非法拒绝、不带不拦;前端安装透传 | `plugins/registryCatalog.ts`、`routes/api/plugins.ts`、前端插件页 |
| 7 | 插件自定义 cron 定时(P2-1) | `manifest.jobs?: [{method,cron}]` 标准 5 段 cron;`utils/cron.ts` 自研零依赖解析/匹配;`jobScheduler.ts` 每 60s tick、`plugin_job_state` 游标、停机只补跑一次、首次只登记基线、同插件在跑则跳过;`runDailyJob` 禁止入 jobs;jobs 方法由 `makeImpl` 暴露且加载期一致性 fail-fast | `utils/cron.ts`、`services/plugin/jobStateStore.ts`、`services/plugin/jobScheduler.ts`、`plugins/discovery.ts`、`plugins/sandbox.ts`、`plugins/manifestConsistency.ts`、`plugins/types.ts`、`services/plugin/jobRunner.ts` |
| 8 | 大 upsert 自动分块(P2-2) | 超阈值(默认 500,`MF_PLUGIN_UPSERT_CHUNK` 钳制 100~2000)走影子暂存表 `playlist_songs_stage`:块间独立短事务+`setImmediate`,最终单事务原子切换(删旧行/UPDATE 匹配行保留 id/INSERT 新行/清暂存);无硬上限只 warn;每次 upsert 开头清理本歌单与 >1h 僵尸暂存 | `plugins/discovery.ts`、`db/index.ts` |
| 9 | 市场 `longRunning` 徽标(P2-3) | `RegistryEntry.longRunning` 顶层字段(`normalizeLongRunning`);市场页桌面表格/移动卡片 `el-tag` + tooltip 列出方法预算;新增 i18n `longRunningBadge`/`longRunningTip` | `plugins/registryCatalog.ts`、前端 `MarketTab.vue` 与 locales |
