# MusicFlow 外置插件开发指南（PLUGIN\_DEV）

> 适用版本：MusicFlow **沙箱运行时（QuickJS/WASM）1.3.0+**；核心按 `manifest.capabilities` 分发，**不写死任何插件名**。
> 当前主项目主线 **v5.1.x**（本次校对基线 **v5.1.27**；沙箱运行时自 1.3.0 起，`longRunning` 需后端 ≥ 1.7.39，`longRunningInMain` 需 ≥ 4.0.76）；配套实例插件 `go-music-dl` 需后端 **≥ 1.7.39**。
> 目标：教你自己写一个 drop-in 插件，丢进 `data/plugins/<id>/` 即可被后端加载，**无需改任何核心代码**。

***

## 1. 插件放在哪

后端启动时（`initDatabase()` 之后）会扫描：

```
<data>/plugins/<your-plugin-id>/index.js
（可选：<data>/plugins/<your-plugin-id>/plugin.json —— 市场/校验用的 manifest 副本）
```

`<data>` 的位置由环境变量决定：

- 默认：`backend/data/`（即项目 backend 目录下的 `data/`）

- 或 `DATA_DIR` 环境变量指定的任意目录：`$DATA_DIR/plugins/<id>/index.js`

> 仓库里 `examples/plugins/hello-importer/index.js` 是一个可复制的参考实现。**它不在** **`data/plugins`** **下，所以不会被自动加载**——请把它整体复制到 `data/plugins/` 再启用。

**热重载**：修改 `data/plugins/<id>/` 下的文件后，后端会自动重新发现该插件——旧的 QuickJS 沙箱被释放、新代码重新加载，无需重启（见 §11）。

***

## 2. 插件 = 运行在 QuickJS 沙箱里的纯 JS

外置插件**不再**是 ES Module。它在独立的 QuickJS 虚拟机（WASM）里运行，只能拿到标准 JS（外加沙箱注入的 `URL` / `URLSearchParams` / `btoa` / `atob` 兼容层）。插件文件必须定义全局对象：

```js
globalThis.__mfPlugin = {
  manifest: { /* 自描述元数据 */ },
  create(host) { /* 返回 impl 对象 */ },
};
```

- `manifest`：告诉核心「我是谁、我会什么、需要什么配置、要什么权限」。

- `create(host)`：核心注入受控上下文 `host`（见 §6），插件用它闭包构造 `impl`——真正干活的函数集合。

**插件拿不到 Node 的任何能力**：没有 `import`/`require`/`fetch`/`fs`/`process`。网络只能走 `host.http` / `host.net` / `host.ws`（均自带超时与权限点），存储走 `host.storage`，文件走 `host.fs`（限插件目录），日志走 `host.log`。`permissions` 在宿主函数调用点强制执行——不再只是契约，是真实的运行时边界。

> 沙箱内**不要使用** `eval` / `new Function`：QuickJS 里它们即便可用也**触达不到宿主**（沙箱内没有可逃逸的宿主对象），且**核心并不做源码扫描拦截** —— 这条是约定而非运行时防线。

***

## 3. Manifest 字段（必填 + 选填）

| 字段                                                       | 必填 | 说明                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | -- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                                     | ✅  | 全局唯一，正则 `^[a-zA-Z0-9][a-zA-Z0-9-]*$`，且必须与目录名一致。                                                                                                                                                                                                                                                                    |
| `name`                                                   | ✅  | 展示名（插件页显示）。                                                                                                                                                                                                                                                                                                        |
| `version`                                                | ✅  | 插件版本，语义化版本串。**必须与 plugin.json 的 version 一致**，否则拒绝加载。                                                                                                                                                                                                                                                               |
| `type`                                                   | ✅  | `"source" \| "importer" \| "recommender" \| "sync" \| "lyrics" \| "cover" \| "metadata" \| "renderer" \| "scrobbler" \| "artist" \| "core" \| "playerPage"` 之一。`core` 与 `playerPage` 为**内置专用类型**（`BUILTIN_ONLY_TYPES`），外置插件声明会被 `validateManifest` 直接拒绝；`core` 为服务端内置行为开关（配置面在插件、逻辑在核心），`playerPage` 为播放器页模块提供者。 |
| `capabilities`                                           | ✅  | 非空数组，声明本插件提供的能力（见 §4，**沙箱据此白名单暴露 impl 方法**）。外置插件**不可声明内置专用能力**（`BUILTIN_ONLY_CAPABILITIES`：`comboPlaylist` `metadataProvider` `renderer` `songGroup` `importGate` `streamFallback` `searchFallback` `preProbe` `playPreference` `playerPage`）；遗留标记能力 `lyrics` / `webRotation` 仅保留兼容语义，声明不暴露方法。 |
| `configSchema`                                           | ✅  | 数组（可为空 `[]`）。描述插件配置项，自动渲染成插件页表单；校验规则：字段 `key` 非空且唯一、`type` ∈ 13 种字段类型（见 §3.1；含官方插件在用的 `password` 与 `multi-select`）。 |
| `description`                                            | ⬜  | 描述。                                                                                                                                                                                                                                                                                                                |
| `i18n` ⭐                                                 | ⬜  | **插件侧 i18n 字典**：`{ zh?, en? }`，按界面语言覆盖 `name / description / platformLabels / groups / configSchema` 各字段的 `label / help / options` 文案（见 §3.4）。默认文案即中文，故 **zh 可省略、只须补 en**；未声明语言或缺词自动回退默认文案，完全向后兼容。                                                                                                                 |
| `permissions`                                            | ⬜  | 字符串数组，声明本插件需要的权限（见 §6）。不声明则无受控能力可用。                                                                                                                                                                                                                                                                                |
| `platforms`                                              | ⬜  | 字符串数组，用于前端提示（如 `["qq"]`）。                                                                                                                                                                                                                                                                                          |
| `urlPatterns`                                            | ⬜  | importer 插件专用：认领的分享链接 URL 模式（文档 + 管理端提示；实际路由用 impl 的 `canHandle()`）。                                                                                                                                                                                                                                               |
| `recommendPrefix`                                        | ⬜  | source 插件专用：每日推荐歌单 URL 前缀。                                                                                                                                                                                                                                                                                         |
| `recommendDisabledWhen` | ⬜ | 推荐类插件专用：首页推荐被配置关闭的判定规则 `{ key, values }` —— 配置项 `key` 为数组时包含 `values` 任一项（或标量等于其中一项）即视为关闭。核心据此在 `GET /v1/recommend` 同步返回 `{ channels: [], disabled: true }`（不显示「后台准备中」占位、不进入失败退避）；插件也可在 `recommend()` 运行时返回 `{ channels: [], disabled: true }` 表达同一语义。 |
| `dailyTag`                                               | ⬜  | recommender 插件专用：每日推荐歌单标识 TAG（OpenSubsonic 等据此识别「今日推荐」）。                                                                                                                                                                                                                                                           |
| `homePlaylistId`                                         | ⬜  | recommender 插件专用：该插件在首页展示时对应的固定歌单 id（如「ListenBrainz」=`pl-lb-recommend`）。声明后插件才有资格参与「首页固定卡」自治（见 §4.3「首页固定卡」）。                                                                                                                                                                                                             |
| `platformLabels`                                         | ⬜  | source 插件专用：平台 slug → 展示名 映射（如 `{ netease: "网易云", qq: "QQ 音乐" }`）。核心搜索结果据此显示平台中文名，**不再内置平台词典**——新增平台只需在插件里加一项。                                                                                                                                                                                                     |
| `sourcePreference`                                       | ⬜  | source 插件专用：流兜底搜索的源排序偏好数组（越靠前越优先）。核心按此对兜底候选排序，缺省按插件返回顺序。                                                                                                                                                                                                                                                           |
| `minAppVersion`                                          | ⬜  | 要求的最低 App 版本；低于此版本会被跳过（沙箱运行时自 **1.3.0** 起）。                                                                                                                                                                                                                                                                        |
| `longRunning`                                            | ⬜  | 方法级长耗时预算（毫秒）：`{ methodName: ms }`。声明的方法在沙箱调用时使用该预算（**上限 600000 = 10 分钟**），否则维持默认 **20s** 看门狗（`INVOKE_TIMEOUT_MS`）。用于拉取平台/外网歌单等慢网络操作（如 `go-music-dl` 的 `runDailyJob`/`playlistSongs`）。需后端 **≥ 1.7.39** 才生效，老后端会静默退化到其默认预算（旧版 15s）并可能超时。**同时自动**在配置页注入「允许并行执行」开关（`batchParallel`，默认关，见 §3.3）：关 → 本插件的批量任务始终参与全局队列串行执行；开 → 被计入全局并发上限，可与其它开启该开关的插件并行执行。 |
| `longRunningInMain`                                      | ⬜  | **已声明在 `longRunning` 里、但必须留在主线程执行**的方法名数组。`longRunning` 一个字段同时承担「放宽预算 + 软看门狗（await 网络不计时）」与「路由到 worker 线程」两个语义，而 worker 下 `host.jsenv` 子环境不可用（一律 UNSUPPORTED）——依赖 jsenv 的插件（如需要嵌套执行第三方脚本的音源插件）因此死结：声明 `longRunning` 就跑不了 jsenv，不声明就只有默认墙钟预算且 await 网络也计时。本字段把两个语义解开：列出的方法照常拿到 `longRunning` 的预算与软看门狗，但强制走主线程 `this.invoke`；未列入 `longRunning` 的方法名填在这里**无效**（仍走默认预算，不会凭空放宽）。当它覆盖了全部 `longRunning` 键时，该插件**不再创建 worker 线程**。需后端 **≥ 4.0.76**，老后端忽略该字段（行为同未声明，longRunning 照旧路由 worker）。 |
| `schedules`                                              | ⬜  | **定时能力声明**。指示本插件是否参与「每日定时同步 / 容器启动补拉」两条自动调度管线（见 §3.2）。取值 `true` / `false` / 对象 / 缺省（缺省按能力自动推断）。**涉及歌单能力的插件应显式声明它**。                                                                                                                                                                                                |
| `jobs`                                                   | ⬜  | **插件自定义 cron 定时**：`[{ method, cron }]`，`cron` 为标准 5 段（分 时 日 月 周，服务器本地时区，分钟粒度，自研零依赖解析器，不支持 `?` `L` `W` `#` 与名称别名，列表/区间/步长 `*` `*/n` `a-b` `a-b/n` `a/n` 均支持）。调度器每 60s tick：同一 `(pluginId, method)` 在两个 tick 之间跨过至少一个匹配分钟点触发一次 `runPluginJob`，停机跨多个匹配点只补跑一次，首次观察只登记基线不触发；同插件已有任务在跑则跳过；只调度已启用插件。`method` 必须由 `create(host)` 实际返回（加载期 fail-fast），且**禁止 `runDailyJob`**（由 `schedules` 每日管线统一调度）；同一 jobs 数组内 `method` 不得重复。见 §12.6。 |
| `documentation`                                          | ⬜  | **Markdown 字符串**，插件详情页的「功能介绍 + 处理逻辑」说明（用户点「详情」看到的内容）。建议每个插件都写：功能一句话 + 处理逻辑（数据来源 / 触发时机 / 边界）。未提供时前端按能力自动生成通用说明。                                                                                                                                                                                                    |
| `author` / `homepage` / `icon` / `license` / `updateUrl` | ⬜  | 元数据，市场页展示。                                                                                                                                                                                                                                                                                                         |
| `defaultEnabled`                                         | ⬜  | 插件首次播种时的默认启用状态，**仅外置插件有效**：外置插件**缺省为 `false`**（装入后需用户手动开启）；manifest 可显式声明 `true`（如官方榜单/图表类插件）。内置插件永久启用（2026-12-29 起无插件级开关，播种恒为 `enabled=1`，忽略本字段）。 |
| `protocols`                                              | ⬜  | renderer 插件专用：本插件负责的协议标识（开放字符串数组，如 `["dlna"]`）；缺省不过滤（保持旧行为）。 |
| `playerCapabilities`                                     | ⬜  | renderer 插件专用：播放器能力位声明（`RendererCapability` 开放集合，如切换曲目/暂停/音量/进度）；缺省 = 按现状全支持。 |
| `builtinTagSource`                                       | ⬜  | 元数据/封面/歌词 provider 专用：声明自身为「内置标签来源」。核心只认本字段（不写死插件名）：由它下载期写入的标签会在落盘后记入「标签修复完成标记」，后续标签修复命中标记即跳过。外置插件默认不声明。 |
| `recommendCacheTtlSeconds`                               | ⬜  | recommender 插件专用：核心侧 `recommendLocal()` 结果按插件 id 的缓存 TTL（秒）。>0 时 TTL 内复用、不再每次跨沙箱；缺省/0 表示不缓存（如内置「本地随机」每次重洗）。                                                                                                                                                              |
| `homePlaylistIds`                                        | ⬜  | recommender 插件专用（可选）：多首页卡声明 `[{ id, name, showOnHomeKey, positionKey }]`；`id` 为固定歌单 id，`name` 为卡名，`showOnHomeKey`/`positionKey` 为该卡在 `configSchema` 中对应的显隐/位次字段名。仅声明单数 `homePlaylistId` 时等价于单元素卡。                                                                                                                                     |
| `playerPageOnly`                                         | ⬜  | 仅提供播放器页模块、不参与任何播放解析的插件（客户端/群组内置）声明为 `true`；`getEnabledRendererPlugins` 与播放目标解析会过滤掉这类插件（见 `PLUGIN_ARCHITECTURE.md` §1 / §6）。                                                                                                                                                    |
| `downloadUrl`                                            | ⬜  | 插件安装包/规范下载地址（元数据，市场与 `installPlugin(downloadUrl)` 使用）。                                                                                                                                                                                                                                                       |

