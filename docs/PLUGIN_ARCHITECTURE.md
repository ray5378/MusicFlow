# MusicFlow 插件系统架构（PLUGIN_ARCHITECTURE）

> 适用：**当前主线 v5.1.x**（本次校对基线 **v5.1.27**）。
> 定位：**现行插件系统的架构权威总览**——数据模型、注册/发现/沙箱/权限/健康/市场链路与资源治理。
> 写插件看 [`PLUGIN_DEV.md`](./PLUGIN_DEV.md)（manifest 字段、能力→方法、`host.*` 全表、示例）；沙箱限制清单看 [`sandbox-limits-and-plan.md`](./sandbox-limits-and-plan.md)。
>
> **唯一事实源是代码**：类型/能力/配置字段清单 `backend/src/plugins/types.ts`；能力→impl 方法白名单 `backend/src/plugins/sandbox.ts` 的 `CAP_METHODS`；权限白名单 `backend/src/plugins/host.ts` 的 `KNOWN_PERMISSIONS`；内置插件 `backend/src/plugins/builtins.ts`；外置插件发现/权限推导 `backend/src/plugins/discovery.ts`。**文档与代码冲突时以代码为准，并顺手把文档改对。**
>
> 本文由 Phase 0–6 插件化改造的原始设计文档演进而来：原「现状调研 / 里程碑 / 任务清单」压成 §9「历史沿革」；现行契约以 §1–§8 为准。

---

## 1. 现状总览（v5.1.27）

| 维度 | 现值 | 代码位置 |
|---|---|---|
| 插件类型 `PLUGIN_TYPES` | **12 种**：`source` `importer` `recommender` `sync` `lyrics` `cover` `metadata` `renderer` `scrobbler` `artist` `core` `playerPage` | `plugins/types.ts` |
| 内置专用类型 `BUILTIN_ONLY_TYPES` | `core`、`playerPage`（外置 manifest 声明即校验拒绝） | `plugins/types.ts` |
| 能力 `PLUGIN_CAPABILITIES` | **34 项**（见 §6；含内置专用 10 项与遗留标记 2 项） | `plugins/types.ts` |
| 内置专用能力 `BUILTIN_ONLY_CAPABILITIES` | `comboPlaylist` `metadataProvider` `renderer` `songGroup` `importGate` `streamFallback` `searchFallback` `preProbe` `playPreference` `playerPage` | `plugins/types.ts` |
| 遗留标记能力 `LEGACY_MARKER_CAPABILITIES` | `lyrics` `webRotation`（仅标记/兼容，沙箱不暴露方法） | `plugins/types.ts` |
| 内置插件 | **23 个**（`builtins.ts` 清单，见 §3.2） | `plugins/builtins.ts` |
| 官方外置插件（仓库） | **11 个**（MusicFlow-plugins 仓；240 生产某时点部署 9 个，以实际安装为准） | 独立仓库 |
| 权限白名单 `KNOWN_PERMISSIONS` | **16 项**（见 §6.3） | `plugins/host.ts` |
| 配置字段类型 `CONFIG_FIELD_TYPES` | **13 种**：`text` `url` `password` `number` `select` `multiselect` `multi-select` `radio` `switch` `playlist-multi` `candidate-list` `text-list` `action` | `plugins/types.ts` |
| 能力→方法白名单 `CAP_METHODS` | **22 项**（+ `source` 的 `test` + 可选 `health`；见 §6.2） | `plugins/sandbox.ts` |
| 插件相关表 | **6 张**：`plugins` `plugin_registries` `plugin_storage` `plugin_health` `plugin_notices` `plugin_catalog_meta`（全库 59 张） | `db/schema.ts` / 各模块自建 |
| OpenSubsonic | **51 端点**（`/rest/*`） | `routes/rest/index.ts` |
| 插件相关 API | `/v1/plugins*` 共 **17 条** + 相关在线/推荐/流探针端点（见 `docs/API.md`） | `routes/api/plugins.ts` 等 |
| 插件管理页 | `frontend/src/views/admin/Plugins/`：已安装 / 插件市场 / 媒体 三个标签页 | 前端 |

---

## 2. 分层与模块职责

