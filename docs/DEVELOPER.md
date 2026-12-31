# MusicFlow 架构与开发指南（DEVELOPER）

> 适用于 **v5.1.x（当前主线，本次校对基线 v5.1.27）**。给想理解、修改、扩展本项目的开发者。
> 与插件相关的架构见 `PLUGIN_ARCHITECTURE.md`，写插件见 `PLUGIN_DEV.md`。
>
> 本文件描述 **main 分支的现状**，不是某个历史版本的快照。发现描述与代码不符时以代码为准，
> 并顺手把这里改对。

## 1. 技术栈与顶层形态

| 层 | 技术 | 说明 |
|---|---|---|
| 后端 | **Hono**（Web 框架）+ **SQLite**（`better-sqlite3` + drizzle-orm） | TypeScript。**单端口对外，但非单进程**（见 §1.1） |
| 前端 | **Vue 3 + Element Plus + Pinia + Vue Router** | Vite 构建，生产由后端托管 dist |
| 沙箱 | **quickjs-emscripten**（WASM QuickJS） | 外置插件隔离，**三层**（主线程 VM / worker 线程 / 批量子进程，见 §1.1） |
| 实时 | **WebSocket**（ws 库） | 播放状态推送 |
| 设备 | **mf-ma sidecar**（Music Assistant + 兼容 shim）+ 渲染器插件台账 | AirPlay / DLNA / Sendspin 的发现与推流由 MA 承担，MF 侧维护设备台账与渲染器插件（见 §1.1、§3.1） |
| 部署 | 单容器镜像（`ghcr.io/ray5378/musicflow` + `ray5378/musicflow`） | 仅 amd64 |

生产部署为**单端口**：后端在 `:46400`，前端构建产物由后端 `serveStatic` 托管；对外同时暴露
原生 API（`/v1/*` + `/rest/api/*` 别名）、OpenSubsonic（`/rest/*`）与 WebSocket（`/ws`）。

### 1.1 进程模型（一主多子 + 外部 MA sidecar）

**主进程**：HTTP/WS 路由、`QueueController` / `PlayerController`（队列语义的单一权威）、dailyScheduler、
插件沙箱主线程 VM（QuickJS）、sharp 封面渲染、MA 客户端与设备台账（`services/ma/*`）。

**额外执行单元**：

| 执行单元 | 生命周期 | 为什么在外 |
|---|---|---|
| 批量子进程（`backend/src/batch/`：scan / daily-jobs / maintenance / plugin-job / 导入 / 匹配 / 下载等） | **一次性**（fork → run → exit；默认全局串行，开 `batchParallel` 的插件可并行） | 峰值内存随退出归还 OS + 外置插件代码不可信（子进程内仍走沙箱代理） |
| 插件 worker 线程（`plugins/sandboxWorker.ts`） | **按需创建**，空闲 5 分钟释放；仅 `manifest.longRunning` 方法路由进入 | 把慢方法计算挪出主线程事件循环（线程隔离，非进程隔离）；worker 下 `host.net/ws/jsenv` 不可用 |
| ffmpeg（解码 / 转码） | 每次任务 | CPU 天然在进程外 |
| **mf-ma sidecar**（Music Assistant 兼容镜像） | 常驻独立容器 | **设备发现 + 音频推流 + 解码/DSP/编码**的唯一后端（`SPEC.md` §1.9）；MF 进程**不再** fork 渲染器子进程，原生渲染器运行时已删除（`check-native-tree-removed.mjs` 守卫） |

> MF 侧设备相关代码只剩：设备台账/视图（`services/ma/{client,devices,airplayDeviceView,dlnaDeviceView,...}.ts`、`services/deviceRegistry/`）与渲染器插件（`services/plugin/renderers/{ma,dlna,airplay,sendspin}.ts`）。
> 判定「该不该独立进程」的历史信号见旧文档 `PROCESS_MODEL_AND_ISOLATION_PLAN.md`（已清理；批量子进程契约以 `SPEC.md` §1.3 为准）。

## 2. 后端目录结构