> 发布到官方市场的插件，`plugin.json` 与 `index.js` 里的 manifest **必须逐字段一致**（`check.mjs` 会校验 id/version/capabilities）。

### 3.1 `configSchema` 字段结构

```js
{ key: "token", label: "访问令牌", type: "text", required: false, default: "", help: "可选" }
```

`type` 可选：`"text" | "url" | "password" | "number" | "select" | "multiselect" | "multi-select" | "radio" | "switch" | "playlist-multi" | "candidate-list" | "text-list" | "action"`。
`password` 渲染为密码输入框（如 go-music-dl 的登录密码、lastfm 的 apiKey）；`multi-select` 是 `multiselect` 的兼容别名（前端同样按多选渲染，如 lastfm/listenbrainz）。
`select/multiselect/radio` 需提供 `options: [{ label, value }]`。

- `playlist-multi`：本地 + 平台导入歌单多选（可搜索），常用于「参考歌单」类配置（如本地推荐的 sourcePlaylists）。值 = 歌单 id 数组。

- `candidate-list`：可增删替换的编辑行列表（每项 `{ platform, url, name? }`），用于「推荐榜单」类配置（如每日推荐的 candidates）。值 = 对象数组。

- `action`：按钮字段，点击后由前端调 `POST /v1/plugins/:id/action`（body `{ method, params? }`）触发本字段 `action` 指定的插件方法（如扫码登录的 `startBind`）。按钮文案 = 字段 `label`（manifest/i18n 驱动，核心不写死任何插件）。门禁：插件 `capabilities` 须含 `qrLogin`、method 须在白名单（`startBind/pollBind/cancelBind`）内、且插件真实实现了该方法。`startBind` 返回 `QrPayload { kind: "image"|"url"|"text", value, ttlSec, pollIntervalMs, sessionKey }`，后端归一化出 `imageDataUrl`（image 透传；url/text 用内置零依赖 QR 编码器生成 SVG data URL，ecc "M" + border 4；编码失败 → `null` 且保留 `value`，前端降级为可点击链接/文本）。

### 3.2 定时能力声明（`schedules`）—— 涉及歌单能力的插件**必读**

> **规则**：凡是会**自动同步 / 生成 / 拉取歌单**的插件，都应参与宿主的两条自动调度管线，并在插件清单里**声明这一能力**。宿主据此往你的配置页注入两个开关（归入「**定时同步**」分组的「参与每日定时同步」与「容器启动时拉取一次」），用户可在插件配置页关闭某条管线，或让某插件只在容器启动时补拉。

两条自动管线（由 `backend/src/batch/jobs.ts` 的 `runSyncPipeline(gate)` / `maintenanceGated(gate)` 门控）：

| 管线         | 触发时机                           | 门控开关                                      | 默认  |
| ---------- | ------------------------------ | ----------------------------------------- | --- |
| **每日定时同步** | 每天定点（默认 `03:00`，可在「首页推荐」定时设置改） | `scheduleEnabled`（`true`=参与，`false`=跳过此行） | 参与  |
| **容器启动补拉** | 每次 MusicFlow 启动/重启后            | `runOnBoot`（`true`=补拉一次）                  | 不补拉 |

两个开关**手动刷新不受影响**——「立即刷新」按钮 / `POST /rest/api/v1/recommend/refresh` 永远可用，不会被这两个开关挡掉。

#### `schedules` 的取值方式

| 取值                                           | 效果                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| `true`                                       | 两个开关（`scheduleEnabled` + `runOnBoot`）都注入配置页。                                |
| `false`                                      | 不注入任何开关，调度器也**不会**把它纳入两条管线。                                                 |
| `{ scheduleEnabled: true }`                  | 只显示「参与每日定时同步」开关。                                                            |
| `{ runOnBoot: true }`                        | 只显示「容器启动时拉取一次」开关。                                                           |
| `{ scheduleEnabled: true, runOnBoot: true }` | 两个开关都显示。                                                                    |
| **缺省（推荐）**                                   | 宿主按 `capabilities` **自动推断**：只要插件声明了下述任一**歌单能力**，就自动注入两个开关，无需手写 `schedules`。 |

> **涉及歌单能力 = 命中以下** **`SCHEDULED_CAPS`** **名单中的任一项**（`backend/src/services/plugin/scheduleFields.ts`）：
> `dailyPlaylist` / `localPlaylist` / `recommendPlaylist` / `localPlatformRecommend` / `comboPlaylist` / `playlistCleanup` / `recommend` / `webRotation` / `playlistSync` / `playlistImport` / `playlistFile` / `artistInfo`。
> 即：每日推荐、本地推荐、通用推荐、本地随机(按平台)、组合歌单、歌单清理、在线源每日推荐同步(`recommend`)、网页歌轮换(`webRotation`)、歌单再同步(`playlistSync`)、歌单导入(`playlistImport`/`playlistFile`)、歌手资料抓取(`artistInfo`)。
>
> 只要命中任一，缺省即可让配置页出现这两个开关——**这就是「所有歌单配置页面都接入定时能力而不用担心漏插件」的实现方式**：注入发生在注册的唯一漏斗 `registerPlugin()`（`backend/src/plugins/registry.ts` → `withScheduleFields`），**内置与外置沙箱插件统一走这一条路**，不靠逐个插件手写。

超时/自动推断之外，**外置插件想在** **`plugin.json`** **里显式声明**时，加一行即可（无需改 `index.js`，发现流程会把它合并进沙箱 manifest）：

```jsonc
// plugins/<id>/plugin.json
{
  "id": "my-playlist",
  "capabilities": ["playlistSync"],
  "schedules": true   // 或 { "scheduleEnabled": true, "runOnBoot": true } / false
}
```

> `schedules` 只影响**配置页是否出现开关 + 调度器是否门控**；它不会替你决定歌单能力的有无——该跑的业务方法（`runDailyJob` / `runSyncJob` 等）仍然由 `capabilities` 决定是否暴露。**能力与方法成对声明、能力 +** **`schedules`** **成对声明**，两者都是让插件按预期工作的前提。

#### 3.2.1 插件自定义 cron 定时同步（`syncCronEnabled` / `syncCronExpr`）—— 与全局每日定时任务**不是一回事**

> 宿主还支持**插件自己的 cron 定时**：插件在 `configSchema` 里声明下面两个配置键后，用户在插件配置页填表达式并打开开关，宿主调度器到点调用该插件的 `runDailyJob()`。
>
> **它与 §3.2 的全局「每日定时同步」完全独立**：不是同一个调度器，不受系统设置里的全局时刻 / 总开关（`daily_recommend_enabled` / `daily_recommend_time`）控制，也不替代、不联动插件的 `scheduleEnabled` / `runOnBoot`；同一分钟撞车时由 `runPluginJob` 的同插件串行锁跳过第二次（warn 日志，不排队）。

| 配置键 | 类型 | 默认 | 说明 |
| ------ | ---- | ---- | ---- |
| `syncCronEnabled` | `switch` | `false` | 是否开启本插件自己的 cron 定时；关闭时该路调度完全不生效 |
| `syncCronExpr` | `text` | 无（初始为空） | 标准 5 段 cron（分 时 日 月 周，服务器本地时区，分钟粒度）；仅在 `syncCronEnabled=true` 时生效 |