```
┌───────────────────────────────────────────────────────────────┐
│ 核心（routes / services / batch）                              │
│ 只按 capability 遍历启用插件，禁止写死任何插件 id / 平台字符串   │
└───────────────┬───────────────────────────────────────────────┘
                │ getEnabledByCapability / firstEnabledByCapability
                │ (读 registry 冻结快照)
                ▼
┌───────────────────────────────────────────────────────────────┐
│ 插件注册表与发现层                                              │
│ registry.ts（缓存/快照/配置） ← builtins.ts（内置 23）          │
│ discovery.ts（外置扫描/懒加载/校验/权限推导/沙箱 env）           │
│ hotReload.ts（增量热重载） registryCatalog.ts（市场/安装）       │
└───────┬───────────────────────────────┬───────────────────────┘
        │ 内置（可信，主进程 in-process） │ 外置（不可信，QuickJS 沙箱）
        ▼                               ▼
┌───────────────────┐      ┌────────────────────────────────────┐
│ services/plugin/* │      │ sandbox.ts（主线程 VM / worker 线程）│
│ 各内置插件实现     │      │ sandboxWorker.ts（longRunning 方法） │
└───────────────────┘      │ 权限执行点 host.*（host.ts 白名单） │
                           └────────────────────────────────────┘
```

| 文件 | 职责 |
|---|---|
| `plugins/types.ts` | `PluginType` / `PluginCapability` / `CONFIG_FIELD_TYPES` / `PluginManifest` / 各类型插件接口（`ImporterPlugin` `RecommenderPlugin` `SyncPlugin` `PlaylistSearchPlugin` `SongSearchPlugin` `ArtistSearchPlugin` `AlbumSearchPlugin` `MetadataProviderPlugin` 等）；内置专用/遗留能力常量 |
| `plugins/builtins.ts` | 内置插件清单 `BUILTIN_PLUGINS`（30 个，全部永久启用）与 `seedPluginRows()` 种子（内置行每次启动拉回 `enabled=1`；外置行按 `defaultEnabled` 初始化） |
| `plugins/registry.ts` | 运行时注册表 + 目录快照缓存 + 配置缓存：`registerPlugin/unregisterPlugin`、`getEnabledPlugins(type?)`、`getEnabledByCapability(cap)`、`firstEnabledByCapability`、`isCapabilityEnabled`、`getCatalogSnapshot`、`invalidatePluginCatalog`、`pluginCatalogToken`、`getPluginConfig/getPluginConfigRaw`；兼容导出 `getPluginImpl/getPluginManifest/getCapabilities/registerOnlineProvider/getOnlineProvider/listOnlineProviders/listRegistered` |
| `plugins/discovery.ts` | 外置插件发现与懒加载、`validateManifest`、`compareVersion/isAppVersionCompatible`、`safeResolve`、`derivePermissions`（`CAP_PERMISSIONS`）、空闲驱逐、`makeFsApi/makeCommandApi/makeNetApi/makeWsApi/makeJsenvApi/makeHttpApi` 等 `host.*` 实现 + `pluginSandboxes`、`ensurePluginLoaded/forgetExternalPlugin` |
| `plugins/sandbox.ts` | QuickJS/WASM 沙箱：`CAP_METHODS` 白名单、`makeImpl`、`invoke/invokeSync`、参数槽、`refreshConfig` raw 比较、`dispose` 联动资源释放、内存/栈/超时/并发限制、`sandboxError(code,message,hint)` |
| `plugins/sandboxWorker.ts` | worker 线程执行器：仅 `manifest.longRunning` 非空且未被 `longRunningInMain` 全覆盖时按需创建；worker 下 `net`/`ws`/`jsenv` 返回 `UNSUPPORTED` |
| `plugins/host.ts` | `PluginHost` 接口、`KNOWN_PERMISSIONS`（16 项）、`validatePermissions/hasPermission/requirePermission`、`createPluginHost`（内置 in-process host） |
| `plugins/storage.ts` | `plugin_storage` 表与 `makeScopedStorage(pluginId)`（`get/set/delete/keys`） |
| `plugins/comm.ts` | 进程内事件总线 `createComm`（`on/off/send/broadcast`），`send/broadcast` 需 `inter-plugin` |
| `plugins/health.ts` | `plugin_health` 表；去抖/重试落库、`isCircuitOpen`、`pingPlugin/pingAllHealth` |
| `plugins/notices.ts` | `plugin_notices` 表；`upsertPluginNotice/clearPluginNotice`（如 `http_rate_limited`） |
| `plugins/providers.ts` | 歌词/封面/元数据 provider 检索：`hasLyricProvider/hasCoverProvider`、`getProviderPriority`、`filterProvidersByPreference`、`searchLyrics/searchCover/searchMetadata/searchAlbumConsensus` |
| `plugins/renderers.ts` | 渲染器插件枚举：`getRendererPlugins()`、`discoverRenderers()` |
| `plugins/scrobblers.ts` | 上报插件：`getScrobblerPlugins()`、`notifyScrobble(phase,event)`、10min/60s 去重窗口 |
| `plugins/registryCatalog.ts` | 注册表与市场：`plugin_registries`、官方注册表种子、`loadMarketplaceBundle/listMarketplace`（10min SWR）、`installPlugin(downloadUrl)`（下载/校验/解压/原子替换/热发现） |
| `plugins/hotReload.ts` | `fs.watch` 递归监听 `data/plugins`：增量只重载变更 id、忽略隐藏路径、忽略插件私有 `files/` 写入 |
| `plugins/pluginCrypto.ts` | 插件加密原语（`createPluginCrypto`，主线程/直连/worker 三通道共用） |
| `services/plugin/scheduleFields.ts` | `withScheduleFields` 注入 `scheduleEnabled`/`runOnBoot`；`withBatchParallelField` 注入 `batchParallel`；`SCHEDULED_CAPS` 清单 |
| `services/plugin/*` | 内置插件实现与编排：`core/`（6 个 core 插件）、`renderers/`（airplay/dlna/ma/sendspin）、`importers/`、`jobRunner.ts`、`asyncTasks.ts`、`batchPacer.ts`、`tagProvider.ts`、`lyrics`/`covers` 相关 |
| `routes/api/plugins.ts` | 插件管理 API（17 条，见 `API.md` §2.7） |

