// ==================== Unified Plugin Manifest Types ====================
//
// These types describe every plugin kind MusicFlow can load, not just the
// online "source" plugins. The core only ever reasons about capabilities
// (declared in the manifest) — it never references a concrete plugin by name.
//
// A plugin receives a `host` context (see host.ts) instead of importing the
// backend. Provider-style plugins (lyrics/cover/renderer/scrobbler) take that
// context as their first argument so they can log, read config, use storage,
// and talk to other plugins — all through the controlled surface.

import type { PluginHost } from "./host.js";
import type { ProtocolPlayer, RendererHealth } from "../services/player/types.js";

/** 全部插件类型(单一清单:类型与运行时校验都由本数组派生,禁止另写一份)。 */
export const PLUGIN_TYPES = [
  "source",      // online music source (search/stream/...)
  "importer",    // playlist import (URL or file)
  "recommender", // builds/refreshes recommendation playlists
  "sync",        // re-syncs imported playlists
  "lyrics",      // supplies lyrics (lyricProvider)
  "cover",       // supplies cover art (coverProvider)
  "metadata",    // supplies full tag metadata (metadataProvider)
  "renderer",    // casts audio to a device (DLNA / Chromecast / ...)
  "scrobbler",   // reports plays to an external service (Last.fm / ListenBrainz)
  "artist",      // fetches artist info (bio / avatar) from a data source
  "core",        // 服务端内置行为插件(多源组 / 播放优选等,端侧零改动,可开关)
  "playerPage",  // 播放器页模块提供者（客户端 / 群组；不参与播放解析）
] as const;
export type PluginType = (typeof PLUGIN_TYPES)[number];

/** 仅内置插件可用的类型(外置插件 manifest 校验明确拒绝,不给含糊的「非法」)。 */
export const BUILTIN_ONLY_TYPES: readonly PluginType[] = ["core", "playerPage"];

/** Optional abilities a plugin may declare. The core only calls the matching
 *  method when the capability is present. 单一清单:类型与校验都由本数组派生。 */
export const PLUGIN_CAPABILITIES = [
  // ---- source plugins ----
  "search", // online search
  "playlistSearch", // search remote playlists (aggregated across the plugin's platforms)
  "songSearch", // search remote songs (aggregated across the plugin's platforms)
  "artistSearch", // search remote artists
  "albumSearch", // search remote albums
  "recommend", // daily-recommend playlists
  "playlistSongs", // fetch songs of a single remote playlist
  "stream", // build an audio stream URL
  "lyrics", // online lyrics (legacy: a source plugin that also serves lyrics)
  "webRotation", // expire unreferenced web songs (daily-recommend rotation)
  // ---- importer plugins ----
  "playlistImport", // parse a share URL -> remote playlist track list
  "playlistFile", // parse an uploaded playlist file (native export, m3u, ...)
  // ---- recommender plugins ----
  "dailyPlaylist", // build/refresh a scheduled recommendation playlist
  "localPlaylist", // contribute local-library recommendations
  // 本地随机歌单(按平台分组):供首页「本地随机(按平台)」区块调 /v1/local-recommend
  // 动态展示本地库里各平台已入库歌单的随机刷新结果。独立于此前的 recommend(上游)。
  "localPlatformRecommend",
  "comboPlaylist", // merge other recommenders' playlists into a combined one
  "recommendPlaylist", // 通用推荐歌单插件:生成/刷新自身歌单(第三方,如 ListenBrainz)
  // ---- sync plugins ----
  "playlistSync", // re-fetch an imported playlist and rebuild its entries
  "autoMatch", // match unmatched playlist entries against an online source
  // ---- cleanup plugins ----
  "playlistCleanup", // 歌单清理:删除低歌曲数的歌单
  // ---- playlist cover repair (built-in) ----
  "playlistCoverRepair", // 歌单封面修复:按原导入来源重新获取封面,取不到时随机抽取歌单内歌曲封面兜底
  // ---- provider plugins ----
  "lyricProvider", // supplies lyrics via searchLyrics()
  "coverProvider", // supplies cover art via searchCover()
  "metadataProvider", // supplies full tag metadata via searchMetadata()
  "renderer", // casts audio to a device via discover/cast/control
  "scrobbler", // reports playback events via onPlay/onScrobble
  // ---- artist plugins ----
  "artistInfo", // fetches artist bio/avatar via fetchArtistInfo()
  // ---- 交互插件(扫码登录等) ----
  "qrLogin", // 扫码登录:startBind/pollBind/cancelBind 经 POST /v1/plugins/:id/action 门面调用
  // ---- core plugins(服务端内置行为开关,端侧零改动) ----
  "songGroup", // 同曲多源组:匹配/写入 group_id + 序列化输出 groupId/sources
  "importGate", // 导入命中门禁:在线导入/匹配须同时命中标题+歌手+专辑+时长才落库
  "streamFallback", // 换源兜底:播放原链失效时搜索替代源换链(config-only 插件,逻辑在核心)
  "searchFallback", // 搜索兜底:插件搜索空/报错时核心改用其它已启用源插件再试(config-only,逻辑在核心)
  "preProbe",       // 预探测:提前扫出"接下来 N 首已确认可播"的歌(config-only 插件,逻辑在核心)
  "prefetchJudge",  // 预取调度(历史能力名):预取卡片在 core-prefetch(config-only,逻辑在核心;强制启用)
  "contentJudge",   // 内容确定性判官:播放/下载/洗版共用(core-content-judge,config-only,逻辑在核心;强制启用)
  "smartShuffle",   // 智能随机播放:播放历史分层约束洗牌(独立内置插件,可单独启停)
  "playPreference", // 播放优选:首选 Local + local 失败回退平台
  "playerPage",     // 播放器页模块声明(模块 schema + 归一化行;不参与播放解析)
  "runtimeMonitor",  // 运行监控(配置卡片是全局巡检参数;监控逻辑在核心;强制启用)
  "haos",            // HAOS 内置智能家居控制台(配置卡片是 HA 地址/令牌;连接与仪表板逻辑在核心服务)
] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

/** 仅内置使用、外置沙箱无 impl 映射的能力(config-only 核心开关或纯进程内 provider):
 *  外置插件声明它们无法暴露任何方法,校验期直接给出明确拒绝原因。 */
export const BUILTIN_ONLY_CAPABILITIES: readonly PluginCapability[] = [
  "comboPlaylist",
  "metadataProvider",
  "renderer",
  "songGroup",
  "importGate",
  "streamFallback",
  "searchFallback",
  "preProbe",
  "prefetchJudge",
  "contentJudge",
  "smartShuffle",
  "playPreference",
  "playerPage",
  "playlistCoverRepair",
  "runtimeMonitor",
  "haos",
];

/** 允许外置插件声明但沙箱不暴露方法的标记/遗留能力(核心据此做轮换/兼容;
 *  例如 go-music-dl 声明 webRotation 由核心 purge 定时器处理)。 */