- **表达式规范**：复用 `backend/src/utils/cron.ts`，支持 `*`、`*/n`、`a`、`a-b`、`a-b/n`、`a/n`、逗号列表、周 `7`→`0`；**不支持** `?` `L` `W` `#` 与英文别名；日（DOM）与周（DOW）同时受限时取「或」语义（Vixie）。
- **调度语义**：复用 P2-1 `jobScheduler`（每 60s tick、`plugin_job_state` 游标、`runPluginJob` 通道）：
  - 游标键为 `(pluginId, "runDailyJob")`；`manifest.jobs` 禁止 `runDailyJob`，两路互不冲突；
  - 首次开启（无游标）只登记基线，不立即触发；到点调用 `runPluginJob(pluginId, "runDailyJob", {})`，复用串行锁、任务落库（`plugin_task_runs`）、失败自动重试、熔断与全局 FIFO 批量子进程；
  - **关闭开关**：清掉游标，重新打开后首轮只登记基线，**不补跑**关闭期间的匹配点；
  - **服务器停机**：重启后 `(last_fired_at, now]` 内跨过匹配点只补跑一次（与 P2-1 一致）；
  - **同插件在跑**：跳过本次（warn），不排队；表达式为空/非法：warn 跳过并清游标（保存时也会被拦截，见下）；
  - 只调度已启用插件；未声明这两个配置键的插件零开销跳过。
- **保存校验**（`backend/src/plugins/configHooks.ts` 通用前置钩子，不绑定插件 id）：`syncCronEnabled=true` 但表达式为空 → 400；表达式非空但非法 → 400 并返回具体原因；开关关闭且未填 → 正常保存。
- **旧后端兼容**：新字段在旧后端只是普通配置项（不会触发），因此声明它们不需要提升 `minAppVersion`。
- **i18n**：`label` / `help` 的英文文案放 `i18n.en.fields.<key>`；`group: "schedule"` 中文由核心映射为「定时同步」，英文可在 `i18n.en.groups.schedule` 声明 `Scheduling`。

```jsonc
// plugins/<id>/plugin.json（index.js manifest 同步一份）
{
  "key": "syncCronEnabled",
  "label": "启用自定义 cron 定时同步",
  "type": "switch",
  "group": "schedule",
  "default": false,
  "help": "打开后按下方 cron 表达式定时执行本插件的同步。这是本插件自己的定时，与系统设置里的「每日定时同步」全局任务相互独立：不受其执行时刻和总开关影响，也不替代原来的「参与每日定时同步」开关。默认关闭。"
},
{
  "key": "syncCronExpr",
  "label": "cron 表达式（自定义定时）",
  "type": "text",
  "group": "schedule",
  "help": "标准 5 段 cron：分 时 日 月 周（服务器本地时区，分钟粒度）。例：0 4 * * *（每天 04:00）。支持 *、*/n、a、a-b、a-b/n 和逗号列表；不支持 ? L W # 与英文别名。仅在上方开关打开后生效；保存时会校验，非法表达式无法保存。"
}
```

### 3.3 并行执行声明 —— 批量任务并发

> 宿主把所有批量任务（同步/导入/推荐/匹配/清理/刮削）收进**全局队列**，默认并发上限 = 1（FIFO 串行，全部任务排队）。**只要插件参与批量任务队列**（声明了 `SCHEDULED_CAPS` 中的任一能力（见 §3.2 清单），或声明了 `longRunning`），宿主就在配置页自动注入「允许并行执行」开关（键 `batchParallel`，默认**关**）：
>
> - **关（默认）**：本插件的批量任务始终参与全局队列串行执行，不提升并发。
>
> - **开**：本插件被计入全局并发上限，可与**其它开启本开关的插件**并行执行（批量任务跑在独立子进程/worker，利用多核，更快但 CPU 占用更高）。
>
> 与 §3.2 `schedules` 同源的批量能力清单收口，注入发生在注册唯一漏斗 `registerPlugin()`（→ `withBatchParallelField`），**内置与外置插件统一覆盖**，无需手写；是否声明 `longRunning` 只影响该插件有没有独立 worker 线程（线程隔离），**不影响开关是否出现**。开关切换无需重启，保存即生效（`batchPacer` 并发上限实时联动，幂等）。

### 3.4 插件侧 i18n 字典（`i18n`）—— 界面语言下的多语文案

> 默认文案即中文，故插件只需在 `i18n.en` 里**补英文**；前端按当前界面语言（`zh-CN` / `en-US`）取用，未覆盖的关键字（含中文小语种）自动回退 manifest 默认文案。缺声明语言（如只写了 `en`）或缺 `key` 同样回退默认——**完全向后兼容**，老插件不写 `i18n` 走纯默认。

```js
{
  type: "source",
  name: "示例源",                      // 可作为 en 缺失时的回退文案
  description: "默认(中文)描述",
  configSchema: [{ key: "apiKey", label: "密钥", type: "text", help: "必填" }],
  i18n: {
    en: {
      name: "Example Source",
      description: "English description",
      platformLabels: { netease: "Netease", qq: "QQ Music" }, // source 插件平台映射
      groups: { schedule: "Scheduling", backend: "Backend" }, // 覆盖配置分组标题
      fields: {
        apiKey: { label: "API Key", help: "Required" },
        // 带 options 的字段可按 option value 覆盖单项文案
        platform: { label: "Platform", options: { netease: "Netease", qq: "QQ Music" } },
      },
    },
  },
}
```

- `i18n.zh` 可选（默认即中文），多用于把**某个外置插件原本的英文默认文案**翻回中文；内置插件一般只写 `en`。

- 分组标题优先级：`i18n.groups[key]` > 核心内置分组翻译 > 分组名 key。

- 前端取用逻辑在 `frontend/src/utils/pluginI18n.ts`（`resolvePluginI18n` / `resolveField` / `localName` / `localDesc`），随 `i18n.global.locale` 响应式重算，切换语言即时更新配置表单。

- 字段合并保留 `key / type / default / group` 等非文案字段，仅覆盖 `label / help / options`。

***

## 4. 能力（capabilities）→ impl 方法：沙箱**白名单**暴露

> ⚠️ **这是最容易踩的坑，务必先读这一段。**
>
> 外置插件沙箱在 `makeImpl()` 阶段，**只从** **`manifest.capabilities`** **派生 impl 对象**：对每个声明的 capability，把 `CAP_METHODS[cap]`（见 `backend/src/plugins/sandbox.ts`）里的方法列出，再与 `create(host)` 实际返回的方法取交集。**未声明某 capability，对应方法就不会出现在 impl 上。**
>
> 后果：
>
> - **播放类插件必须声明** **`stream`** **capability**，否则 `impl` 上没有 `streamUrl`，核心在 `/rest/stream-remote` 调用 `cfg.provider.streamUrl(...)` 会抛 **`streamUrl is not a function`**（`catch` 后返回「streamUrl is not a function」），前端/HA 卡片「搜索即播」直接失败。
>
> - 同样的规则适用于所有 capability：声明 `lyricProvider` 才有 `searchLyrics`，声明 `recommendPlaylist` 才有 `runDailyJob`，声明 `albumSearch` 才有 `searchAlbums`，依此类推。
>
> - **测试桩也受此约束**：任何要验证播放（`stream-remote` / 在线源「搜索即播」）的桩插件，`manifest.capabilities` 必须包含 `stream`，且 `create(host)` 必须返回 `streamUrl`。忘记声明会得到「is not a function」这种令人困惑的报错，而不是「插件未实现」。
>
> 校验脚本 `scripts/check.mjs` 会反向检查「有方法但没声明能力」并警告，但**不会**拦截「声明了能力但方法因 capability 缺失而没暴露」——那只在运行时表现为调用失败。所以：能力与方法必须成对声明。
>
> 另有三个**非能力**入口同样会被 `makeImpl` 暴露（无需声明 capability）：`health`（可选自检）、`runtimeInfo`（`manifest.runtimeInfo=true` 时）、以及 **`manifest.jobs[].method`**（插件自定义 cron 定时，见 §12.6；方法必须实际实现，否则加载期直接拒绝）。
>
> **内置专用能力**（`BUILTIN_ONLY_CAPABILITIES`）：`comboPlaylist` `metadataProvider` `renderer` `songGroup` `importGate` `streamFallback` `searchFallback` `preProbe` `playPreference` `playerPage` —— 外置插件声明即被 `validateManifest` 拒绝（这些能力的实现由内置插件 + 核心提供）。**遗留标记能力**：`lyrics` / `webRotation`（`LEGACY_MARKER_CAPABILITIES`）不在 `CAP_METHODS` 中，声明不会暴露任何方法（歌词请改用 `lyricProvider`）。

### 4.0 通用调用约定

- **方法签名注意**：`source` 系方法（search\*/recommend/playlistSongs/streamUrl）核心以 `(config, …)` 调用，`config` 即时刷新。
- 只有 **`searchLyrics` / `searchCover` / `onPlay` / `onScrobble`** 这四个方法核心以 `(host, …)` 调用，沙箱门面按 `STRIP_HOST_FIRST`（`sandbox.ts`）**剥掉第一个 host 参数**——插件侧用 `create(host)` 闭包捕获的 `host`（始终实时）即可。
- **其余方法（含 `artistInfo` 的 `fetchArtistInfo`）核心直接以业务参数调用**（如 `fetchArtistInfo(name)`），**不会**传 host。

- **同步方法**：`streamUrl` / `canHandle` / `canHandleFile` 是纯同步的（构造 URL / 判断 URL 是否可处理），**不得发起网络**；`resolveStream` / `inspectSong` 为异步可选方法（声明 `stream` 后暴露）。

- **批量/慢方法**：拉取平台/外网的方法（如 `runDailyJob` / `playlistSongs` / `searchPlaylists` / `searchAlbums` / `searchSongs`）应在 `manifest.longRunning` 声明预算（需后端 ≥ 1.7.39）。

- **`search*`** **系列参数**：`(config, { query, sources? })`，`sources` 是调用方指定的平台子集，空/缺省表示搜全部已声明平台。

### 4.1 `source` 类型（在线音乐源）—— 搜索/推荐/播放