---

## 3. 数据模型与注册表

### 3.1 表

| 表 | 用途 |
|---|---|
| `plugins` | 插件行：`id/name/version/description/manifest(JSON)/enabled/config(JSON)/created_at/updated_at`。内置与外置共用；外置删除时删行 |
| `plugin_registries` | 市场注册表源（`id/url/enabled` 等） |
| `plugin_storage` | 插件级 KV（PK `(plugin_id,key)`，按 `plugin_id` 隔离） |
| `plugin_health` | 单插件健康记录（去抖/重试批量落库） |
| `plugin_notices` | 用户可见提醒（PK `(plugin_id,key)`，level `info/warning/error`） |
| `plugin_catalog_meta` | 目录版本元数据（`key/value`，含 `plugins_version`） |

### 3.2 内置插件（30 个，全部永久启用不可关闭）

| 类型 | 数量 | 插件（id → 能力） |
|---|---|---|
| `importer` | 3 | `qq-playlist-importer`（playlistImport）、`netease-playlist-importer`（playlistImport）、`musicflow-file-importer`（playlistFile） |
| `recommender` | 6 | `daily-recommend`（dailyPlaylist）、`local-recommend`（localPlaylist）、`daily-roam`（comboPlaylist）、`random-songs`（recommendPlaylist）、`local-random-recommend`（localPlatformRecommend）、`keyword-roam`（localPlatformRecommend） |
| `sync` | 3 | `playlist-sync`（playlistSync）、`playlist-cover-repair`、`playlist-cleaner`（playlistCleanup） |
| `metadata` | 1 | `tag-provider`（metadataProvider + coverProvider + lyricProvider） |
| `renderer` | 4 | `ma-renderer`、`dlna-renderer`、`airplay-renderer`、`sendspin-renderer`（均 renderer） |
| `artist` | 1 | `artist-info`（artistInfo） |
| `playerPage` | 2 | `client-page`、`group-page`（playerPage） |
| `core` | 10 | `core-song-group`（songGroup）、`core-play-preference`（playPreference）、`core-import-gate`（importGate）、`core-stream-fallback`（streamFallback）、`core-pre-probe`（preProbe）、`core-search-fallback`（searchFallback）、`core-prefetch`、`core-content-judge`、`core-smart-shuffle`、`core-monitor` |

- `BUILTIN_SOURCE_PLUGINS` **为空**：`go-music-dl` / `lx-source` 等 source 插件均以外置插件分发（官方市场）。
- **2026-12-29 用户裁决：内置插件一律永久启用、无插件级开关**。UI 内置分区只显示只读「已启用」标签；`PUT /v1/plugins/:id/toggle` 与 `PUT /v1/plugins/:id` 传 `enabled=false/0` 对内置插件返回 400（`errors.common.builtinPluginAlwaysEnabled`）；仅外置插件保留启停开关。配置弹窗内的功能子开关（如换源兜底、预探测等）不受影响。
- `core-*` 是「配置面在插件、逻辑在核心」的 config-only 插件：统一开关、配置、健康与定时字段注入走同一套插件机制。

### 3.3 种子（`seedPluginRows`）

- 启动时一次 `select` 全部 `plugins` 行建 Map；内置行**刷新 manifest + version**（旧库 manifest 快照自动升级）、**保留用户 `config`**，并把 `enabled` 拉回 1（旧的关闭状态自动恢复）；缺失的内置行一律以 `enabled=1` 插入。
- 外置插件行播种仍按 manifest `defaultEnabled` 决定初始启用状态，已存在行的启停状态不受播种影响。

### 3.4 目录缓存（`registry.ts`）