export const LEGACY_MARKER_CAPABILITIES: readonly PluginCapability[] = ["lyrics", "webRotation"];

/** `configSchema` 字段 type 的合法取值(与 ConfigField["type"] 一致)。
 *  含前端已支持、官方外置插件在用的别名:`password`(密码输入框,如 go-music-dl/lastfm)
 *  与 `multi-select`(对应 multiselect,如 lastfm/listenbrainz)。校验白名单必须覆盖
 *  这些官方插件实际声明的类型,否则插件会被整份跳过(推荐 provider 缺失)。 */
export const CONFIG_FIELD_TYPES = [
  "text",
  "url",
  "password",
  "number",
  "select",
  "multiselect",
  "multi-select",
  "radio",
  "switch",
  "playlist-multi",
  "candidate-list",
  "text-list",
  "action",
] as const;

export interface ConfigField {
  key: string;
  label: string;
  // playlist-multi:参考歌单多选(本地 + 平台导入歌单,前端渲染为可搜索下拉多选)。
  // candidate-list:推荐榜单列表(每项 {platform,url,name}),前端渲染为可增删替换的编辑行。
  // password:密码输入框;multi-select:multiselect 的兼容别名(前端同样按多选渲染)。
  type: "text" | "url" | "password" | "number" | "select" | "multiselect" | "multi-select" | "radio" | "switch" | "playlist-multi" | "candidate-list" | "text-list" | "action";
  required?: boolean;
  default?: unknown;
  /** number 字段可选取值范围(前端表单 min/max 约束;越界由各配置门面 clamp 兜底)。 */
  min?: number;
  max?: number;
  options?: { label: string; value: string }[];
  help?: string;
  /** action 字段专用:点击按钮 → POST /v1/plugins/:id/action 调用本方法名(如 startBind),
   *  结果(QrPayload)经后端归一化(imageDataUrl)后由前端通用扫码弹窗展示。 */
  action?: string;
  /** action 字段可选静态参数(如 {platform:"qq"}):前端点击按钮时合并进 action 请求的
   *  body.params,与 method 一并透传给插件方法;后端原样转发不解释。用于同一 method
   *  服务多入口(如两平台各自的 startBind 绑定按钮)。 */
  args?: Record<string, string>;
  /** 配置分组标识,前端按此字段将配置项圈入带标题的功能模块框。如 "backend","recommend","keyword","frontend"。 */
  group?: string;
  /** 字段级「恢复默认」开关:text-list 等列表类字段声明 true 且同时给出 default 时,
   *  管理后台渲染「恢复默认」按钮 —— 点击只把 default 回填到当前表单,仍需保存才生效。 */
  resetDefault?: boolean;
}

/** 插件配置字段的单语 i18n 文案(按字段 key 覆盖 manifest 默认文案)。 */
export interface PluginConfigFieldI18n {
  label?: string;
  help?: string;
  /** 选项文案:option value → 本地化 label。缺词时保留 manifest 默认。 */
  options?: Record<string, string>;
}

/** 插件单语 i18n 文案。 */
export interface PluginI18nText {
  name?: string;
  description?: string;
  /** 英文/多语 documentation(详情弹窗「处理逻辑」Markdown);缺省时回退 manifest.documentation。 */
  documentation?: string;
  platformLabels?: Record<string, string>;
  /** 配置分组 key → 标题(优先级高于核心内置分组文案;缺词时回退核心翻译/分组名)。 */
  groups?: Record<string, string>;
  /** 配置分组 key → 标题下方提示文案(可选;未声明的分组不显示)。 */
  groupHints?: Record<string, string>;
  /** 配置项 key → 文案。 */
  fields?: Record<string, PluginConfigFieldI18n>;
}

/** 插件 manifest 内联 i18n 字典(zh / en)。缺词(未声明语言或未声明某 key)自动回退
 *  manifest 默认文案;默认文案即为中文,故 zh 字典可省略、只补 en 即可。 */
export interface PluginI18n {
  zh?: PluginI18nText;
  en?: PluginI18nText;
}

/** 单插件资源上限(2026-12-29,manifest.limits;默认值与绝对上下界见 plugins/sandbox.ts)。 */
export interface PluginLimits {
  /** 单插件 QuickJS 堆上限(MB) */
  memoryMb: number;
  /** 单插件栈上限(KB) */
  stackKb: number;
  /** 交互型调用(非 longRunning)默认墙钟超时(ms) */
  invokeTimeoutMs: number;
  /** manifest.longRunning 声明预算的封顶值(ms) */
  longRunningCapMs: number;
  /** 单次调用内未结算 deferred(在途 host 调用)上限 */
  maxDefers: number;
  /** longRunning 软看门狗:连续无 host 调用完成的判定时长(ms) */
  cpuIdleMs: number;
}

export interface PluginNavEntry {
  id: string;
  path: string;
  icon: string;
  title: string;
  i18n?: { en?: { title?: string } };
  /** 关联的插件配置开关 key(boolean):须为 true 才显示入口(缺省 false)。 */
  configSwitch?: string;
  /** 默认位次(越小越靠前);缺省排在内建管理项之后。 */
  order?: number;
}