| capability       | impl 方法                                                                               | 说明                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `search`         | `search(config, params)` → `{ songs: OnlineSongResult[] }`                            | 统一/兼容搜索入口（go-music-dl 等仍声明）。                                                           |
| `songSearch`     | `searchSongs(config, {query, sources?})` → `{ songs: RemoteSongShape[] }`             | **歌曲搜索**（核心 `/v1/song-search` 实际调用）。                                                   |
| `albumSearch`    | `searchAlbums(config, {query, sources?})` → `{ albums: RemoteAlbumShape[] }`          | **专辑搜索**（核心 `/v1/album-search`；HA 卡片也走此）。                                              |
| `artistSearch`   | `searchArtists(config, {query, sources?})` → `{ artists: RemoteArtistShape[] }`       | 歌手搜索。                                                                                  |
| `playlistSearch` | `searchPlaylists(config, {query, sources?})` → `{ playlists: RemotePlaylistShape[] }` | **歌单搜索**（核心 `/v1/playlist-search`）。                                                    |
| `recommend`      | `recommend(config)` → `{ channels: [...] }`                                           | 每日推荐频道。                                                                                |
| `playlistSongs`  | `playlistSongs(config, source, id)` → `{ songs, name }`                               | 拉取单个远程歌单的歌曲。                                                                           |
| `stream`         | `streamUrl(config, song, range?)` → **string（纯同步）**；可选 `resolveStream(config, songLike)` → `Promise<string>`（纯 stream 源按平台 ID 直查直链，兜底跨插件换源/下载取链用）；可选 `inspectSong(config, songLike)`（探测候选可用性/元信息，未实现时核心静默降级） | 构造可播流地址；`streamUrl` **不发起网络**。`resolveStream`/`inspectSong` 为异步可选入口，声明 `stream` 即一并暴露 |
| `lyrics`         | —（**遗留标记能力**，`CAP_METHODS` 无此映射，声明不会暴露任何方法）                       | ⚠️ 已废弃路径；请改用 `lyricProvider` → `searchLyrics`（见 §4.5）。 |
| `webRotation`    | （由核心 purge 逻辑触发，无需方法）                                                                 | 回收不再被引用的 web 歌曲/封面。                                                                    |
| `qrLogin`        | `startBind(params?) → QrPayload`；`pollBind(params, {sessionKey}) → {code: 801\|802\|800, ...}`；`cancelBind(params, {sessionKey})` | 扫码登录：后端 `POST /v1/plugins/:id/action` 门面调用（三道门禁：capability 声明 + 方法白名单 + makeImpl 实存）。`startBind` 返回 `{kind:"image"\|"url"\|"text", value, ttlSec, pollIntervalMs, sessionKey}`，后端归一化出 `imageDataUrl`，前端通用扫码弹窗直显（零编码逻辑）。 |

`OnlineSongResult` / `RemoteSongShape` = `{ id, source, name/title?, artist, album, duration, cover, extra? }`。
`RemoteAlbumShape` = `{ id, source, name, artist?, cover?, trackCount?, year?, link? }`。
`RemotePlaylistShape` = `{ id, source, name, creator?, cover?, trackCount?, link? }`。

> **`albumSearch`** **实现要点**（血泪教训）：核心按 `albumSearch` 能力路由到 `searchAlbums`，但**前端/HA 卡片的专辑 DOM 结构是** **`<li class="album-card" data-*>`**（与歌曲卡片同构），不是 `<div class="album-card">`。解析器必须同时匹配 `<li class="album-card">` 与 `<div class="album-card">`，并优先读 `data-*` 属性（`id/source/name/artist/cover/trackCount/link`），按 `source:id` 去重，跳过 `source==="local"`。只匹配 `<div>` 会得到 0 条结果，表现为「插件专辑在 HA 卡片和主项目都搜不到」。

### 4.2 `importer` 类型（歌单导入）

| capability       | impl 方法                                                                               |
| ---------------- | ------------------------------------------------------------------------------------- |
| `playlistImport` | `canHandle(url): boolean`（同步）+ `fetchPlaylist(url): Promise<ImportedPlaylistShape>`   |
| `playlistFile`   | `canHandleFile(raw): boolean`（同步）+ `parseFile(raw): Promise<ImportedPlaylistShape[]>` |

`ImportedPlaylistShape` = `{ name, platform, coverUrl?, tracks: ImportedTrackShape[] }`。

### 4.3 `recommender` 类型（每日 / 固定推荐歌单）

| capability          | impl 方法                                                                                     | 调度角色                            |
| ------------------- | ------------------------------------------------------------------------------------------- | ------------------------------- |
| `dailyPlaylist`     | `runDailyJob(): Promise<string\|null>`（可选 `generateDailyPlaylist(date?, {force,seedSalt})`） | 每日推荐（如 `pl-daily-today`）        |
| `localPlaylist`     | `runDailyJob(): Promise<string\|null>`（可选 `generateLocalDailyPlaylist(...)`）                | 本地推荐（如 `pl-daily-local`）        |
| `comboPlaylist`     | `runDailyJob(): Promise<string\|null>`（可选 `generateComboPlaylist({force})`）                 | 组合歌单（如 `pl-daily-roam`，合并前两者去重） |
| `recommendPlaylist` | `runDailyJob(opts?): Promise<string\|null>`                                                 | **通用推荐歌单（第三方插件自管）**             |
| `localPlatformRecommend` | `runDailyJob(): Promise<string\|null>`（可选 `recommendLocal(...)`）                                     | 本地随机(按平台)，首页动态分区数据源（如 `pl-local-platform-*`） |
| `playlistCleanup`   | `runDailyJob(): Promise<string\|null>`                                                      | 歌单清理（删除低歌曲数歌单）                  |

> `recommendPlaylist` 与上面三个内置调度类的区别：它是**给外置插件用的通用推荐入口**——插件自己拥有并维护一张固定歌单（通过 `manifest.homePlaylistId` 声明，如 `pl-lb-recommend`），核心不关心其内容来源。go-music-dl（私人歌单）与 listenbrainz（协同过滤推荐）都走这个 capability。`runDailyJob` 返回摘要行或 `null`（无操作）；手动刷新 `POST /v1/recommend/refresh` 传 `pluginId` 会以 `force` 强制重跑（走后端异步任务通道）。

调度顺序（内置三类）：`dailyPlaylist` → `localPlaylist` → `comboPlaylist`（组合歌单依赖前两者产物，必须最后跑）。`recommendPlaylist` 与它们并行参与每日调度与首页固定卡。

#### 首页固定卡（推荐插件自治）

推荐插件可通过 manifest 声明参与「首页顶部固定展示」：

- `manifest.homePlaylistId`：该插件在首页展示时对应的固定歌单 id（核心按此聚合，不写死歌单 id）。

- `configSchema` 声明两个配置项（插件设置页自动渲染）：

  - `showOnHome`（`switch`，默认 false）——是否显示在首页顶部；

  - `homePosition`（`number`，默认 0）——首页固定位次（1 起；0 = 未固定）。

- 核心经 `GET /v1/recommend/home-cards` 按位次排序返回固定卡列表；保存插件配置（`PUT /v1/plugins/:id`）或启用插件时，若位次与其它「显示在首页」的插件重复 → 400 拒绝并提示占用者。

内置 `daily-recommend` / `local-recommend` / `daily-roam` 是推荐类的参考实现；外置 `go-music-dl` / `listenbrainz` 通过 `recommendPlaylist` + `homePlaylistId` 接入同一套机制。

### 4.4 `sync` 类型（歌单同步）

| capability     | impl 方法                               |
| -------------- | ------------------------------------- |
| `playlistSync` | `runSyncJob(): Promise<string\|null>` |
| `autoMatch`    | （复用 `search` 方法作在线匹配源）                |

### 4.5 `lyricProvider`（歌词提供方）

| capability      | impl 方法                                                              |
| --------------- | -------------------------------------------------------------------- |
| `lyricProvider` | `searchLyrics(song): Promise<{ lrc?, text?, match? } \| null>` |

first-match-wins（首个返回非空结果的胜出；抛错被记入健康追踪后跳过）。

**内容确定性判官证据契约（2026-12-26 起）**：`match` 是可选字段，用于描述命中候选的元数据
`{ title?, artist?, album?, durationSec?, platform?, score?, url? }`。核心在写入歌词前会用音频判官
`realTags` 锚点核对 `match` 的标题/歌手/时长与歌词内容（占位文本、行数下限、`[ti:]`/`[ar:]` 头、
时间戳上界）。**外置插件不返回 `match` 时按未验证处理**（不写盘、不落库、不返回展示）；请尽量
返回候选自身的标题/歌手/专辑/时长。内置 `tag-provider` 已完整返回证据。

### 4.6 `coverProvider`（封面提供方）

| capability      | impl 方法                                                     |
| --------------- | ----------------------------------------------------------- |
| `coverProvider` | `searchCover(song): Promise<{ url?, match? } \| null>` |

**证据契约**：`match` 同上（封面还需 `album` 与锚点专辑对齐）。不返回 `match` 的封面候选按未验证
处理，不会被下载缓存或写库。内置 `tag-provider` 已完整返回证据。

### 4.7 `renderer`（设备投屏）

| capability | impl 方法                                                                                |
| ---------- | -------------------------------------------------------------------------------------- |
| `renderer` | `discover(): Promise<RendererDevice[]>` + `cast(deviceId, songId)` + 可选 `control(...)` |

> **渲染器仍仅内置可用**：沙箱 `CAP_METHODS` 没有 `renderer` 行（见 §4.11），外置插件声明 `renderer` 不会暴露任何方法。播放器工厂 `createPlayer(protocol, deviceId)` 只对内建渲染器插件（airplay / dlna / sendspin）生效：必须**同步**返回、不得缓存实例、非本插件协议或设备返回 `null`；`cast` / `control` 保留为兼容契约，播放主链路不再使用。

### 4.8 `scrobbler`（播放上报）

| capability  | impl 方法                                     |
| ----------- | ------------------------------------------- |
| `scrobbler` | 可选 `onPlay(event)` + 可选 `onScrobble(event)` |

`ScrobbleEvent` = `{ songId, title, artist, album?, duration?, playedAt }`。回调抛错会记入健康面板。

### 4.9 `artist`（歌手资料）

| capability   | impl 方法                                                                          |
| ------------ | -------------------------------------------------------------------------------- |
| `artistInfo` | `fetchArtistInfo(name): Promise<{ name, platform, coverArtUrl?, bio? } \| null>` |

first-match-wins（首个返回非空结果的胜出）。封面下载与数据库持久化由核心完成，插件只负责抓取返回纯数据。参考实现：内置 `artist-info`。

### 4.10 `source` 额外方法（非 capability，自动暴露）

- `test(config)`：source 插件的连线探测（核心「测试连接」按钮调用）；无需声明额外 capability，沙箱对 `type==="source"` 自动纳入。

- `health()`：可选自检钩子（非 capability）；插件实现了就暴露，供 `/v1/plugins/health` 主动 ping（结果缓存 60s）。

### 4.11 完整 capability → impl 方法映射（sandbox `CAP_METHODS`）