- **版本来源**：内存 `catalogVersion`（注册/反注册递增）+ `plugin_catalog_meta` 的 `plugins_version`（由 `plugins` 表 **AFTER INSERT/UPDATE/DELETE 触发器**递增）。
- **快闸门**：每次读取先比 `total_changes()`（`.pluck()`）与 TTL（`CATALOG_TTL_MS = 5_000`）；必要时重建。
- **冻结快照** `getCatalogSnapshot()`：`all` / `byType`（含 `""` → 全部）/ `byCap` 数组只读冻结；`getEnabledPlugins` / `getEnabledByCapability` / `firstEnabledByCapability` / `isCapabilityEnabled` 全部走快照，不再逐次查库。
- **配置缓存**：`getPluginConfigRaw(id)` / `getPluginConfig(id)` 按 raw 串比较，未变不重 parse；每次返回新的解析对象（调用方可安全修改副本）。
- **token**：`pluginCatalogToken()` 返回 `${catalogVersion}:${pluginTableVersion()}`，供 `services/fetch/candidates.ts` 等外部缓存做失效判定。
- 显式失效：`invalidatePluginCatalog()`（插件注册/卸载、写插件行后调用）。

---

## 4. 外置插件生命周期

1. **发现**（`discoverExternalPlugins(appVersion, rootDir?, { reload?, lazy?, only? })`）：
   - 扫描 `<data>/plugins/` 子目录（隐藏目录 `.` 开头跳过；`only` 可限定增量重载集合）；
   - 先读 `plugin.json` 做 `minAppVersion` 预检（不兼容直接跳过，不建沙箱）；无 `plugin.json` 时仍需加载 `index.js` 取内嵌 manifest；
   - `lazy` 模式下满足「manifest 合法 + 方法数 > 0 + 无同步契约方法」时只建门面（facade），**首次调用才真正加载** `index.js`；
   - `index.js` 必须定义 `globalThis.__mfPlugin = { manifest, create(host) }`；id 冲突时内置/先注册者胜出。
2. **校验**（`validateManifest`）：`id` 正则 `^[a-zA-Z0-9][a-zA-Z0-9-]*$`；`name`/`version`/`capabilities`（非空且合法）必填；外置不可用内置专用类型/能力（明确报错）；`configSchema` 必须为数组，字段 `key` 非空唯一、`type ∈ CONFIG_FIELD_TYPES`；`permissions` 经 `validatePermissions`；`longRunning` 方法预算 1000–600000ms。
3. **权限推导**（`derivePermissions`）：按能力把必需权限（`CAP_PERMISSIONS`）与 manifest 显式声明的权限取并集（例：`qrLogin` 需 `net`+`storage`；`playlistFile` 需 `fs`；`playlistCleanup` 需 `playlists:read`+`playlists:write`；`dailyPlaylist` 需 `storage`+`net`）。权限在 `host.*` 调用点强制执行，缺失返回 `PERMISSION_DENIED`。
4. **沙箱运行**（三层）：
   - **主线程常驻 VM**：QuickJS/WASM（`sandbox.ts`），交互调用默认 20s 看门狗；256MB 内存 / 1MB 栈；`MAX_DEFERS = 256` 在途 host 调用；`refreshConfig` 按 raw 比较跳过重建。
   - **worker 线程**（`sandboxWorker.ts`）：`manifest.longRunning` 声明的方法默认路由到线程（懒创建、空闲 5min 释放、失败回退主线程）；`longRunningInMain` 列出的方法留在主线程（如依赖 `host.jsenv`）；worker 下 `net/ws/jsenv` 为 `UNSUPPORTED`。
   - **批量子进程**（`batch/runner.ts`）：所有批量任务（同步/导入/匹配/推荐/清理/刮削/下载）在一次性 `fork` 子进程执行，峰值内存随退出归还 OS；子进程内插件调用仍走沙箱代理（边界不削弱）。
5. **空闲驱逐**：外置插件超过 `PLUGIN_IDLE_EVICT_MS`（默认 600000ms，下限 60000ms）无调用则卸载沙箱并释放；下次调用按需重建。
6. **热重载**（`hotReload.ts`）：`fs.watch(data/plugins, { recursive: true })`，800ms 去抖；只重新发现变更的插件 id（`only` 增量）；隐藏路径段忽略；插件私有 `files/` 目录写入不触发（测试用 `MF_HOTRELOAD_NO_FILES_FILTER=1` 短路）。
7. **卸载/删除**（`DELETE /v1/plugins/:id`，仅外置）：释放沙箱（联动 `dispose` 清理命令/网络/jsenv）、`unregisterPlugin`、`forgetExternalPlugin`、删目录、删行、`clearPluginNotices`。

---

## 5. Manifest 契约（字段总览）

完整字段表与示例见 [`PLUGIN_DEV.md`](./PLUGIN_DEV.md) §3。现行 `PluginManifest` 字段分组：

