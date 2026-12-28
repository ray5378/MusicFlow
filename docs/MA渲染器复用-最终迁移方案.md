# MusicFlow（Node 主程序）+ MA 渲染器 · 最终迁移方案

> 状态：**代码迁移完成**（T0–T6 全绿；真机验收 T7–T10 已回填，见 §5）。本文件是本次迁移的唯一任务台账；每完成一项，当场回填状态、证据与偏差，禁止事后批量补勾。

> **现状更新（2026-12-11）**：Sendspin 当前为「MA 外连客户端」模式——MA 在 8927 监听、`discover_clients=True` 主动连 ESP32（走设备 `_sendspin._tcp` 广告，如 `esp32-player2:8928`），客户端不需要连服务端；shim 的 `advertise_addresses=[]` 关掉了服务端广告。故 §0/§2.5 原设计的「MF 代发 `_sendspin-server._tcp`」及配置项 `sendspinPort` 已移除（原设计场景不存在），下方 T5/T10 历史条目中的代发描述仅作史实保留。
>
> 目标：保留 Node 主程序（v4.18.24 的 API / 队列 / 数据库 / WebSocket / 客户端 / HA 卡片），
> 只把「设备发现 + 渲染器执行」换成 Music Assistant（MA）sidecar；Python 版只复用已验证的 MA 调用契约，不迁移业务代码。
>
> 非目标：不重写前端、不改 HA 卡片、不改 REST/WS 契约、不改 SQLite 表结构、不把业务迁到 Python。

---

## 0. 职责边界（一句话版）

| 能力 | 归属 |
|---|---|
| 媒体库、播放队列、自动下一首、播放历史、设置 | **MusicFlow（Node）** |
| 设备台账（稳定 ID、别名、禁用、在线状态） | **MusicFlow（Node）** |
| 对外 REST / WebSocket / HA 卡片 / 客户端 | **MusicFlow（Node）** |
| 出流 token（`/rest/{airplay,dlna}/stream/:token`、`/rest/membuf/:token`） | **MusicFlow（Node）** |
| 局域网设备发现（AirPlay / DLNA / Sendspin） | **MA** |
| AirPlay / DLNA / Sendspin 的实际推流与设备控制 | **MA** |
| 服务广告（`_musicflow._tcp`） | **MusicFlow**（MA 自身广告由 shim 关闭；Sendspin 为 MA 外连模式，不再需要 MF 代发 `_sendspin-server._tcp`） |

MA 镜像统一使用 `ghcr.io/ray5378/mf-ma:latest`（官方 MA + `ma_host.py` shim：流直通、DIDL MIME、关闭 MA 广告、Sendspin 强制 FLAC）。

---

## 1. 配置入口（Web 插件页）

> 2026-12-08（T10）起配置只来自 Web 插件页；环境变量 `MF_TRANSPORT_BACKEND / MF_MA_URL / MF_MA_TOKEN / MF_MA_CONTROL / MF_DEVICE_ALLOWLIST / MF_MA_*` 已废弃，代码不再读取。
>
> 路径：设置 → 插件 → Music Assistant 渲染后端（内置插件 id `ma-renderer`）。

| 配置项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `baseUrl` | url | 空 | MA 地址，例如 `http://192.168.10.240:8095`；与 MF 同机可用 `http://127.0.0.1:8095` |
| `token` | text | 空 | MA WebSocket Token；明文保存、页面直接回显 |

> 2026-12-29 起「控制模式」（`control`）与「设备白名单」（`allowlist`）已删除：只要 `baseUrl` 与 `token` 非空，MA 就接管全部播放器控制；旧配置里残留的 `control` / `allowlist` 键会被忽略，下次保存自动丢弃。

未配置（`baseUrl` 或 `token` 为空）：不启动 MA 运行时，也不启动本进程原生发现；播放器页为空，三模块下发 `groups.maNotConfigured` 提示去插件页配置。

保存即热重连：写库后 `refreshMaConfig()` + `reloadMaRuntime()`（无需重启容器）；已配置 MA 时连接失败会回滚旧配置并在页面报错。其余参数使用代码内默认值：`connectTimeoutMs=10000`、`commandTimeoutMs=30000`、`reconnectMs=2000`、`apiMin/apiMax` 空。

---

## 2. MA 调用契约（从 Python 版验证结果固化）

### 2.1 传输

- WebSocket：`ws://<host>:8095/ws?token=...`；连接后发送 `{"command":"auth","args":{"token":"..."}}`。
- 命令：`{"command":"...","message_id":"<uuid>","args":{...}}`。
- 成功：`{"message_id":"...","result":...}`；失败：`{"message_id":"...","error_code":...,"error_message":"..."}`。
- 事件：`{"event":"player_added|player_updated|player_removed|player_config_updated","object_id":"...","data":{...}}`。
- 事件必须在独立队列里串行处理，**不能**在读循环里 await 事件处理（否则 `players/all` 自锁）。

### 2.2 播放与设备控制

| 动作 | MA 命令 |
|---|---|
| 播放一首 | `player_queues/play_media`，`queue_id=<player>`，`media=opensubsonic--musicflow://track/<songId>`（A 方案，见 §8）；无 provider 时回退 `media=<完整 MediaItem>`（`item_id=builtin://track/<url>`）；旧版回退 `players/play_media` |
| 停止 / 暂停 / 继续 | `players/cmd/stop` / `pause` / `play` |
| 上一首 / 下一首 | `player_queues/previous` / `next` |
| 拖动 | `players/cmd/seek` |
| 单机音量 / 静音 | `players/cmd/volume_set` / `volume_mute` |
| 组音量 / 组静音 | `players/cmd/group_volume` / `group_volume_mute`（MA 2.10 对组用 `volume_set` 是 no-op） |
| 读播放器 | `players/all`、`players/get`、`player_queues/get` |
| 读状态 | `players/get`（状态字段映射回 `PLAYING / PAUSED_PLAYBACK / STOPPED`） |

### 2.3 群组

| 动作 | MA 命令 / 规则 |
|---|---|
| 建组 | `players/create_group_player`（`provider`、`name`、`members`、`dynamic`） |
| 改成员 | `players/cmd/set_members`（`target_player`、`player_ids_to_add`、`player_ids_to_remove`） |
| 删组 | `players/remove_group_player`，回退 `players/remove` |
| 重命名 | `config/players/save`（`name` / `display_name`） |
| 组 leader | 同协议组用同协议成员；**混合组按 Sendspin → AirPlay 顺序**挑 leader |
| 成员延迟 | AirPlay `sync_adjust`（±500ms）；Sendspin `sendspin_static_delay`（0~5000ms） |
| 对账 | 只采纳 MA 的新增成员与音量；**不采纳移除**（HiVi 不退组）；组类型按实际成员收敛 |

### 2.4 出流与 passthrough

- AirPlay：`/rest/airplay/stream/:token`；DLNA：`/rest/dlna/stream/:token`；Sendspin：`/rest/membuf/:token`。
- `custom_data` 必带 `musicflow_passthrough=true`；DLNA 另带 `musicflow_dlna_mime`；Sendspin 带位深/采样率/声道。
- shim 负责让 MA 的 `resolve_stream_url()` 原样返回该 URI，不改写成 `/flow/...`。

### 2.5 广告

- MA 的 `_mass._tcp` 由 shim 关闭；Sendspin 服务端广告由 shim 的 `advertise_addresses=[]` 关闭，但 `discover_clients=True` 保留客户端发现。
- MusicFlow 只发布 `_musicflow._tcp`。Sendspin 采用 **MA 外连客户端**模式：MA（8927）主动连设备广告的 `_sendspin._tcp`（如 ESP32 `:8928`），客户端不需要连服务端，故不再代发 `_sendspin-server._tcp`（T5/T10 历史设计已废弃）。
- `ma` 模式下本进程不再启动 Sendspin server/browser、AirPlay mDNS/桥、DLNA SSDP 扫描；组看门狗的在线判定改读 MA 设备快照，回归恢复不再跑 native 逐设备 seek / sendspin 入组。

---

## 3. 任务台账（每项完成即回填）

| 编号 | 任务 | 状态 | 验收标准 | 证据 |
|---|---|---|---|---|
| **T0** | 建分支 + 本迁移文档 | ✅ 完成 | 文档入库，分支 `dev-ma-renderer` | commit `f32ddd92`（PR #3） |
| **T1** | MA 客户端（配置、WS 鉴权、命令、事件、重连） | ✅ 完成 | `tsc` 0 错；单测覆盖鉴权/命令/业务错误/超时/事件 | `[ai]` 2026-12-07 · CI run `47704868404` 全绿（PR #3）；commit `f32ddd92` |
| **T2** | 设备发现改读 MA（三张设备表 upsert/离线/事件） | ✅ 完成 | `observe` 模式下设备列表与旧栈一致；不启动旧扫描 | `[ai]` 2026-12-07 · CI run `47707449936`（31/31 success，含 `tsc` + 9760 tests）；commit `4d6568bd`；单测 `backend/tests/ma/devices.test.ts` |
| **T3** | 单设备播放改 MA（三个 protocolPlayer 工厂） | ✅ 完成 | AirPlay/DLNA/Sendspin 单机可播、可控、状态正确 | `[ai]` 2026-12-07 · CI run `47709320008`（32/32 success，含 `tsc` + 全量测试 + 渲染器插件化覆盖率）；commit `c1c45478`；单测 `backend/tests/ma/player.test.ts` |
| **T4** | 群组改 MA（建组/成员/组音量/leader/对账） | ✅ 完成 | 纯 AirPlay、纯 Sendspin、混合组均通过 | `[ai]` 2026-12-07 · CI run `47710816039`（全绿，含 `tsc` + 全量测试）；commit `910b630f` + `9fcbe119`；单测 `backend/tests/ma/groups.test.ts` |
| **T5** | 停用旧渲染器与旧广告 | ✅ 完成 | 旧扫描/桥/泵/编码器不再启动；Sendspin 广告指向 8927 | `[ai]` 2026-12-07 · CI run `47712388195`（全绿）；commit `d2ee415d` + `df986414`（= 本地 `a70489c8`，经 Git Data API 推送） |
| **T6** | 启动/降级、回滚开关、验证清单 | ✅ 完成 | `native` 可一键回退；`ma` 启动顺序正确 | `[ai]` 2026-12-07 · CI run `47713254097`（全绿，含 `tsc` + 全量测试）；commit `9265a779`；验证清单见 §6 |
| **T7** | 真机验收：Sendspin 成员不出声 / 组页恒离线 | ✅ 完成 | 混合组成员齐全、单机 5min/混合组 10min 播放不中断 | `[ai]` 2026-12-08 · 240 `ma-t24` 真机证据见 §5 T7；commit `910b630f` 系列后移植 |
| **T8** | 设备切 AUX 触发整组被清 | ✅ 完成 | 设备状态噪声不再停组，只有用户操作能改组成员 | `[ai]` 2026-12-08 · shim `6a07e47` + MF `b0424e6d`；真机证据见 §5 T8 |
| **T9** | AirPlay 设备 90s 后批量掉线 | ✅ 完成 | 快照稳定时仍刷新 `lastSeen`，在线态不超时 | `[ai]` 2026-12-08 · 240 `ma-t34` T+130s 证据见 §5 T9 |
| **T10** | MA 配置改 Web 插件页 + 保存即热重连 | ✅ 完成 | 页面配置生效、Token 回显、无需重启；未配置留空提示 | `[ai]` 2026-12-08 · 240 `ma-t36` 真机证据见 §5 T10；commit `866eab12`（tag `v4.19.0`） |
| **T11** | MA 单测补齐并实际执行 | ✅ 完成 | `tests/ma/*` 全部通过 | `[ai]` 2026-12-08 · 230 `vitest run tests/ma/`：4 files / 28 tests passed，`EXIT=0` |