| capability          | 暴露的 impl 方法                  |
| ------------------- | ---------------------------- |
| `search`            | `search`                     |
| `playlistSearch`    | `searchPlaylists`            |
| `songSearch`        | `searchSongs`                |
| `artistSearch`      | `searchArtists`              |
| `albumSearch`       | `searchAlbums`               |
| `recommend`         | `recommend`                  |
| `playlistSongs`     | `playlistSongs`              |
| `stream`            | `streamUrl`, `resolveStream`, `inspectSong` |
| `autoMatch`         | `search`                     |
| `lyricProvider`     | `searchLyrics`               |
| `coverProvider`     | `searchCover`                |
| `scrobbler`         | `onPlay`, `onScrobble`       |
| `artistInfo`        | `fetchArtistInfo`            |
| `playlistImport`    | `canHandle`, `fetchPlaylist` |
| `playlistFile`      | `canHandleFile`, `parseFile` |
| `dailyPlaylist`     | `runDailyJob`                |
| `localPlaylist`     | `runDailyJob`                |
| `recommendPlaylist` | `runDailyJob`, `recommend`   |
| `localPlatformRecommend` | `runDailyJob`, `recommendLocal` |
| `playlistCleanup`   | `runDailyJob`                |
| `playlistSync`      | `runSyncJob`                 |
| `qrLogin`           | `startBind`, `pollBind`, `cancelBind`, `status` |

> 记住：**这张表就是「声明了某 capability，核心才会去找对应方法」的依据。** impl 上最终只保留「capability 要求 + 插件实际实现」的交集。
>
> 另：`source` 类型额外自动纳入 `test`；所有插件可选实现 `health()`（主动健康探测，结果缓存 60s）。
> 表里**没有** `lyrics` 与 `webRotation`：`lyrics` 是遗留标记能力，声明不会暴露任何方法（歌词请走 `lyricProvider`）；`webRotation` 无需方法，由核心 purge 逻辑触发。内置专用能力（§4 开头列出的 10 项）不在本表。

***

## 5. 格式契约：音频格式与 `suffix`

> 与「`stream` capability 必须声明」同等重要——否则即使 `streamUrl` 存在，播放也可能因格式未知失败。

- **插件最清楚自己后端的输出格式**：`searchSongs` / `playlistSongs` 返回的歌曲对象**应带** **`suffix`** **字段**（如 `"flac"` / `"mp3"` / `"wav"` / `"aac"` / `"ogg"`）。

- **核心** **`mapItems`** **会原样透传** **`suffix`**（不会丢弃），后端 → 前端链路都保留该字段。

- **两条播放路径对 `suffix` 的用法不同，别混**：

  | 路径 | 谁定输出格式 | `suffix` 的作用 |
  |---|---|---|
  | `/rest/stream?id=`（**已入库**的 web 行） | **该行的 `suffix`** 经 `resolveChannelCodec` 定输出族：无损(flac/wav/alac/aiff/ape)→FLAC、mp3→mp3 320、aac/m4a→aac 256、ogg/oga/opus→opus 128 | **直接决定出流格式** —— 导入时填错会真的换错编码 |
  | `/rest/stream-remote`（**未入库**·搜索即播） | **服务端定死 mp3 320**（前端 Howler 固定按 mp3 起播） | 不参与出流；只影响入队 mime / 来源角标 |

- **未入库搜索即播为什么不用 `suffix` 定格式**（2026-09-20，P2-7）：起播前必须能确定 format（Howler 在发请求前就要 `format`），而 `suffix` 是可缺省字段、服务端无法验证；旧实现曾发一次 `Range: bytes=0-0` 探测上游 `Content-Type` 来推断，出流改服务端实时管道后那条 GET 会拉起 ffmpeg 却把 body 丢着不读（**常驻烧一个转码槽**），已整段删除。故插件**不需要**为「搜索即播能播」而填 `suffix`。

- 已入库行**没有任何 `suffix`** 时按最广兼容兜底 mp3 320。

***

## 6. 受控上下文 `host.*`（沙箱桥接）

插件运行在 QuickJS VM 里，`host` 是它触达宿主的**唯一**通道。权限在宿主函数的调用点检查——无权限时直接返回 `{ ok:false, error:"PERMISSION_DENIED: <perm>" }`，不会执行。

> **信任边界**：`host.comm`（`inter-plugin`）是进程内事件总线，**发送方**需声明 `inter-plugin` 权限，**接收方**订阅（`on`）不额外鉴权——消息只能发给指定插件 id 或广播，接收方无法借 `comm` 访问宿主能力；隔离由各插件自己的 `permissions` 承担。

```js
globalThis.__mfPlugin = {
  manifest: { /* ... */ },
  create(host) {
    return {
      async searchLyrics(song) {
        host.log("looking up", song.title);
        const cached = await host.storage.get("lyric:" + song.title);   // storage 权限
        if (cached) return { text: cached };
        const res = await host.http("https://api.example.com/lyric?t=" + encodeURIComponent(song.title)); // net 权限
        if (!res.ok) return null;
        return { text: res.body };   // res.body 是文本
      },
    };
  },
};
```

| 成员                       | 说明                                                                                                                                                                                                                                                  | 所需权限              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `host.config`            | 本插件当前配置（**每次调用前刷新**，调用时实时读取）                                                                                                                                                                                                                        | —                 |
| `host.version`           | 运行中的 App 版本                                                                                                                                                                                                                                         | —                 |
| `host.log(...args)`      | 带插件前缀的日志                                                                                                                                                                                                                                            | `log`（默认允许）       |
| `host.storage`           | 插件级 JSON KV（`get/set/delete/keys`，异步）                                                                                                                                                                                                               | `storage`         |
| `host.http(input, init)` | fetch 封装：`init` 可带 `{ method, headers, body, timeout }`；返回 `{ ok, status, headers, body(text) }`                                                                                                                                                    | `net`             |
| `host.comm`              | 插件间通信（`send/broadcast/on`）                                                                                                                                                                                                                          | `inter-plugin`    |
| `host.songs`             | 宿主曲库**只读查询**（`list({limit,offset})` / `search(query,{limit})` / `getById(id)`），返回脱敏歌曲视图 `{ id, title, artist, album, duration, coverArt, playCount, genre, track, type }`（不含内部路径字段）                                                                 | `songs:read`      |
| `host.plugin`            | 宿主身份/地址信息（`getHostUrl()` 返回 `DLNA_BASE_URL` 配置值、`getNetworkAddresses()` 返回本机 IPv4 列表）                                                                                                                                                               | —（只读低敏）           |
| `host.fs`                | 插件**专属目录** `<data>/plugins/<id>/files/` 内文件读写：`readFile/writeFile/appendFile/readdir/unlink/exists/mkdir/stat/rename`（**路径穿越拒绝**，任何越界路径直接抛错）                                                                                                        | `fs`              |
| `host.command`           | 执行外部命令：`exec(program, args, {timeout})`（走 `execFile` 不经 shell，默认超时 30s）、`start(name, program, args)` / `stop(name)` / `isRunning(name)` 管理常驻进程                                                                                                      | `command`         |
| `host.net`               | 原始网络 socket：`udpBind({port,address,reuseAddr})` / `udpSend(id, data, {address,port})` / `udpClose` / `onData(id, handler)`；`tcpConnect(host, port, {timeout})` 返回 `{ send, onData, onClose, close }`。**收/发数据均为 base64 字符串**（二进制安全：发送前用 `btoa`/`host.crypto.base64Encode` 编码，回调拿到的 `data` 同样是 base64，用 `atob`/`base64Decode` 还原），事件经回调推回 VM | `net` |
| `host.ws`                | WebSocket 客户端：`connect(url, {headers, protocols, timeout})` 返回 `{ send, onMessage, onClose, close }`（文本直传、二进制 base64）                                                                                                                               | `websocket`       |
| `host.jsenv`             | 嵌套 QuickJS 子环境跑隔离脚本：`create(name, initCode)` / `execute(name, code)` / `destroy(name)`——子环境只有标准 JS，**没有 host.**\*，无法触达宿主                                                                                                                            | `jsenv`           |
| `host.playlists`         | 受控歌单访问：只读 `list()` / `findBySource(sourcePlatform, externalId)`（需 `playlists:read`）；写 `upsert/get/getMeta/replaceEntries/updateCover/delete`（需 `playlists:write`）。`opts.sourcePlatform` / `opts.sourceUrl` 写入歌单的平台标签/来源，前端据此显示平台徽标；`upsert` 按 `external_song_id`（回退 `song_id`）增量更新，保留已有行的 `song_id` 绑定与行 id；`opts.skipAutoMatch: true` 跳过同轮后台 auto-match；条目数**无硬上限**，超过阈值（默认 500，`MF_PLUGIN_UPSERT_CHUNK` 钳制 100~2000）宿主自动分块写入（见 §12.7）                                                                                                               | `playlists:read` / `playlists:write` |
| `host.fallback`          | 软失败空结果 helper（无需权限）：`makeEmptyResult(message, trace)` 构造显式空结果 `{ empty:true, message, trace }`，供核心自动 fallback 到其它启用源                                                                                                                                                                              | —                 |
| `host.notify`            | 用户可见提醒：`upsert({ key, level?, title?, message?, ... })` 同 key 幂等更新、`clear(key)` 删除（落 `plugin_notices`）                                                                                                                                                                                                    | `notify`          |
| `host.sources`           | 在线源补全（需 `songs:write`）：`complete({artist,title,album?,duration?,source?,remoteId?,force?})` 把匹配不到本地的曲目交给已启用的 source 插件搜索并导入为可播本地 song，返回 `{ songId }`（未命中为 `null`）。传 `source+remoteId` 时先按 `fingerprint=providerId:source:remoteId` 直查曲库，命中直接返回不触发搜索；持续无结果会被进程级负缓存短路（`force:true` 可强制重搜）。另提供 `completeBatch(list)` 批量版：入参/返回等长数组，搜索串行、命中候选合并为一次批量入库（减少逐首事务/预载/计数刷新，适合榜单刷新等大批量补全）                                                                                                                                         | `songs:write`     |
| `host.crypto`            | 纯同步密码学原语（需 `crypto` 权限），**全部同步、失败返回 `{ error }` 不抛**：`md5/sha1/sha256(input)`、`randomBytes(len)`、`aesEncrypt/aesDecrypt(opts)`（AES-128 CBC/ECB/GCM）、`rsaEncrypt(opts)`。详见 §6.2                                                                                                                                                                                            | `crypto`          |

### 6.1 权限白名单 `KNOWN_PERMISSIONS`

manifest 的 `permissions` 只能是白名单中的值，支持命名空间通配（`songs.*`）与全局 `*`。

```
log  storage  net  command  fs  fs:music  fs:external
websocket  jsenv  crypto  notify
songs:read  songs:write  playlists:read  playlists:write  inter-plugin
```