```
backend/src/
  index.ts            # 入口:初始化顺序(env→db→builtin 插件→官方注册表种子→外置插件→路由→定时器→WS/设备发现)
  i18n.ts / utils/    # i18n、env(环境变量/DATA_DIR/JWT)/logger/errors/...
  data/               # 静态数据/默认配置
  db/
    schema.ts         # drizzle 表定义(权威, 45 张)
    index.ts          # db 实例 + CREATE TABLE IF NOT EXISTS(与 schema 保持双写一致)
  middleware/
    auth.ts           # 鉴权:Bearer(JWT/API Key) / OpenSubsonic u/t/s、u/p / ?token= 全部支持
  routes/
    api/              # 原生 API /v1/*(35 个模块:曲库/播放/插件/设置/每日推荐/在线源/搜索/下载/学习/播放器页等)
    auth/index.ts     # 登录(挂载为 /rest/api/v1/auth/* 别名 + /api/v1/auth/*)
    rest/index.ts     # OpenSubsonic 服务端(51 端点)
    navidrome/        # Navidrome 风格原生 API 别名挂载(薄层)
  services/           # 业务逻辑(路由只做解析/鉴权/响应)
    plugin/           # 内置插件实现与编排(importer/recommender/sync/renderer/core/playerPage/artistInfo...)
                      #   jobRunner / asyncTasks / batchPacer / scheduleFields / tagProvider / core/* / renderers/*
    source/           # 本地/WebDAV 扫描(scan) + online/(在线搜索/匹配/导入/streamFallback)
    player/           # 播放内核:PlayerController / QueueController / UniversalPlayer / PlaybackTracker / preProbeScheduler
    ma/               # MA sidecar 客户端、设备/组/音量台账与视图(subsonicProvider/player/dsp/...)
    deviceRegistry/   # 设备记录与状态表(airplay/dlna/sendspin 记录与音量状态)
    group/            # 播放组(多设备同步)/ 看门狗
    playlist/         # 歌单相关服务
    fetch/            # 下载/洗版/标签修复管线(candidates/upgrade/tagRepair/...)
    playerPage/       # 播放器页模块聚合(内置 client-page / group-page 插件驱动)
    audio/            # 音频分析/转码辅助
    discovery/ / ws/ / flows/ / memory/ / scraper/ / study/ / system/
    lyrics.ts / lyricsStore.ts / lyricsMatch.ts / covers.ts / coverCache.ts / coverImage.ts / proxy.ts / peer.ts ...
    pluginAccess.ts   # 核心访问内置插件实现的门面(按能力取 impl)
  batch/              # 批量子进程:types/jobs/child/runner(fork → ready → run → progress → result/exit)
  plugins/            # 插件框架
    types.ts          # 类型/能力/配置字段清单 + PluginManifest + 各类型接口(单一来源)
    registry.ts       # 注册表/冻结快照/配置缓存/触发器版本 + 按能力遍历
    builtins.ts       # 23 个内置插件清单 + seedPluginRows 幂等落库 + 默认关闭迁移
    discovery.ts      # 外置插件扫描/懒加载/空闲驱逐/validateManifest/权限推导/host.* 实现
    sandbox.ts        # QuickJS 沙箱(CAP_METHODS 白名单、host.* 桥接、参数槽、资源限制)
    sandboxWorker.ts  # 沙箱 worker 线程入口(仅 manifest.longRunning 方法使用)
    host.ts           # 权限白名单 KNOWN_PERMISSIONS(16 项) + 校验 + 内置 host
    storage.ts / comm.ts / health.ts / notices.ts / providers.ts / renderers.ts / scrobblers.ts
    registryCatalog.ts / hotReload.ts / pluginCrypto.ts
```

**内置插件清单（23 个，按类型；全部 `defaultEnabled: true`）**：

| 类型 | 插件 |
|---|---|
| importer（3） | QQ 音乐、网易云、本地文件导入 |
| recommender（5） | 每日推荐、本地推荐、今日漫游（组合歌单）、随机歌曲、本地随机(按平台) |
| sync（1） | 歌单同步 |
| metadata（1） | 标签提供方（`tag-provider`：metadata + cover + lyric provider） |
| renderer（4） | MA、DLNA、AirPlay、Sendspin |
| artist（1） | 歌手信息 |
| playerPage（2） | 客户端页、群组页（内置专用类型） |
| core（6） | 多源组、播放优选、导入命中门禁、换源兜底、预探测、搜索兜底（config-only，逻辑在核心；内置专用类型） |

> `BUILTIN_SOURCE_PLUGINS` 目前为空 —— 在线源（`go-music-dl` / `lx-source` 等）均为外置插件（经 MusicFlow-plugins 仓库分发）。内置插件完整清单与能力映射见 `PLUGIN_ARCHITECTURE.md` §3.2。

## 3. 关键数据流