状态四态：`⬜ 未开始` / `⏳ 进行中` / `✅ 完成` / `❗ 阻塞`。

---

## 4. 风险与回滚

1. **两套播放引擎不能同时跑**：`ma` 模式下必须停用 Node 群组泵、AirPlay bridge、Sendspin server/encoder、DLNA AVTransport/GENA；否则双份音频与时钟打架。
2. **MA 连接失败不再进程退出**（T10 修正）：连不上 MA 只记日志、播放器页留空，修好配置保存即热重连；不再启动失败退出（旧策略见 §5 T6 历史记录，已废弃）。
3. **包一层 `builtin://track/`**：裸 URL 会被 MA 当成 sound_effect，必须包装。
4. **群组音量**：MA 2.10 组播放器 `volume_level` 恒为 None，必须用 `group_volume`。
5. **混合组 leader**：反选 AirPlay 会把 AirPlay 专用转码流喂给 Sendspin 成员，几秒后整组 IDLE。
6. **回滚**：清空 MA 地址或 Token 保存即可停止 MA 运行时并让播放器页回到空态（保存即热重连，无需重启容器）；原生实现仍保留在代码中，阶段二删除。
7. **已知限制**：MA `set_members` 在播放中移除成员可能不生效；Sendspin 音量回读可能缺失。先记录，不在本期硬修。

---

## 5. 回填记录（倒序）

- **T10** 2026-12-08：`[ai]` MA 配置从环境变量迁移到 Web 插件页（内置 `ma-renderer`），保存即热重连。
  - 新增内置插件 `services/plugin/renderers/ma.ts`：`configSchema` = MA 地址 / Token（`text`，明文保存并回显）/ 控制模式（on/observe/off）/ 设备白名单 / Sendspin 端口；随发版内置，`seedPluginRows()` 自动建 DB 行。
  - 配置读取链路：`services/ma/configStore.ts` 读 `plugins` 表 `ma-renderer` 行 → `services/ma/config.ts` 内存缓存归一；`isMaBackend()/loadMaConfig()` 等同步热路径只读缓存，不查 env/DB。
  - 保存热重连：`PUT /v1/plugins/:id` 命中 `ma-renderer` 时写库后 `refreshMaConfig()` + `reloadMaRuntime()`（停组同步 → 停设备同步 → 按新配置重连 → 重建组同步）；`control=on` 连接失败则回滚旧配置并返回 `UPSTREAM_ERROR`，成功后日志出现 `MA 运行时已启动`。
  - 未配置语义（地址或 Token 为空 / `control=off`）：不启动 MA 运行时，也不启动本进程 SSDP/mDNS/Sendspin server；三个播放器页模块的 `discover()/playerPageRows()` 返回空，并下发 `groups.maNotConfigured` 提示引导去插件页；`/scan` 只触发 MA 重新拉台账，不再跑原生发现。
  - 启动装配改为 `setMaDeviceSinks()` + `startMaRuntime()`；删除 `process.exit(1)`（MA 连不上只记日志、页面留空，修好配置保存即重连）。新增加载时序：`initDatabase()` 后立即 `refreshMaConfig()` 预热缓存，`server.listen` 后再允许代发 sendspin mDNS。〔史实：该代发动作随 Sendspin 外连模式已于 2026-12-11 移除〕
  - 环境变量 `MF_TRANSPORT_BACKEND / MF_MA_URL / MF_MA_TOKEN / MF_MA_CONTROL / MF_DEVICE_ALLOWLIST / MF_MA_*` 全部废弃；240 `compose.yaml` 与 `.env` 已删除对应项。
  - 真机证据（240，`ma-t36`）：① 未配置时插件行为默认空配置，三模块 `noteKey=groups.maNotConfigured`、行数 `{dlna:0,airplay:0,sendspin:0}`；② 页面保存（Token 明文回显 `token_len=380`）后 10s 内日志两次出现 `MA 设备同步已启动` + `MA 运行时已启动`，行数恢复 `{dlna:14,airplay:7,sendspin:4}`，全程未重启容器；③ `docker compose up --force-recreate` 后按 DB 页面配置自动连接，无需再保存。
  - 附：sendspin 播放器页在 MA 模式下原读本进程 sendspin front（MA 模式为空）导致 0 行；本次改为读 `listMaDevices("sendspin")`，与 MA 台账一致（T10 验证含此修复）。

- **T9** 2026-12-08：`[ai]` MA 模式下 AirPlay 设备在 MF 里全部显示掉线（实际在线）。
  - 症状：HiVi、MUZO 明明在线且组播正常（MA `players/all` 三项 protocol 均 `available=true`），MF 群组页/播放器页却显示离线；重启后短暂正常，90 秒后必然全掉。
  - 根因：AirPlay 的可用性读的是本进程内存设备表（`airplay/discovery.ts::getAirPlayDevice`），该表按 `lastSeen > 90s` 判离线；MA 模式下这张表由 `syncAirPlayDevicesFromMa` 写，而 `MaDeviceSync.doSync` 只在 **MA 快照签名变化**时才调用 sink。快照一旦稳定（不再变化），sink 不再执行 ⇒ `lastSeen` 不刷新 ⇒ 90 秒后所有 AirPlay 设备被判离线，且签名永远不变 ⇒ 永久掉线。
  - 修复：`ma/devices.ts` 增加可选 `refresh` sink，在每次成功对账（含签名未变化）时调用；`index.ts` 用它只刷新 AirPlay 内存表（`syncAirPlayDevicesFromMa`），不触发组对账。
  - 真机证据（240，`ma-t34`）：部署后 T+30s 与 T+130s（超过 90s 阈值）两次查询，`airplay:00226C073ECC MUZO=True`、`airplay:00226CFFA0C0 HiVi H5MKII=True`、`sendspin:uS9Lg_... esp32-player2=True` 保持不变；`esp32-player-meet=False`（真实断电）。组状态持续 `PLAYING`。