- **必需**：`id` `name` `version` `type` `capabilities` `configSchema`。
- **配置/展示**：`description` `platforms` `platformLabels` `sourcePreference` `urlPatterns` `recommendPrefix` `dailyTag` `homePlaylistId` `homePlaylistIds` `recommendDisabledWhen` `recommendCacheTtlSeconds` `documentation` `i18n` `author` `homepage` `license` `icon` `updateUrl` `downloadUrl`。
- **运行/调度**：`minAppVersion` `permissions` `defaultEnabled` `longRunning` `longRunningInMain` `schedules`；注入字段 `scheduleEnabled`/`runOnBoot`（`scheduleFields.ts`）与 `batchParallel`。
- **渲染/播放器页**：`protocols` `playerCapabilities` `playerPageOnly`。
- **元数据补全**：`builtinTagSource`（声明为内置标签来源的 provider，标签修复完成标记据此写入）。

> 注入字段（`scheduleEnabled` `runOnBoot` `batchParallel`）在 `registerPlugin()` 唯一入口统一经 `withScheduleFields` / `withBatchParallelField` 注入（克隆配置字段，幂等），**内置与外置统一**，不靠逐个插件手写。

---

## 6. 类型、能力与权限

### 6.1 类型（12）

`source` / `importer` / `recommender` / `sync` / `lyrics` / `cover` / `metadata` / `renderer` / `scrobbler` / `artist` / `core` / `playerPage`（后两者内置专用）。

### 6.2 能力（34）与 `CAP_METHODS`（22）

`PLUGIN_CAPABILITIES` 全量：
`search` `playlistSearch` `songSearch` `artistSearch` `albumSearch` `recommend` `playlistSongs` `stream` `lyrics` `webRotation` `playlistImport` `playlistFile` `dailyPlaylist` `localPlaylist` `localPlatformRecommend` `comboPlaylist` `recommendPlaylist` `playlistSync` `autoMatch` `playlistCleanup` `lyricProvider` `coverProvider` `metadataProvider` `renderer` `scrobbler` `artistInfo` `qrLogin` `songGroup` `importGate` `streamFallback` `searchFallback` `preProbe` `playPreference` `playerPage`。

沙箱 `CAP_METHODS`（声明某能力，impl 才暴露对应方法；完整映射表见 `PLUGIN_DEV.md` §4.11）：

| 类别 | 能力 → 方法 |
|---|---|
| 搜索 | `search→search`、`playlistSearch→searchPlaylists`、`songSearch→searchSongs`、`artistSearch→searchArtists`、`albumSearch→searchAlbums`、`playlistSongs→playlistSongs`、`autoMatch→search` |
| 推荐/同步 | `recommend→recommend`、`dailyPlaylist/localPlaylist/playlistCleanup→runDailyJob`、`recommendPlaylist→runDailyJob+recommend`、`localPlatformRecommend→runDailyJob+recommendLocal`、`playlistSync→runSyncJob` |
| 播放 | `stream→streamUrl+resolveStream+inspectSong`（`streamUrl` 纯同步；`resolveStream`/`inspectSong` 为纯 stream 源取链/探测可选入口） |
| 导入 | `playlistImport→canHandle+fetchPlaylist`、`playlistFile→canHandleFile+parseFile` |
| 内容 | `lyricProvider→searchLyrics`、`coverProvider→searchCover`、`artistInfo→fetchArtistInfo`、`scrobbler→onPlay+onScrobble` |
| 扫码登录 | `qrLogin→startBind+pollBind+cancelBind+status`（经 `POST /v1/plugins/:id/action` 白名单门禁） |

- `source` 类型额外自动暴露 `test(config)`；可选 `health()` 供 `/v1/plugins/health` 主动探测。
- **内置专用能力**（10 项，见 §1）不可由外置声明，其能力方法（`comboPlaylist`、`metadataProvider`、`renderer`、core 系列、`playerPage`）仅内置实现可用。
- **遗留标记能力** `lyrics`/`webRotation`：无沙箱方法映射，仅作为类型/兼容标记保留（歌词走 `lyricProvider`，轮换由核心 purge 触发）。
- 未在 `CAP_METHODS` 声明的方法不会被暴露到 `impl`（即使 `create(host)` 返回了它）。

### 6.3 权限（16 项）

`log` `storage` `net` `command` `fs` `fs:music` `fs:external` `websocket` `jsenv` `songs:read` `songs:write` `playlists:read` `playlists:write` `inter-plugin` `crypto` `notify`；支持命名空间通配（`songs.*`）与全局 `*`；未知权限在校验阶段拒绝。其中 `fs:music`/`fs:external` 为挂名保留位（白名单放行但无宿主函数）。`host.*` 桥接见 `PLUGIN_DEV.md` §6。

### 6.4 内容确定性判官与标签补全职责（2026-12-26）