### 3.1 播放链路（核心）
```
前端/集成 → POST /v1/peers/:peerId/play → services/player/PlayerController
  → 解析歌曲(本地/在线) → 取流地址(本地文件 | 插件 streamUrl | 流兜底)
  → UniversalPlayer 驱动:单设备 或 播放组(group 多设备同步)
  → PlaybackTracker 记历史 → WS /ws 推送状态 → scrobble 插件上报(可选)
```
- **渲染器后端由插件决定**：MA / DLNA / AirPlay / Sendspin 四类渲染器插件（`services/plugin/renderers/*`）；
  设备发现、音频推流与解码统一由 **mf-ma sidecar**（Music Assistant）承担（`SPEC.md` §1.9），
  MF 主进程只维护设备台账/映射（`services/ma/*`）、协议插件与播放编排，**不再运行常驻渲染器子进程**（native 渲染运行时已删除）。
  核心按 `renderer` 能力遍历插件 —— **加设备类型 = 写插件 + MA provider**。
- **"停止" vs "关闭"**：停止=只停当前曲、队列保留；关闭=停止+清空队列（产品语义，勿混）。
- 播放组对 HA 只读，集成不做 GROUPING。

### 3.2 插件链路（能力驱动）
```
核心需要某能力 → getEnabledByCapability("search"|"dailyPlaylist"|...)
  → registry 冻结快照(表级触发器版本 + total_changes 快闸门 + 5s TTL)
  → 按能力遍历启用插件 impl
外置插件(不可信) → 首次调用时懒加载 → QuickJS 沙箱(主线程 VM / longRunning 走 worker 线程)
  → host.* 桥接(权限执行点在 host.ts 白名单) → 信封 { ok, value | error, sandboxCode, hint }
批量任务 → 一次性子进程(fork) → 子进程内重建插件注册表 → 同样经沙箱代理调用
```
- **铁律：核心零平台字符串**。推荐前缀、平台名、providerId、渲染器列表全部来自插件 manifest / 注册表。
- **缓存与失效**：`plugins` 表触发器维护 `plugin_catalog_meta.plugins_version`；`pluginCatalogToken()` 供下游缓存（如 `fetch/candidates.ts`）判定失效；配置读取 `getPluginConfig` 每次返回新解析对象。
- **外置插件治理**：`validateManifest`（id/type/能力/configSchema/permissions/longRunning）→ `derivePermissions` 按能力推导必需权限 → 空闲 10min 驱逐 → 热重载仅增量重载变更插件 → 健康/提醒落 `plugin_health` / `plugin_notices`。
- **资源上限**：单次调用默认 20s（`longRunning` 可放宽至 600000ms）、VM 256MB/栈 1MB、在途 host 调用 256、`host.http` 响应 20MB 且 429 退避、`command` 并发 8、`net/ws` 并发 32、`jsenv` 32 个×64MB（详见 `PLUGIN_ARCHITECTURE.md` §7.4）。

### 3.3 前端数据流
```
Vue 页面 → src/api/(fetch 封装) → /v1/* 或 /rest/api/v1/*(同源) → Pinia store → 组件渲染
WS /ws?token= → 播放状态实时更新(播放中/进度/队列/设备)
```

## 4. 数据库（SQLite，59 张表）

> 构成：`db/schema.ts`（drizzle，权威）**45 张** + 其余由 `db/index.ts` 与各模块 `CREATE TABLE IF NOT EXISTS` 自建（共 59 张），其中**插件相关 6 张**：`plugins`、`plugin_registries`、`plugin_storage`、`plugin_health`、`plugin_notices`、`plugin_catalog_meta`（版本统计以 `grep -rn 'CREATE TABLE' backend/src` 去重后为准）。

| 组 | 表 |
|---|---|
| 用户 | `users`、`user_favorite_songs`、`user_favorite_albums`、`user_favorite_artists`、`user_ratings`、`user_permissions`、`user_play_queues`、`play_history` |
| 曲库 | `artists`、`artist_alias`、`artist_alias_sync`、`albums`、`album_artists`、`songs`、`song_search_text`、`genres`、`media_sources`、`wishes`、`audio_analysis`、`tag_repair_done` |
| 歌单 | `playlists`、`playlist_songs`、`playlist_favorites`、`recommend_pool`、`playlist_cover_claims`、`study_playlist_folders`、`study_playlist_progress` |
| 播放 | `dlna_devices`、`airplay_devices`、`airplay_device_state`、`device_queues`、`local_queues`、`player_groups`、`group_queues`、`player_webhook_tokens`、`player_name_overrides`、`player_prefs`、`player_page_layouts`、`player_dsp_configs`、`player_output_configs`、`sendspin_device_state`、`raw_stream_tokens` |
| 渲染器/权限 | `user_renderer_grants`、`notify_hooks`、`notify_deliveries` |
| 插件 | `plugins`（含 config JSON + enabled）、`plugin_registries`、`plugin_storage`（按 `plugin_id` 隔离 KV）、`plugin_health`、`plugin_notices`、`plugin_catalog_meta` |
| 其他 | `settings`（key/value）、`flows`、`fetch_jobs`、`fetch_download_attempts`、`fetch_library_attempts`、`fetch_upgrade_attempts`、`source_delete_jobs`、`study_progress` |