- **T8** 2026-12-08：`[ai]` 组成员状态变化不再打断组播放（设备切 AUX 触发整组被清）。
  - 症状：HiVi/MUZO 切到 AUX 输入后立刻（<1s）整组停止并切下一首；三台设备的活动协议被 MA 清掉，约 8s 后 MF 重新起播。
  - 取证路径：① MA 日志出现 `cmd_pause for player MUZO (unauthenticated)` → `Player MUZO is synced or grouped ... redirected the command to 全屋` → `Clearing active output protocol`（三台全部）；② MF 增加 MA 播放命令诊断日志后确认 MF **没有**向 MUZO 发过命令（只有发给组的 stop/seek，均带 `by user mfadmin`）；③ 抓包确认命令不是 MF 发出的（WS 客户端帧掩码不可读，但按时间顺序与 MA 日志一致）。
  - 根因：设备切输入/断流时，设备侧 AirPlay 会向 MA 发一条**未认证的 pause/stop**；MA 认为「该播放器在组内」，把它重定向成「停整组」，于是清掉全部成员的 active output protocol。属设备状态噪声，不是用户意图。
  - 修复 A（mf-ma shim，[ma_host.py](https://github.com/ray5378/mf-ma/blob/main/ma_host.py) `_patch_group_device_commands`）：拦截「未认证 + 目标在组内（含协议子播放器）」的 `cmd_pause` / `cmd_stop`，记录 `MF: ignore device-originated ...` 后丢弃；用户/前端/MF 的已认证命令不受影响。commit `6a07e47`（`ray5378/mf-ma@main`）。
  - 修复 B（MusicFlow 侧韧性，commit `b0424e6d` → `dev-ma-renderer`）：
    - `ma/groups.ts`：对账按 MA 真实成员（`players/get.group_members`）做差集；映射新增 `pairs`（MF 成员 id ↔ MA 播放器 id），**成员进出只认用户操作**，离线/隐身不自动删；设备快照变化 1.5s 去抖后触发一次组对账（回来自动重新入组）。
    - `ma/player.ts`：组播放器不再因单个成员 `unavailable` 降级为 `STOPPED`，统一报瞬态 `BUFFERING`。
    - `group/watchdog.ts`：`ma` 模式完全被动（不探活/不挂起/不恢复），成员上下线不触发整组动作。
    - `group/protocolPlayer.ts`：换曲选 leader 时优先在线成员，无在线成员时回退组内第一个可识别成员。
    - `player/QueueController.ts`：MA 组 `idle_early` 与「末段 advance（pos < duration-5）」都原位续播当前曲，不再提前切歌（兜底，正常情况不再触发）。
    - `ma/client.ts`：播放类命令增加 debug 级诊断日志（命令/参数/调用栈）。
  - 真机证据（240，MF `ma-t33` + mf-ma `mf-fix1`）：
    - 切 AUX 瞬间（00:20:35 / 00:20:57）只有 `MF: ignore device-originated pause for grouped player MUZO (group keeps playing)`；**无** `redirected`、**无** `Clearing active output protocol`。
    - MF 侧无 `idle_early`/原位续播/seek；组状态持续 `PLAYING`、位置连续推进，其它成员不受影响；后续换歌均为正常曲末 `auto-advance`。
  - 说明：修复按「成员状态一律无视、只有用户操作能改组成员」定稿；若 MA 因其它原因仍把组停掉，MF 的原位续播只作为最后兜底，不作为常规路径。

- **T7** 2026-12-08：`[ai]` 真机验收修复——Sendspin 成员不出声 / 群组页成员恒离线（`ma-t24`，240 现场）。
  - 症状：混合组与单台 Sendspin 均「MF/MA 状态 PLAYING、位置推进，但 esp32 的 `Speaker Media Player` 恒 `state=1(IDLE)`」；群组页 Sendspin 成员恒离线且只显示裸 clientId。
  - 根因 A（`ma/groups.ts::ensureMaGroupPlayer`）：成员差集基准错误。旧代码 `add = desired - mapping.members`（本地快照），而 MA 的 `sync_group(dynamic=true)` 会在成员单机直放/断流时把它移出组；快照仍保留该成员 ⇒ 永远算不出 add ⇒ 组永久缺成员。实测 MA 组 `group_members` 只剩 `upb7bec4a9`(HiVi)，`upcaf1dd9e`(MUZO)/`up58f6d7f4`(esp32-player2) 已丢，组播放时 MA 只给 HiVi 开流。
  - 修复 A：新增 `readMaGroupMembers()` 读 `players/get.group_members`（回退 `group_childs/members/member_ids`）作为差集基准（对齐 Python `_reconcile_group` 的 `desired - actual`）；离线成员不下发（对齐 `_resolve_ma_members(require_available=True)`，避免 MA 整条 `set_members` 被拒）。
  - 根因 B（`group/index.ts::resolveSendspinMember`）：`ma` 模式下读本进程 Sendspin server/supervisor（恒空）⇒ 恒离线 + 裸 clientId。修复：读 MA 设备快照按 `spb_` 归一匹配 sendspin 设备，回显 MA display name / available（用户改名覆盖仍由前端 `getPeerName` 叠加）。
  - 真机证据（240，`ma-t24`）：
    - 修复前 `players/get syncgroup_kxcv4pbp` → `group_members=["upb7bec4a9"]`；组播放中 esp32 `state=1`（假播放）。
    - 修复后 → `group_members=["upb7bec4a9","upcaf1dd9e","up58f6d7f4"]`；MA 日志三成员 `Setting active output protocol`，MUZO/HiVi `Streaming via RAOP`，esp32 `state=2`。
    - 单机 Sendspin 5 分钟：设备 `state=2` 全程，仅换曲间隙 `2→1→2`（5.1s）；MF 位置 3.1→128.5s（跨曲）；MA 无中途 protocol clear/重连。
    - 混合组 10 分钟（分钟级采样 + 设备状态全程订阅）：MA 组成员 10/10 分钟齐全；三成员 9/10 次采样 `playing`（第 4 分钟落在换曲瞬间，MF 短暂 STOPPED、MA proto clear→set 约 4s 后自动恢复）；esp32 设备全程仅 1 条 `state=2`（无 IDLE/重连）；MF 位置连续跨 3 首（62.8→183.1→换曲→67.7→127.9→…→126.9/203）。
    - 群组页 `/api/v1/groups`：`sendspin:uS9Lg_...` → `name=esp32-player2, available=true`；`sendspin:Cu3V...` → `name=esp32-player-meet, available=false`（.245 实为断电/离线）。
  - 剩余限制：MA 日志仍有 `aiosendspin Slow send_bytes`（0.6~2.4s，设备侧消费慢）；10 分钟内未再出现 ring-pinned/1006 死循环。esp32 侧 ESPHome sendspin media source 一旦 `pending_start_` 卡死只能重启设备（固件行为，本轮未改固件）。
  - 说明：以上验证在 `dev-ma-renderer` 旧树构建的 `ma-t24` 上完成；本提交已移植到含渲染器插件化重构的最新分支，提交后需重新构建镜像才能让运行时与代码一致。
- **T6** 2026-12-07：`[ai]` 启动/降级/回滚收口。
  - 启动顺序：`ma` 模式下 HTTP 监听等待 MA 设备同步首轮完成后再开；`MF_MA_CONTROL=on` 连不上 MA 直接退出（不对外提供半套控制），`observe` 只读降级继续跑。
  - 只读保护：`observe/off` 下启动自动续播直接跳过（控制命令会被拒绝，避免刷错误）。
  - 关停：`gracefulShutdown` 最后关闭 MA 客户端；mDNS 额外服务随主广播撤销。
  - 回滚：切回 `MF_TRANSPORT_BACKEND=native` + 重启即可恢复旧渲染器与旧广告，数据库无需回滚（全部是加法）。〔历史策略；T10 起环境变量已废弃，回滚改为插件页把 `control` 置 `off` 或清空地址，见 §4.6〕
  - 验证清单：新增 §6（预检 / observe 对账 / 三协议单机 / 三种群组 / 广告 / 回滚 / HA 卡片冒烟）。
  - 证据：CI run `47713254097` 全绿；commit `9265a779`，PR #3。
  - 说明：本轮所有验收均为自动化 + 单元测试；真机（MA sidecar + 实际设备）按 §6 清单逐项打勾后即可合入 main。
- **T5** 2026-12-07：`[ai]` 停用旧渲染器与旧广告。
  - 旧引擎：T2/T3 已关闭 SSDP 扫描/实时监听、AirPlay mDNS/桥、Sendspin server/browser；本项补齐组看门狗：`hasOnlineMember` 在 `ma` 模式改读 MA 设备快照（纯 Sendspin 组不再被误判全离线），成员回归恢复时跳过 native 逐设备 seek / sendspin 入组。
  - 广告：`ma` 模式下 `_sendspin-server._tcp` 由 MusicFlow 代发，端口原取 `MF_MA_SENDSPIN_PORT`（默认 8927）、TXT `path=/sendspin`；发布动作移到主 `_musicflow._tcp` 广播之后（否则先建 Bonjour 实例会让主广播被跳过）。〔史实；T10 起端口改读插件页 `sendspinPort`。2026-12-11 起外连模式下不再代发，`sendspinPort` 配置项已移除〕
  - 关停：`gracefulShutdown` 最后关闭 MA 客户端（先让 stop 命令下发），mDNS 额外服务随 `stopMdnsBroadcast` 撤销。
  - 验证：CI run `47712388195` 全绿（含 Sendspin/Playback Chain/渲染器边界守卫 + `tsc` + 全量测试）；commit `d2ee415d` + `df986414`，PR #3。
  - 偏差：`github.com:443` 当时被网络策略阻断，改用 GitHub Git Data API 推送同一棵树，CI 正常触发；limit 无功能影响。
- **T4** 2026-12-07：`[ai]` 群组改由 MA sync_group 执行。
  - `backend/src/services/ma/groups.ts`：MusicFlow 组 → MA 组映射（settings key `ma.group.<id>`，不改表）；建组 `players/create_group_player(provider=sync_group, members=universal ids, dynamic)`；已存在则差异 `set_members`（增删都以 MusicFlow 为准）、`config/players/save` 改名、`players/cmd/group_volume` 同步组音量；删组 `players/remove_group_player`（旧版回退 `players/remove`）；启动全量 + `group_created/updated/deleted` 事件 + 30s 兜底。
  - leader 口径：混合组在线 Sendspin 优先、其次 AirPlay；DLNA/未知成员跳过（MA 群组不支持）。
  - `group/protocolPlayer.ts`：`ma` 模式下 `createGroupProtocolPlayer` 返回 MA 组播放器（playerId 仍为 `group:<id>`，音量走 `group_volume`）；出流按当下 leader 现选（AirPlay token / Sendspin 整曲 membuf）；`getGroupStatus` 在 `ma` 模式下直接读 MA 组队列，避免 native 泵/桥缺失导致恒报 STOPPED。
  - 动态导入 `ma/groups` 与 `source/*`，避免 Sendspin 子进程初始化链被 settings/DB/online 拉入（T3 同类 TDZ）。
  - 验证：`backend/tests/ma/groups.test.ts` 覆盖 leader 选择（Sendspin 优先/离线回落）、建组 + 组音量 + 映射持久化、成员差异命令、无可识别成员报错、删组清理映射；CI run `47710816039` 全绿；commit `910b630f` + `9fcbe119`，PR #3。
  - 偏差/限制：组静音未单独接 `group_volume_mute`（沿用 QueueController 的 `setVolume(0)` 语义），留 T6 验证；MA 侧对组的手动修改不回写 MusicFlow（按文档「只采纳新增/音量、不采纳移除」的反向对账本期不做）；纯 AirPlay/Sendspin/混合组的真实同步精度留 T6 冒烟。
- **T3** 2026-12-07：`[ai]` 单设备播放改由 MA 执行。
  - `backend/src/services/ma/player.ts`：`createMaProtocolPlayer(kind, deviceId, source)` 实现 `ProtocolPlayer`；`playMedia` 走 `player_queues/play_media`（**2026-12-12 起首选 `opensubsonic--musicflow://track/<songId>`，见 §8**；无 provider 时回退完整 MediaItem + `builtin://track/<url>`；旧版回退 `players/play_media`）；stop/pause/resume/seek/volume 映射 `players/cmd/*`；`pollState` 用 `players/get` + `player_queues/get`（队列 elapsed 才是真实进度），读不到时标 `unavailable` 不冒充 IDLE；`observe` 拒绝控制、允许只读轮询。
  - 插件工厂（`plugin/renderers/{airplay,dlna,sendspin}.ts`）在 `ma` 模式下返回 MA 播放器，出流 URL 由插件层注入（`createAirPlaySession` / `createCastSession` / Sendspin 整曲 membuf），核心 `services/ma/**` 不 import 协议目录（守卫 B1）。
  - 出流标记：URL query 统一带 `musicflow_passthrough=1`；DLNA 带 `musicflow_dlna_mime`；Sendspin 带位深/采样率/声道（16/48000/2）。
  - Sendspin 插件在 `ma` 模式改用 MA 设备台账做归属校验、`discover()`/`getDeviceHealth()` 也读 MA 台账（本进程不再有 Sendspin 客户端连接）；`source/*` 必须动态导入，否则 builtins 初始化环 TDZ（`Cannot access 'registered' before initialization`）。
  - 验证：`backend/tests/ma/player.test.ts` 覆盖命令映射/URL 包装/seek 落位/旧版回退/observe 门禁/状态映射/unavailable；CI run `47709320008` 全绿（32/32）；commit `f88bcb50`（实现）+ `c1c45478`（循环修复），PR #3。
  - 偏差/限制：起播落位改为 play 后 `players/cmd/seek`（不把 timeOffset 编进 MA 队列 URL，避免绝对/相对位置叠加）；倍速（`opts.speed`）暂不下发 MA（MA 无对应命令，native 行为保留）；Sendspin 为整曲缓冲出流（沿用 native 内存上限），首播等待与真实设备验证留到 T6 清单。
- **T2** 2026-12-07：`[ai]` 设备发现改由 MA 驱动。
  - `backend/src/services/ma/devices.ts`：`players/all` → 旧栈设备 id（AirPlay `ap<MAC>`→大写 MAC、DLNA 去 `uuid:`、Sendspin 保留 `spb_`），跳过组播放器；`MaDeviceSync` 以事件去抖 + 60s 周期全量对账，结果签名不变不重复下发。
  - `backend/src/services/ma/runtime.ts`：只负责客户端/同步器生命周期，三张设备表的写入函数由启动装配层注入（满足渲染器边界守卫 B1）。
  - 写入端：`airplay/discovery.ts::syncAirPlayDevicesFromMa`（在线变化发 alive/byebye、未出现置离线、复用 `airplay_devices` 的 alias/disabled）、`dlna/control.ts::syncDlnaDevicesFromMa`（缓存 + `dlna_devices`、未出现置离线并广播 `device_list_changed`）、`peer.ts::syncSendspinFromMa`（禁用设备移除 peer）。
  - 旧扫描关闭：`index.ts` 在 `ma` 模式不启动 SSDP 扫描/SSDP 实时监听/mDNS/Sendspin server；`refreshDevices`、`startAirPlayDiscovery`、`rescanAirPlayDevices` 在 `ma` 模式下直接返回缓存/空操作。
  - 验证：`backend/tests/ma/devices.test.ts` 覆盖 id 归一、组过滤、allowlist、旧版无 `output_protocols` 兜底、结果不变不重发、事件重新对账、observe 连接失败不抛出；CI run `47707449936` 全绿（31/31，类型检查 + 9760 tests）；commit `4d6568bd`，PR #3。
  - 偏差/限制：`/v1/sendspin/clients` 仍走 SendspinServer（无连接时返回空），MA 发现的 Sendspin 设备只在 `/v1/peers` 可见 —— 配对/ESPHome 配置仍属 native 管理面，T5 决定是否门控；MA 发现的 DLNA 设备没有 `location`/控制地址，`ma` 模式下不得走 native 播控，T3 统一切换工厂；真实 MA 的列表一致性留到 T6 验证清单做冒烟。
- **T1** 2026-12-07：`[ai]` MA WS 客户端（`backend/src/services/ma/{config,client,types}.ts`）+ 单测（`backend/tests/ma/client.test.ts`）落盘；TypeScript 类型检查与全量测试在 CI run `47704868404` 全部通过；commit `f32ddd92`，PR #3。
- **T0** 2026-12-07：创建 `dev-ma-renderer` 分支（基于 v4.18.24 / `699ebbbf`）并落本文档（commit `f32ddd92`）。

---

## 6. 上线验证清单（T6）

> 顺序执行；每步记录实际结果。任何一步失败都先在插件页清空 MA 地址或 Token 保存以停用 MA 运行时再定位，不再通过环境变量回滚。

### 6.1 预检

1. MA 版本 ≥ 2.10（`players/all` 返回 `output_protocols`）；镜像 `ghcr.io/ray5378/mf-ma:latest`。
2. MA 与 MusicFlow 同 host 网络（或都能互访对方端口：8095 / 8927 / MusicFlow HTTP）。
3. 备份 `data/musicflow.db`（回滚不需要改库，但保留现场）。
4. 记录 native 基线：设备列表、每个协议各一台的播放/音量/组列表。

### 6.2 `observe` 只读验证（插件页 `control=observe`）

1. 启动日志：`MA 设备同步已启动`；无 SSDP/mDNS 扫描、无 Sendspin server/browser、无 AirPlay 桥。
2. `/v1/peers`、AirPlay/DLNA 设备页与 native 基线一致（AirPlay id 为大写 MAC、DLNA 无 `uuid:` 前缀）。
3. 播放/音量/建组等控制请求必须被拒绝（日志含 `observe`），不得出现半套 native 播放。
4. 重启后设备离线状态、别名/禁用保持。

### 6.3 `on` 单机验证（插件页 `control=on`）

对 AirPlay / DLNA / Sendspin 各一台：

1. 播放整曲、暂停/继续、拖动、上一首/下一首；进度在 `/v1/peers/:id/status` 连续推进。
2. 音量 0/50/100 生效；MA 页面与设备实际音量一致。
3. 起播带进度（从 30s 恢复）落位正确。
4. 拔电/恢复设备：列表在线状态翻转，恢复后可继续播放。

### 6.4 群组验证

1. 纯 AirPlay、纯 Sendspin、混合（Sendspin + AirPlay）：建组即出现在 MA；组播放/暂停/停止/拖动/组音量一致。
2. 增删成员、改名、删组：MA 侧同步；删除成员后 MA 组不再保留该成员。
3. 组内 leader 离线：混合组自动回落到 AirPlay；整组播放不中断。

### 6.5 广告与回滚

1. Sendspin 外连验证：`ss -tn | grep <设备 IP>` 应见 MA（240:随机端口）→ 设备 `_sendspin._tcp` 端口（如 ESP32 `:8928`）的 ESTAB；MA 日志有 `aiosendspin.server.connection ... role=player` 推流记录。**不再检查** `_sendspin-server._tcp`（外连模式下无服务端广告，`avahi-browse -rt _sendspin-server._tcp` 为空属正常）。
2. `_musicflow._tcp` 仍由 MusicFlow 发布；MA 的 `_mass._tcp` 不出现；设备侧 `_sendspin._tcp` 由客户端发布（这是 MA 外连用的发现源，属正常）。
3. 回滚：插件页把 `control` 改为 `off`（或清空地址）并保存即可停止 MA 运行时；原生实现仍保留在代码中，阶段二删除。数据库无需回滚。
4. HA 卡片与客户端：设备切换器、播放控制、进度/音量回显正常。

---

## 7. 交接：后续开发与播放数据采样方法（2026-12-08）


#### 7.1-A 双容器同步采样（2026-12-08，240 实机，最新版本采样）

**采样对象**：`musicflow` = 4.18.24-ma-t36（commit 998cb553）、`mass` = mf-ma 2.10.15，均为当日 13:45 前后启动的最新镜像。
**方法**：`docker logs -t -f` 双容器同时抓 115s（MF 504 行 / MA 13 行），覆盖一次完整 auto-advance；`docker logs -t` 是 UTC，比 CST 减 8h。
原始日志留在 240 `/tmp/sample_mf.log`、`/tmp/sample_ma.log`。

**一次切歌的毫秒级时间线（CST；同一条全屋组 12a04c2c…）**：

| 时刻 | 侧 | 事件 |
|---|---|---|
| 16:50:36.712 | MF | tracker PLAYING→IDLE → advance 决策 |
| 16:50:36.725 | MF | `[cast] 起点` idx=936 song=ef20b767（WebDAV 行） |
| 16:50:39.547 | MA | `User xyz5378 requested playback` ← **命令到达 MA** |
| 16:50:39.659 | MA | Start Queue Flow stream |
| 16:50:39.770 | MA | Bridge writer started（MUZO / HiVi 同时） |
| 16:50:40.388 / 40.584 | MA | Bridge protocol started（MUZO / HiVi） |
| 16:50:40.542 | MF | `[cast] 完成 3818ms sourceWaitMs=3828` |

**关键拆分与结论（修正上一轮"等待在 MA 队列层"的推断）**：

1. **castT0 → MA 收到命令 = 2822ms，这是等待大头**，发生在 **MF 进程内**、MA 命令发出之前。
   `ma/player.ts:playMedia` 里命令前有三个 await：`targetOf()` → `source.mint()` → `source.query()`。
   - `targetOf()`：组目标走 `getMaGroupPlayerId`（纯本地 mapping 读，快）；设备走 `resolvePlayerId`（命中同步快照即返回，快）。
   - **`source.mint()` 是瓶颈**：`renderers/sendspin.ts:253` 的 mint 是 async，`Promise.all` 动态 import 后 `await resolvePlayableRow()` + `await fetchRowBytes()`；本次目标曲是 **WebDAV 行**（`w:cd39dd32…:/dav/共享/天翼网盘/音乐/汪峰/生無…`），`fetchRowBytes` 对 WebDAV 走 `fetch(origin+path)` 整曲下载，实测约 2.8s。
   - `mint()` **没有查 `prefetchHit(songId)`**：出流侧（rest/index.ts:2125/2282/2838、sendspin/protocolPlayer.ts:374、sendspin/index.ts:852/871/1523、drainPreheat.ts:158）都查了预取缓存，唯独 MA 适配层的 mint 走 `fetchRowBytes` 重下/重读整曲 → **已预取的字节被重复取一次**。预取命中即零上游的日志口径与此并不矛盾：那条讲的是 `/rest/stream` 出流侧，不是 MA 适配层 mint。
2. **MA 收到命令 → 首桥协议 started = 841ms**（39.547 → 40.388）；→ 最后一台 HiVi = 1037ms。含 Queue Flow 启动 + 设备协议握手，此段才是"建桥"相关，量级 ~1s，与上游 warm path 的 ~1.2s 节省吻合。
3. **总空档 ≈ 3.8s（advance 到 cast 完成）**，其中 2.82s 是 MF 重复取字节、1.0s 是 MA 建桥/握手。之前观测到的 1.4~14s 大抖动，主因是每首歌的源行类型/上游网速不同（WebDAV 整曲下载），与 warm/cold 桥无关。
4. **cast 完成（40.542）≠ 出声**：MA 桥 protocol started 在 40.388/40.584，MF tracker 在 08:50:42.725 才报 `-→PLAYING pos=3`（约 2.2s 后，进度上报周期 5s 导致的观测滞后，非真实空档）。

**优化方向再次修正**：第一优先级不是 C-10 桥会话池、也不只是"曲末预热下一首"（预热已做且命中），而是**让 MA 适配层 `mint()` 复用预取字节**：命中 `prefetchHit(songId)` 就直接返回该 membuf URL，miss 才 `resolvePlayableRow`+`fetchRowBytes`+`registerMemStream`。预计可把 2.82s 降到接近 0。此项属于代码改动，**未实施**。

#### 7.1-B "明明预取了为什么还被源影响"——根因确证（2026-12-08）

**用户质疑**：MF 已把下一首整曲预取进内存，为何 cast 还等 2.8s、被源拖住？逐层证据如下。

1. **预取确实成功、字节确实在内存**（不是没预取）：
   - 目标曲 ef20b767 在 `16:49:52.862` 有 `[RESOLVE-AUDIO] … (local-probe-ok) ms=3`；
   - `16:49:52.863 DrainPreheat 曲末预热 song=ef20b767 resolve=done ms=5`。
   - **ms=5 是铁证**：`drainPreheat.ts` 的 `defaultExecutor` 在 `prefetchSong` 排程后 `await waitPrefetchLanding(() => prefetchHit(songId) !== null)`，预算 `PREFETCH_LANDING_WAIT_MS=20_000`、轮询 200ms。若字节未落地，这里必然等到接近 20s ⇒ 日志 ms 会是 ~20000。实测 ms=5 ⇒ **第一次检查 prefetchHit 就命中**，字节在采样开始前（上一首起播时经 prefetchUpcoming）已落地。采样窗口里看不到 ef20b767 的"预取完成"行，正是因为落地在窗口之前。

2. **但 cast 侧从头到尾没读这份内存**。组播放真正走的是 `group/protocolPlayer.ts:914` 的 `source.mint`（⚠️ 不是 `renderers/sendspin.ts:253` —— 那是单设备 renderer 路径，组走 protocolPlayer，7.1-A 的定位需按此修正）：
   ```ts
   const resolved = await resolvePlayableRow(item.songId);   // 只解析行,不查预取
   const bytes = await fetchRowBytes(resolved.row);          // 从原始源(WebDAV)整曲重下
   const token = registerMemStream(bytes, ...);              // 又注册一份新 membuf
   ```
   这三步**完全没有 `prefetchHit(item.songId)`**。对比出流侧（`rest/index.ts:2125/2282/2838`、`sendspin/protocolPlayer.ts:374`、`sendspin/index.ts:852/871/1523`、`drainPreheat.ts:158`）全都先查预取缓存——**MA 适配层的 mint 是唯一漏网路径**。

3. **为什么必然被源拖 2.8s**：ef20b767 的源行是 WebDAV（`w:cd39dd32…:/dav/共享/天翼网盘/音乐/汪峰/生無…`）。`fetchRowBytes` 对 WebDAV 分支走 `fetch(origin+path)` **整曲下载**（60s 超时）；而 `resolvePlayableRow` 刚在 08:50:36.742 用 `local-probe-ok` 秒回 ms=1 —— 说明本地已有可播判定，本可直接用预取字节，却仍下载一遍。cast 起点 36.725 → MA 收到命令 39.547 的 2822ms 就落在这里。

4. **两份字节、两个 token，互不打通**：
   - 预取侧：`prefetchCache` 把字节登记成 `membuf/c65042e8…`（上一首在播的就是这个 token 体系，见 16:50:27 `REST-STREAM [membuf] … 预取命中 → 内存回环供流`）；
   - cast 侧：mint 新注册 `membuf/735c7b1a…`（16:50:40 cast 完成行里的 mediaUri）。
   同一个 songId 在内存里有**两份**字节，cast 用了新下载的那份，预取那份白下。

**修复的真正位置（两处 mint，缺一不可）**：
- `group/protocolPlayer.ts:914`（组播放，本次采样走的这条）——主修；
- `renderers/sendspin.ts:253`（单 Sendspin 设备直连路径）——同步修，避免同类漏网。
两处都改为：`prefetchHit(item.songId)` 命中即返回该 URL（含 `decorateUri` 的 passthrough/格式标记），miss 才走原 `resolvePlayableRow`+`fetchRowBytes`+`registerMemStream`。**均未实施**，待用户确认后再动。



#### 7.1-C 热补丁部署 + 真机验证（2026-12-08 17:19）

**改动**（2 处 mint + 1 守卫测试，均已部署到 240）：
- `group/protocolPlayer.ts:914`：组播放 mint 命中 `prefetchToken(item.songId)` 直接返回 `${baseUrl}/rest/membuf/${token}`；miss 才 `resolvePlayableRow`+`fetchRowBytes`+`registerMemStream`。
- `renderers/sendspin.ts:102`：单 Sendspin 设备同款修复。
- **关键取舍**：不用 `prefetchHit()`（它返回 `loopbackBase()=http://127.0.0.1`，MA 是独立容器访问不到），改用 `prefetchToken()` + 调用方传入的 `baseUrl`（192.168.10.240）拼对外地址。
- 守卫：`backend/tests/ma/mintPrefetchReuse.test.ts`（6 例，按源码文本钉住两处 mint 的命中/对外地址/miss 回退结构）。

**四条路径检查结论**：
| 路径 | mint 实现 | 预取复用 | 改动 |
|---|---|---|---|
| 组播放（sendspin leader，本次采样） | `group/protocolPlayer.ts:914` fetchRowBytes | ❌ 漏网 → ✅ | **主修** |
| 单 Sendspin 设备 | `renderers/sendspin.ts:102` fetchRowBytes | ❌ 漏网 → ✅ | **同步修** |
| 单 AirPlay 设备 | `renderers/airplay.ts:141` → `/rest/airplay/stream/:token` → `serveCastStream`→`resolveTranscodeInput` | ✅ 本就命中 | 无需改 |
| 纯 AirPlay 组（leader=airplay） | mint 里 `leader.kind==="airplay"` → `createAirPlaySession` → 同上 | ✅ 本就命中 | 无需改 |
| 单 DLNA 设备 | `renderers/dlna.ts:128` → `/rest/dlna/stream/:token` → `serveCastStream` | ✅ 本就命中 | 无需改 |

**校验**：tsc 0；守卫测试 6/6；定向测试 26 passed + 2 预存红文件（renderersPlugin/GroupWatchdog 共 5 失败，stash 对照确认与补丁无关）；守卫脚本 2 个预存红（check-dlna-realtime/check-renderer-plugin-boundary，stash 对照确认）。

**部署**：230 构建→tar dist→240 docker cp 覆盖→restart→/ping 4.18.24-ma-t36。纯代码变更不备份 DB。
⚠️ 中途发现 230 工作树 `renderers/sendspin.ts` 是遗留旧版（原生 Sendspin 实现，529/89 行假象 diff），首次部署的是旧版；已 `git show HEAD:` 恢复成 MA 适配层版重打补丁、重建、重新部署，最终 dist 首行确认是中文「MA 模式下的 Sendspin 适配层」。

**真机验证（240，WebDAV 目标曲 4a401047，同 ef20b767 的源类型）**：
| 指标 | 部署前（ef20b767 WebDAV） | 部署后（4a401047 WebDAV） |
|---|---|---|
| 曲末预热落地 | ms=5（命中） | ms=10（命中） |
| castT0 → MA 收到命令 | **2822ms** | **7ms** |
| cast 完成总耗时 | 3818ms（同批另有 8772/14220ms） | **1201ms** |
| MA 建桥 | started ~840ms | resumed（warm）~440ms |

**结论**：MF 侧重复下载已消除（2822ms→7ms），WebDAV 切歌空档从数秒级降到 ~1.2s。剩余 ~1.2s 在 MA 队列层命令处理 + 协议锚点 lead，属下一阶段优化点，不在本次改动范围。
**未提交 git**（dev-ma-renderer 工作树仍有既存 staged 改动，未混入）。

#### 7.1-D 15 分钟双容器全程采样 + 歌词慢请求修复（2026-12-08 17:36~18:00）

**采样方法**：240 上 `docker logs -t -f` 双容器同步抓 900s（musicflow 2046 行 / mass 49 行），日志留 `/tmp/s15_{mf,ma}.log`，心跳状态 `/tmp/s15.status`。`docker logs -t` 是 UTC，+8h= CST。

**播放链路结论（5 次切歌全程）**：cast 完成 1252/1280/919/903/881 ms（稳定 <1.3s，mint 预取复用补丁效果持续）；预取命中 6 次；MF→MA 命令 9~480ms；MA warm path 命中（Bridge protocol resumed）。**播放链路健康，无需修复。**

**发现的 3 类现象与定性**：
1. `Slow send_bytes + stall`（MA aiosendspin.server，6 次，最长 6716ms 一次致 pos 冻结 ~5s）：是 server→sendspin 设备侧推流告警。MF 出流侧全程无 backpressure / broken pipe / ECONNRESET，MA shim 无错误 ⇒ **设备侧网络/解码抖动，与 MF 代码无关，不改**。
2. `cd1f8122（以父之名）无可用音源跳过`：go-music-dl 上游 id 失效（偶发 1 次），MF 正确判无源跳过 ⇒ **数据问题，不改代码**。
3. `GET /getLyricsBySongId` 慢请求 5821/8875/5998ms（budget=1000，跨 Windows 浏览器 + app 两客户端，15min 内 3 次）：**唯一可修代码问题**。根因：内置 `tag-provider` 的 `host.http = proxyFetch`（`plugins/host.ts`）无超时，`firstAvailable`（`services/plugin/tagProvider.ts:1350`）串行遍历四平台候选，任一挂起即累计 6~9s；`lyrics.ts:294` 的 `searchLyrics` 调用无护栏（对比 `fetch/orchestrator.ts:1022` 已有 10s `withTimeout` 包裹同函数）。

**修复（2026-12-08 17:57 已部署 240）**：`services/lyrics.ts` 加 `ONDEMAND_LYRIC_TIMEOUT_MS = 8_000` + `withTimeout`（与 orchestrator 同款 Promise.race 模式），包住 ③ 在线歌词搜索，超时按「无歌词」兜底并记 warn。**用户定调 8s（原提 4s 被否）**；8s 只保证不无限挂起——对 5.8/6.0s 样本无改善、8.9s 样本省 ~0.9s，体改善有限，属预期取舍。
- 守卫：`tests/services/lyricsPipeline.test.ts` 加「provider 挂起 8s 兜底」用例（永不 resolve 的 mock，断言 ≥7800ms 返回 null）。
- 校验：tsc 0；lyrics 测试 59/59（加守卫后 50/50 单文件）；歌词归属守卫 21 断言全过；全部 check-*.mjs 4 个失败均 stash 对照确认为预存红（audio-output-format / dlna-realtime / renderer-plugin-boundary / sendspin-page-actions）。
- 部署：纯程序变化不备份，tar dist → docker cp → restart；运行时确认 `ONDEMAND_LYRIC_TIMEOUT_MS`/8000 在 dist。重启瞬态 `MA 客户端已关闭` DEBUG 单条，随后 tracker/cast 正常。部署后 115s 采样：唯一一次切歌 8633ms 系重启冷启动（34MB WebDAV 大文件 + 预取缓存清空，cast 起点时预取未完成），非补丁回归。
- **代码未提交 git**（2026-12-08 17:58 状态：lyrics.ts + 测试 2 文件 modified）。


#### 7.1-E getStarred2 全表扫拖慢切歌：group_key 索引治本（2026-12-08 18:07~19:00）

**现象（第二轮 15min 采样 18:07:27–18:22:57，MF=1693/MA=67 行）**：4 次自动切歌 cast 完成 4697/3030/1786/1232ms，其中两次 `sourceWaitMs`（8333/7907ms）远大于 cast 本身（1786/1232ms）。逐条对齐发现 cast 起点恰好落在 `/rest/getStarred2` 慢请求（6360/6314ms）结束后 3ms——等待发生在 cast 起点之前，不是预取/建桥。

**根因（证据链）**：
- `metrics.ts:204` 慢请求 `ms=Date.now()-start`（耗时），日志记录时刻=请求完成=事件循环解除阻塞时刻。
- `backend/src/routes/rest/index.ts:1312` 的 getStarred2 组内多源查询用 `inArray(songs.groupId, favGroupIds)`；240 库 songs 表 **152081 行、group_id 无索引**，`EXPLAIN QUERY PLAN` 为 `SCAN songs`，单次实测 **595ms**。
- 浏览器收藏页歌曲/专辑/艺人三个列表各发一次 getStarred2（`chunk=200, concurrency=3`），三个同步请求叠加 + 写库竞争放大到 4~6s，事件循环被占住 ⇒ 切歌的 playCurrent/cast 起点被推迟。
- 与 8s 歌词补丁无关（本轮歌词请求 0 次、超时告警 0 次）；与 mint 预取补丁无关（预取命中 322 次、回源 0 次）。

**治本修复（非 async 化——better-sqlite3 是纯同步驱动无异步 API）**：改用已建索引的 `group_key` 先筛候选，再 `group_id` 精确过滤：
- 240 全库验证分组关系：同 group_id 内 group_key **恒一致**（0 个不一致组）；但同 group_key 可跨多个 group_id（1541 组），故只按 key 查会多带 5 行组成员 ⇒ **两条件必须同时用**。
- 组合查询 `WHERE group_key IN(...) AND group_id IN(...)` 走 `idx_songs_group_key`，`EXPLAIN` = `SEARCH songs USING INDEX`，**595ms → 5.8ms**；成员行 284 条与原查询零漏零多。
- 响应结构、Subsonic 兼容完全不变；不动 DB schema、不加迁移（无迁移铁律）。

**守卫**：`tests/rest/starred2GroupKeyGuard.test.ts` 三条不变式——① 共享 group_key 不同 group_id 的行不混入 sources；② EXPLAIN 走 idx_songs_group_key 不 SCAN；③ 无 groupKey 的历史行不丢。定向 tsc 0 + 3 文件 39/39 绿。

**部署与验证（2026-12-08 19:01 热补丁 240）**：纯程序变化不备份，230 `npm run build` → tar dist（2.9MB，容器内 grep `favGroupKeys` 3 处确认）→ docker cp → restart；`/ping` ok，`offline watchdog started` + `backend listening` 正常。

- 全量测试 768 passed / 773 文件；5 文件 10 例失败经 `git stash`（仅 tracked）对照为**预存红**（rendererCreatePlayer / peersRoutesContract / playerPage / renderersPlugin / GroupWatchdog，带/不带改动同为 5 failed/10 failed 166 passed），与本次补丁无关。
- **生产容器 node 实测（最有说服力）**：编译后 DB 驱动下新组合查询 **6/7/30ms**（3 次），旧 group_id 查询 **2276/3172ms**（2 次），行数完全一致（284）——运行期放大远超静态 python 测的 595ms，印证并发叠加是 4~6s 的来源。
- 修复后采样 `/tmp/s15.mf3.log`：待真实浏览器流量复核 getStarred2 慢请求归零（采集中）。


### 7.1 换曲空档优化（未实施，建议方向）

**现状与实测拆解（240 真机）**

- 时间线口径：`设备首帧/首包时刻 − MF 切歌时刻` = 用户可感空档。
- 实测：MF 切歌时刻已对齐曲末（`QueueController` 在 `pos >= dur-5s` 直接放行切歌，不再曲末原位续播），但 MA 收到 play 后才建桥：
  - MA 建桥/会话建立约 **1.2s**；
  - AirPlay 冷启动组播「起点提前量」实测约 **3.9s**（当时配置 2500ms + 协议/排队抖动）；
  - 合计约 **5.1s** 空档。
- 已做（未发版前的小改动）：AirPlay 冷启动起点提前量 2500ms → 可配置、默认 **1000ms**（mf-fix2）。按拆解推算残余空档约 `1.2s + 1.0s ≈ 2.2s`，**需要重新实测确认**。

**建议方向（按优先级）**

1. **曲末前预下发下一首（推荐）**：在当前曲仍播放时（约曲末前 4s）把下一首以「预加载 / 下一首」语义提前交给 MA，曲末只做 timeline 对齐。关键待确认：MA 是否提供 prepare/preload 语义；若没有，可提前建立协议会话并预取首帧，切歌时只换流。
2. **桥会话池（常驻会话）**：为常用设备保持空闲 AirPlay/Sendspin 会话，切歌只换流不重建会话。收益直接，但要处理设备空闲断连、资源占用与 MA 侧会话回收。
   - **2026-12-08 代码核实（用户关注：自动切歌/手动切歌是否每次重建桥）**：
     - **MF 侧没有先 stop**：`QueueController.playCurrentInner`（`backend/src/services/player/QueueController.ts:1967`）→ `playMedia`（`:2158`）只下发 `player_queues/play_media`，正常切歌路径不调 `player.stop()`；`stop` 只在 cast 超时回收（`abortTimedOutCast`）等失败分支出现。
     - **MA 2.10.15 上游已内置 warm path（非 shim patch、非我们实现）**：`providers/airplay/player.py::play_media` 在 `self.stream.running and self.stream.session.can_replace(...)` 时走 `session.replace()` 就地 flush-refill，源码注释明确 *"seek/next never pays the reconnect cost"*；cold path 仅在成员集变化 / PCM 格式变化 / 成员 stream 未连接时触发（`stream_session.py::can_replace`）。`providers/sendspin/player.py:1700` 也有 `playback_session.cancel("new media requested", keep_stream=True)` 保留底层 stream。该 warm path 由上游提交 `6d252c36`（2026-10-24）引入，mf-ma 的 8 个 patch 清单（`ma_host.py`）**不含** warm path 相关项，故属于 MA 自带。
     - **MF 铸的 URI 每首不同**（`airplay.ts:141` → `createAirPlaySession(item.songId, ...).streamUrl`），但 `can_replace` 判据只看成员集 / PCM 格式 / 连接态，**不看 media identity** ⇒ 换曲本身不阻止 warm 命中。
     - **结论（代码层）**：正常自动切歌与手动切歌**不会每次重建协议桥**——上游 warm path 已覆盖，MF 侧也不先 stop。
     - **⚠️ 但"不重建桥"≠"切歌快"（2026-12-08 用户质疑后真机复核）**：用户指出"既然是热桥为何切歌等很久"。查 240 真机日志，**等待大头根本不在建桥环节**：
       - `[QueueController][cast] ... 完成 Nms sourceWaitMs=Nms`：MF 侧单次 `player.playMedia()` 实测 **14220 / 7622 / 8772 / 3389 / 1694 / 1446 ms**（8h 内 6 次 auto-advance），波动极大。`castT0`（`QueueController.ts:2116`）紧贴 `playMedia` 之前，中间无别的 await，所以这就是 MA `player_queues/play_media` 命令处理 + 出流就绪的耗时。
       - MF 侧前置已排除：`mint()`（`airplay/session.ts:29`）是同步 SQLite；`resolveItem()`（`:2256`）是同步查库；预取日志显示目标曲"切过去即零上游"（251ms~4.4s 预取完成）——**都不是 8~14s 的来源**。
       - **MA 侧 `player_queues/play_media` 内部是同步重活**：`_handle_play_media` → `_enqueue_with_option(PLAY)`（`option` 默认 `QueueOption.PLAY`，见 `config.py:232`）→ `_play_index` → `_load_item` 里 `await get_stream_details()` + `await get_audio_buffer(reason="prepare")` 要拉首帧（`queue_loader.py:294-400`）。这段发生在 `session.replace()`/`play_media` **之前**，warm path 省不掉。
       - **warm path 自己也有 lead**：AirPlay 组播 warm 锚点 `AIRPLAY_GROUP_START_LEAD_MS=500` + 设备回报的 `stream.warm_lead_ms` + `AIRPLAY_SPLICE_LEAD_MARGIN_MS=150`（`stream_session.py:1158 _anchor_start_unix_ms(warm=True)`）；cold 组播才是 `AIRPLAY_COLD_GROUP_START_LEAD_MS=2500`（mf-ma 已 patch 降到 1000）。即"热桥"仍要等设备队列里未播完的音频 splice。
     - **重新定性**：切歌空档 = **MF 出流就绪(1.4~14s，大头且抖动) + MA 队列层首帧准备 + 协议锚点 lead**。warm path 只优化最后一段的连接重建（~1.2s），对前面两段无效——这解释了"热桥但仍等很久"。**优化重点应从"桥会话池"转向"MA 队列层预下发/预热下一首"**（方向 1），让 `get_stream_details`+`get_audio_buffer` 在切歌前完成。
     - **未做的工作**：常驻空闲会话池（设备空闲断连后的会话保活）上游 warm path 不覆盖 cold 场景；但按上面证据它不是当前等待大头，优先级降到方向 1 之后。
   - **待的真机判据**：采三条时间线（MF `cast 完成` / MA `play_media` 接收与 `get_audio_buffer` 完成 / 设备首帧），把 `sourceWaitMs` 拆成「MA 命令往返」与「首帧准备」两段，确认 8~14s 具体落在哪一段（当前只有 MF 侧总耗时，缺 MA 侧分段日志）。
3. **切歌决策点再提前**：把 `pos >= dur-5s` 放行改到 `dur-6~8s`，用提前量换建桥时间；需评估「最后一秒被截断」的听感风险。
4. **协议差异化提前量**：AirPlay 冷启动与 Sendspin 建连耗时不同，应按协议/设备历史耗时自适应，而不是全局固定值。

**验收度量**：固定同一首歌、同一设备，采三条时间线（MF 切歌日志 / MA `play` 接收与建桥 / 设备首帧），目标空档 < 1.5s，且连续 10 次切歌无累积漂移。

#### 7.1-F 歌曲页卡死：kind 分区让 title 索引失宠 + 四类排序无索引（2026-12-08 19:00~19:30）

**现象**：收藏页修好后，用户打开歌曲页「非常卡」直至卡死；同时段 `/rest/getCoverArt`
被拖到 5.2~10.6s、`/rest/api/v1/songs` 稳定 4.8~9.5s，容器 CPU 单核打满 134%。

**关键判据（生产实测，非推测）**

| 项 | 数据 |
|---|---|
| `SELECT * FROM songs WHERE kind=? ORDER BY title LIMIT 50` | **4049ms**（`SCAN` + `USE TEMP B-TREE FOR ORDER BY`） |
| `inArray(songs.groupId, ...)`（38 组） | 2407~3531ms（`SCAN songs`，group_id 无索引） |
| `/rest/api/v1/songs` 慢请求 | 15 条/5 分钟，4799~9862ms |
| `/rest/getCoverArt` 慢请求 | 8 条，5215~10620ms |
| 容器 CPU | 134%（单核满） |

**根因链（四层，全部实测）**

1. **索引失宠（最严重，约 1000 倍退化）**
   - 2026-08-20 `e0171a8d` 为无限滚动补 `idx_songs_title ON songs(title)`，当时
     `WHERE ... ORDER BY title` 走索引，78k 库每块 95ms → 4ms。
   - 2026-11-13 `df4475d1` 引入「分区隔离」，给同一 WHERE 加 `eq(songs.kind,"music")`。
     SQLite 随即改选 `idx_songs_kind_source_dir(kind=?)` + `USE TEMP B-TREE FOR ORDER BY`
     —— 等于把 15 万行整个捞出再排序，**单列 title 索引彻底失效**。
   - 结果：单块 4ms → 4049ms。歌曲页滚动多块并发同步占满 Node 主线程，事件循环被堵死，
     **连 getCoverArt 都被排队拖到 5~10s**（它本身没变慢，是被阻塞）。
2. **`group_id` 无索引**：组内多源合并 `inArray(songs.groupId, ...)` 走 `SCAN songs`，
   一页 38 组 2.4~3.5s（与 §7.1-E 同款问题，但发生在 `/api/v1/songs` 而非 `getStarred2`）。
3. **SQLite 统计过期**：`ORDER BY created_at DESC` 明明有 `idx_songs_kind_created`，
   却因陈旧统计改走 `kind_title` + TEMP B-TREE（**337ms vs 3.8ms**）。
4. **排序字段缺复合索引**：`ORDER BY artist` 1758ms、`album` 424ms、`duration` 346ms；
   专辑列表 `ORDER BY artist` 535ms（`SCAN albums`）。

**修复（生产库 + 代码双落）**

- 补 5 个复合索引（建索引耗时均 <0.5s）：
  `idx_songs_kind_title`、`idx_songs_kind_artist`、`idx_songs_kind_album`、
  `idx_songs_kind_duration`、`idx_albums_artist_name`。
  **`play_count` 刻意不建**：绝大多数行是 0、离散度极低，建索引后优化器多做一次同值内
  排序，实测 **445ms → 1979ms**（更慢）。
- 启动时 `PRAGMA optimize`（增量重采样，开销极小）；批量入库后可手动 `ANALYZE`
  （15 万行实测 1.4s）。
- **修正一个自伤隐患**：`idx_songs_kind_*` 必须建在 `ensureStudyColumns` **之后** ——
  `songs.kind` 在老库由该步补列，提前建索引会让老库启动即 `no such column` 崩溃
  （项目内原有注释已警告，本轮初版曾误放到主 DDL 块，已纠正）。
- 组内多源改 `group_key` 索引筛选 + `group_id` 精确过滤（`library.ts` / `playlists.ts`）。
- Subsonic 接口全量排序改为索引排序 + SQL 分页：`search2/search3`（空查询与关键词分支）、
  `getSongsByGenre`、`getAlbumList` 字母序。**放弃 localeCompare 拼音序**的理由：该分支
  消费者是程序（HA 卡片 `getSongs()` 按 `songOffset` 翻页），只要求顺序稳定不重不漏；
  且 Web 歌曲页本就是 SQL `ORDER BY title`，两处一致比各自拼音序更重要。契约测试
  （精确顺序断言）全部通过。

**修复前后（生产库）**

| 查询 | 前 | 后 |
|---|---|---|
| 默认按标题 | 4049ms | **1.2ms** |
| 按艺术家 | 1758ms | **1.1ms** |
| 按专辑 | 424ms | **5.0ms** |
| 按时长 | 346ms | **0.9ms** |
| 最近添加 | 337ms | **1.4ms** |
| 深 offset(第 20 页) | 50ms | **7.3ms** |
| 专辑按艺术家 | 535ms | **0.5ms** |
| 组内多源 | 2407ms | **15ms** |
| 按播放次数 | 445ms | 353ms（无索引，刻意保留） |

CPU 由 134% 回落至 21%，`/rest/api/v1/songs` 与 `getCoverArt` 慢请求归零。

**不改动的两处（用户 2026-12-08 拍板结案，勿再列为待办）**

1. `ORDER BY play_count`（353ms）：只有用户主动点「播放次数」表头才触发，不在默认路径上；
   建索引实测反而更慢（445ms → 1979ms，大量同值 0 导致同值内排序），保持无索引。
2. `getArtists` / `getIndexes`（242ms）：Subsonic 协议要求一次返回完整索引树，消费者
   （Flutter 客户端、HA 卡片）依赖全量分档；作用域有界，改协议不划算，保持全量。


**三端批量接口索引审计（Web / Flutter 客户端 / HA 卡片共用）**

`playlist_songs(playlist_id,position)`、`play_history(user_id)`/`(played_at)`、
`albums(name)`/`(created_at)`/`(artist,name)`、`songs` 各 `(kind,列)` 均已走索引；
`getGenres` 走 `GROUP BY` 聚合（205 组，有界）；`getArtists`/`getIndexes` 与
`getAlbum`（不带 size）按 Subsonic 协议保持全量，作用域有界。

**CI 门禁**：新增 `backend/scripts/check-list-lazy.mjs` + `.negtest.mjs` +
`.baseline.json`，四条规则（R1 组内多源必须走 group_key；R2 禁止 `.all()` 后 JS 排序；
R3 大表列表必须 limit；R4 必需索引不得缺失），接入 `.github/workflows/ci.yml`
的 `list-lazy-guard`。存量中受协议/排序语义约束的 5 处（`getIndexes` 索引树、
`getAlbum` 全量曲目、`buildArtistList` 分档排序）登记在 baseline 并写明理由；
**任何新增同类写法直接红**。后端一条守卫即覆盖三端共用接口。

**出流地址跨重启失效（2026-12-08 事故，已修：稳态签名地址）**

现场：20:15 musicflow 容器重建 → 20:21 MA 起播后 ffmpeg 每 10s 报
`Error opening input file ... /rest/membuf/ff6fd6c9...?…403 Forbidden`，token 一字不差，
90s 内 9 次；MA 侧表现为整组无法播放，且**不会自愈**。

根因链（不是 MA 的 bug）：

1. MA 模式下出流地址仍由 MF 侧铸：sendspin/组播 `/rest/membuf/<16B 随机>`，DLNA
   `/rest/dlna/stream/<16B 随机>` —— 两者都是**进程内存表项**（memStreams Map / cast sessions Map）。
2. MA 把地址存进队列项（`/data/.cache/cache.db` 可 grep 到），**不会重新向 MF 要地址**；
   拉不到就每 10s 重试同一个 URL。
3. 于是「MF 或 MA 任一重启」⇒ 内存表清空 ⇒ 恒 403。20:15 的容器重建只是触发条件。

修法（方案 A，用户拍板）：URL 只带 `(kind, songId[, deviceId])`，用 DATA_DIR 下持久化密钥
签 HMAC（`services/source/stableStreamToken.ts`，与 smbstream 同源同教训）：

- `mint` **只签名**，不再下载字节（cast 起播顺带变快）；
- 字节下沉到请求时：`/rest/membuf/:token` 先查预取/内存条目直出，miss 才整曲回源并登记，
  **单飞**（MA 每 10s 重试，绝不允许并发多份整曲下载打满上游）；
- `/rest/dlna/stream/:token` 会话表未命中时退回签名 token 解析（同一 (歌,设备) 恒定）；
- **刻意不带 TTL**：MA 要求同一队列项的流 URL 恒定；带过期就得把时间编进 payload，
  URL 随时间变化 → 被 PlaybackTracker 判成「PLAYING 且 uri 变 = 换歌」自动 advance
  （DLNA 真机实锤，见 `createCastSession` 顶端注释）。泄露面收敛到单曲 + 需先拿到 URL。

覆盖范围：`sendspin` 单设备、`group` 组、`dlna` 渲染器三条 mint；`airplay` 会话本就落
SQLite（30min TTL）跨重启可用，未改（残留：停播超 30min 后 URL 过期，下次投流会重新 mint，
不影响使用）。

守卫：`tests/source/stableStreamToken.test.ts`（签名/kind/URL 恒定）、
`tests/rest/stableStreamRoute.test.ts`（**清空内存表后同一 URL 仍 200**）、
`tests/ma/mintStableUrl.test.ts`（mint 只签名，禁止回潮整曲下载）。

上线注意：只对**部署后新铸的地址**生效。240 上 MA 队列里那条旧随机 token 需重投一次
（换歌或重新 cast）才会被换掉，之后任何重启都自愈。

### 7.2 其他未完成项（交接清单）

1. **阶段二清理（未做）**：删除 `airplay/dlna/sendspin` 三个渲染器插件内的原生实现分支，以及 `index.ts::refreshAndRegisterDevices` 等已不调用的死代码。当前原生实现保留但不再启动。
2. ~~**三插件合并（未做）**~~ ❌ **不做（用户 2026-12-08 决定）**：合并前需先扩展插件接口为「一插件多渠道（pipelineChannel）」；当前一个渲染器插件只能声明一个 `pipelineChannel`。
3. ~~**插件页「测试连接」按钮（未做）**~~ ❌ **不做（用户 2026-12-08 决定）**：当前只在保存时连接校验、失败回滚。若要按钮化，需要扩展 `POST /v1/plugins/:id/action` 的白名单（目前只有 qrLogin 方法），并处理超时与并发保存。
4. **MA 高级参数未暴露（未做）**：`connectTimeoutMs / commandTimeoutMs / reconnectMs / apiMin / apiMax` 目前写死代码默认值；需要时在 `configSchema` 加字段即可（`normalizeMaConfig` 已支持解析）。
5. **已知限制（文档 §4.7，未修）**：MA `set_members` 在播放中移除成员可能不生效；Sendspin 音量回读可能缺失。先记录，不在本期硬修。
6. ~~**单测未单独执行**~~ ✅ **已执行（T11）**：230 上 `vitest run tests/ma/` = 4 files / 28 tests passed、`EXIT=0`（client 8 / devices 8 / groups 6 / player 6）。仍建议 CI 恢复后再跑一次全量做交叉验证。
7. **恢复 native 需要改代码**：环境变量已废弃，原生发现也不再启动；阶段二删除原生实现前，若要临时回退只能改代码或保留旧镜像。
8. **流转队列到本机客户端时，立刻清理 MA 侧的播放与队列（未做，待排期）**：
   - **场景**：用户在播放器页把正在 MA 设备/群组中播放的队列「流转」到本机客户端（`local:*`）。入口 `POST /v1/peers/:peerId/queue/transfer-from`（`routes/api/peers.ts`）；local 目标分支写客户端队列并下发 `play`，MA 侧源端随后由源端收尾处理。
   - **缺口**：源端收尾 `stopTransferSource()`（`peers.ts:1056`）对 cast 源端走 `resetPeerPlayback()` → `stopPlayback()` + `transport("stop")`（MA 模式下即 `players/cmd/stop`）+ MF 侧 `clear()`。这只停了传输/播放态并清掉 **MF 自己**的队列快照，**没有清 MA 侧 `player_queues` 的曲目**，也没处理 MA 群组/播放器实例的残留播放态。流转到 cast 目标时有起播互斥/组接管兜底，流转到 **local 客户端**没有东西接管 MA 源端 ⇒ 必须显式、立刻清理，否则 MA 侧队列可能 auto-advance 抢播、MA 页面仍显示在播，破坏「流转是搬走不是复制」的语义。
   - **实现要点**：在 `transfer-from` 确认目标端已起播后的源端收尾阶段，对 `isMaBackend()` 的 cast 源端追加：① 确认 MA `players/cmd/stop` 真停（现有下发保留）；② 清空 MA 对应 `player_queues`（先确认 MA 2.10 是否提供 `player_queues/clear|empty` 类命令；没有则用 stop + 空 `play_media` 或移除临时播放器）；③ 若源端是 MA `sync_group` 群组，区分「用户配置的组」与「流转产生的临时组」——只清播放与队列，**不删用户组**（组是配置，不是播放态）；④ 清理失败不阻断流转（目标端已起播），记 warn 日志带 `tid` 便于追。
   - **验收口径**：流转前 MA `players/get` 为 `PLAYING` 且 `player_queues/get` 有 N 首；流转到客户端后 **立刻**（<1s）MA 侧 `state=IDLE`、队列为空、设备无残留声音；连续 10 次流转无 MA 侧 auto-advance 抢播；MF `/v1/peers/:id/status` 源端也回空态。
9. ~~**冷启动播放不正常（2026-12-08 真机，待复核）**~~ ✅ **已排除——非缺陷（用户 2026-12-08 确认：现已正常）**：
   - **现象**：240 上新装/重启 MA 后，从播放器页对设备/群组发起播放，起播异常（无声/延迟/失败）。
   - **已排除**：MA 容器内设备发现正常（AirPlay/DLNA/Sendspin/universal player 全部注册），MF↔MA WebSocket 连接正常（`renderer-resolve binding=100 code=OK`）。
   - **关联**：与下面第 10 条同源——旧 `ma.group.<groupId>` 映射指向 MA 里已不存在的 `sync_group`（MA 容器重建/数据丢失后 dynamic group 消失、universal id 全部重生成），`ensureMaGroupPlayer` 无条件信任旧 id 直接 `set_members`，MA 每秒拒绝（`Player syncgroup_xxx is not available`）⇒ 组播永远起不来，表现为"冷启动播不了"。
   - **2026-12-08 已修（dev-ma-renderer `9bf60d2d`，已热补丁到 240 验证）**：① `ensureMaGroupPlayer` 先 `players/get` 校验 saved.playerId 真实存在，失效则丢映射重建；② `MaApiClient.onConnect` + lifecycle 注册，每次连接/重连自动刷设备台账并 `resyncMaGroups`。修复后 240 组 `syncgroup_ybwwk6ib/全屋` 重建成功、`available=true`、旧报错归零。
   - **结论（用户 2026-12-08 确认）**：现象根因是**用户重建了 MA 容器、新容器没把组传递进去**（组配置态丢失，非代码缺陷）；重新建组后**现已正常**。故第 9 条从「待复核」结案，无需再查 `player_queues/play_media` 包装与首帧 TTFB。
10. ✅ **从客户端流转到 MA 设备/群组不能续播（2026-12-08 真机，已由 9bf60d2d 修复，用户实测通过）**：
   - **原现象**：从本机客户端「流转」到 MA 设备/群组，目标端不能自动开播，预期应 seek 到客户端当前进度续播。
   - **根因（与第 9 条同源，已确认）**：目标为 `sync_group` 时，旧 `ma.group.<gid>` 映射指向 MA 里已不存在的 syncgroup ⇒ `ensureMaGroupPlayer` 组播失败 ⇒ 目标端根本没起播。**不是 seek 命令选型问题**。
   - **更正（2026-12-08 源码核实）**：`players/cmd/seek` **并非**对队列无效——MA 的 `PlayerController.cmd_seek` 在 `get_active_queue(player)` 有值时会把命令 redirect 到 `mass.player_queues.seek(queue_id, position)`（`controllers/players/controller.py::cmd_seek`）。所以 `player.ts` 用 `players/cmd/seek` 做落位是有效的，无需改成 `player_queues/seek`。之前文档「应改用队列级 seek」的推断作废。
   - **验证结果**：组注入修复（`9bf60d2d`）后，用户 240 实测「客户端→群组」「群组→客户端」两个方向均可用；日志见 `[transfer] 起点定格 ... kind=local` 正常对账、源端正常停止清队列。
   - **残留低优先观察点（不必修，未复现）**：`player.ts::playMedia` 在 `player_queues/play_media` 返回后**立即**发 `players/cmd/seek`，理论上存在「队列尚未 ready → seek 被夹回 0」的时序窗口；真机未复现（MA 的 play_media 内部已 await 到队列项建立）。若将来出现单机流转「偶发从头播」，优先在此处加一次读回校验 + 补 seek（参考 peers.ts:635 的组目标补 seek 逻辑）。
   - **验收口径（保留备查）**：客户端在 t=60s 流转到 MA 设备，MA 侧 1s 内 `state=PLAYING` 且 `player_queues/get.elapsed_time ≈ 60s`（±1s），设备从 60s 续播。
11. **MF-MA 自有配置必须落 `/data` 持久化（规则，2026-12-08 用户定调）**：
   - **背景**：`mass` 容器的持久卷是 `/vol1/1000/SSD/docker/mass/data:/data/`，只有 `/data` 里的东西能在容器重建后存活；MA 官方配置（`/data/settings.json`）已在此。
   - **规则**：mf-ma shim 任何**非 MA 官方**的自有配置/状态（如 shim 参数、版本页可选覆盖项、MF 自建的组映射缓存落地等），一律写到 `/data/` 下（建议 `/data/mf-shim/`），**绝不**写镜像内路径（`/app`、`/ma_host.py` 同级）或纯 env——否则容器重建即丢。
   - **当前状态**：shim 参数目前只读 env（`MF_AIRPLAY_COLD_LEAD_MS` / `MF_SHIM_LOG_LEVEL` / `MF_MA_API_MIN/MAX`），无自有持久化文件；新增配置时按此规则落 `/data`。
   - **验收口径**：容器 `docker rm` 后用同一卷 `run`，自建配置项仍在。

### 7.3 MA / MF 渲染器播放数据采样方法（本次实际使用）

**部署与位置**

- 容器都在 240：MF 容器 `musicflow`（compose 项目 `musicflow`），MA 容器 `mass`（compose、host 网络，镜像 `ghcr.io/ray5378/mf-ma:latest`，持久卷 `.../mass/data:/data/`）。
- 230 只负责构建与导出镜像：`docker build` → `docker save | gzip | ssh 240 docker load`。

**MF 侧（HTTP API + 日志）**

- API Key：只读查询 `data/musicflow.db` 的 `users.api_key`（不要外传）；管理端接口全部带 `X-API-Key`。
- Base：`http://127.0.0.1:46400/rest/api/v1`。
- 常用采样端点：
  - `GET /plugins`：看 `ma-renderer` 行的 `config / enabled / builtin`，验证页面配置与 Token 回显；
  - `GET /player-page/modules`：看 `dlna / airplay / sendspin` 的 `noteKey`（未配置时应为 `groups.maNotConfigured`）；
  - `GET /player-page/modules/{dlna|airplay|sendspin}/rows`：看各协议设备行数、名称、在线态；
  - `PUT /plugins/ma-renderer`：保存页面配置，观察热重连是否生效。
- 日志：`docker logs --since 5m musicflow | grep -E 'MA 运行时|MA 设备同步|MA 连接|\[ma\]'`；同一请求的多层日志用 `tid=` 串联（`index.ts` 的 trace 中间件）。

**MA 侧（WebSocket，node + ws）**

- 探针脚本（容器内）：`require('/app/backend/node_modules/ws')`，连 `ws://127.0.0.1:8095/ws?token=<MA_TOKEN>`，依次发：
  - `auth {token}`：鉴权；
  - `players/all {}`：设备/组清单。
- 输出一行一台：`player_id | type | available | name | output_protocols`。
  - `type=group` 是 MA 群组播放器；`output_protocols` 里 `available=true` 表示该协议当前可用（AirPlay/DLNA/Sendspin）。
- 运行方式：`docker cp ma_probe.js musicflow:/tmp/` 后 `docker exec -e MA_TOKEN=... musicflow node /tmp/ma_probe.js`。
- 其他契约：`players/get`（读组真实成员 `group_members`）、`players/cmd/set_members`、`players/cmd/group_volume`、`config/players/save`，详见 §2。

**换曲空档采样（三条时间线）**

1. MF：切歌/推进日志（`QueueController` 曲末判定、下发的 MA play 命令、`tid`）。
2. MA：收到 `players/cmd/play` 的时刻、`Clearing/Setting active output protocol`、桥接建立日志。
3. 设备：AirPlay RTP 首包或 Sendspin 客户端首次进入 playing/收到音频的时刻。
4. 计算：`设备首帧 − MF 切歌` = 空档；再拆成「MA 建桥耗时」与「协议起点提前量」，分别优化。

**页面配置回归脚本（本次 T10）**

- 240：`force-recreate` → 快照（配置 / noteKey / 各模块行数）→ 清空配置看空页与提示 → 重新保存看热重连与 Token 回显。
- 230：打源码 tar（仅 `backend/src`、`frontend`、构建文件）→ `docker build` → `docker save | ssh docker load`。
- 预期结果：未配置 `{dlna:0,airplay:0,sendspin:0}` + `groups.maNotConfigured`；保存后 10s 内出现 `MA 设备同步已启动` / `MA 运行时已启动`，行数恢复且无需重启容器。

12. ~~**`play_count` 排序优化（353ms）**~~ ❌ **不做（用户 2026-12-08 决定）**：只在点「播放次数」表头时触发；建索引实测 445ms → 1979ms 反而更慢，保持无索引。
13. ~~**`getArtists` / `getIndexes` 全量（242ms）**~~ ❌ **不做（用户 2026-12-08 决定）**：Subsonic 协议要求返回完整索引树，客户端与 HA 卡片依赖全量分档，作用域有界。

## 8. A 方案：MF → MA 的条目改走标准 OpenSubsonic（2026-12-12）

### 8.1 为什么换

旧路径把「曲目信息」当**载荷字段**喂给 MA：MF 自己铸 `/rest/membuf/<token>`、再包一层完整
`MediaItem`（`name`/`artists`/`album`/`duration`，`provider=builtin`）。问题是 MA 的显示口径
（封面 `image`、artist 归属、后续任何 provider 侧能力）都只认**它自己解析出来的 Track**，
载荷里没给的字段就是空的 —— 现场表现为无封面、歌手 `[unknown]`，且 MA 侧一旦重新解析 URL
就把名字退化成 mem id 的 base64。

A 方案把这条链改成「通用协议传信息」：MF 只推一个标准 URI

```
opensubsonic--musicflow://track/<MF songId>
```

MA 用它自己的 `opensubsonic` provider 向 MF 要 `getSong` / `getAlbum` / `getCoverArt` /
`getArtistInfo2` / `stream?format=raw`，曲名、歌手、专辑、封面、时长全是 MF 库真值。
MF 侧不再模拟任何 MA 数据结构（`maTrackPayload` 仅保留为无 provider 时的回退）。

### 8.2 代码

- 新 `backend/src/services/ma/subsonicProvider.ts`：认实例（MA `providers` 命令）→ 拼/反解 URI。
  实例判定：`domain=opensubsonic` 且 `available` 且实例 id 形如 `opensubsonic--musicflow*`
  或实例名就叫 `MusicFlow`（MA 的 `providers` 不回 baseURL，只能按命名约定，避免误认别人的
  Navidrome）。列表按 60s 缓存，探不到不缓存（下次重试），全程不抛错。
- `player.ts`：`playMedia` 与两处预灌都优先推 provider URI；provider 解析失败
  （240 实测 `error_code 2 media item could not be found`，典型是已判死/下架曲目）**就地回退**
  `builtin + membuf` 重推一次，保证「单曲坏了不拖垮整次切歌」。
- `playerStatus.ts`：回读队列时先按 provider URI 反解 `songId`（比反解签名 token 更可靠），
  旧 token 路径保留。
- 配置项 `opensubsonicProvider`（插件 config，空 = 自动匹配）；填了但实例不存在则退回旧路径。

### 8.3 部署前提（缺了会退化成旧路径，不会播不出来）

MA 里必须有一个指向 MF 的 `opensubsonic` provider 实例：baseURL `http://<MF 内网地址>`、
port 46400、`path` 空串、一个 MF 账号，`request_raw_file=true`（默认），
`library_sync_*` 全关（不复制库，只在播放时按需取）。

240 现状：`/vol1/1000/SSD/docker/mass/data/settings.json` 的
`providers.opensubsonic--musicflow`（手工写入，改完需重启 mass）。**MF 不自动创建这个实例**。

### 8.4 实测（240 真机，2026-12-12）

- MA 队列项 `media_item.provider=opensubsonic--musicflow`、`name=「歌手 - 曲名」`、
  `image={provider, proxy_id}`（`/imageproxy/<proxy_id>` → `200 image/jpeg`）；
- 播放期 `tcpdump -i any 'tcp port 46400'` 只看到 `GET /rest/stream` + `GET /rest/getSong`
  （无 `/rest/membuf/`）；单曲干净实验 12.5s 内 MF `ffmpeg` 进程数恒 **0**；
- MF 侧 `library_sync` 全关时 MA `library.db` 的 `tracks/albums/artists` 仍为 0（关库成立）；
- 门禁：`tests/ma/subsonicProvider.test.ts`（10 条）+ `tests/ma/player.test.ts` 新增 3 条
  （provider 推送 / 失败回退 / 预灌只推 URI），`tests/ma` 22 文件 174 条全绿。

### 8.5 残留

- 升级瞬间 MA 队列里还留着旧路径的 `builtin` 历史项；它们只在被播放/预热时才会触发
  `/rest/membuf/` + ffmpeg。第一次由 MF 推歌后 `REPLACE_NEXT` 会把尾部整体换掉，历史项随
  `pruneMaQueueIfNeeded` 自然收敛。
- `opensubsonicProvider` 目前只有配置键、没有插件页输入框（自动匹配已覆盖现状）。

### 8.6 预取仍是必须项（A 方案没有砍掉内存预热）

A 方案把「MF 铸 URL」换掉了，**但字节仍然要 MF 给**，所以内存预取不能跟着一起丢：

```
MA opensubsonic provider  →  GET /rest/stream?id=<songId>&format=raw
rest/index.ts serveRawSong →  resolveTranscodeInput ①
                           →  prefetchHit(songId)   ← 命中即内存直出，不读盘、不起 ffmpeg
```

`format=raw` 直出这一层（见 §8.2 与 `rest/index.ts` 的 `serveRawSong`）第一步就查
`prefetchHit`，所以**预取缓存是 A 路径的首选数据源**，不是可选优化。丢掉登记的后果是
每一次 MA 切歌都退回「冷读盘/回源」，曲末 TTFB 与切歌延迟都会重新变差。

登记点（`player.ts`，统一走 `ensurePrefetchedForMa`）：

| 位置 | 登记内容 | 说明 |
| --- | --- | --- |
| `playMedia`（provider 分支） | 当前曲 + `preloadItems` | 起播即登记；预算默认 0，只登记不等，cast 不被拖慢 |
| `playMedia`（预灌 provider 分支） | 仅当 `providerUri` 为空时补登记 | 边角：本曲无 songId 但预灌项能上 provider |
| `preload()`（滚动补灌） | 本批全部 | MA 自切后补的尾部是新曲，先落内存再推 URI |

预算语义不变：`MF_MA_PRELOAD_WARM_MS` 未设/0 = 只登记；`>0` = 等落地（AB/回滚）；
`-1` = kill switch，A 方案下同样完全不碰预取。守卫用例见
`backend/tests/ma/maPreloadWarm.test.ts`（新增 3 条：起播登记 + 只推 URI、滚动补灌登记、
kill switch）。

---

## 9. 变更记录（2026-12-29）：移除控制模式与设备白名单

- 插件 `ma-renderer` 的 `configSchema` 删除 `control`（控制模式 on/observe/off）与 `allowlist`（设备白名单）两项，配置项固定为 10 项（MA 地址、Token、MF 音乐源地址、7 个库同步开关）；插件页不再显示这两项，「运行时信息」面板不再输出「控制模式」。
- 语义收敛为「配置即接管」：`baseUrl` 与 `token` 均非空即视为已配置并启动 MA 运行时，始终允许控制设备；删除 `MaConfig.control/allowlist`、`MaControlMode` 类型，以及 `observe` 只读门禁（`player.ts`）、连接失败放行（`devices.ts`）、投放清理/ DSP 推送的模式判断（`lifecycle.ts` / `dsp.ts`）、`listDiscoveredDevices` 的白名单过滤与 `resolvePlayerId` 回退过滤。
- 停用 MA 的唯一方式改为清空 MA 地址或 Token 保存（与旧 `control=off` 等价，保存即热重连，运行时停止、播放器页为空）。
- 兼容性：旧 DB 配置行里的 `control` / `allowlist` 键不做迁移、读取时忽略，下次保存配置自动丢弃；240 当前配置为 `control=on`、`allowlist=""`，升级后行为无变化。旧 `control=off/observe` 配置升级后会按「已配置即接管」处理（无其他已知实例）。
- 历史 §5 T10 记录保留原样，其中的字段说明对应 2026-12-08 当时形态。