export interface PluginManifest {
  id: string; // unique, e.g. "go-music-dl"
  name: string; // display name
  version: string;
  type: PluginType;
  description?: string;
  capabilities: PluginCapability[];
  /** Renderer plugins only: 本插件负责的协议标识(开放字符串)。缺省不过滤,保持旧行为。 */
  protocols?: string[];
  /** Renderer plugins only: 播放器能力位声明(开放集合)。缺省 = 按现状全支持。 */
  playerCapabilities?: RendererCapability[];
  /** Source plugins only: supported platform slugs (netease, qq, ...). */
  platforms?: string[];
  /** Source plugins only: 平台 slug → 展示名 映射(核心展示层读取,不写死平台词典)。
   *  如 { netease: "网易云", qq: "QQ 音乐" }。缺失时回退到 slug 本身。 */
  platformLabels?: Record<string, string>;
  /** Source plugins only: 流兜底搜索的源偏好顺序(数组,越靠前越优先)。
   *  缺失时按插件返回的原始顺序。 */
  sourcePreference?: string[];
  /** recommender 插件专用:每日推荐歌单的标识(TAG),OpenSubsonic 等据此识别
   *  「每日推荐」歌单(原核心直连 DAILY_TAG 常量,现已声明化)。 */
  dailyTag?: string;
  /** recommender 插件专用:该插件在首页展示时对应的固定歌单 id
   *  (如「今日漫游」= pl-daily-roam)。核心按 homePlaylistId 聚合首页固定卡,
   *  不写死任何歌单 id。 */
  homePlaylistId?: string;
  /** recommender 插件专用(可选):多首页卡声明。每项对应首页一张固定卡:id 为
   *  该卡对应的固定歌单 id,name 为卡显示名(位次冲突文案用),showOnHomeKey/
   *  positionKey 为该卡在 configSchema 中对应的开关/位次字段名(各卡独立键,
   *  支持一插件多张卡分别控制显隐与位次)。声明本字段后核心按数组聚合多张首页卡;
   *  仅声明单数 homePlaylistId 时等价于单元素卡(键固定 showOnHome/homePosition,
   *  名称回落插件名),行为完全不变。 */
  homePlaylistIds?: Array<{ id: string; name: string; showOnHomeKey: string; positionKey: string }>;
  /** Source plugins only: prefix used to tag daily-recommend imported playlists. */
  recommendPrefix?: string;
  /** 推荐插件专用(可选，兼容保留字段):「首页推荐被配置关闭」的判定规则 —— 配置项 `key` 的值为
   *  数组时包含 `values` 任一项(或标量等于其中一项)即视为关闭。
   *  旧聚合接口已下线，核心不再读取该字段；保留声明以兼容既有插件 manifest。 */
  recommendDisabledWhen?: { key: string; values: string[] };
  minAppVersion?: string;
  /**
   * 导航栏入口声明(2026-12-30,可插拔导航):
   * 插件自己声明「在左侧导航栏出现的条目」——标题/图标/路由都归插件所有,
   * 核心只负责渲染与用户拖拽排序,不再写死任何插件的菜单项。
   * 仅内置(随主程序发版、页面组件在主包内)插件可声明;外置沙箱插件无页面能力,
   * 加载校验直接拒绝(validateManifest)。前端路由组件映射仍由核心按 path 提供,
   * 但标题/图标/是否显示完全由本声明 + 插件配置开关决定。
   * 字段:
   *  - id: 稳定条目 id(用户排序按它保存;全局唯一,勿改)
   *  - path: 前端路由路径(如 "/haos")
   *  - icon: MfIcon 注册表里的图标名
   *  - title: 默认标题(中文);i18n.en.title 为英文标题
   *  - configSwitch: 关联的插件配置开关 key(boolean);存在时须该配置为 true 才显示入口
   *  - order: 未自定义顺序时的默认位次(越小越靠前)
   */
  navEntry?: PluginNavEntry;
  /** 插件歌单写入策略(合法值仅两值;缺失则宿主桥写歌单被拒绝 fail-closed):
   *  - user-scoped:写声明逻辑歌单 → 快照 + 活跃用户物理副本 + 生成时智能排序;
   *  - shared-source:平台/榜单/账号同步共享歌单(owner=system、公开、sourceUrl 非空)。 */
  playlistPolicy?: "user-scoped" | "shared-source";
  /** 方法级长耗时预算(毫秒):声明的方法在沙箱调用时使用该预算而非默认 15s。
   *  用于拉取平台/外网歌单等慢网络操作(如 go-music-dl 的 runDailyJob/playlistSongs)。
   *  上限 600000(10 分钟),未声明的方法一律维持 INVOKE_TIMEOUT_MS 看门狗。 */
  longRunning?: Record<string, number>;
  /** 插件自定义 cron 定时任务(P2-1,2026-12-29):每条声明一个导出方法 + 5 段 cron
   *  (分 时 日 月 周,服务器本地时区,分钟粒度,零依赖解析见 utils/cron.ts)。
   *  到点由主进程 jobScheduler 调 runPluginJob(method, {}) 入批量子进程执行,复用
   *  同插件串行锁/任务落库(plugin_task_runs)/WS 进度/失败自动重试/熔断。
   *  约束:method 必须是插件导出方法(加载期一致性校验);禁止 runDailyJob(它由每日
   *  定时同步 schedules 通道统一调度,避免同一天重复跑);同插件 jobs[].method 不得重复。
   *  语义:cron 匹配点跨过(含停机/重启跨多个匹配点)只补跑一次;同插件已有任务在跑
   *  时跳过本次(不排队堆积);重启/新装首次观察只登记游标基线不补跑历史匹配点。
   *  例:"jobs": [{ "method": "refreshHotList", "cron": "30 4 * * 1" }] */
  jobs?: Array<{ method: string; cron: string }>;