- **内容确定性判官永久开启、不可关闭，但作用域仅限在线平台（web）音源**：在线播放/预取/下载/洗版全链路 fail-closed，必须同时具备判官通过结果、真实标签锚点 `realTags` 与候选元数据证据；解析失败/异常/超时/无锚点/无证据一律拒绝或跳过。下载/洗版与在线歌词/封面锚点解析永久拒绝无标签（`repair` 允许无标签但需有效时长或身份锚点）。
- **唯一例外「无标签允许播放」（`allowTaglessPlayback`，默认打开，仅播放不落盘）**：`core-content-judge` 插件配置项「无标签允许播放」默认 `true`（前端插件管理页自动渲染并默认打开）。无标签（内嵌标题或歌手标签缺任一）在线音频在播放/预取/换源/远程即播/seek 链路仍必须通过音频头、最小体积/硬地板、metadata 解析 fail-closed、时长/码率推算、已有部分标签身份核对、版本标注无标题拒绝等其余限制后才放行，且判官结果带 `taglessPlayback:true` 标记；调用方只允许**内存/临时缓冲播放**，跳过 `rememberRealTags` 锚点写库、不落盘、不写 `songs.url`/正负缓存（换源走 provisional 临时放行不落库）。**风险提示**：缺少内嵌标题/歌手标签时无法保证播放内容与曲目 100% 一致（可能错版、串歌或同名误播），此例外只为最大化更多网络歌曲可播放；下载/洗版、在线歌词/封面锚点解析（`anchorResolve` 显式传 `allowTaglessPlayback:false`）永久拒绝无标签，不受该开关影响；关闭该开关后播放恢复 `dead:tagless`。
- **自有音源不经过判官**：本地磁盘（`local`/`l:`）、SMB（`smb`/`s:`）、WebDAV（`webdav`/`w:`）属于用户自有可信音源，播放/预取/seek/标签修复一律不调用 `judgeFile`/`judgeBuffer`，不写判官负缓存、不清直链、不因时长/无标签/容器识别被拒绝；其歌词/封面**完全跳过 L1 核对与判官凭证**（落库歌词、sidecar、provider 歌词、封面缓存直接采用/写入，不调用 `judgeLyricContent`/`judgeLyricAsset`/`judgeCoverAsset`），在线 web 仍强制锚点 + L1。
- **`realTags` 与别名**：判官从音频实际 metadata 提取并清洗真实标签（标题、完整歌手、专辑、专辑艺术家、轨号/总轨数、年份、流派、歌词、是否有封面、实际时长）；歌手别名只认 `artist_alias.kind='alias'`（不用 `member_of`/近似字），由 `core-content-judge` 插件 `allowArtistAlias`（默认 true）控制，判官、`importGate` 与 `tag-provider` 共用。
- **`tag-provider` 内置在线标签补全**：产出 `metadata`/`cover`/`lyrics` 时附带候选证据 `match`；外置 `lyricProvider`/`coverProvider` 不返回 `match` 时按未验证处理（不写盘/不落库/不展示）；详见 `PLUGIN_DEV.md` §4.5/§4.6。
- **受保护写入**：在线歌词/歌曲封面写入入口要求判官通过凭证；在线导入的搜索结果封面只登记为待验证候选，首次音频判官通过后再过 L1 缓存/写库；保存/重置判官配置会清空锚点与歌词/封面内存缓存（不删除已落盘的已验证内容）。本地/SMB/WebDAV 标签修复、歌词与封面沿用无判官的自有音源链路（`saveLyricFileForOwnedSource` / `cacheRemoteCover` 直写，不做 L1 核对）。

---

## 7. 关键机制：健康 / 提醒 / 市场 / 资源治理

### 7.1 健康追踪（`health.ts`）

- 表 `plugin_health`；`recordSuccess` 去抖 800ms 批量落库、`recordFailure` 立即落库；落库失败指数退避重试（2s→60s，`MF_PLUGIN_HEALTH_RETRY_MS`），`process.once("exit")` flush。
- 状态：0 失败 `green`、1–2 `yellow`、≥3 `red`；`isCircuitOpen` 判定「连续失败 ≥3 且 `lastCheck` 在 2min 内」。
- `pingAllHealth`：对实现 `health()` 的插件主动 ping（5s 超时），60s 缓存，**不写 `plugin_health`**（结果带 `source: ping|record|none`）；`GET /v1/plugins/health` 统一返回。

### 7.2 用户可见提醒（`notices.ts`）

- 表 `plugin_notices`（`plugin_id,key,level,title,message`）；key ≤128、title ≤200、message ≤1000；level 归一为 `info`/`warning`/`error`。
- 典型来源：`host.notify.upsert/clear`（需 `notify` 权限）、核心写 `http_rate_limited`（429 退避期间提示、恢复时清除）。

### 7.3 分发与市场（`registryCatalog.ts`）