> **双写约定**：改 `db/schema.ts` 必须同步 `db/index.ts` 的建表 SQL，两者必须一致。
>
> **本项目自用，不写任何向后兼容的迁移代码**：新增字段**直接改 `CREATE TABLE` 语句**，
> 老库自行重建即可 —— `ALTER TABLE ... ADD COLUMN` 的 PRAGMA 探测补列、「旧版字段继承给新字段」
> 这类逻辑**已全部删除，不要再加回来**（不要再维护「手工清 DB 旧字段」流程）。
>
> songs 的 `path` 为 NOT NULL；`INSERT OR IGNORE` 会吞掉约束错误（调试「影响行数 0」时先查约束）。

## 5. 前端目录结构

```
frontend/src/
  api/          # REST 封装(登录/曲库/播放/插件/设置)
  stores/       # Pinia(播放状态/用户/设置)
  router/       # 路由(登录守卫)
  layouts/      # 主布局
  views/        # 页面:Home(首页推荐)/Music(媒体库)/Albums/Artists/Genres/Playlists(含每日推荐)/
                #   Groups(播放组)/Flows/History/Favorites/Settings/admin/(插件管理/用户/数据等)
  components/   # 通用组件(播放条/歌词卡/虚拟滚动列表等)
  composables/  # 组合式函数(WS 订阅/虚拟滚动等)
```

## 6. 鉴权体系（一处打通全部）

`middleware/auth.ts` 统一支持：
- **Bearer JWT**：登录 `POST /api/v1/auth/login`（内部 REST 别名 `/rest/api/v1/auth/login`）拿 `token`（24h）；
- **OpenSubsonic**：`u/t/s`（`t=md5(password+salt)`）、`u/p` 明文、`?token=`（JWT）。
  （长期 API Key 与 `users.api_key*` 列已于 2027-01-01 移除，Web / HA 集成与卡片 / 客户端统一用用户名+密码登录换取 JWT。）

> HA 集成契约（对外兼容）：`/v1/peers*` + `/v1/groups` + `/v1/play` + `/rest/*`(OpenSubsonic)
> + `/rest/api/*`(内部 REST 别名) 代理 + `/ws?token=`。**peers/groups 返回 `{"peers":[]}` 包裹对象**（不是裸数组）——写客户端时注意。

## 7. 常见开发任务速查

| 任务 | 改哪里 |
|---|---|
| 加一个 `/v1` 端点 | `routes/api/index.ts`（鉴权用 `adminMiddleware`） |
| 改 OpenSubsonic 行为 | `routes/rest/index.ts`（失败体用 `fail()`，勿 `ok({error})`） |
| 加数据库表 | `db/schema.ts` + `db/index.ts` 双写 |
| 加插件能力 | 写插件即可（核心零改动）；如需新能力枚举改 `plugins/types.ts` 清单 + `sandbox.ts` 的 `CAP_METHODS`（必要时 `discovery.ts` 的 `CAP_PERMISSIONS`）；`VALID_TYPES`/`VALID_CAPS` 已由清单派生 |
| 改播放行为 | `services/player/PlayerController.ts` / `QueueController.ts` |
| 改 DLNA / AirPlay / Sendspin 投流 | **归 MA**：发现 / 推流 / 同步在 MA provider 侧改；MF 侧只维护台账映射 `services/ma/{devices,airplayDeviceView,dlnaDeviceView}.ts` 与渲染器插件 `services/plugin/renderers/{airplay,dlna,sendspin}.ts`。native 三棵子树已整树删除，反向守卫 `check-native-tree-removed.mjs` 会拦截复活 |
| 新接一个渲染器 | 在 `services/plugin/renderers/` 增插件 + manifest（renderer 能力内置专用）；投流由 MA provider 承担；边界由 CI `check-renderer-plugin-boundary.mjs` 校验 |
| 改批量任务 | `src/batch/{runner,jobs,child}.ts`（一次性子进程，勿改回主进程内联） |
| 改前端播放体验 | `stores/` + `components/` + `views/Groups|Playlists` |
| 开 debug 日志排障 | 前端「设置 → 日志等级」切 `debug`（即时生效，无需重启）；接口 `GET/PUT /rest/api/v1/admin/log-settings` |
| 查 opencode 会话讨论 | `python3 scripts/opencode-session-dump.py --list` / `--latest`；原理与坑见 `docs/OPENCODE_SESSION_HOWTO.md` |