  /** 资源上限(2026-12-29):默认硬上限见 plugins/sandbox.ts;可在此按插件在绝对范围内
   *  放宽/收紧(memoryMb 内存MB / stackKb 栈KB / invokeTimeoutMs 交互超时ms /
   *  longRunningCapMs 长任务预算封顶ms / maxDefers 在途host调用上限 / cpuIdleMs CPU空闲看门狗ms)。
   *  越界或非法值被 validatePluginLimits 拒绝;SANDBOX_MEMORY_LIMIT 环境变量仍优先于 manifest。 */
  limits?: PluginLimits;
  /** 是否允许参与后台自动匹配/补齐的在线搜索候选(默认 true)。
   *  recommender 类榜单/推荐插件(apple-music / huawei-chart 等)只应服务自己的
   *  榜单/歌单同步与手动搜索,不能当后台每首歌的搜索源:声明 false 或 type=recommender
   *  都会被后台自动匹配候选链排除(手动搜索/手动导入仍可用)。 */
  backgroundMatch?: boolean;
  /** 宿主 host.http 对同一插件的最小请求间隔(毫秒;0/缺省=不限速,上限 10000)。
   *  用于对上游限流敏感的插件(如 Apple Music)做串行节流,避免短时间大量请求触发 429。 */
  httpMinIntervalMs?: number;
  /** recommender 插件专用(可选):本插件 recommendLocal() 结果在核心侧的缓存 TTL
   *  (秒)。>0 时,核心按插件 id 缓存 recommendLocal 返回值,TTL 内直接复用、不再
   *  每次请求都跨沙箱调用(输出只随本地歌单变化的确定性插件应声明此值)。
   *  缺省 / 0 表示不缓存(如内置「本地随机」需每次重洗,不声明)。
   *  核心完全由该字段驱动判定,不写死任何插件名。 */
  recommendCacheTtlSeconds?: number;
  /**
   * 已在 longRunning 里声明预算、但**必须留在主线程**执行的方法名列表。
   *
   * longRunning 一个字段同时承担「放宽预算 + 换软看门狗」和「路由到 worker 线程」
   * 两个语义,而 worker 下 host.jsenv 子环境不可用(sandboxWorker.ts 一律 UNSUPPORTED)。
   * 依赖 jsenv 的插件因此陷入死结:声明 longRunning 就跑不了 jsenv,不声明就只有
   * 20s 墙钟预算(sandbox.ts INVOKE_TIMEOUT_MS)。本字段把两个语义解开 ——
   * 列出的方法照常拿到 longRunning 的预算与软看门狗,但强制留在主线程。
   * 未列入 longRunning 的方法名填在这里无效(仍走默认 20s 预算)。
   */
  longRunningInMain?: string[];
  /** Declared permissions (see host.KNOWN_PERMISSIONS). Unknown perms are
   *  rejected at manifest-validation time. */
  permissions?: string[];
  /** 运行时标注:权限/能力声明的权威来源。
   *  "plugin.json" = 外置插件带 plugin.json 且与 index.js 校验一致;
   *  "index.js" = 裸目录插件(未提供 plugin.json,页面须标注权限清单不完整)。
   *  内置插件不设置该字段。 */
  declaredIn?: "plugin.json" | "index.js";
  /** Metadata (for the admin UI / marketplace). All optional. */
  author?: string;
  homepage?: string;
  license?: string;
  icon?: string; // URL or data-uri
  updateUrl?: string; // self-update source (zip or manifest URL)
  downloadUrl?: string; // canonical download location
  /** Markdown 文档:功能介绍 + 处理逻辑。内置插件随服务端编写;外置插件在
   *  plugin.json 里可选携带。前端插件详情页渲染(无则按能力自动生成说明)。 */
  documentation?: string;
  /** 声明「内置标签来源」的 provider(metadataProvider/coverProvider/lyricProvider)。
   *  核心只认本字段,绝不写死插件名:下载期由它(们)打上的标签会在落盘后写入
   *  「标签修复完成标记」,后续标签修复命中标记即跳过(文件位置/大小/mtime 未变时)。
   *  外置插件默认不声明 → 其提供的标签一律不标记(产品定调 2026-10-16)。 */
  builtinTagSource?: boolean;
  /** Whether the plugin is enabled the first time its row is seeded.
   *
   *  外置插件专用:source 等外置插件缺省关闭(需要 baseUrl 才可用),manifest 可显式
   *  声明默认开启。内置插件永久启用(2026-12-29),播种始终写 enabled=1,忽略本字段。 */
  defaultEnabled?: boolean;
  /** 仅提供播放器页模块、不参与任何播放解析（客户端 / 群组内置插件）。
   *  `getEnabledRendererPlugins` 与播放目标解析必须过滤掉这类插件。 */
  playerPageOnly?: boolean;
  /** Importer plugins only: URL patterns this importer claims (documentation +
   *  admin UI hint; actual routing uses the impl's canHandle()). */
  urlPatterns?: string[];
  /** Drives the admin config form (no more hardcoded baseUrl/sources fields). */
  configSchema: ConfigField[];
  /**
   * 声明「本插件有运行时信息面板」。为 true 时，配置页会在表单上方渲染一个
   * 键值区块，内容来自插件实现的可选方法 `runtimeInfo()`（见 RendererPlugin）。
   *
   * 前端**只看该字段**决定是否渲染，不写死任何插件 id（守卫 check-frontend-plugins
   * 规则1）。典型用途：展示所连接外部服务（如 MA）的版本/连接状态 —— 这类信息
   * 只能运行时探测，不能靠 configSchema 静态声明。
   *
   * 未实现 `runtimeInfo()` 或方法返回空对象时，面板显示「暂无信息」而不报错。
   */
  runtimeInfo?: boolean;
  /** 插件侧 i18n 字典(zh/en):覆盖 name/description/platformLabels/groups 与
   *  configSchema 各字段的 label/help/options 文案。缺词回退默认(中文)文案。
   *  内置与 plugin.json 外置插件皆可声明;前端在渲染配置表单前按当前语言取用。 */
  i18n?: PluginI18n;
  /** 插件自身声明的定时任务能力(由插件 manifest / plugin.json 声明,宿主尊重)。
   *
   *  取值:
   *    - `true`:  声明全部参与 → configSchema 注入 scheduleEnabled + runOnBoot 两个开关;
   *    - `false`: 声明不参与 → 不注入任何开关,调度器也不门控此插件;
   *    - 对象:  按需逐项声明,只有显式标 `true` 的项才会出现在配置页:
   *         { scheduleEnabled: true }               → 只显示「参与每日定时同步」开关;
   *         { runOnBoot: true }                     → 只显示「容器启动时拉取一次」开关;
   *         { scheduleEnabled: true, runOnBoot: true } → 两项都显示;
   *    - 缺省:  宿主按 capabilities 自动推断(声明了 SCHEDULED_CAPS 里的能力就全部注入)。
   *
   *  外置插件在 plugin.json 里设 "schedules": true 即可主动让配置页出现定时开关,
   *  无需依赖宿主硬编码的能力清单;也可按需只开一项。 */
  schedules?: boolean | {
    /** 是否在配置页显示「参与每日定时同步」开关 */
    scheduleEnabled?: boolean;
    /** 是否在配置页显示「容器启动时拉取一次」开关 */
    runOnBoot?: boolean;
  };
}

// ==================== Capability-specific impl contracts ====================

/**
 * 插件「软失败空结果」契约(软失败 = 插件拿不出结果,但**不抛错**)。
 *
 * 形状来源:lx-source 插件内多音源轮切(withFallback) exhausted 时返回的就是这个形状
 * (`{empty:true, message, trace}`),而核心侧此前**没有任何显式类型**约定它 —— 契约只
 * 活在插件实现里,核心只能靠 `result.songs` 不存在隐式推断。这里把它写成显式类型:
 *
 *   - `empty:true` 表示「这是一次显式空结果,插件没抛错」;
 *   - `message` 是给前端直接展示的原因/回退轨迹(如「全部洛雪音源均无结果(3 次回退):…」);
 *   - `trace` 是逐尝试的轨迹段(形如 `["netease(空结果)", "lx-source(403)"]`),调用方按 `>`
 *     拼接成单行展示;**任何插件都可按同构格式产出**,不必各自手写。
 *
 * 核心(services/source/online/searchFallback.ts)只读 `songs` / `empty` / `message` /
 * `trace`,用于「主插件软失败 → 自动改用其它启用源插件再试」(core-search-fallback);
 * 兼容面:老插件不返回 `empty` 字段、只返回 `{songs: []}`,核心同样按空结果处理。
 */
export interface PluginSoftEmptyResult<T = unknown> {
  /** 显式空结果标记(核心据此判定「要不要换下一个插件」)。 */
  empty: boolean;
  /** 可读原因(前端直接展示;软失败时由插件写清失败/回退轨迹)。 */
  message?: string;
  /** 回退轨迹段(形如 `["netease(空结果)", "lx-source(403)"]`)。 */
  trace?: string[];
  /** 结果集(成功时非空;软失败时缺失或空数组,与核心兜底产出的 songs 同形)。 */
  songs?: T[];
  /** 结果来自的具体音源/平台(插件自报,核心不解释语义)。 */
  source?: string;
  /** 扩展字段:核心按原样透传给路由,不逐个字段解释。 */
  [k: string]: unknown;
}

/** A track parsed from a remote playlist (mirrors services/plugin/playlistImport). */
export interface ImportedTrackShape {
  externalId: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
}