> **已桥接的权限**：`log` / `storage` / `net`（`host.http` + `host.net` socket）/ `inter-plugin`（`host.comm`；接收方不额外鉴权，见 §6 顶部信任边界说明）/ `notify`（`host.notify`）/ `songs:read`（`host.songs`）/ `songs:write`（`host.sources`）/ `playlists:read`（`host.playlists.list/findBySource`）/ `playlists:write`（`host.playlists` 写入方法）/ `fs`（`host.fs` 插件目录内，拒绝路径穿越与符号链接）/ `command`（`host.command`）/ `websocket`（`host.ws`）/ `jsenv`（`host.jsenv`）/ `crypto`（`host.crypto`）。
> **挂名未桥接**（白名单校验放行，但沙箱里没有对应宿主函数——刻意保留为未来扩展位）：`fs:music`、`fs:external`。外置插件无法改宿主曲库、无法读写宿主音乐库文件；`host.fs` 被限定在插件自己的 `files/` 目录。

### 6.2 `host.crypto` 密码学原语（插件侧平台加密）

`host.crypto` 提供插件在沙箱内**自行完成平台加密**所需的纯同步原语（QQ / 网易云的
`weapi` / `eapi` / `ag-1` 签名都可在插件里复刻）。实现源唯一为后端
`src/plugins/pluginCrypto.ts` 的 `createPluginCrypto()`，三处通道（主线程沙箱 `sandbox.ts`
转发 / 直连宿主 `discovery.ts` / worker `sandboxWorker.ts`）共用同一实现，逐字节一致。

> **契约**：全部为**同步**函数；成功返回字符串，**失败一律返回 `{ error: string }`，
> 绝不抛异常**（插件侧读返回值判断，不要 try/catch）。hex 输出恒为**小写**；部分上游协议
> 要求大写 HEX（网易云 `eapi`、QQ `zzcSign` 的 sha1），由插件自行 `.toUpperCase()`。

| 方法 | 说明 |
| --- | --- |
| `md5(input)` / `sha1(input)` / `sha256(input)` | 摘要，返回小写 hex（`input` 会 `String()` 化） |
| `randomBytes(len)` | `len` 字节随机数据的 hex（`1 ≤ len ≤ 1024`） |
| `aesEncrypt({ mode, data, key, iv?, dataEncoding?, keyEncoding?, ivEncoding?, outputEncoding? })` | AES-128 加密；`mode` ∈ `cbc` / `ecb` / `gcm` |
| `aesDecrypt({ mode, data, key, iv?, dataEncoding?, keyEncoding?, ivEncoding? })` | AES-128 解密，返回 utf8 明文 |
| `rsaEncrypt({ data, publicKey, padding?, dataEncoding?, outputEncoding? })` | RSA 加密；`padding` ∈ `pkcs1`（默认）/ `none` |
| `base64Encode(input, { inputEncoding? })` | base64 编码；`inputEncoding` ∈ `utf8`（默认）/ `latin1` / `hex`；`latin1` 时逐字符校验码点 ≤ 0xFF（超出报错，不静默截断） |
| `base64Decode(input, { outputEncoding? })` | base64 解码；`outputEncoding` ∈ `latin1`（默认，**每字符一字节的二进制串**，同 `atob` 语义）/ `hex`；容忍空白、接受 unpadded，长度 %4==1 或含字母表外字符报错 |
| `utf8Decode(input, { inputEncoding? })` | 严格 UTF-8 解码为 JS 字符串；`inputEncoding` ∈ `latin1`（默认）/ `hex`；**非法序列返回 `{ error }`，绝不静默替换为 U+FFFD**；BOM 保留为 U+FEFF（与 `Buffer.toString("utf8")` 一致） |

> **二进制表达约定（重要）**：以上三个原语与 `atob`/`btoa` 一致，用 **latin1 字节串**（每字符一字节）表达二进制，**绝无 TypedArray**——主线程 `jsToHandle` 不认 TypedArray、worker 结构化克隆却认，双通道返回形态会不对称；`hex` 为备选（小写）。三者同样纳入 hostApiParity 双向门禁与双通道一致性 KAT。
>
> **⚠️ 含 U+0000 的字符串跨桥会被截断**：QuickJS 桥（`jsToHandle` / `dump`）对含 NUL 的字符串按首个 NUL 截断（实测 `"\u0000\u00ff"` 跨桥变 `""`）。因此含 `0x00` 字节的 latin1 串**只能在 VM 内使用**（拼请求体、算签名等），**需要跨桥（作为 `host.*` 入参或返回给宿主）时请改用 `hex`**。原语本身对 `0x00` 的正确性由 `pluginCrypto.test.ts`（纯 Node、不过桥）覆盖；双通道一致性由 `cryptoDualChannel.test.ts` 覆盖。

**编码约定**：`data` / `key` / `iv` 的输入编码默认 `"utf8"`（可选 `"base64"` / `"hex"`）；
AES 输出默认 `"base64"`（可选 `"hex"`）；`rsaEncrypt` 输出默认 `"hex"`（网易云 `encSecKey` 为 HEX）。
`key` 必须是 16 字节（aes-128）；`mode:"cbc"` 的 `iv` 必须 16 字节；`mode:"ecb"` 忽略 `iv`。

**GCM 输出布局**：与上游 `multiPlatformMusicApi` 一致 —— 密文串 = `[12B IV] ‖ [密文] ‖ [16B authTag]`。
`iv` 省略或空串时由宿主生成 12 字节随机 IV 并前置；解密从密文头部切 IV、尾部切 16 字节 tag。

**RSA `padding:"none"`**：复刻上游 `RSA_NO_PADDING` —— 宿主先把 `data` **左补 `0x00` 到 128 字节**
再加密（网易云 `encSecKey` 的固定 1024-bit 块）；`data` 超过 128 字节返回 `{ error }`。
补零由宿主完成，**插件不碰二进制**。

```js
// 示例：QQ ag-1 = AES-128-GCM(IV‖ct‖tag)，再 SHA1 签名
const enc = host.crypto.aesEncrypt({ mode: "gcm", data: JSON.stringify(payload), key: keyUtf8 });
if (enc && enc.error) throw new Error(enc.error); // 失败信封，不抛异常
const sign = host.crypto.sha1("zzc" + enc).toUpperCase();
```

***

## 7. 插件间通信 `host.comm`

```js
host.comm.on((msg) => { /* 收到消息 */ });
host.comm.send("other-plugin-id", { type: "hello", payload: 1 });
host.comm.broadcast({ type: "tick" });
```

> `send`/`broadcast` 需要 `inter-plugin` 权限；`on` 订阅不额外鉴权（见 §6 顶部信任边界）。

***

## 8. 安全边界（后端强制 + 沙箱隔离）

加载外置插件时：

1. **QuickJS 沙箱（两层线程模型）**：外置插件代码跑在独立 QuickJS/WASM VM 里，拿不到 Node 能力。
   - **主线程常驻 VM**：跑交互型调用（`search*` / `streamUrl` / `canHandle` 等），默认 20s 看门狗（`INVOKE_TIMEOUT_MS`）；内存上限 256MB（`setMemoryLimit` 硬上限，触顶 OOM 自动重建沙箱）、栈上限 1MB、中断处理器可切断死循环；在途 host 调用上限 256（每波最多泵 64）。
   - **worker 线程（仅 `manifest.longRunning` 非空、且未被 `longRunningInMain` 全覆盖时按需创建，每插件最多一条）**：把批量/慢方法的计算挪出主线程 event loop（根治同步刷新时前端假死）。**懒创建 + 空闲释放**：插件加载、普通交互调用不建线程，首次 `longRunning` 方法调用才启动线程；最后一次批量调用结束且空闲超过 `SANDBOX_WORKER_IDLE_MS`（默认 5 分钟）后自动释放线程，下次调用按需重建。**worker 下 `host.jsenv` 子环境不可用**——需要在沙箱里嵌套执行第三方脚本（jsenv）的插件，必须把相关方法列进 `longRunningInMain` 强制留在主线程（见上表）。注意这是**线程隔离，不是进程隔离** —— 只隔离 V8 堆与事件循环，worker 存活期间其峰值内存不归还 OS（故空闲时直接释放整条线程）；`SANDBOX_WORKER_DISABLE=1` 可整体关闭，启动失败会自动回退主线程执行。
   - 真正的「峰值内存归还 OS」发生在**批量任务子进程**（`batch/runner.ts`，一次性 fork）；native 时代的「渲染器常驻子进程」（`services/rendererHost/`）已随 v5.1.0 的 MA-Only 迁移与 v5.1.2 的宿主清理删除，与插件沙箱无关。
2. **路径白名单**：只能加载 `<data>/plugins/<id>/index.js`，路径穿越拒绝。
3. **Manifest 校验**：id / type / capabilities / configSchema 必须合规；`index.js` 与 `plugin.json` 不一致拒绝加载。
4. **权限执行点**：`host.http` 无 `net` 权限直接拒绝，不发起请求。
5. **minAppVersion**：低于要求版本跳过。
6. **id 冲突**：内置插件不可被外置遮蔽。
7. **高风险能力的硬限制**（均经权限执行点 + 运行期限制）：

   - `host.fs` 只能读写插件自己的 `<data>/plugins/<id>/files/`，**路径穿越（`../`、绝对路径）与符号链接逃逸在宿主侧直接抛错**；
   - 插件安装包下载受 50MB 上限保护，tar 列表校验拒绝绝对路径/`..`/NUL，解压后递归拒绝符号链接与硬链接，升级安装以整目录原子替换并失败回滚；

   - `host.command.exec` 走 `execFile`（**不经 shell**，参数不可拼接注入），默认 30s 超时、16MB 输出上限；`start` 管理的常驻进程随 `stop`/退出回收；

   - `host.net` / `host.ws` 与 `host.http` 同级（需 `net` / `websocket` 权限），socket 有连接超时；

   - `host.jsenv` 子环境**只有标准 JS，没有** **`host.*`**——嵌套脚本无法触达宿主。

8. **资源治理上限（v5.1.27 起，宿主强制）**：
   - `host.command`：并发进程上限默认 **8**（`MF_MAX_PLUGIN_PROCS`）；`exec` 默认 30s / 16MB、`execFile` 不经 shell；`start` 的 `stdio:"ignore"`；`stop` / 插件 `dispose` 时 SIGKILL 全部子进程；
   - `host.net` / `host.ws`：并发 socket 上限默认 **32**（`MF_MAX_PLUGIN_SOCKETS`）；TCP 连接默认 10s 超时；`dispose` 全部关闭；
   - `host.jsenv`：子环境数量上限默认 **32**（`MF_MAX_JSENV_ENVS`，2026-12-17 由 16 上调），每个子环境内存 64MB；`dispose` 时 `disposeAll`；
   - `host.http`：响应体上限 **20MB**；默认超时 20s，短接口 10s（上限 12s），可显式设置上限 60s；遇到 429 按指数退避（base 10s → 上限 10min，尊重 `Retry-After`），冷却期快速失败并写 `plugin_notices` 的 `http_rate_limited`；
   - `host.songs`：`list({limit})` 1..2000（默认 200）、`search(query,{limit})` 1..200、`match(arr)` 数组 ≤2000；
   - 生命周期：插件卸载/空闲驱逐/热重载或沙箱销毁时，宿主自动联动清理 jsenv / command / net / ws（插件无需也无法手动调用 dispose）；外置插件空闲超过 10 分钟（`MF_PLUGIN_IDLE_EVICT_MS`，下限 60s）自动卸载释放；
   - worker 线程空闲 5 分钟释放（`SANDBOX_WORKER_IDLE_MS`），`SANDBOX_WORKER_DISABLE=1` 可整体关闭；`longRunning` 方法走**软看门狗**（连续 60s 无任何 host 调用完成才判 CPU 空转中断，`SANDBOX_CPU_IDLE_MS`）。