## 8. 环境变量

由 `utils/env.ts` 统一读取的核心项：

| 变量 | 说明 |
|---|---|
| `DATA_DIR` | 数据目录（SQLite 主库 + 歌词/封面/插件）；容器内为 `/app/backend/data` |
| `PORT` | HTTP 监听端口（生产 `46400`） |
| `STATIC_DIR` | 前端构建产物目录（生产由后端 `serveStatic` 托管） |
| `JWT_SECRET` | 留空则首次启动自动生成并保存到数据库 `settings.security.jwt_secret`（重启后稳定）；设置且 ≥32 字符时优先于数据库值 |
| `LOG_LEVEL` | 日志级别初值（`debug`/`info`/`warn`/`error`，默认 `info`）。优先级低于「设置 → 日志等级」里保存的运行期值（存 `settings.log.level`）：容器带了它、而设置项为空时以 env 为准；在设置页保存过则以设置为准。排障请优先用设置页（即时生效、无需重启）。 |
| `PLAY_HISTORY_RETENTION_DAYS` | 播放历史保留天数 |
| `MUSICFLOW_OFFICIAL_REGISTRY` | 插件市场注册表地址覆写（留空关闭官方注册表种子） |
| `MF_PLUGIN_IDLE_EVICT_MS` | 外置插件空闲驱逐阈值（毫秒，默认 600000，下限 60000） |
| `MF_MAX_PLUGIN_PROCS` | 单个插件 `host.command` 并发进程上限（默认 8） |
| `MF_MAX_PLUGIN_SOCKETS` | 单个插件 `host.net` / `host.ws` 并发 socket 上限（默认 32） |
| `MF_MAX_JSENV_ENVS` | 单个插件 `host.jsenv` 子环境数量上限（默认 32） |
| `MF_PLUGIN_HEALTH_RETRY_MS` | `plugin_health` 落库失败重试退避基数（默认 2000ms，上限 60000ms） |
| `MF_PLUGIN_HTTP_429_BASE_MS` | `host.http` 429 指数退避基数（默认 10000ms，上限 10min） |
| `SANDBOX_MEMORY_LIMIT` | 插件沙箱单 VM 内存上限（字节，默认 256MB） |
| `SANDBOX_CPU_IDLE_MS` | 沙箱 CPU 空闲看门狗（毫秒，默认 60000） |
| `SANDBOX_WORKER_DISABLE` | 置 `1` 关闭插件 worker 线程（longRunning 方法回退主线程） |
| `SANDBOX_WORKER_IDLE_MS` | 插件 worker 线程空闲释放时间（毫秒，默认 5 分钟） |
| `MF_HOTRELOAD_NO_FILES_FILTER` | 测试用：关闭热重载对插件 `files/` 私有写入的忽略 |

其余按子系统分布（语义以源码为准）：DLNA/MA（`DLNA_BASE_URL`、`MF_MA_*`）、
转码（`FFMPEG_PATH` / `TRANSCODE_MAX_CONCURRENT` / `TRANSCODE_PIPELINE_MAX_CONCURRENT`）、
封面缓存与代理（`COVER_CACHE_BUDGET_MB` / `COVER_CACHE_IDLE_MINUTES` / `COVER_PROXY_ALLOW_HOSTS` / `COVER_PROXY_ALLOW_PRIVATE`）、
版本注入（`APP_VERSION` / `APP_COMMIT`，由 CI 构建时写入）。

> 容器部署见 `docker-compose.yml`（已给出常用项）；完整清单以 `utils/env.ts` 与各子系统源码为准。

## 9. 排障：跨仓 debug 日志开关一览

播放链路横跨四个仓（后端 / Web 前端 / HA 集成 / 客户端），**任一层断链都会表现为
「拖了没反应」或「进度跳回」**。排障时按下面的表逐层打开 debug，再按 §9.2 的顺序
看日志，就能把断链点定位到具体一层 —— 不必再去猜。

### 9.1 各仓如何打开 debug