export interface ImportedPlaylistShape {
  name: string;
  platform: string;
  coverUrl?: string;
  tracks: ImportedTrackShape[];
}

/** Implemented by `importer` plugins that declare the "playlistImport" capability. */
export interface ImporterPlugin {
  manifest: PluginManifest;
  /** True if this importer recognizes the share URL. */
  canHandle(url: string): boolean;
  /** Fetch and parse the remote playlist. */
  fetchPlaylist(url: string): Promise<ImportedPlaylistShape>;
  /** 可选:轻量只取封面 URL(供歌单封面修复复用,避免为拿封面拉整份曲目)。
   *  返回 null 表示取不到(调用方会走兜底)。 */
  fetchCover?(url: string): Promise<string | null>;
}

/** A remote playlist found via a source plugin's "playlistSearch" capability.
 *  Field shape mirrors the playlist cards produced by go-music-dl
 *  (/music/search?type=playlist and /music/recommend) with zero conversion. */
export interface RemotePlaylistShape {
  id: string;
  source: string; // platform slug (netease, qq, kugou, ...)
  name: string;
  creator?: string;
  cover?: string;
  trackCount?: number | string;
  link?: string;
}

/** Implemented by `source` plugins that declare "playlistSearch".
 *  Aggregated remote-playlist search across the plugin's supported platforms. */
export interface PlaylistSearchPlugin {
  manifest: PluginManifest;
  /** Search remote playlists. `sources` is the platform subset requested by
   *  the caller; empty/absent means search all declared platforms. */
  searchPlaylists(
    config: Record<string, unknown>,
    params: { query: string; sources?: string[] },
  ): Promise<{ playlists: RemotePlaylistShape[] }>;
}

/** A remote song found via a source plugin's "songSearch" capability.
 *  Field shape aligns with OnlineSongResult (services/source/online/types.ts)
 *  so search results can be imported into the library as playable web songs. */
export interface RemoteSongShape {
  id: string;
  source: string; // platform slug (netease, qq, kugou, ...)
  name: string;
  artist: string;
  album?: string;
  duration?: number; // seconds
  cover?: string;
  extra?: Record<string, string> | null;
}

/** A remote artist found via a source plugin's "artistSearch" capability. */
export interface RemoteArtistShape {
  id: string;
  source: string; // platform slug
  name: string;
  avatar?: string; // avatar / cover URL
  link?: string;
  albumCount?: number | string;
  songCount?: number | string;
}

/** A remote album found via a source plugin's "albumSearch" capability. */
export interface RemoteAlbumShape {
  id: string;
  source: string; // platform slug
  name: string;
  artist?: string;
  cover?: string;
  trackCount?: number | string;
  year?: number | string;
  link?: string;
}

/** Implemented by `source` plugins that declare "songSearch". */
export interface SongSearchPlugin {
  manifest: PluginManifest;
  searchSongs(
    config: Record<string, unknown>,
    params: { query: string; sources?: string[] },
  ): Promise<{ songs: RemoteSongShape[] }>;
}

/** Implemented by plugins that declare "artistSearch". */
export interface ArtistSearchPlugin {
  manifest: PluginManifest;
  searchArtists(
    config: Record<string, unknown>,
    params: { query: string; sources?: string[] },
  ): Promise<{ artists: RemoteArtistShape[] }>;
}

/** Implemented by plugins that declare "albumSearch". */
export interface AlbumSearchPlugin {
  manifest: PluginManifest;
  searchAlbums(
    config: Record<string, unknown>,
    params: { query: string; sources?: string[] },
  ): Promise<{ albums: RemoteAlbumShape[] }>;
}

/** Implemented by `importer` plugins that declare the "playlistFile" capability
 *  (parsing an uploaded playlist file rather than a share URL). */
export interface PlaylistFilePlugin {
  manifest: PluginManifest;
  /** True if this importer recognizes the parsed file payload. */
  canHandleFile(raw: unknown): boolean;
  /** Parse the payload into one or more playlists. */
  parseFile(raw: unknown): ImportedPlaylistShape[];
}

/** Implemented by `recommender` plugins that declare "dailyPlaylist". */
export interface RecommenderPlugin {
  manifest: PluginManifest;
  /** Build/refresh this recommender's playlist. Returns a short summary line
   *  for the scheduler log, or null when nothing was done. */
  runDailyJob(): Promise<string | null>;
  // ---- 可选:候选池/生成等参数化能力(路由经 registry 门面调用,核心不直连插件文件) ----
  loadCandidates?(): any[];
  saveCandidates?(candidates: any[]): void;
  pickDailyCandidate?(date?: Date): any;
  /** force=true 跳过当天幂等强制重建;seedSalt 混入随机种子,让同一天重跑内容不同。 */
  generateDailyPlaylist?(date?: Date, opts?: { force?: boolean; seedSalt?: number }): Promise<any>;
  isCandidateBlocked?(c: any): boolean;
  listRecommendPool?(): any[];
  addToRecommendPool?(sourceType: string, sourceId: string, sourceName: string, userId: string): boolean;
  removeFromRecommendPool?(sourceType: string, sourceId: string): boolean;
  isInRecommendPool?(sourceType: string, sourceId: string): boolean;
  /** 首页顶部「每日推荐 + 本地推荐 + 随机歌单」展示张数(由插件配置 homeCount 控制)。 */
  getHomeCount?(): number;
  /** 通用用户级歌单:为指定用户生成/确保其物理副本(进程内直调,DB 幂等)。 */
  generateForUser?(
    userId: string,
    opts?: { logicalId?: string; force?: boolean; deadline?: number; visiting?: Set<string>; depth?: number },
  ): Promise<any>;
  /** 可选:按插件自身规则判定某用户副本是否仍新鲜(如 random-songs 按 refreshMinutes);
   *  未提供时核心按 plugin_playlist_user_state.last_generated_at 是否今日判定。 */
  isUserPlaylistFresh?(logicalId: string, userId: string, nowMs?: number): boolean;
  /** 可选:用户读取其副本时的懒刷新钩子(核心按逻辑 id 通用调用,不写死插件)。 */
  onUserPlaylistRead?(logicalId: string, userId: string): void;
  /** 通用用户级逻辑歌单声明钩子(动态逻辑 id,如类合 pl-kw-*)。 */
  isDeclaredUserPlaylist?(logicalId: string): boolean;
  listDeclaredUserPlaylists?(): string[];
  /** 按插件内部键(如关键词 id)解析其逻辑歌单 id。 */
  logicalPlaylistIdForKey?(key: string): string | null;
}

/** Implemented by `recommender` plugins that declare "comboPlaylist".
 *  Merges the playlists produced by other recommenders into one combined
 *  playlist (e.g. 今日漫游 = 每日推荐 + 本地推荐, deduped). */