- 官方注册表 `OFFICIAL_REGISTRY_URL` 默认 `https://gitee.com/ray5378/music-flow-plugins/raw/master/registry.json`，可由 `MUSICFLOW_OFFICIAL_REGISTRY` 覆写（置空即关闭）；`seedDefaultRegistry` 幂等种子（settings 键 `official_registry_seeded`）；镜像优先、GitHub 回退仅用于元数据拉取。
- `listMarketplace()`：10min SWR 缓存（`MARKET_TTL_MS`），同 id 多来源各自保留（带 `sourceUrl`），按注册表分组；超时 10s（元数据）/ 8s（manifest），manifest 并发 12。
- `installPlugin(downloadUrl)`：fetch 25s 超时 → 流式读取 ≤50MB → `tar -tf` 列表校验（拒空/NUL/绝对路径/`..`）→ 解压至 stage → `assertSafeExtractedTree`（递归拒绝符号链接/硬链接/非普通文件，累计大小 ≤50MB）→ 定位并 `validateManifest` → 旧目录重命名备份、原子替换（失败恢复）→ `syncPluginRowAfterInstall` → `discoverExternalPlugins(APP_VERSION, undefined, { reload: true, lazy: true })`；`finally` 清理 `.install-*` 临时目录。

### 7.4 资源治理（现行数字）

| 资源 | 限制 | 覆盖方式 |
|---|---|---|
| 单插件 VM 内存 / 栈 | 256MB / 1MB | `SANDBOX_MEMORY_LIMIT` |
| 单次调用超时 | 20s（`INVOKE_TIMEOUT_MS`） | `longRunning` 可按方法放宽至 600000ms（10min，软看门狗）；`longRunningInMain` 决定是否留主线程 |
| CPU 空转看门狗 | 连续 60s 无任何 host 调用完成即中断 | `SANDBOX_CPU_IDLE_MS` |
| 在途 host 调用 | `MAX_DEFERS = 256`（每波最多泵 `MAX_JOBS_PER_PUMP = 64`） | — |
| worker 线程 | 每插件最多 1 条；空闲 5min 释放 | `SANDBOX_WORKER_IDLE_MS`、`SANDBOX_WORKER_DISABLE=1` |
| 外置插件空闲驱逐 | 默认 10min（下限 60s） | `MF_PLUGIN_IDLE_EVICT_MS` |
| `host.http` | 响应体 ≤20MB；默认超时 20s，短接口 10s（上限 12s），显式上限 60s；429 指数退避（base 10s→上限 10min，尊重 `Retry-After`，冷却期快速失败 + notice） | `MF_PLUGIN_HTTP_429_BASE_MS` |
| `host.command` | 最多 8 个并发进程；`exec` 默认 30s、maxBuffer 16MB、`execFile` 不走 shell；`start` stdio ignore，`stop/dispose` SIGKILL | `MF_MAX_PLUGIN_PROCS` |
| `host.net` / `host.ws` | 最多 32 个并发 socket；TCP 连接默认 10s 超时 | `MF_MAX_PLUGIN_SOCKETS` |
| `host.jsenv` | 最多 32 个子环境（2026-12-17 由 16 上调）；子环境内存 64MB；`disposeAll` 随插件 dispose | `MF_MAX_JSENV_ENVS` |
| `host.fs` | 仅插件目录 `<data>/plugins/<id>/files/`；`realpath` + 逐段 `lstat` 拒绝符号链接与越界 | — |
| `host.songs` | `list` limit 1..2000（默认 200）、`search` limit 1..200、`match` 数组 ≤2000 | — |

> 完整逐项说明、历史方案（P0–P3）与待办状态见 [`sandbox-limits-and-plan.md`](./sandbox-limits-and-plan.md)。插件相关环境变量汇总见 `DEVELOPER.md` §8。

---

## 8. 解耦原则与验证方式

**铁律**

1. 核心按能力遍历（`getEnabledByCapability` / `services/pluginAccess.ts` 门面），**禁止写死插件 id / 平台字符串 / 渲染器列表**；`check-core.mts` 规则 B 强制。
2. 内置插件是可信核心实现；外置插件只能经 `host.*` 与沙箱契约交互，拿不到 Node 能力。
3. 新增 host API 必须三处同步（直连宿主 `discovery.ts`、沙箱 `sandbox.ts` 类型与接线、worker 通道 `sandboxWorker.ts`），由 `tests/plugins/hostApiParity.test.ts` 强制。
4. 新增能力/类型只改 `plugins/types.ts` 清单 + `sandbox.ts` 的 `CAP_METHODS`（及必要的 `CAP_PERMISSIONS`）；`discovery.ts` 的 `VALID_TYPES`/`VALID_CAPS` 已由清单派生（过滤内置专用项）。
5. 插件 manifest 新增面向用户文案必须补 `i18n.en`（`check-frontend-plugins.mjs` 校验）。