***

## 9. 安装与启用流程

**方式 A：拖入目录（开发 / 自托管）**

```bash
mkdir -p backend/data/plugins
cp -r my-plugin backend/data/plugins/
```

启动日志应出现 `[PLUGIN] 已加载外置插件 my-plugin (…) [沙箱]`。打开「插件」管理页启用即可。
插件首次使用 `host.fs` 时，宿主会自动创建它的专属目录 `<data>/plugins/<id>/files/`。

**方式 B：插件市场（推荐给普通用户）**

管理员「插件」页 →「插件市场」→「安装」，归档自动解压到 `data/plugins/<id>/` 并热加载。

> 外置插件默认 `defaultEnabled: false`，必须手动启用（manifest 显式声明 `"defaultEnabled": true` 的插件例外）。

***

## 10. 官方外置插件（参考实现）

官方插件仓库共 **11 个**（`MusicFlow-plugins` 仓；各环境实际安装数以其 `data/plugins` 为准，如 240 生产某时点部署 9 个）：

| id | 版本 | type | capabilities | 说明 |
|---|---|---|---|---|
| `go-music-dl` | 1.7.1 | source | `search` / `playlistSearch` / `songSearch` / `albumSearch` / `recommend` / `playlistSongs` / `stream` / `webRotation` / `lyricProvider` / `coverProvider` / `recommendPlaylist` | 全网聚合（源+歌词+封面+推荐）；私人歌单经 `recommendPlaylist` 持久同步；`recommendDisabledWhen` 关闭首页推荐，`recommendCacheTtlSeconds: 120`，`longRunning` 覆盖慢方法 |
| `lx-source` | 1.2.15 | source | `stream` | 纯 stream 源（洛雪取链，`resolveStream` 按平台 ID 直查直链）；`minAppVersion 4.0.84` |
| `listenbrainz` | 1.5.14 | scrobbler | `scrobbler` / `recommendPlaylist` | 播放记录上报 + 协同过滤推荐歌单（`pl-lb-recommend`） |
| `lastfm` | 1.0.9 | scrobbler | `scrobbler` / `recommendPlaylist` | 播放记录上报 + 推荐歌单 |
| `apple-music` | 1.0.5 | recommender | `localPlatformRecommend` / `playlistSearch` / `playlistSongs` / `search` / `songSearch` | Apple Music 推荐与榜单 |
| `daily-rec-platform` | 1.2.0 | recommender | `qrLogin` / `search` / `recommendPlaylist` | 平台每日推荐（扫码登录） |
| `qq-chart` | 1.7.1 | recommender | `localPlatformRecommend` | QQ 音乐榜单（`defaultEnabled: true`） |
| `netease-chart` | 1.7.1 | recommender | `localPlatformRecommend` | 网易云榜单（`defaultEnabled: true`） |
| `kugou-chart` | 1.7.1 | recommender | `localPlatformRecommend` | 酷狗榜单（`defaultEnabled: true`） |
| `huawei-chart` | 1.2.1 | recommender | `localPlatformRecommend` / `playlistSearch` / `playlistSongs` / `search` / `songSearch` | 华为音乐榜单（`defaultEnabled: true`） |
| `playlist-cleaner` | 1.0.6 | sync | `playlistCleanup` | 低歌曲数歌单清理（内置永久启用；默认跳过平台同步/推荐歌单，默认配置下基本为空操作） |

> `go-music-dl` 的歌词/封面能力随该外置 source 插件分发（`lyricProvider` / `coverProvider`），核心按能力遍历调用，不再内置独立的歌词/封面插件。内置 `tag-provider` 插件提供 metadata / cover / lyrics 三能力。
> 各插件要求的最低后端版本以各自 `plugin.json` 的 `minAppVersion` 为准（多数当前为 `1.7.39` 及以上）。

源码在 [ray5378/MusicFlow-plugins](https://github.com/ray5378/MusicFlow-plugins)，发布前跑 **该仓库的** `node scripts/check.mjs <id>`（当前仓库里的 `backend/scripts/check-builtins.mts` 只校验**内置**插件清单）。
插件目录结构、打包（`pack.sh`）、Release 资产上传与 `registry.json` 登记的**完整发布流程见该仓库的
[README](https://github.com/ray5378/MusicFlow-plugins/blob/master/README.md)**；想贡献新插件也建议先读它。

***

## 11. 完整示例

### 11.1 歌词提供方（lyricProvider）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-lyrics",
    name: "示例歌词源",
    version: "1.0.0",
    type: "lyrics",
    capabilities: ["lyricProvider"],
    permissions: ["net", "storage"],
    defaultEnabled: false,
    minAppVersion: "1.3.0",
    configSchema: [{ key: "apiKey", label: "API Key", type: "text" }],
  },
  create(host) {
    return {
      async searchLyrics(song) {
        const cacheKey = "lyric:" + (song.title || "") + ":" + (song.artist || "");
        const hit = await host.storage.get(cacheKey);
        if (hit) return { text: hit };
        const res = await host.http(
          "https://api.example.com/lyric?t=" + encodeURIComponent(song.title || ""),
          { timeout: 8000 },
        );
        if (!res.ok) return null;
        try {
          const data = JSON.parse(res.body);
          if (!data || !data.text) return null;
          await host.storage.set(cacheKey, data.text);
          return { text: data.text };
        } catch { return null; }
      },
    };
  },
};
```

### 11.2 播放上报（scrobbler）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-scrobbler",
    name: "示例播放上报",
    version: "1.0.0",
    type: "scrobbler",
    capabilities: ["scrobbler"],
    permissions: ["net"],
    defaultEnabled: false,
    configSchema: [{ key: "token", label: "Token", type: "text" }],
  },
  create(host) {
    const token = () => (host.config && host.config.token) || "";
    return {
      async onScrobble(event) {
        if (!token()) throw new Error("未配置 token");
        const r = await host.http("https://api.example.com/scrobble", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(event),
          timeout: 10000,
        });
        if (!r.ok) throw new Error("上报失败: HTTP " + r.status);
      },
    };
  },
};
```

### 11.3 双功能推荐插件（scrobbler + recommendPlaylist）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-recommender",
    name: "示例推荐上报双功能",
    version: "1.0.0",
    type: "scrobbler",
    capabilities: ["scrobbler", "recommendPlaylist"],
    homePlaylistId: "pl-demo-recommend",
    permissions: ["net", "storage", "songs:read", "songs:write", "playlists:write"],
    minAppVersion: "1.7.39",
    longRunning: { runDailyJob: 120000 },
    defaultEnabled: false,
    configSchema: [{ key: "username", label: "用户名", type: "text", required: true }],
  },
  create(host) {
    return {
      async onScrobble(event) { /* 上报逻辑 */ },
      // recommendPlaylist 能力 → runDailyJob 才会被沙箱暴露
      async runDailyJob() {
        const top = await host.http("https://api.example.com/recommend?u=" + host.config.username);
        if (!top.ok) return null;
        const ids = JSON.parse(top.body).ids;
        await host.playlists.upsert("pl-demo-recommend", { name: "示例推荐", entries: ids });
        return "已生成 " + ids.length + " 首";
      },
    };
  },
};
```

### 11.4 读宿主曲库（host.songs，需 `songs:read`）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-library",
    name: "示例曲库统计",
    version: "1.0.0",
    type: "lyrics",
    capabilities: ["lyricProvider"],
    permissions: ["songs:read"],
    defaultEnabled: false,
    minAppVersion: "1.3.0",
    configSchema: [],
  },
  create(host) {
    return {
      async searchLyrics(song) {
        const hit = await host.songs.getById(song.songId || "");
        if (!hit) return null;
        const sameTitle = await host.songs.search(hit.title, { limit: 20 });
        return { text: `[${hit.title}] 曲库共 ${sameTitle.length} 首同名/相关曲目` };
      },
    };
  },
};
```

> `host.songs.search("周杰伦")` 会模糊匹配 `title / artist / album`；`list({ limit, offset })` 支持分页（limit 上限 2000）。返回的歌曲是**脱敏视图**——拿不到 `path` / `streamHeaders` / `sourceData` 等内部字段。