export interface ComboPlaylistPlugin {
  manifest: PluginManifest;
  /** Rebuild the combined playlist from its source playlists. */
  runDailyJob(): Promise<string | null>;
  /** force=true 跳过当天幂等强制重建(供手动刷新)。 */
  generateComboPlaylist?(opts?: { force?: boolean }): Promise<any>;
  /** 通用用户级歌单:为指定用户生成/确保其物理副本(进程内直调,DB 幂等;核心 ensureHomePlaylist 调用)。 */
  generateForUser?(
    userId: string,
    opts?: { logicalId?: string; force?: boolean; deadline?: number; visiting?: Set<string>; depth?: number },
  ): Promise<any>;
  /** 可选:按插件自身规则判定某用户副本是否仍新鲜(如 random-songs 按 refreshMinutes);
   *  未提供时核心按 plugin_playlist_user_state.last_generated_at 是否今日判定。 */
  isUserPlaylistFresh?(logicalId: string, userId: string, nowMs?: number): boolean;
  /** 可选:用户读取其副本时的懒刷新钩子(核心按逻辑 id 通用调用,不写死插件)。 */
  onUserPlaylistRead?(logicalId: string, userId: string): void;
}

/** Implemented by `sync` plugins that declare "playlistSync". Called by the
 *  maintenance loop; must never throw (return a summary or null instead). */
export interface SyncPlugin {
  manifest: PluginManifest;
  /** Re-sync everything this plugin owns. Returns a short summary line for the
   *  scheduler log, or null when nothing was done. */
  runSyncJob(): Promise<string | null>;
  // ---- 可选:参数化同步能力(路由经 registry 门面调用,核心不直连插件文件) ----
  syncPlaylist?(playlistId: string, opts?: any): Promise<any>;
  rebuildPlaylistEntries?(playlistId: string, imported: any, opts?: any): Promise<any>;
  refreshPlaylistCounts?(playlistId: string): void;
  exportPlaylistEntries?(playlistId: string): { name: string; tracks: any[] };
  /** 批量导出（兼容保留；export-all 已改为逐歌单流式调用 exportPlaylistEntries）。 */
  exportPlaylistsEntries?(playlistIds: string[]): Array<{ name: string; tracks: any[] }>;
  checkImportCooldown?(userId: string, url: string): boolean;
}

/** Implemented by `recommender` plugins that declare "localPlaylist".
 *  Contributes a date-seeded set of local-library song ids to the daily mix. */
export interface LocalRecommendPlugin {
  manifest: PluginManifest;
  /** Return playable local song ids for today's daily playlist. */
  pickSongs(date?: Date): Promise<{ songIds: string[]; sourceUsers: number; fallback: boolean }>;
  /** 独立生成「每日推荐」歌单(本地口味)。返回一行摘要,或 null(未生成)。 */
  runDailyJob?(): Promise<string | null>;
  /** force=true 跳过当天幂等强制重建;seedSalt 混入随机种子(供手动刷新)。 */
  generateLocalDailyPlaylist?(date?: Date, opts?: { force?: boolean; seedSalt?: number }): Promise<any>;
  /** 通用用户级歌单:为指定用户生成/确保其物理副本。 */
  generateForUser?(
    userId: string,
    opts?: { logicalId?: string; force?: boolean; deadline?: number; visiting?: Set<string>; depth?: number },
  ): Promise<any>;
  /** 可选:按插件自身规则判定某用户副本是否仍新鲜(如 random-songs 按 refreshMinutes);
   *  未提供时核心按 plugin_playlist_user_state.last_generated_at 是否今日判定。 */
  isUserPlaylistFresh?(logicalId: string, userId: string, nowMs?: number): boolean;
  /** 可选:用户读取其副本时的懒刷新钩子(核心按逻辑 id 通用调用,不写死插件)。 */
  onUserPlaylistRead?(logicalId: string, userId: string): void;
}

/** 候选元数据证据（provider 随命中结果返回；内容确定性判官据此核对歌词/封面归属）。
 *  2026-12-26 新增：外置插件不返回证据时按「未验证」处理（不写盘/不落库/不展示在线内容）。 */
export interface ProviderMatchEvidence {
  title?: string;
  artist?: string;
  album?: string;
  /** 候选时长(秒)，用于与判官真实标签锚点做 ±3s 核对。 */
  durationSec?: number;
  /** 命中的平台 slug（qq / netease / kugou / kuwo / 外置自定义）。 */
  platform?: string;
  /** 候选评分（内置 tagProvider 的 match_score，仅观测/排序参考）。 */
  score?: number;
  /** 候选来源 URL / ID（观测用）。 */
  url?: string;
  [key: string]: unknown;
}

/** Implemented by `lyrics` plugins that declare "lyricProvider".
 *  First-match-wins across all enabled lyric providers. */
export interface LyricProviderPlugin {
  manifest: PluginManifest;
  /** Return LRC/plain lyrics for a song, or null if this provider can't.
   *  `match` 必须携带命中候选的元数据证据（标题/歌手/专辑/时长/平台/得分）；
   *  不返回证据的候选按未验证处理，判官链路直接拒绝。 */
  searchLyrics(
    host: PluginHost,
    song: LyricSongInput,
  ): Promise<{ lrc?: string; text?: string; match?: ProviderMatchEvidence } | null>;
}

/** Implemented by `cover` plugins that declare "coverProvider".
 *  First-match-wins across all enabled cover providers. */
export interface CoverProviderPlugin {
  manifest: PluginManifest;
  /** Return a cover URL for a song, or null if this provider can't.
   *  `match` 必须携带命中候选的元数据证据（标题/歌手/专辑/时长/平台/得分）；
   *  不返回证据的候选按未验证处理，判官链路直接拒绝。 */
  searchCover(
    host: PluginHost,
    song: LyricSongInput,
  ): Promise<{ url?: string; match?: ProviderMatchEvidence } | null>;
}

/** A song's full tag metadata as returned by a `metadataProvider` plugin.
 *  Every field is optional — the plugin returns only what it could match, and
 *  the core fills only the tags that are still missing downstream. */
export interface SongMetadata {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  track?: number;
  trackTotal?: number;
  /** 碟号 / 总碟数：核心**已不再写入成品**（成品文件不留 DISCNUMBER/DISCTOTAL，
   *  产品定调 2026-10-17，见 services/fetch/tagWriter.ts 文件头【碟号纪律】）；
   *  字段保留仅作 provider 契约兼容，核心会忽略返回值。 */
  disc?: number;
  discTotal?: number;
  year?: number | string;
  genre?: string;
  /** 平台声明时长(秒),供核心做时长一致性校验。 */
  duration?: number;
  /** 命中的平台 slug(仅用于日志/观测,核心不据此分支)。 */
  platform?: string;
  /** 命中候选的元数据证据；未提供时核心以返回的 title/artist/album/duration/platform 作为证据。 */
  match?: ProviderMatchEvidence;
}