| 仓 | 开关 | 生效方式 | 说明 |
|---|---|---|---|
| **MusicFlow 后端** | 前端「设置 → 日志等级」切 `debug`；或 `GET/PUT /rest/api/v1/admin/log-settings` | 即时生效，无需重启 | 落库 `settings["log.level"]`，并同步推给在跑的 sendspin 子进程。`LOG_LEVEL` env 只在设置项为空时兜底（见 §8） |
| **Web 前端** | 无开关：调试行走 `console.debug` | DevTools 控制台级别勾选 **Verbose**（默认 `Default` 看不到） | 仅进度条拖动链路（`stores/player.ts` 的 `[castSeek]` / `[castPoll]`）。真正的服务端行为看后端那条（#4 起） |
| **HA 集成（hass-musicflow）** | `configuration.yaml`: `logger: { logs: { custom_components.musicflow: debug } }` | 需重载 HA 或重启 | 走 HA 标准 logging，无额外开关 |
| **HA 卡片（hass-musicflow-card）** | 浏览器控制台 `localStorage.mfLog = "debug"` 后刷新；或 URL 加 `?mfLog=debug` | 刷新后生效 | 前缀 `[MF card][dbg]`；`?mfLog=debug` 优先级更高，适合临时抓一次 |
| **客户端（MusicFlow-client）** | App 内「设置 → 日志抓取」打开（`Logger.setLoggingEnabled(true)`） | 即时生效 | 默认**全局关闭**；打开后可在 App 内日志查看页导出现场 |

### 9.2 seek / 进度回退：按链路的日志阅读顺序

一次拖动从手指到设备依次经过下列各层，**从上往下读，第一处不出现的日志就是断链点**：

| # | 层 | 关键日志 | 看什么 |
|---|---|---|---|
| 1 | HA 卡片 / Web / 客户端 UI | `[MF card][dbg] 拖动` → `下发 seek` | 手指落点 vs 钳位后目标（差异大 = 尾部余量在起作用，不是 bug） |
| 2 | 卡片 REST 层 | `[MF card][dbg] REST →` / `REST ←` | 命令有没有真的发出去、走 direct 还是 proxy、后端返回什么状态码 |
| 3 | HA 集成 | `[seek] <peer> 收到 position=… 钳制后=…` | 集成是否收到、是否被判非法丢弃、当时 peer 是什么状态 |
| 4 | 后端路由 | `[Peer][seek] 收到 peerId=… kind=… target=…s` | 同一 tid 的多条 = 一个请求链；不同 tid 短时间扎堆且 target 各异 = 前端没收敛住的**重投风暴** |
| 5 | 队列/播放控制器 | `[QueueController][transport]` / `[PlayerController][report]` | 命令有没有进到队列层、设备原始上报值（`uri=` / `opt=` 字段） |
| 6 | 协议层 | `[DLNA][seek]` / `[Sendspin][seek] … 模式=in-proc|fork` | 目标秒数有没有到协议层、sendspin 走哪条实现 |
| 7 | 设备/推流 | `[DLNA][align]` / `[GENA]` / `[Sendspin][stream] seekTo` | 设备是否真落位（`align` 会重试并报最终偏差）；`[GENA]` 会显示设备**用事件把旧位置推回来**——这是「跳回」最常见的真凶 |
| 8 | 回程（进度条被拽回） | `[ws][state]` / `[seek-guard] 丢弃陈旧上报` | 服务端推给前端的权威 position；若卡片/客户端打了 `丢弃陈旧上报`，说明护栏在正常工作，不是 bug |

### 9.3 三个典型现象 → 直接看哪一行

- **拖了完全没反应**：从 #1 往下找第一个缺失的日志。常见断点是 #2（请求没发出，
  网络/CORS）或 #4（`kind` 与你以为的设备类型不符 —— 例如拖的是组但打到了单机）。
- **拖完进度跳回原位**：看 #8。有 `[seek-guard] 丢弃陈旧上报` = 护栏生效、跳回是
  「上报滞后」的正常表现；**没有**该行却仍跳回 = 护栏没拦住（窗口过期 / `reportedAt`
  缺失 / 标记未置上），属真缺陷。
- **拖完无声（DLNA）/ sendspin 拖动后不播**：看 #6 → #7。`[DLNA][align]` 报
  「校准后仍在 Ns」= 设备不支持该位置的 seek；sendspin 侧看到
  `[Sendspin][stream] seekTo … 重起 ffmpeg` 之后没有后续 = 子进程推流没起来。