**验证**

```bash
cd backend && npx tsc --noEmit            # 后端类型检查
cd backend && npx vitest run              # 全量（497 测试文件）
node backend/scripts/run-all-guards.mjs   # 34 项静态守卫（含 check-builtins/check-core 由 ci.yml 的 plugin-spec job 另跑）
node backend/scripts/run-all-guards.mjs --list   # 只列守卫名单
```

- 插件专项测试：`backend/tests/plugins/`（63 文件 / 792 用例，含真实外置插件源码桩 `sandboxPlugins`、`registryCache`、`resourceGovernance`、`manifestLists`、`pluginHotReloadFiles`、`hostApiParity` 等）。
- 内置插件清单校验：`check-builtins.mts`（19/19）；核心越界：`check-core.mts`（扫描 251 文件）。

---

## 9. 历史沿革（Phase 0–6，已完成；仅作背景记录）

> 以下为 2026-08 至 2026-09 的插件化改造里程碑摘要。**现状以 §1–§8 为准**；细节不再随代码更新。

| 阶段 | 内容 | 结果 |
|---|---|---|
| Phase 0+1 | `plugins/types.ts` 统一 manifest / `registry.ts` 注册表 / `builtins.ts` 种子；核心调度、歌词、流兜底、推荐前缀去 `go-music-dl` 硬编码 | 完成（v1.2.x） |
| Phase 2 | importer（QQ/网易云/本地文件三插件）、recommender（每日/本地等）、sync 插件化；`playlistImport` 收敛为能力分发器；核心访问内置插件统一经 `pluginAccess` 门面；`check-core` 白名单清空 | 完成（v1.5.0） |
| Phase 3 | 外置插件目录发现 `discovery.ts`、`validateManifest`、路径白名单 `safeResolve`、`minAppVersion`、id 冲突保护、`seedPluginRows` 播种外置行；引用示例 `examples/plugins/hello-importer` | 完成，但当时仍为 in-process 契约 |
| Phase 4 | QuickJS/WASM 沙箱（v1.3.0 起外置插件真隔离）；`host.*` 受控上下文；权限白名单与执行点；`lyricProvider`/`coverProvider` 注册表（first-match-wins）；`artist-info` 内置插件 | 完成 |
| Phase 5 | `renderer` / `scrobbler` 插件化；`plugin_storage` 通用 KV；`host.comm` 插件间通信 | 完成 |
| Phase 6 | `plugin_registries` + 市场 `registryCatalog` + `installPlugin`；`plugin_health` 健康追踪；外置插件热重载 | 完成 |
| 后续演进 | 懒加载与空闲驱逐、worker 线程（`longRunning` / `longRunningInMain`）、批量任务子进程、`schedules`/`batchParallel` 注入、`plugin_notices`、429 退避与超时细分、安装加固（50MB/无符号链接/原子替换）、市场缓存、`core-*` config-only 插件、`qrLogin` 扫码登录、订阅回显、播放器页模块、`i18n`、健康去抖/熔断 | 持续迭代至 v5.1.27 |
| 2026-12-16 | v5.1.27 插件系统优化整改：registry 表级版本 + 快闸门 + 冻结快照、配置缓存、沙箱参数槽与 raw 比较、资源治理上限、安装/fs 加固、热重载增量、manifest 校验补全；过程台账见 [`插件系统优化整改-任务文档-20261216.md`](./插件系统优化整改-任务文档-20261216.md)，性能方案见 [`性能优化方案-下游链路与插件-20261216.md`](./性能优化方案-下游链路与插件-20261216.md) | 已完成并发布 v5.1.27 |

---

## 10. 关联文档

| 文档 | 内容 |
|---|---|
| [`PLUGIN_DEV.md`](./PLUGIN_DEV.md) | 外置插件开发指南：manifest 全字段、能力→方法表、`host.*` 全表、权限、安全边界、示例、官方外置插件 |
| [`sandbox-limits-and-plan.md`](./sandbox-limits-and-plan.md) | 沙箱限制现状清单 + 历史增强方案（P0–P3）落地状态 |
| [`DEVELOPER.md`](./DEVELOPER.md) | 系统整体架构/目录/数据库/环境变量 |
| [`API.md`](./API.md) | 插件管理及相关 API 端点 |
| [`插件系统优化整改-任务文档-20261216.md`](./插件系统优化整改-任务文档-20261216.md) | v5.1.27 优化整改任务过程台账与验证证据 |
| [`RESEARCH-songloft-plugin-inspiration.md`](./RESEARCH-songloft-plugin-inspiration.md) | songloft 插件架构调研（历史设计参考） |
| `SPEC.md` | 工程契约（批量子进程、渲染器开关契约、导入门禁、换源等铁律） |