/** Implemented by `metadata` plugins that declare "metadataProvider".
 *  First-match-wins across all enabled metadata providers. */
export interface MetadataProviderPlugin {
  manifest: PluginManifest;
  /** Return the matched tag metadata for a song, or null if this provider can't. */
  searchMetadata(host: PluginHost, song: LyricSongInput): Promise<SongMetadata | null>;
  /** 专辑多平台一致判定(可选):本地专辑值「无法自证」(空/占位/纯符号)时,
   *  并发查多个平台,仅当**至少 2 个不同平台**报同一专辑名时返回该值。
   *  返回 null = 无一致结果(调用方自行决定回退策略)。 */
  searchAlbumConsensus?(
    host: PluginHost,
    song: LyricSongInput,
  ): Promise<{ album: string; platforms: string[] } | null>;
}

/** A discovered / controllable playback device (renderer). */
export interface RendererDevice {
  id: string;
  name: string;
  type: string; // "dlna" | "chromecast" | ...
  available: boolean;
  /** Optional vendor metadata (manufacturer, model, volume support, ...). */
  meta?: Record<string, any>;
}

/** 渲染器协议标识(组播 group 不在此列:仍由核心 createGroupProtocolPlayer 直连)。
 *
 *  阶段 5.1 起**开放为 string**:新增协议只加插件 + `manifest.protocols` 声明,
 *  核心不再维护封闭联合。`KNOWN_RENDERER_PROTOCOLS` 仅供诊断/测试,不是白名单。 */
export type RendererProtocol = string;

/** 已知内置协议(诊断/测试用;不是白名单,第三方协议不受此限)。 */
export const KNOWN_RENDERER_PROTOCOLS = ["airplay", "dlna", "sendspin"] as const;

/** 渲染器**播放器**能力位(开放字符串集合,对齐 MA `PlayerFeature`)。
 *  未声明 = 按现状全支持;核心应在调用可选操作前查能力位,不按协议名分支。 */
export type RendererCapability =
  | "play"
  | "pause"
  | "seek"
  | "volume"
  | "mute"
  | "next_previous"
  | "set_members"
  | "accurate_time"
  | "gapless"
  | (string & {});

/** 音频管道通道声明(由插件自述;核心据此渲染开关,不硬编码协议)。
 *  设置键由核心统一拼成 `pipeline.<key>`,插件只声明标识与文案。 */
export interface PipelineChannelDecl {
  /** 通道标识(进设置库键名,一旦发布不可改名)。 */
  key: string;
  /** 开关标签的 i18n key。 */
  labelKey: string;
  /** 面板展示顺序。 */
  order: number;
}

/** 设备级配置下拉选项(阶段 5.7 契约)。 */
export interface DeviceConfigOption {
  value: string;
  label: string;
}

/** 设备级配置字段(阶段 5.7 契约;前后端唯一口径)。
 *  - `string` 文本 / `number` 数值 / `boolean` 开关 / `select` 下拉;
 *  - `min`/`max` 仅 number 生效,`options` 仅 select 生效;
 *  - 未声明 schema 的插件 = 不支持设备级配置。 */
export interface DeviceConfigField {
  key: string;
  label: string;
  type: "string" | "number" | "boolean" | "select";
  required?: boolean;
  options?: DeviceConfigOption[];
  default?: unknown;
  min?: number;
  max?: number;
  description?: string;
}

/** Implemented by `renderer` plugins that declare "renderer". */
export interface RendererPlugin {
  manifest: PluginManifest;
  /** 本插件对应的音频管道通道(可选;缺省 = 不出现通道开关)。 */
  pipelineChannel?: PipelineChannelDecl;
  /** 参与「音频管道单设备回退」的设备清单(可选;未实现 = 不参与)。 */
  pipelineFallbackDevices?(): { deviceId: string; name: string }[];
  /** Enumerate currently available devices. */
  discover(): Promise<RendererDevice[]>;
  /**
   * 主动触发一次设备发现(可选;「重新扫描播放器」用)。
   * 返回本轮可见设备数;未实现 = 该插件不支持扫描,统一扫描入口会跳过它。
   */
  scan?(): Promise<number>;
  /**
   * 由插件包办播放器实例化(阶段 0 起;见 docs/renderer-plugin-migration-plan.md §2.7a)。
   * 必须**同步**返回:禁止 async / Promise;非本插件协议或非本插件设备一律返回 null。
   * 每次调用必须新建实例,禁止缓存(播放器持有会话状态)。
   */
  createPlayer?(protocol: RendererProtocol, deviceId: string): ProtocolPlayer | null;

  /**
   * 设备级健康(优先于 `ProtocolPlayer.getHealth`)。未实现 = 未知。
   * 返回 null 也表示「本插件不知道」,核心不展示 health。
   */
  getDeviceHealth?(deviceId: string): RendererHealth | null | Promise<RendererHealth | null>;

  // ==================== 阶段 5.4:生命周期(全部可选,缺省 no-op) ====================
  /**
   * 插件加载钩子。**未实现 = 不调用**;实现只做自己的资源准备,不得改变现有起播时序。
   * 挂载点 = 注册表 registerPlugin(内置/外置插件注册的唯一漏斗)。
   */
  init?(): void | Promise<void>;
  /** 插件卸载钩子。未实现 = 不调用;不得改变现有停用/删除流程的时序。 */
  unload?(): void | Promise<void>;
  /** 设备被启用(禁用→启用)时通知 provider。未实现 = 不调用。 */
  onDeviceEnabled?(deviceId: string): void | Promise<void>;
  /** 设备被禁用时通知 provider。未实现 = 不调用。 */
  onDeviceDisabled?(deviceId: string): void | Promise<void>;
  /** 设备档案被删除时通知 provider 释放播放器/会话。未实现 = 不调用。 */
  removePlayer?(deviceId: string): void | Promise<void>;

  // ==================== 阶段 5.7:设备级配置(可选,缺省 = 不支持) ====================
  /** 设备级配置表单。未声明 = 不支持(前端零新增字段)。 */
  getDeviceConfigSchema?(protocol: RendererProtocol, deviceId: string): DeviceConfigField[];
  /** 配置保存后即时生效(成功路径恰好调用一次;异常不阻断保存)。 */
  onConfigChanged?(deviceId: string, cfg: Record<string, unknown>): void | Promise<void>;

  // ---- 播放器页模块：协议实现留在插件里，核心只做编排 ----
  /** 该渲染器提供的播放器页模块(标题/权限/动作 schema)。 */
  playerPageModules?(ctx: PlayerPageContext): PlayerPageModuleSchema[];
  /** 按模块返回已归一化的行(动作 URL 已解析)。 */
  playerPageRows?(moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] | Promise<PlayerPageRow[]>;
  /** 触发该模块的设备发现,返回本轮可见设备数。 */
  playerPageScan?(moduleId: string, ctx: PlayerPageContext): Promise<number>;

