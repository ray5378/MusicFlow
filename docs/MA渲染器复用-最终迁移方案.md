# MusicFlow（Node 主程序）+ MA 渲染器 · 最终迁移方案

> 状态：**执行中**。本文件是本次迁移的唯一任务台账；每完成一项，当场回填状态、证据与偏差，禁止事后批量补勾。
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
| 服务广告（`_musicflow._tcp`、`_sendspin-server._tcp`） | **MusicFlow**（MA 自身广告由 shim 关闭） |

MA 镜像统一使用 `ghcr.io/ray5378/mf-ma:latest`（官方 MA + `ma_host.py` shim：流直通、DIDL MIME、关闭 MA 广告、Sendspin 强制 FLAC）。

---

## 1. 配置开关

| 环境变量 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `MF_TRANSPORT_BACKEND` | `native` / `ma` | `native` | `native` = 现有纯 Node 行为；`ma` = 走 MA |
| `MF_MA_URL` | URL | `http://127.0.0.1:8095` | MA HTTP/WS 地址 |
| `MF_MA_TOKEN` | string | 空 | MA 长期 token；连接后通过 `auth` 命令提交 |
| `MF_MA_CONTROL` | `off` / `observe` / `on` | `on` | `observe` 只读对账；`on` 才允许控制设备 |
| `MF_DEVICE_ALLOWLIST` | 逗号分隔 player id | 空=全部 | 限制可操作的 MA 播放器 |
| `MF_MA_CONNECT_TIMEOUT_MS` | int | `10000` | 连接超时 |
| `MF_MA_COMMAND_TIMEOUT_MS` | int | `30000` | 单命令超时 |
| `MF_MA_RECONNECT_MS` | int | `2000` | 断线重连间隔 |
| `MF_MA_SENDSPIN_PORT` | int | `8927` | `ma` 模式下 MusicFlow 代发 `_sendspin-server._tcp` 指向的 MA Sendspin 端口 |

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
| 播放一首 | `player_queues/play_media`，`queue_id=<player>`，`media=builtin://track/<url>`；旧版回退 `players/play_media` |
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

- MA 的 `_mass._tcp` 与 `_sendspin._tcp` 由 shim 关闭。
- MusicFlow 发布 `_musicflow._tcp` 与 `_sendspin-server._tcp`；后者端口指向 **MA 的 `MF_MA_SENDSPIN_PORT`（默认 8927）**，TXT `path=/sendspin`。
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
| **T5** | 停用旧渲染器与旧广告 | ⏳ 进行中 | 旧扫描/桥/泵/编码器不再启动；Sendspin 广告指向 8927 | 待回填 |
| **T6** | 启动/降级、回滚开关、验证清单 | ⬜ 未开始 | `native` 可一键回退；`ma` 启动顺序正确 | 待回填 |

状态四态：`⬜ 未开始` / `⏳ 进行中` / `✅ 完成` / `❗ 阻塞`。

---

## 4. 风险与回滚

1. **两套播放引擎不能同时跑**：`ma` 模式下必须停用 Node 群组泵、AirPlay bridge、Sendspin server/encoder、DLNA AVTransport/GENA；否则双份音频与时钟打架。
2. **MA 是硬依赖**：`MF_TRANSPORT_BACKEND=ma` 且 `MF_MA_CONTROL=on` 时，MA 不可用应启动失败，不假装正常；`observe` 用于只读验证。
3. **包一层 `builtin://track/`**：裸 URL 会被 MA 当成 sound_effect，必须包装。
4. **群组音量**：MA 2.10 组播放器 `volume_level` 恒为 None，必须用 `group_volume`。
5. **混合组 leader**：反选 AirPlay 会把 AirPlay 专用转码流喂给 Sendspin 成员，几秒后整组 IDLE。
6. **回滚**：切回 `MF_TRANSPORT_BACKEND=native` 并重启容器，旧渲染器与旧广告恢复；数据库不需要回滚（新增字段/设置均为加法）。
7. **已知限制**：MA `set_members` 在播放中移除成员可能不生效；Sendspin 音量回读可能缺失。先记录，不在本期硬修。

---

## 5. 回填记录（倒序）

- **T4** 2026-12-07：`[ai]` 群组改由 MA sync_group 执行。
  - `backend/src/services/ma/groups.ts`：MusicFlow 组 → MA 组映射（settings key `ma.group.<id>`，不改表）；建组 `players/create_group_player(provider=sync_group, members=universal ids, dynamic)`；已存在则差异 `set_members`（增删都以 MusicFlow 为准）、`config/players/save` 改名、`players/cmd/group_volume` 同步组音量；删组 `players/remove_group_player`（旧版回退 `players/remove`）；启动全量 + `group_created/updated/deleted` 事件 + 30s 兜底。
  - leader 口径：混合组在线 Sendspin 优先、其次 AirPlay；DLNA/未知成员跳过（MA 群组不支持）。
  - `group/protocolPlayer.ts`：`ma` 模式下 `createGroupProtocolPlayer` 返回 MA 组播放器（playerId 仍为 `group:<id>`，音量走 `group_volume`）；出流按当下 leader 现选（AirPlay token / Sendspin 整曲 membuf）；`getGroupStatus` 在 `ma` 模式下直接读 MA 组队列，避免 native 泵/桥缺失导致恒报 STOPPED。
  - 动态导入 `ma/groups` 与 `source/*`，避免 Sendspin 子进程初始化链被 settings/DB/online 拉入（T3 同类 TDZ）。
  - 验证：`backend/tests/ma/groups.test.ts` 覆盖 leader 选择（Sendspin 优先/离线回落）、建组 + 组音量 + 映射持久化、成员差异命令、无可识别成员报错、删组清理映射；CI run `47710816039` 全绿；commit `910b630f` + `9fcbe119`，PR #3。
  - 偏差/限制：组静音未单独接 `group_volume_mute`（沿用 QueueController 的 `setVolume(0)` 语义），留 T6 验证；MA 侧对组的手动修改不回写 MusicFlow（按文档「只采纳新增/音量、不采纳移除」的反向对账本期不做）；纯 AirPlay/Sendspin/混合组的真实同步精度留 T6 冒烟。
- **T3** 2026-12-07：`[ai]` 单设备播放改由 MA 执行。
  - `backend/src/services/ma/player.ts`：`createMaProtocolPlayer(kind, deviceId, source)` 实现 `ProtocolPlayer`；`playMedia` 走 `player_queues/play_media` + `builtin://track/<url>`（旧版回退 `players/play_media`）；stop/pause/resume/seek/volume 映射 `players/cmd/*`；`pollState` 用 `players/get` + `player_queues/get`（队列 elapsed 才是真实进度），读不到时标 `unavailable` 不冒充 IDLE；`observe` 拒绝控制、允许只读轮询。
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