### 11.5 高风险能力（host.fs + host.command，需 `fs` + `command` 权限）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-fs-cmd",
    name: "示例文件+命令",
    version: "1.0.0",
    type: "lyrics",
    capabilities: ["lyricProvider"],
    permissions: ["fs", "command"],
    defaultEnabled: false,
    minAppVersion: "1.4.0",
    configSchema: [],
  },
  create(host) {
    return {
      async searchLyrics(song) {
        await host.fs.mkdir("files", { recursive: true });
        await host.fs.writeFile("files/report.txt", `title=${song.title}\ntime=${Date.now()}`);
        const r = await host.command.exec("node", ["-e", "console.log('ok')"], { timeout: 5000 });
        return { text: `wrote=${r.code === 0} stdout=${r.stdout.trim()}` };
      },
    };
  },
};
```

> ⚠️ `command` / `fs` / `net` / `websocket` / `jsenv` 是**高风险权限**：只给可信插件声明。`host.command` 等于把该插件的代码当作可执行程序信任——虽然沙箱隔离了代码本身，但**通过** **`command`** **跑出的进程是宿主级的**。安装第三方插件前请确认其来源与 `plugin.json` 声明的权限。

### 11.6 播放类测试桩（**必须声明** **`stream`**）

```js
globalThis.__mfPlugin = {
  manifest: {
    id: "mf-test-stream",
    name: "播放测试桩",
    version: "1.0.0",
    type: "source",
    // ⚠️ 不声明 stream，impl 上就没有 streamUrl，/rest/stream-remote 会抛
    //    "streamUrl is not a function"。验证播放的桩必须带它。
    capabilities: ["songSearch", "stream"],
    permissions: ["net"],
    defaultEnabled: false,
    minAppVersion: "1.3.0",
    configSchema: [],
  },
  create(host) {
    return {
      async searchSongs(config, { query }) {
        // 带 suffix：前端直接拿到格式，无需 Range 探测
        return { songs: [{ id: "t1", source: "test", name: query, artist: "T", album: "A", duration: 120, cover: "", suffix: "mp3" }] };
      },
      // 纯同步：只拼地址，不发起网络
      streamUrl(config, song) {
        return "http://localhost:46401/" + song.id + ".mp3";
      },
    };
  },
};
```

***

## 12. 健康追踪与用户提醒

- **健康记录**：每次插件调用的成功/失败会记录到 `plugin_health`。成功采用 **800ms 去抖合并落库**，失败**立即落库**；落库失败按指数退避重试（2s → 上限 60s，`MF_PLUGIN_HEALTH_RETRY_MS`），进程退出前 flush。
- **状态**：0 失败 → `green`、1–2 → `yellow`、≥3 → `red`（`down`/`unknown` 为派生展示态）；连续失败 ≥3 且 `lastCheck` 在 2 分钟内时视为熔断（`isCircuitOpen`）。状态在「插件」页「健康」列显示。
- **主动探测**：实现 `health()` 的插件可被 `GET /v1/plugins/health` → `pingAllHealth()` 主动 ping（单次 5s 超时，结果缓存 60s，**不写 `plugin_health`**；返回项带 `source: ping|record|none`）。
- **用户可见提醒（`plugin_notices`）**：`host.notify.upsert({ key, level?, title?, message? })`（需 `notify` 权限）同 key 幂等更新、`host.notify.clear(key)` 删除；核心也会写系统级提醒（如 `http_rate_limited`）。level 仅 `info` / `warning` / `error`。

***

## 13. 常见问题

- **插件没出现？** 看启动日志里的 `[PLUGIN]` 行；被跳过会写明原因。

- **改了插件要生效吗？** 不需要重启——`data/plugins` 变更触发热重载（800ms 去抖，**只增量重新发现变更的插件**，旧沙箱释放、新代码重新加载）；隐藏目录/文件（`.` 开头）被忽略，插件私有目录 `files/` 下的写入不触发重载。只有插件 `index.js` / `plugin.json` 等自身文件变更才重载。

- **能覆盖内置插件吗？** 不能。内置/先注册者优先。

- **插件能 import 或使用 Node API 吗？** 不能。沙箱里只有标准 JS + `host.*`；Node 的 `fetch`、`require`、`fs`、`process` 等一律不存在。文件操作走 `host.fs`（限插件 `files/` 目录），网络走 `host.http` / `host.net` / `host.ws`。

- **网络超时怎么办？** `host.http(url, { timeout: 8000 })` —— 不需要 AbortController。

- **URL / URLSearchParams 有吗？** 沙箱注入了兼容层，与浏览器行为一致；另有 `btoa/atob`（`host.net` 数据通道用）。

- **TypeScript 写的插件？** 先编译成纯 JS（无 ESM export）再放进去。

- **为什么报** **`streamUrl is not a function`？** 你的 `manifest.capabilities` 里**没有** **`stream`**，沙箱 `makeImpl()` 不会把 `streamUrl` 暴露到 impl 上（见 §4 开头）。补上 `stream` 能力并在 `create(host)` 返回 `streamUrl` 即可。同理适用于所有 capability。

- **`searchAlbums`** **搜不到东西？** 确认前端/HA 的专辑 DOM 是 `<li class="album-card" data-*>`，解析器必须读 `data-*` 属性并按 `source:id` 去重（见 §4.1 注）。

- **外部插件安全吗？** 代码运行在 QuickJS 沙箱（内存/栈/超时受限、权限执行点强制、无 Node 能力）；但 `fs` / `command` / `net` / `websocket` / `jsenv` 是**高风险权限**——尤其 `command` 跑出的进程是宿主级的，只对可信插件开放。安装前请确认插件来源与其 `plugin.json` 声明的权限。

---

## 12. 资源上限与安装校验（2026-12-29 新增）

### 12.1 `manifest.limits` —— 按插件调整沙箱资源上限（可选）

默认值就是历史硬上限，只有个别插件需要时再声明；越界或非法值会在 `validateManifest` 阶段直接拒绝。

| 字段 | 默认 | 允许范围 | 含义 |
|---|---|---|---|
| `memoryMb` | 256 | 16 ~ 1024 | 单插件 QuickJS 堆上限（MB） |
| `stackKb` | 1024 | 256 ~ 4096 | 单插件栈上限（KB） |
| `invokeTimeoutMs` | 20000 | 1000 ~ 60000 | 交互型调用默认墙钟超时（ms） |
| `longRunningCapMs` | 600000 | 10000 ~ 1800000 | `longRunning` 声明预算的封顶值（ms） |
| `maxDefers` | 256 | 16 ~ 1024 | 单次调用内未结算的 host 调用上限 |
| `cpuIdleMs` | 60000 | 5000 ~ 300000 | `longRunning` 软看门狗：连续多久无 host 调用完成判 CPU 空转 |

> 环境变量 `SANDBOX_MEMORY_LIMIT` / `SANDBOX_CPU_IDLE_MS` 仍优先于 `manifest.limits`（测试/运维全局覆盖用）。

示例：
```json
{ "id": "go-music-dl", "limits": { "memoryMb": 384, "longRunningCapMs": 900000 } }
```

### 12.2 插件配置保存钩子（仅智能随机 / 内容判官）

这两个内置插件的配置预处理（归一/字段清理）与保存后副作用（重算清理/清播放缓存）收敛在 `backend/src/plugins/configHooks.ts` 的钩子表里；新增类似插件专属逻辑请在该文件登记 `prepare` / `afterSave`，不要在路由里写死插件 id。

### 12.3 能力↔方法一致性 fail-fast

- 声明了某个能力（且在 `CAP_METHODS` 有映射）却没有任何对应方法实现 → **拒绝加载**（错误信息指出缺失方法与能力）；
- 实现了方法但未声明任何可归属的能力 → 仅告警（运行时不会暴露）；
- 能力所需权限必须被生效权限覆盖（由推导自动并集保证）。

### 12.4 调试与可观测接口（管理员）

| 接口 | 说明 |
|---|---|
| `GET /v1/plugins/:id/logs?limit=100` | 该插件最近沙箱日志（内存环形缓冲，最多 200 条，重启清零） |
| `GET /v1/plugins/:id/metrics` | 调用次数/失败/OOM/超时/耗时（总/最大/最近/平均、分方法） |
| `POST /v1/plugins/:id/dry-run` | 单方法试运行：body `{ method, args?: any[], timeoutMs?: 1000~120000 }`，返回 `{ success, method, ms, result | error, sandboxCode?, hint? }` |
| `GET /v1/plugins/:id/task-runs` | 该插件历史任务运行记录（落库 `plugin_task_runs`） |
| `GET /v1/tasks` | 最近任务运行记录（插件任务 + 异步任务，支持 `?pluginId=&kind=&limit=`） |

任务进度/终态还会经现有 `/ws` 通道推送：`{ type: "task_progress" | "task_finished", taskId, kind, pluginId?, method?, status, progress?, summary?, error?, attempts?, startedAt?, finishedAt? }`。

### 12.5 插件包 `sha256`（可选，带则校验）

`plugin.json` 可声明 `sha256`（插件安装包 `.tar.gz` 的 SHA-256 十六进制摘要，可带 `sha256:` 前缀）。市场条目会透传该字段，安装时后端比对下载包摘要：

- 声明且一致 → 正常安装；
- 声明但不一致 → **拒绝安装**（下载包可能被篡改/损坏）；
- 声明但格式非法 → 拒绝安装；
- 未声明 → 不校验（不设签名门槛）。

安装接口：`POST /v1/plugins/registry/install` body `{ downloadUrl, sha256? }`，成功返回 `{ success, id, name, sha256, sha256Verified }`。

### 12.6 插件自定义 cron 定时（`manifest.jobs`，2026-12-29 新增）

```jsonc
// plugin.json / manifest 二选一或同时写(plugin.json 优先;缺省时发现流程回填 index.js 的 jobs)
{
  "jobs": [
    { "method": "refreshHot", "cron": "30 4 * * 1" }   // 每周一 04:30
  ]
}
```

- **写法**：标准 5 段 cron（`分 时 日 月 周`），服务器**本地时区**，**分钟粒度**；支持 `*`、`*/n`、`a`、`a-b`、`a-b/n`、`a/n` 与逗号列表；**不支持** `?` `L` `W` `#`、月份/星期名称别名。DOM 与 DOW 同时受限时按 Vixie 语义取「或」。
- **触发语义**：调度器每 60s tick（启动后延迟 15s 首轮），按 `(pluginId, method)` 持久化 `last_fired_at` 游标（表 `plugin_job_state`）；区间 `(last, now]` 跨过至少一个匹配分钟点即调用一次 `runPluginJob(pluginId, method, {})`（复用同插件串行锁/落库/WS 进度/重试/熔断/全局 FIFO 批量队列）。**停机跨多个匹配点只补跑一次**；**首次观察只登记基线不触发**；同插件已有任务在跑则**跳过**（warn，不排队）；时钟回拨重置基线。
- **约束**：`method` 必须由 `create(host)` 返回，否则加载期 `checkCapabilityConsistency` 拒绝；**禁止 `runDailyJob`**（由每日定时同步 `schedules` 管线统一调度）；同一 jobs 内 `method` 不得重复；只调度已启用插件。
- **注意**：`jobs[].method` 会由沙箱 `makeImpl` 暴露到 impl 门面，无需把它当 capability 声明；但方法内若走网络等慢操作，仍建议在 `manifest.longRunning` 声明预算。

### 12.7 大歌单写入自动分块（`host.playlists.upsert` / `replaceEntries`，2026-12-29 新增）

- 条目数**无硬上限**。`entries` 超过阈值（默认 **500**，环境变量 `MF_PLUGIN_UPSERT_CHUNK` 钳制 100~2000）时，宿主自动改走分块路径：先纯内存算 plan（`prevId` 匹配旧行 / 新增），逐块写入影子暂存表 `playlist_songs_stage`（每块独立短事务 + `setImmediate` 让出事件循环，期间旧数据原样可读），全部就绪后用**单个短事务原子切换**：删落选旧行 → 更新匹配行（保留原行 id）→ 按 `position` 插入新行 → 清本批暂存。
- ≤ 阈值仍走原单事务路径，行为零变化。切换阶段失败（如外键约束）整事务回滚、旧数据原样；残留暂存行会在下一次任意 `upsert` 开头被清理（同时清理超过 1 小时的僵尸暂存行）。
- `replaceEntries` 经同一路径自动受益，并保留既有歌单 `name`/`comment`/来源元数据。超阈值只记 warn 日志，不拦截写入。