  /**
   * 运行时信息（可选；对应 manifest.runtimeInfo）。配置页打开时由
   * `GET /v1/plugins/:id/runtime` 调用，返回值按「键值对」渲染成只读区块。
   *
   * 约定：
   *   - 返回扁平对象，value 只放 string / number / boolean（前端直显）；
   *   - 失败不要 throw（会让整个面板变「获取失败」）—— 把错误作为一条信息返回，
   *     例如 `{ 连接状态: "未连接", 错误: "ECONNREFUSED" }`；
   *   - 绝不能有副作用（配置页每次打开都会调）。
   */
  runtimeInfo?(): Promise<Record<string, string | number | boolean>>;
}

/** Implemented by `scrobbler` plugins that declare "scrobbler". */
export interface ScrobblerPlugin {
  manifest: PluginManifest;
  /** Called when a track starts playing. */
  onPlay?(host: PluginHost, event: ScrobbleEvent): Promise<void>;
  /** Called when a track has been played past the scrobble threshold. */
  onScrobble?(host: PluginHost, event: ScrobbleEvent): Promise<void>;
}

/** Playback event passed to scrobblers. */
export interface ScrobbleEvent {
  songId: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  playedAt: string; // ISO timestamp
}

// ==================== 播放器页模块契约 ====================

/** 播放器页请求上下文:权限在服务端算好,插件不查询权限表。 */
export interface PlayerPageContext {
  userId: string;
  isAdmin: boolean;
  /** 调用方上报的临时端 ID(本机行过滤用)。 */
  clientId?: string | null;
  perms: { use: boolean; manage: boolean };
}

export interface PlayerPageFieldSchema {
  key: string;
  labelKey: string;
  type: "text" | "number" | "select" | "switch" | "password" | "readonly";
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  /** 静态选项(与 optionsKey 二选一;后端已本地化时用 labelKey)。 */
  options?: { labelKey: string; value: string | number }[];
  /** 动态选项键:壳调用 GET /v1/player-page/options/:key 拉取(如群组成员候选)。 */
  optionsKey?: string;
  /** 多选(select 专用)。 */
  multiple?: boolean;
  defaultValue?: unknown;
  maxlength?: number;
  inputmode?: "text" | "numeric" | "decimal";
  /** 前端原生校验正则(仅用于即时提示;服务端仍是唯一判据)。 */
  pattern?: string;
  placeholderKey?: string;
  helpKey?: string;
  /** 数字字段专用：弹窗内显示「归零」按钮的 i18n key。 */
  resetKey?: string;
}

export interface PlayerPageActionSchema {
  key: string;
  labelKey: string;
  icon: string;
  variant?: "default" | "primary" | "danger";
  /** 非空 = 先弹确认框。 */
  confirmKey?: string;
  /** 弹窗字段(与 request 二选一或并用:字段值经 `{{key}}` 替换进 url/body)。 */
  dialog?: { titleKey: string; fields: PlayerPageFieldSchema[] };
  /** 服务端已归一化的通用弹窗组件(壳内零协议字面量)。 */
  component?: "audio-output";
  /** 组件入参(如 { peerIds, title } / { clientId })。 */
  componentProps?: Record<string, unknown>;
  /** 行级客户端动作:壳调用既有 store 方法,不发请求。 */
  clientAction?: "switch-peer" | "rename-peer" | "copy-text";
  /** 按钮置灰（如群组无在线成员时禁用「切换到群组」）。 */
  disabled?: boolean;
  /** 动作请求;clientAction 存在时可省略。 */
  request?: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    url: string;
    body?: Record<string, unknown>;
  };
  /** 错误码 → i18n key(缺省用通用错误文案)。 */
  errorKeyMap?: Record<string, string>;
  successKey?: string;
  /** 缺省 true。 */
  refreshRows?: boolean;
}

export interface PlayerPageRow {
  key: string;
  title: string;
  subtitle?: string;
  /** 副标题的 i18n key(优先于 subtitle;用于平台名等需要本地化的文案)。 */
  subtitleKey?: string;
  subtitleParams?: Record<string, unknown>;
  icon: string;
  available: boolean;
  disabled?: boolean;
  renamed?: boolean;
  /** 本机行专用:peerId(壳渲染隐藏开关并用其调用 setPeerHidden)。 */
  peerId?: string;
  tags: {
    textKey?: string;
    text?: string;
    type: "info" | "success" | "warning" | "danger";
    /** textKey 的插值参数(如在线台数 {count})。 */
    textParams?: Record<string, unknown>;
  }[];
  actions: PlayerPageActionSchema[];
  /** card 布局专用:成员/汇总行。 */
  children?: PlayerPageRow[];
}

export interface PlayerPageModuleSchema {
  /** 模块 id(内置约定 local | dlna | airplay | sendspin | group)。 */
  id: string;
  /** 由注册中心回填(插件不需要自己写)。 */
  pluginId?: string;
  titleKey: string;
  noteKey?: string;
  /** noteKey 的插值参数(如 ws 地址)。 */
  noteParams?: Record<string, unknown>;
  emptyKey: string;
  icon: string;
  order: number;
  /** 模块级权限:renderer.use / renderer.manage;缺省 = 登录即可见。 */
  permission?: string;
  supportsScan: boolean;
  /** 卡片可见时的静默刷新间隔(ms;缺省不轮询)。用于设备 API 连接态等易陈旧信息。 */
  pollMs?: number;
  layout: "list" | "card";
  /** 由注册中心回填:`/v1/player-page/modules/<id>/rows`。 */
  rowsUrl?: string;
  moduleActions: PlayerPageActionSchema[];
}

/** 显式 `playerPage` 插件(客户端 / 群组)。行数据由插件按当前状态生成,
 *  壳不做任何条件判断 —— 「按钮何时出现」= 插件只下发适用的 action。 */
export interface PlayerPagePlugin {
  manifest: PluginManifest;
  /** 本插件对应的音频管道通道(如「客户端」= 本机/Web 出流通道)。 */
  pipelineChannel?: PipelineChannelDecl;
  modules(ctx: PlayerPageContext): PlayerPageModuleSchema[];
  rows(moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] | Promise<PlayerPageRow[]>;
  /** 动态选项(如群组成员候选):key 全局唯一,未命中返回 undefined。 */
  options?(key: string, ctx: PlayerPageContext): unknown | Promise<unknown>;
  /** 模块扫描(可选;未实现 = 该模块不可扫描)。 */
  scan?(moduleId: string, ctx: PlayerPageContext): Promise<number>;
}

/** Minimal song shape the lyrics/cover subsystems need from a DB song row. */
export interface LyricSongInput {
  url?: string | null;
  duration?: number | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  source?: string | null;
  extra?: Record<string, any> | null;
}
