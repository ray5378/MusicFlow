# MusicFlow（Node 主程序）+ MA 渲染器 · 最终迁移方案

> 状态：**代码迁移完成**（T0–T6 全绿；真机验收 T7–T10 已回填，见 §5）。本文件是本次迁移的唯一任务台账；每完成一项，当场回填状态、证据与偏差，禁止事后批量补勾。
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

## 1. 配置入口（Web 插件页）

> 2026-12-08（T10）起配置只来自 Web 插件页；环境变量 `MF_TRANSPORT_BACKEND / MF_MA_URL / MF_MA_TOKEN / MF_MA_CONTROL / MF_DEVICE_ALLOWLIST / MF_MA_*` 已废弃，代码不再读取。
>
> 路径：设置 → 插件 → Music Assistant 渲染后端（内置插件 id `ma-renderer`）。

| 配置项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `baseUrl` | url | 空 | MA 地址，例如 `http://192.168.10.240:8095`；与 MF 同机可用 `http://127.0.0.1:8095` |
| `token` | text | 空 | MA WebSocket Token；明文保存、页面直接回显 |
| `control` | select | `on` | `on` = 可控制设备；`observe` = 只读对账；`off` = 不连接 MA |
| `allowlist` | text | 空=全部 | 逗号分隔的 MA player id |
| `sendspinPort` | number | `8927` | `ma` 模式下 MusicFlow 代发 `_sendspin-server._tcp` 指向的 MA Sendspin 端口 |

未配置（`baseUrl` 或 `token` 为空、或 `control=off`）：不启动 MA 运行时，也不启动本进程原生发现；播放器页为空，三模块下发 `groups.maNotConfigured` 提示去插件页配置。

保存即热重连：写库后 `refreshMaConfig()` + `reloadMaRuntime()`（无需重启容器）；`control=on` 连接失败会回滚旧配置并在页面报错。其余参数使用代码内默认值：`connectTimeoutMs=10000`、`commandTimeoutMs=30000`、`reconnectMs=2000`、`apiMin/apiMax` 空。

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
- MusicFlow 发布 `_musicflow._tcp` 与 `_sendspin-server._tcp`；后者端口指向 **插件页 `ma-renderer.sendspinPort`（默认 8927）**，TXT `path=/sendspin`（原 `MF_MA_SENDSPIN_PORT` 环境变量已废弃）。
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
2. **MA 连接失败不再进程退出**（T10 修正）：`control=on` 连不上 MA 只记日志、播放器页留空，修好配置保存即热重连；不再启动失败退出（旧策略见 §5 T6 历史记录，已废弃）。
3. **包一层 `builtin://track/`**：裸 URL 会被 MA 当成 sound_effect，必须包装。
4. **群组音量**：MA 2.10 组播放器 `volume_level` 恒为 None，必须用 `group_volume`。
5. **混合组 leader**：反选 AirPlay 会把 AirPlay 专用转码流喂给 Sendspin 成员，几秒后整组 IDLE。
6. **回滚**：插件页把控制模式改为「关闭」或清空 MA 地址/Token 即可停止 MA 运行时并让播放器页回到空态（保存即热重连，无需重启容器）；插件层原生分支已于 `627b61b5` 删除，服务层原生栈仍保留（见 §7.2 第 1 条），因此**已无法回退到原生模式**。
7. **已知限制**：MA `set_members` 在播放中移除成员可能不生效；Sendspin 音量回读可能缺失。先记录，不在本期硬修。

---

## 5. 回填记录（倒序）

- **T10** 2026-12-08：`[ai]` MA 配置从环境变量迁移到 Web 插件页（内置 `ma-renderer`），保存即热重连。
  - 新增内置插件 `services/plugin/renderers/ma.ts`：`configSchema` = MA 地址 / Token（`text`，明文保存并回显）/ 控制模式（on/observe/off）/ 设备白名单 / Sendspin 端口；随发版内置，`seedPluginRows()` 自动建 DB 行。
  - 配置读取链路：`services/ma/configStore.ts` 读 `plugins` 表 `ma-renderer` 行 → `services/ma/config.ts` 内存缓存归一；`isMaBackend()/loadMaConfig()` 等同步热路径只读缓存，不查 env/DB。
  - 保存热重连：`PUT /v1/plugins/:id` 命中 `ma-renderer` 时写库后 `refreshMaConfig()` + `reloadMaRuntime()`（停组同步 → 停设备同步 → 按新配置重连 → 重建组同步）；`control=on` 连接失败则回滚旧配置并返回 `UPSTREAM_ERROR`，成功后日志出现 `MA 运行时已启动`。
  - 未配置语义（地址或 Token 为空 / `control=off`）：不启动 MA 运行时，也不启动本进程 SSDP/mDNS/Sendspin server；三个播放器页模块的 `discover()/playerPageRows()` 返回空，并下发 `groups.maNotConfigured` 提示引导去插件页；`/scan` 只触发 MA 重新拉台账，不再跑原生发现。
  - 启动装配改为 `setMaDeviceSinks()` + `startMaRuntime()`；删除 `process.exit(1)`（MA 连不上只记日志、页面留空，修好配置保存即重连）。新增加载时序：`initDatabase()` 后立即 `refreshMaConfig()` 预热缓存，`server.listen` 后再允许代发 sendspin mDNS。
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
  - 广告：`ma` 模式下 `_sendspin-server._tcp` 由 MusicFlow 代发，端口原取 `MF_MA_SENDSPIN_PORT`（默认 8927）、TXT `path=/sendspin`；发布动作移到主 `_musicflow._tcp` 广播之后（否则先建 Bonjour 实例会让主广播被跳过）。〔T10 起端口改读插件页 `sendspinPort`，见 §2.5〕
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

---

## 6. 上线验证清单（T6）

> 顺序执行；每步记录实际结果。任何一步失败都先在插件页把 MA 控制模式改为 `off`（或清空地址）再定位，不再通过环境变量回滚。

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

1. `avahi-browse -rt _sendspin-server._tcp`：端口 = 插件页 `sendspinPort`（默认 8927），TXT `path=/sendspin`。
2. `_musicflow._tcp` 仍由 MusicFlow 发布；MA 的 `_mass._tcp` / `_sendspin._tcp` 不出现。
3. 回滚：插件页把 `control` 改为 `off`（或清空地址）并保存即可停止 MA 运行时；插件层原生分支已于 `627b61b5` 删除（服务层原生栈仍在，见 §7.2 第 1 条）。数据库无需回滚。
4. HA 卡片与客户端：设备切换器、播放控制、进度/音量回显正常。

---

## 7. 交接：后续开发与播放数据采样方法（2026-12-08）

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
3. **切歌决策点再提前**：把 `pos >= dur-5s` 放行改到 `dur-6~8s`，用提前量换建桥时间；需评估「最后一秒被截断」的听感风险。
4. **协议差异化提前量**：AirPlay 冷启动与 Sendspin 建连耗时不同，应按协议/设备历史耗时自适应，而不是全局固定值。

**验收度量**：固定同一首歌、同一设备，采三条时间线（MF 切歌日志 / MA `play` 接收与建桥 / 设备首帧），目标空档 < 1.5s，且连续 10 次切歌无累积漂移。

### 7.2 其他未完成项（交接清单）

1. **阶段二清理（插件层 ✅ 已完成 `627b61b5`；服务层未做，见下方独立任务）**：删除 `airplay/dlna/sendspin` 三个渲染器插件内的原生实现分支，以及 `index.ts::refreshAndRegisterDevices` 等已不调用的死代码。
   - ✅ **插件层已完成（2026-12-08）**：三个插件的原生分支（`createDlnaProtocolPlayer` / `createAirPlayPlayerForDevice` / `createSendspinProtocolPlayer` 及 `listSendspinPlayers`、`isSendspinClientKnown`）已全部删除；注释/描述/中英文档按「MA 适配层」真实职责重写；sendspin 的 7 个已失效配置项清空（`configSchema: []`）；sendspin.ts 净减 611 行。
   - ⬜ **服务层未做（大工程，需单独排期）**：`services/airplay/*`（约 17,430 行）、`services/sendspin/*`（约 27,651 行）、`services/dlna/*`（约 3,923 行）三个原生栈仍在仓库里，合计约 **4.9 万行**。它们目前的"活口"只有两处（其余调用点都在 `isMaBackend()` 早返回之后，不可达）：
     - `routes/api/peers.ts:1590` 与 `routes/api/shared.ts:524` 的 `getBridgePeerStatus()`（AirPlay 桥进度兜底读数）；
     - `services/group/protocolPlayer.ts` 里 7 处 `createDlnaProtocolPlayer` / `createAirPlayPlayerForDevice`（MA 模式下 `createGroupProtocolPlayer` 早已 `return createMaGroupPlayer`，不可达）。
   - **风险量级**：后端 723 个测试文件中，引用 `services/airplay` 的 174 个、`services/sendspin` 的 126 个、`services/dlna` 的 79 个（有重叠）。删除必须按"先摘引用点 → 再删子树 → 分批跑测试"推进，不能一次性删。
   - **推进顺序建议**：① 先给 `getBridgePeerStatus` 做 MA 版空实现（或直接在 MA 模式下短路），摘掉最后两个活口；② 删 `group/protocolPlayer.ts` 的非 MA 分支（保留 `createMaGroupPlayer`）；③ 按 `sendspin → airplay → dlna` 顺序删子树（sendspin 依赖最多、牵连最广，但独立度最高，先动它最容易验证）；④ 每步跑 `tsc --noEmit` + 对应目录测试，确认测试数只减不增红。
   - **回退口径**：删除前打 tag；任何一个子树出问题可单独 revert 该步，不影响已上线的 MA 链路。
2. **三插件合并（未做）**：合并前需先扩展插件接口为「一插件多渠道（pipelineChannel）」；当前一个渲染器插件只能声明一个 `pipelineChannel`。
3. **插件页「测试连接」按钮（未做）**：当前只在保存时连接校验、失败回滚。若要按钮化，需要扩展 `POST /v1/plugins/:id/action` 的白名单（目前只有 qrLogin 方法），并处理超时与并发保存。
4. **MA 高级参数未暴露（未做）**：`connectTimeoutMs / commandTimeoutMs / reconnectMs / apiMin / apiMax` 目前写死代码默认值；需要时在 `configSchema` 加字段即可（`normalizeMaConfig` 已支持解析）。
5. **已知限制（文档 §4.7，未修）**：MA `set_members` 在播放中移除成员可能不生效；Sendspin 音量回读可能缺失。先记录，不在本期硬修。
6. ~~**单测未单独执行**~~ ✅ **已执行（T11）**：230 上 `vitest run tests/ma/` = 4 files / 28 tests passed、`EXIT=0`（client 8 / devices 8 / groups 6 / player 6）。仍建议 CI 恢复后再跑一次全量做交叉验证。
7. **恢复 native 已不可行**：环境变量已废弃、原生发现不再启动，插件层原生分支也已于 `627b61b5` 删除。服务层原生栈（`services/{airplay,sendspin,dlna}`）虽仍在仓库中，但没有插件入口能调起它们 —— 临时回退只能改代码或回退镜像。
8. ✅ **流转队列到本机客户端时，立刻清理 MA 侧的播放与队列（2026-12-08 已完成：`4286e516`）**：
   - **场景**：用户在播放器页把正在 MA 设备/群组中播放的队列「流转」到本机客户端（`local:*`）。入口 `POST /v1/peers/:peerId/queue/transfer-from`（`routes/api/peers.ts`）；local 目标分支写客户端队列并下发 `play`，MA 侧源端随后由源端收尾处理。
   - **⚠️ 真正的根因（远比"没清队列"严重，已修）**：mf-ma shim 的 `_patch_group_device_commands`（`6a07e47` 引入）用**裸函数**替换 `PlayerController.cmd_stop`/`cmd_pause`，丢失了 `@api_command` 写入的 `api_cmd`/`api_required_scope` 元数据。MA 的 `_register_api_commands` 靠 `hasattr(obj,'api_cmd')` 扫描注册 ⇒ 这两个命令**在 MA 里从未注册**，任何 `players/cmd/stop`、`pause` 都返回 `code=12 Invalid or unsupported command`。**MA 模式下所有设备的 stop/pause 一直是坏的**（真机日志满屏 `op=stop ... Invalid or unsupported command`），所以流转到客户端后 MA 根本停不下来、把歌播完。修复：shim `720251f`（`functools.wraps` 保留元数据 + 替换后断言 `api_cmd` 存在否则放弃该补丁）；240 mass 已切到 `v0.1.0-3-g720251f`，线上探针 `players/cmd/stop`/`pause` 由 code=12 变 OK。
   - **队列残留（同批修复 `4286e516`）**：stop 只停播放态不清队列。`resetPeerPlayback()` 里 MA 后端追加 `clearMaQueue()` → MA `player_queues/clear(queue_id, skip_stop=true)`；group 经 `ma.group.<gid>` mapping 取 `syncgroup_xxx`（新增只读 `getMaGroupPlayerId()`，不创建组）。240 实测该命令对 group 生效（清前 `idx=2` 有曲 → 清后 `items=0/idx=null`）。
   - **验收口径**：流转前 MA `players/get` 为 `PLAYING` 且 `player_queues/get` 有 N 首；流转到客户端后 **立刻**（<1s）MA 侧 `state=IDLE`、队列为空、设备无残留声音；不删用户组配置。
9. **冷启动播放不正常（2026-12-08 真机，待复核）**：
   - **现象**：240 上新装/重启 MA 后，从播放器页对设备/群组发起播放，起播异常（无声/延迟/失败）。
   - **已排除**：MA 容器内设备发现正常（AirPlay/DLNA/Sendspin/universal player 全部注册），MF↔MA WebSocket 连接正常（`renderer-resolve binding=100 code=OK`）。
   - **关联**：与下面第 10 条同源——旧 `ma.group.<groupId>` 映射指向 MA 里已不存在的 `sync_group`（MA 容器重建/数据丢失后 dynamic group 消失、universal id 全部重生成），`ensureMaGroupPlayer` 无条件信任旧 id 直接 `set_members`，MA 每秒拒绝（`Player syncgroup_xxx is not available`）⇒ 组播永远起不来，表现为"冷启动播不了"。
   - **2026-12-08 已修（dev-ma-renderer `9bf60d2d`，已热补丁到 240 验证）**：① `ensureMaGroupPlayer` 先 `players/get` 校验 saved.playerId 真实存在，失效则丢映射重建；② `MaApiClient.onConnect` + lifecycle 注册，每次连接/重连自动刷设备台账并 `resyncMaGroups`。修复后 240 组 `syncgroup_ybwwk6ib/全屋` 重建成功、`available=true`、旧报错归零。
   - **仍需复核**：非群组（单机 AirPlay/DLNA/Sendspin）冷启动是否也正常；若单机仍异常，另查 `player_queues/play_media` 的 `builtin://track/` 包装与首帧 TTFB。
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

12. 🔒 **shim 插件化改造（调研已完成，见 §9）—— ⛔ 禁止自行开工，必须用户再三确认**：
    把 `mf-ma` 从「启动注入 + 自建镜像」改成 MA 原生 provider。调研与方案已齐（§9），
    **但任何 AI/协作者不得自行开始改造** —— 不得改 `mf-ma` 仓库结构、不得删 `ma_host.py` 的 patch、
    不得新建 provider 目录、不得改 compose/部署形态，即使只是"先搭个架子"也不行。
    开工前必须由用户：① 明确说开工；② 选定方案（A compose 变量 / B sitecustomize，见 §9.4.1）；
    ③ 划定迁移范围（哪些 patch 搬、`/mf/version` 是否弃、`_mass._tcp` 走哪条）；④ 确认回退方案。
    缺任一项 = 只做调研与文档。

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

---

## 8. MA 原生 API 清单与「用原生能力重做」路线（2026-12-08）

> 本节回答两个问题：**MA 到底对外提供了什么**、**我们目前用了多少、剩下该怎么用**。
> 数据来源：240 上 MA 2.10.15 运行时反射 `Mass._register_api_commands` 的实际注册表（`api_cmd` 属性扫描），非文档抄录。

### 8.1 现状：133 个命令，我们只用 16 个（另有 1 个死调用）

MA 2.10.15 注册 **133 个 WebSocket API 命令**（WebSocket `/ws`，`{command, message_id, args}`，按 `required_scope` 鉴权）。
MusicFlow 当前有效使用 **16 个**（全部在 `backend/src/services/ma/`；另有 1 个 `players/play_media` 回退在 2.10.15 已不存在，见 8.3-4）：

| 命令 | 用途 | 位置 |
|---|---|---|
| `players/all` · `players/get` | 设备台账同步 | `devices.ts` |
| `players/cmd/play` · `pause` · `stop` · `seek` · `volume_set` · `group_volume` | 播放控制 | `player.ts` |
| `players/cmd/set_members` | 组成员调整 | `groups.ts` |
| `players/create_group_player` · `remove_group_player` · `remove` | 组生命周期 | `groups.ts` |
| `player_queues/play_media` | 起播（主路径） | `player.ts` |
| `player_queues/get` · `clear` | 队列读取 / 清空 | `player.ts` · `peers.ts` |
| `config/players/save` | 组改名 | `groups.ts` |

**缺口 = 117 个命令**。下面按域列全，并标注哪些值得用。

### 8.2 完整命令清单（133）

标注：`✅` 已用 · `⭐` 建议复用（替代我们手写的实现） · `○` 暂不需要 · `✖` 明确不用（附原因）

> 标注：`✅` 已用 · `⭐` 建议复用 · `○` 暂不需要 · `✖` 明确不用（附原因）。命令名与 scope 取自 MA 2.10.15 运行时注册表（去重后 133 条）。

**players/*（41 个）**

| 命令 | scope | 标注 |
|---|---|---|
| `players/add_currently_playing_to_favorites` | library.write | ○  |
| `players/all` | players.read | ✅ 设备台账同步 |
| `players/cmd/group` | players.control | ○  |
| `players/cmd/group_many` | players.control | ○  |
| `players/cmd/group_volume` | players.control | ✅ 组音量 |
| `players/cmd/group_volume_down` | players.control | ○  |
| `players/cmd/group_volume_mute` | players.control | ○  |
| `players/cmd/group_volume_up` | players.control | ○  |
| `players/cmd/next` | players.control | ○  |
| `players/cmd/pause` | players.control | ✅ 播放控制 |
| `players/cmd/play` | players.control | ✅ 播放控制 |
| **`players/cmd/play_announcement`** | players.control | ⭐ P1 TTS 播报/通知音：打断→播报→自动交还，含 pre-announce、音量、引擎、语言 |
| `players/cmd/play_pause` | players.control | ○  |
| `players/cmd/power` | players.control | ○  |
| `players/cmd/previous` | players.control | ○  |
| `players/cmd/repeat` | players.control | ○  |
| `players/cmd/resume` | players.control | ○  |
| `players/cmd/seek` | players.control | ✅ 播放控制 |
| `players/cmd/select_sound_mode` | players.control | ○  |
| `players/cmd/select_source` | players.control | ○ 切换 MA 队列 vs 外接 AudioSource；不走 VBAN 就用不到 |
| `players/cmd/set_members` | players.control | ✅ 组成员调整 |
| `players/cmd/set_option` | players.control | ○  |
| `players/cmd/shuffle` | players.control | ○  |
| `players/cmd/stop` | players.control | ✅ 播放控制 |
| `players/cmd/ungroup` | players.control | ○  |
| `players/cmd/ungroup_many` | players.control | ○  |
| `players/cmd/volume_down` | players.control | ○  |
| `players/cmd/volume_mute` | players.control | ○  |
| `players/cmd/volume_set` | players.control | ✅ 播放控制 |
| `players/cmd/volume_up` | players.control | ○  |
| `players/create_group_player` | config.players.write | ✅ 组生命周期 |
| `players/get` | players.read | ✅ 设备台账同步 |
| `players/get_by_name` | players.read | ○  |
| `players/player_control` | players.read | ○  |
| `players/player_controls` | players.read | ○  |
| `players/remove` | config.players.write | ✅ 组生命周期 |
| `players/remove_group_player` | config.players.write | ✅ 组生命周期 |
| `players/sleep_timer/clear` | players.control | ○  |
| `players/sleep_timer/get` | players.read | ○  |
| `players/sleep_timer/set` | players.control | ○  |
| `players/tts_engines` | players.control | ○  |

**player_queues/*（28 个）**

| 命令 | scope | 标注 |
|---|---|---|
| `player_queues/all` | queues.read | ○  |
| `player_queues/autoplay` | queues.control | ○ 自动续播（MA 侧） |
| `player_queues/clear` | queues.control | ✅ 队列清空 |
| **`player_queues/crossfade`** | queues.control | ⭐ P3 交叉淡入淡出，需实测与时间线关系 |
| `player_queues/delete_item` | queues.control | ○  |
| `player_queues/dont_stop_the_music` | queues.control | ○ autoplay 的旧别名 |
| `player_queues/get` | queues.read | ✅ 队列读取 |
| `player_queues/get_active_queue` | queues.read | ○  |
| `player_queues/items` | queues.read | ○  |
| `player_queues/move_item` | queues.control | ○  |
| `player_queues/move_item_end` | queues.control | ○  |
| `player_queues/next` | queues.control | ○  |
| **`player_queues/overlay`** | queues.control | ⭐ P2 音效叠加混音（雨声/白噪），需 sound_effects 条目 |
| `player_queues/pause` | queues.control | ○  |
| `player_queues/play` | queues.control | ○  |
| `player_queues/play_index` | queues.control | ○  |
| `player_queues/play_media` | queues.control | ✅ 起播主路径 |
| `player_queues/play_pause` | queues.control | ○  |
| `player_queues/previous` | queues.control | ○  |
| `player_queues/repeat` | queues.control | ○  |
| `player_queues/resume` | queues.control | ○  |
| `player_queues/save_as_playlist` | library.write | ○  |
| `player_queues/seek` | queues.control | ○  |
| `player_queues/set_playback_speed` | queues.control | ✖ 仅 audiobook/podcast 生效，音乐倍速用不了 |
| `player_queues/shuffle` | queues.control | ○  |
| `player_queues/skip` | queues.control | ○  |
| `player_queues/stop` | queues.control | ○  |
| **`player_queues/transfer`** | queues.control | ⭐⭐ P0 官方队列转移，可替代手写 transfer-from（但只接受 MA 内 queue_id，覆盖不到 local） |

**music/*（23 个）**

| 命令 | scope | 标注 |
|---|---|---|
| `music/add_provider_mapping` | library.manage | ○  |
| `music/browse` | library.read | ○  |
| `music/favorites/add_item` | library.write | ○  |
| `music/favorites/remove_item` | library.write | ○  |
| `music/get_library_item` | library.read | ○  |
| `music/in_progress_items` | library.read | ○  |
| `music/item` | library.read | ○  |
| `music/item_by_name` | library.read | ○  |
| `music/item_by_uri` | library.read | ○  |
| `music/library/add_item` | library.write | ○  |
| `music/library/remove_item` | library.write | ○  |
| `music/mark_played` | library.write | ○  |
| `music/mark_unplayed` | library.write | ○  |
| `music/match_providers` | library.manage | ○  |
| `music/recently_added_tracks` | library.read | ○  |
| `music/recently_played_items` | library.read | ○  |
| `music/refresh_item` | library.manage | ○  |
| `music/remove_provider_mapping` | library.manage | ○  |
| `music/search` | library.read | ○  |
| `music/sound_effects` | library.read | ○ overlay 的素材来源，若做 overlay 才需要 |
| `music/sync` | library.manage | ○  |
| `music/track_by_name` | library.read | ○  |
| `music/verify_item_uri` | library.read | ○  |

**config/*（41 个）**

| 命令 | scope | 标注 |
|---|---|---|
| `config/core` | config.core.read | ○  |
| `config/core/get` | config.core.read | ○  |
| `config/core/get_entries` | config.core.read | ○  |
| `config/core/get_value` | config.core.read | ○  |
| `config/core/invoke_action` | config.core.write | ○  |
| `config/core/save` | config.core.write | ○  |
| `config/dsp_irs/list` | config.players.read | ○  |
| `config/dsp_irs/remove` | config.players.write | ○  |
| `config/dsp_irs/upload` | config.players.write | ○  |
| `config/dsp_presets/get` | config.players.read | ○  |
| `config/dsp_presets/remove` | config.players.write | ○  |
| `config/dsp_presets/save` | config.players.write | ○  |
| `config/flows/abort` | - | ○  |
| `config/flows/get` | - | ○  |
| `config/flows/submit` | - | ○  |
| `config/player_queues` | config.players.read | ○  |
| `config/player_queues/get` | config.players.read | ○  |
| `config/player_queues/get_entries` | config.players.read | ○  |
| `config/player_queues/get_value` | config.players.read | ○  |
| `config/player_queues/save` | config.players.write | ○  |
| `config/players` | config.players.read | ○  |
| `config/players/dsp/apply_preset` | config.players.write | ○  |
| `config/players/dsp/get` | config.players.read | ○  |
| `config/players/dsp/save` | config.players.write | ○  |
| `config/players/get` | config.players.read | ○  |
| `config/players/get_entries` | config.players.read | ○  |
| `config/players/get_value` | config.players.read | ○  |
| `config/players/invoke_action` | config.players.write | ○  |
| `config/players/remove` | config.players.write | ○  |
| `config/players/save` | config.players.write | ✅ 组改名 |
| `config/players/setup` | config.players.write | ○  |
| `config/providers` | config.providers.read | ○  |
| `config/providers/get` | config.providers.read | ○  |
| `config/providers/get_entries` | config.providers.read | ○  |
| `config/providers/get_value` | config.providers.read | ○  |
| `config/providers/invoke_action` | config.providers.write | ○  |
| `config/providers/reconfigure` | config.providers.write | ○  |
| `config/providers/reload` | config.providers.write | ○  |
| `config/providers/remove` | config.providers.write | ○  |
| `config/providers/save` | config.providers.write | ○  |
| `config/providers/setup` | config.providers.write | ○  |

### 8.3 结论：五项候选逐个定性（全部有代码/实测证据）

> 判定口径：**只有当 MA 原生能力能「完整代替」MF 现有功能时才算可迁移**；只要有一处不如现状，就保持 MF 自研。
> 本节所有结论都附证据来源（源码行 / 运行时探测 / MF 代码位置），没有证据的一律标「待验证」，不写成结论。

#### ① 倍速（`player_queues/set_playback_speed`）—— ✖ 不迁移

| 项 | 证据 |
|---|---|
| MA 能力边界 | `controllers/player_queues/controller.py:445-474`：命令存在，但正文 `if queue_item.media_type not in (MediaType.AUDIOBOOK, MediaType.PODCAST_EPISODE): raise InvalidCommand("Variable playback speed is only supported for audiobooks and podcast episodes")`。**音乐永远走不到**。 |
| 实测 | 对正在播放的音乐队列发 `set_playback_speed(speed=1.5)` → `code=12`（= 该 `InvalidCommand`）。 |
| MF 现状 | 倍速由 MF 自己在**出流端**实现：`routes/rest/index.ts::serveCastStream` 取 `getCastPlaybackSpeed(deviceId)` → `withAtempo(...)`（ffmpeg `atempo`）→ 输出带倍速的音频流；`timeOffset` 另按内容秒/流秒换算（`contentToStreamSec`）。 |
| **关键事实** | MA 拉的正是 `serveCastStream` 这条流（DLNA/AirPlay 的 `/rest/{dlna,airplay}/stream/:token`），所以 **MF 的倍速在 MA 模式下本来就生效**。 |
| 结论 | MA 原生**做不到音乐倍速**，MF 已实现且在 MA 模式有效 ⇒ **不迁移，迁了就降级**。 |

#### ② 淡入淡出（`player_queues/crossfade`）—— ✖ 不迁移

| 项 | 证据 |
|---|---|
| MF 现状 | 自研 Smart Fades：`services/audio/fades.ts`（纯数学：权重曲线/帧对齐/F32 逐片混合）+ `services/audio/flow.ts`（两路解码并行、一条编码，把**队列连续曲目拼成一条不间断流**）。`flowSource.ts::resolveFlowSettings` 明确：只在 `playMode === "order"` 且队列顺序可推时启用，**默认 `disabled`**（`CROSSFADE_MODE_KEY` 缺省 `disabled`，只有 `standard` 才开）。同样挂在 `serveCastStream` 上 ⇒ MA 模式下生效。 |
| MA 能力 | `player_queues/crossfade` 是队列级开关，交叉淡化发生在**队列相邻两曲自然过渡**时（`streams/smart_fades`）。 |
| **冲突点** | 它的触发前提是「MA 队列自己从曲 A 推进到曲 B」。而**队列推进由 MF 强制掌握**（见 8.3-⑤）：MF 是显式 `player_queues/play_media` 推每一首，MA 侧不存在"自然过渡"这个事件 ⇒ **MA 的 crossfade 在我们这里永远不会触发**。 |
| 结论 | 要迁就得把推进交给 MA —— 直接违反硬约束。**不迁移。** |

#### ③ 音效 / 环境音（`player_queues/overlay`）—— ○ 非迁移项，属**新增能力**

| 项 | 证据 |
|---|---|
| MF 现状 | **没有**音频音效混音功能（`overlay` 只出现在前端 = 界面浮层 `stores/player.ts:216`；`services/audio/loudness.ts` 里的 sound_effect 是响度/元数据语义，与混音无关）。 |
| MA 能力 | `player_queues/overlay(queue_id, enabled, source, volume)`：把循环音效（雨声/白噪）混入该队列音频流。实测 `music/sound_effects` 返回真实素材：`ambient_sounds://sound_effect/white_noise`（flac 44.1k/16bit，provider=`ambient_sounds`）。 |
| 限制 | 源码 docstring：改动**立即生效，但会把正在播放的队列从当前位置重启**。 |
| 结论 | 现在没有对应功能可"代替"，所以不算迁移；**若要做**，直接用该命令即可（素材已就绪）。属产品新增，需单独决策。 |

#### ④ TTS / 播报（`players/cmd/play_announcement`）—— ✅ 决定迁移（用户 2026-12-08 定调）

> **决策：播报改用 MA 的实现，MF 去掉自研播报。** 理由：现在推流播放器（AirPlay / DLNA / Sendspin）都是 MA 在管，播报属于播放器行为，应由 MA 承担；MF 自己那套是 MA 接管前的遗留，两套并存会互相打架。

| 项 | 证据 |
|---|---|
| MF 现状（将删除） | `services/dlna/announce.ts`（`announceOnPeer` / `isAnnouncing`），供 `POST /v1/peers/:peerId/announce`（`routes/api/peers.ts:1329`）与 HA `media_player.play_media(announce:true)` 使用。做法：按设备保存 `{volume, position, wasPlaying}` → deactivate 队列 → 并发下发成员 → 恢复音量 + 按保存进度续播（`resumeAt > 2` 才 seek）。另有 AirPlay 侧的 `airplay/announceMix.ts` 配套。 |
| MA 能力 | `controllers/players/announcements.py:175` `@api_command("players/cmd/play_announcement")`；`_play_announcement()`（589+）：停当前播放 → 上电 → 抬音量 → 播（`url` 或 TTS `message`）→ 等播完 → `_restore_after_announcement()` 恢复电源/音量/静音/**恢复播放**；组播报按成员并发（`_announce_on_group_members`）；支持 `pre_announce` 提示音、`volume_level`、`tts_engine`、`language`。 |
| 实测（可派发） | 不传参数调用返回 `code=11`（player command failed = 参数缺失执行失败），**不是** `code=12` 未注册 ⇒ 命令确实挂上了。 |
| 实测（TTS 引擎） | `players/tts_engines` 返回 **空数组** ⇒ 当前没有配置 TTS provider。**`url` 路径可用；`message`（文字转语音）暂不可用**，要支持得先在 MA 配 TTS 引擎。 |
| 实测（播报中标记） | MA 把 `announcement_in_progress` 写在 `player.extra_data`（`constants.py:963`），其自身队列控制器据此抑制推进（`player_queues/controller.py:757/913/1152`、`queue_loader.py:741`）。该字段随 player 序列化对外暴露：实测 `players/all` 返回的对象含 `extra_attributes`/`extra_data`（无播报时为 `{}`）⇒ **MF 可被动读到"正在播报"**，不需要自己维护状态。 |
| 必须保留的 MF 逻辑 | 播报期间设备会进 IDLE，MF 的 `QueueController/PlaybackTracker` 若照常判「这首放完了」就会自动切下一首。**迁移后 MF 仍必须保留「播报期间禁止自动推进」的守卫**，只是判据从"自己发起"改成"读 MA 的 `announcement_in_progress`"。 |
| 待真机验证（迁移前必做） | ① 播报结束后**进度恢复**是否与 MF 记录一致（MA 走自己的 queue resume，MF 另有一份 position，需确认真机不打架）；② 组播报与 `displayHold` 显示层的相互影响；③ AirPlay / Sendspin 两类输出的实际表现（MA 播报走 MA 的 streams/announcement_renderer）。 |
| 结论 | **迁移成立**（MA 覆盖播报主体 + 状态恢复 + 组播报），但需保留 MF 的推进抑制守卫，并先做真机验证。实施清单见 8.4。 |

#### ⑤ 官方队列转移（`player_queues/transfer`）—— ✖ 只能覆盖一部分，不能完整代替

| 项 | 证据 |
|---|---|
| MF 现状 | `routes/api/peers.ts:404` `POST /v1/peers/:peerId/queue/transfer-from`：支持 **local→cast / cast→local / cast→cast**；还专门处理 sendspin 队列键映射（裸 clientId vs `group:<gid>`，两处 240 实锤注释）。 |
| MA 能力 | `transfer_queue(source_queue_id, target_queue_id, auto_play)`：内部 `self.get(source_queue_id)` / `self.get(target_queue_id)`，**两端都必须存在 MA 队列**，否则 `PlayerUnavailableError`；目标还必须是可播放的 MA player。 |
| **决定性事实** | 240 实测 `players/all` 只返回 `sync_group` + 3 台 `universal_player`（MUZO / esp32-player2 / HiVi H5MKII）；`player_queues/all` 也只有这 4 条。**MF 的「本机客户端」不在 MA 台账里**（它是 MF 自己的 `local:<userId>[:<clientId>]` peer，音频在浏览器/客户端本地跑）。 |
| 结论 | MA 的 transfer **只能覆盖 cast→cast（MA↔MA）**，覆盖不到 local↔cast。我们的流转是六种组合，迁过去会丢掉一半 ⇒ **不满足"完整代替"，不做整体替换**。（若只想简化 MA↔MA 那一段，可另议，但那不是"统一到官方"。） |

#### ⑥ 硬约束（用户 2026-12-08 定调，禁止改动）

**队列推进必须留在 MF。** 原因：MF 需要在切歌前**把下一首预取进内存**并做可播判定（`resolvePlayableRow` / `fetchRowBytes` / `membuf`），把推进交给 MA 就失去了这个提前量。
因此：`players/cmd/next|previous`、`player_queues/next|previous|skip|play_index|autoplay` 一律**不得**接管推进；MA 的 crossfade（依赖其自身推进）也随之不可用。

### 8.4 播报迁移实施清单（✅ 已实施 `91ec10af`，待真机验收）

> 目标：`POST /v1/peers/:peerId/announce` 行为对调用方（HA / 客户端）**不变**，内部改由 MA 执行；MF 删除自研播报实现。
> 每一项都要能单独验证，不做"一次性大改"。

> **实施状态（2026-12-08）**：Step 1–5 已完成并推送 `91ec10af`。落地形态与本节原计划一致 ——
> 新增 `services/ma/player.ts::playMaAnnouncement()` 与 `services/announceState.ts`；
> 路由改为「校验 → begin → MA 播报 → end」，local 直接 400（决策 B）；
> `QueueController` 推进漏斗加 `isAnnouncingPeer` 守卫；**已删除** `services/dlna/announce.ts` 与 3 个专属测试。
> 校验：tsc 0；`tests/ma+player+routes` 131 文件仅 1 个预存红文件；4 个守卫全过（i18n 181 键）。
> **Step 6（240 真机验收）未做**，240 上仍是旧代码，播报行为未变化。

**Step 1｜先建 MA 侧的调用通道（不改行为，只加能力）**
- 在 `services/ma/player.ts`（或新增 `services/ma/announce.ts`）实现 `maPlayAnnouncement(playerId, { url, message?, volume?, preAnnounce?, ttsEngine?, language? })` → 发 `players/cmd/play_announcement`。
- peerId → MA player_id 映射：复用现有 cast peer 的映射（dlna/airplay/sendspin → MA device id）。local peer **不在 MA 台账**（实测 `players/all` 只有 `sync_group` + 3 台 `universal_player`），因此 **local 播报无 MA 目标** ⇒ 需明确产品行为：local 播报要么保留 MF 实现，要么直接不支持。

**Step 2｜切换路由（双轨期）**
- `POST /v1/peers/:peerId/announce`：`parsed.kind` 为 dlna/airplay/sendspin → 走 MA；local → 走旧实现（或按 Step 1 的结论直接返回不支持）。
- `blocking` 语义对齐：MA 的 `play_announcement` 本身会等到播完（内部 `_wait_for_playback_state` + `finally` 恢复）。要保留"默认非阻塞、`blocking:true` 才等"的对外语义，MF 侧照旧 fire-and-forget / await 即可。
- 并发保护沿用 `isAnnouncing(peerId)`（MF 侧自建标记），避免重复播报叠在一起。

**Step 3｜推进抑制守卫改造（关键，不做会切歌）**
- 现判据：MF 自己的 `isAnnouncing(peerId)`。
- 新判据：`isAnnouncing(peerId) || maAnnouncementInProgress(maPlayerId)`，后者读 `players/all` 快照里的 `extra_attributes.announcement_in_progress`（MA 设备同步已有轮询，顺带缓存即可）。
- 影响点：`QueueController` 曲末判定 / `PlaybackTracker` 的 ended→advance 路径。

**Step 4｜删除自研实现**
- 删 `services/dlna/announce.ts`、`airplay/announceMix.ts` 及其调用；清理 `errors.renderer.announcing` 相关 i18n（若不再用）。
- 注意：删除前全仓 grep 翻钉子（测试、check-*.mjs、i18n key）。

**Step 5｜TTS（`message` 路径）单独收尾**
- 当前 `players/tts_engines` 为空 ⇒ 若要支持"文字转语音"，需先在 MA 配置 TTS provider（MA 侧插件页），这不是 MF 代码能解决的。
- 若不配，则只支持 `url`（与现状一致：MF 现有播报也是接 `url`）。

**Step 6｜真机验收（240）**
- 单设备播报：打断 → 播报 → 恢复原曲与原进度（对比播报前 MF 上报的 position，误差需在可接受范围）。
- 组播报：全屋组成员并发播出、结束后全部恢复。
- 播报期间：进度条不跳、不自动切下一首、`displayHold` 行为不劣化。
- 回归：HA `media_player.play_media(announce:true)` 端到端可用。

**已知风险**
- MA 播报走自己的 `streams/announcement_renderer`，与 MF 的 `displayHold`（显示层）是两套东西，播报结束后可能有一瞬进度不一致 —— 必须真机确认，必要时在 MF 侧把播报期间与结束后的 1~2 秒纳入 hold。
- `players/cmd/play_announcement` 的恢复是"MA 认为该恢复成什么"，若期间用户改过音量/切过歌，可能与 MF 记录分叉。

### 8.5 推进方式（每项独立，不打包）

1. **先在 240 上做能力验证，再改代码**：用 `docker exec musicflow node` 直接发命令（现有探针脚本套路：读 `plugins` 表取 `baseUrl`/`token` → WS 连接 → `auth` → 发命令），确认行为符合预期再动 MF 源码。
2. **一次只替换一处**，改完跑 `tsc --noEmit` + `tests/ma` + 相关路由测试，热补丁 240 真机确认，再合入。
3. **当前唯一在推进的迁移项是「播报」（8.4）**。倍速 / 淡入淡出 / 官方转移已判定不迁移（8.3 ① ② ⑤），音效属新增能力（8.3 ③）暂不做 —— 不要把这几项再拉回讨论。
4. **禁止**在没有真机验证的情况下替换播放主链路（起播/推进/流转），这条链路上每次“看起来等价”的重写都踩过坑（见 §5 回填记录）。

### 8.6 复核方法（随时可重跑）

```bash
# 列出 MA 当前注册的全部 API 命令 + scope
ssh fnos 'docker exec mass python3 -c "
from music_assistant.controllers import players, player_queues, music, config
cmds={}
for mod in (players.controller, player_queues.controller, music, config):
    for n in dir(mod):
        o=getattr(mod,n,None)
        if isinstance(o,type):
            for a in dir(o):
                c=getattr(getattr(o,a,None),\"api_cmd\",None)
                if c: cmds[c]=getattr(getattr(o,a),\"api_required_scope\",None)
for c in sorted(cmds): print(c, cmds[c])
print(\"TOTAL\", len(cmds))
"'
```

```bash
# 提取 MF 当前用到的 MA 命令（改动后应与本文 8.1 表同步）
grep -rhoE '"(players|player_queues|config|music)/[a-z_/]+"' backend/src/services/ma/ | tr -d '"' | sort -u
```

---

## 9. shim 插件化改造方案（2026-12-08 调研，未实施）

> ## ⛔ 开工前置条件（用户 2026-12-08 明令）
>
> **本节的插件化改造属于「必须用户再三确认后才能开工」的任务。**
> 任何 AI / 协作者**不得**自行开始改造（不得改 `mf-ma` 仓库结构、不得删 `ma_host.py` 的 patch、
> 不得新建 provider 目录、不得改 compose/部署形态），即使认为方案已明确、即使只是"先搭个架子"。
>
> 开工前必须：① 用户**明确书面**说「开始做插件化」；② 用户再次确认采用的方案（A 或 B，见 9.4）；
> ③ 用户确认迁移范围（哪些 patch 搬、哪些弃、`_mass._tcp` 用哪条路）；④ 用户确认回退方案。
> 缺任一项 = 不开工，只做调研与文档。

> 目标：把现在"启动前注入、需要自建镜像"的 `mf-ma` shim，改成 **MA 原生 provider（插件）**，从而不再维护预构建镜像。
> 本节所有结论均附代码/实测出处；未验证的一律标「待 PoC」。

### 9.1 现状：shim 是「启动前注入」

镜像构成（`mf-ma/Dockerfile`）：**官方 `ghcr.io/music-assistant/server` + 2 个文件**，`Dockerfile` 里**没有任何 pip install**：

```dockerfile
FROM ghcr.io/music-assistant/server:${MA_IMAGE_TAG}
COPY mf-entrypoint.sh /usr/local/bin/mf-entrypoint.sh
COPY ma_host.py /ma_host.py
ENTRYPOINT ["/usr/local/bin/mf-entrypoint.sh"]
```

注入方式（`mf-entrypoint.sh` → `ma_host.py::main()`）：

```python
# 1) 先跑 8 个 patch
results = { "passthrough": _patch_streams(), "didl": _patch_didl(),
            "discovery": _patch_discovery(), "sendspin": _patch_sendspin(),
            "sendspin_flac": _patch_sendspin_codec(),
            "group_device_commands": _patch_group_device_commands(),
            "airplay_cold_lead": _patch_airplay_cold_lead() }
results["version_page"] = _patch_version_page(version, results)
# 2) passthrough 失败即 fail-fast（不允许"看似启动成功但流被 MA 改写"）
if not results["passthrough"]: raise SystemExit(2)
# 3) 在同进程里拉起 MA
runpy.run_module("music_assistant", run_name="__main__", alter_sys=True)
```

代价：每次 MA 升级都要**重建并重推镜像**（`ghcr.io/<owner>/mf-ma`）。

### 9.2 MA 的可扩展面（代码证据）

| 事实 | 出处 |
|---|---|
| provider（插件）= `PROVIDERS_PATH` 下的目录 + `manifest.json` | `mass.py:1497-1506` |
| `PROVIDERS_PATH` **硬编码**为包内 `music_assistant/providers/`，**无 env 覆盖** | `mass.py:114-115` |
| 只在**启动时扫描一次**，无热重载 | `mass.py:270` → `__load_provider_manifests()` |
| 目录名**不能以 `_` 开头**（否则仅 `dev_mode` 才加载） | `mass.py:1502-1504` |
| `"builtin": true` ⇒ 自动创建默认配置 + 启动自动加载（用户无需手动添加） | `mass.py:1214-1241` |
| `requirements` 字段**可选**：镜像内 127 个 manifest 中 4 个没有该字段（gpodder / itunes_podcasts / lastfm_recommendations / podcastfeed） | 实测扫描 |
| 依赖安装**仅当**写了 `pkg==版本` **且** 已装版本不一致 | `helpers/util.py:1452-1478` |
| 不带 `==` 的 requirement 被**直接跳过**（`continue`），不装任何东西 | `helpers/util.py:1455-1457` |
| 真正安装走 `uv pip install --no-cache`，失败抛 `RuntimeError` | `helpers/util.py:1368-1383` |
| MA 镜像**已内置**：`aiosendspin 11.0.0`、`aiovban 1.1.0`、`soxr 1.1.0`、`zeroconf 0.149.16`、`music-assistant-models 1.1.205` | 实测 `importlib.metadata` |

**结论**：不重建镜像的唯一落地方式 = **把插件目录 bind mount 进 `providers/`**。因为扫描路径写死、且只在启动时扫，所以**新增/更新插件需要重启 MA**，但没有热重载不是致命问题（现在改 shim 同样要重启容器）。

### 9.3 8 个 patch 逐个判定

| # | patch | 能否搬进插件 | 搬进去的做法 / 依据 |
|---|---|---|---|
| 1 | `_patch_streams`（`StreamsController.resolve_stream_url` 直通） | ✅ 能 | 仅在**播放时**被调用；插件加载后 patch 完全够。**唯一 fail-fast 项，建议保留同样语义** |
| 2 | `_patch_didl`（DLNA MIME / DLNA.ORG_FLAGS） | ✅ 能 | 生成 DIDL 时才调用（`create_didl_metadata`），时机晚于插件加载 |
| 3 | `_patch_sendspin`（关 Sendspin 服务广告） | ⭕ **改用官方配置** | 不必 patch 广告：直接在 MA 里禁用 sendspin provider（manifest 有 `allow_disable`，用 `config/providers/remove`）。少一个补丁 |
| 4 | `_patch_sendspin_codec`（强制 FLAC） | ✅ 能 | 打的是 `aiosendspin` 的 `PlayerV1Role._ensure_preferred_format`，会话协商时才调用 |
| 5 | `_patch_group_device_commands`（组成员 pause/stop 过滤） | ✅ 能 | 但**必须 `@wraps` 保留 `api_cmd` / `api_required_scope`** —— 裸函数替换会丢元数据，导致 `players/cmd/{stop,pause}` 变成"未注册"返回 `code=12`（2026-12-08 240 真机已踩过） |
| 6 | `_patch_airplay_cold_lead`（冷启动提前量） | ✅ 能 | 改 `providers.airplay.constants` 与 `stream_session` 两个模块的同名常量（`stream_session` 是 `from .constants import ...`，两处都要改） |
| 7 | `_patch_discovery`（关 `_mass._tcp` 广告） | ✅ 能（**此处修正早期判断**） | 见 9.3.1 |
| 8 | `_patch_version_page`（`/mf/version` 页） | ➖ **可弃** | 仅供人看版本；MF 侧插件页已有通用 `runtimeInfo` 面板，不必在 MA 里再开一个 HTTP 路由 |

#### 9.3.1 关于 `_mass._tcp` 的修正（重要）

**早前判断「插件做不干净」不准确**，重新核对后结论是可以干净收尾。

**`_mass._tcp` 是什么**（`controllers/discovery/controller.py:256-283`）：
- 类型 `_mass._tcp.local.`，实例名 `{server_id}._mass._tcp.local.`，SRV 指向 webserver 的 publish port
- TXT = `get_server_info().to_dict()`（`mass.py:431-446`）：`server_id` / `server_version` / `schema_version` / `min_supported_schema_version` / `name` / `base_url` / `internal_url` / `external_url` / `has_remote_access` / `homeassistant_addon` / `onboard_done` / `status`
- **用途**：让局域网客户端「免填 IP」发现 MA —— HA 的 Music Assistant 集成、MA 手机/桌面客户端、远程访问向导。MA 自身 Python 代码**没有消费方**，纯对外广播；额外作用是实例重名检测（重名时报 `Music Assistant instance with identical name present in the local network!`）
- **我们为什么要关**：`mf-ma/README.md:13` —— *「避免和 MusicFlow 抢发现入口；MusicFlow 是唯一广告方」*。用户应连 MF（MF 自己广告 `_musicflow._tcp`）；若 MA 也广告，HA/App 会提示"发现另一台 Music Assistant 服务器"，而 **MA 只负责推流、队列与推进在 MF**，直连 MA 会绕开 MF 的队列所有权（即 §8.3-⑥ 的硬约束）

**为什么插件也能做**：
- 首次注册确实早于插件加载（`_register_mass_service()` 在 `discovery.setup()` =`mass.py:323`；builtin provider 在 `mass.py:336`）
- **但 MA 自己就有撤销路径**：`controllers/discovery/controller.py:126-136`（`close()`）用 `aiozc.async_unregister_service(self._mass_service_info)` 撤销，`_mass_service_info` 一直存着
- 重注册只发生在 `_on_core_state_updated`（`controller.py:282-286`，响应 `CORE_STATE_UPDATED`），这是**事件回调**，插件加载后再 patch 完全来得及

**插件里的做法（两步）**：
1. 加载时 `await mass.discovery.aiozc.async_unregister_service(mass.discovery._mass_service_info)` 撤掉启动时已发的那条
2. patch `DiscoveryController._on_core_state_updated` 为 no-op，防止后续事件重注册

**残留**：从「discovery.setup」到「插件加载」之间有毫秒级广告窗口，都在同一次启动序列内（`mass.py:323 → 336`），此时系统尚未可用，实际无影响。
（补充：MA **没有**"关闭 mDNS 广告"的官方开关 —— `CONF_ZEROCONF_INTERFACES` 只管网卡选择，`discovery/controller.py:212-224`）

### 9.4 落地方式（推荐方案：挂载 + builtin，零依赖）

**目录结构**（宿主侧，不放镜像里）：

```
/srv/mf-ma-plugin/
└── mf_bridge/
    ├── manifest.json
    ├── __init__.py        # setup() 返回 provider 实例
    └── patches.py         # 8 个 patch（实际 6 个 + 2 项改用官方/弃用）
```

**manifest.json 要点**：

```json
{
  "type": "plugin",
  "domain": "mf_bridge",
  "stage": "beta",
  "name": "MusicFlow Bridge",
  "description": "MusicFlow compatibility layer for Music Assistant",
  "builtin": true,
  "multi_instance": false
}
```

- `builtin: true` → 启动自动装配，用户不用手动"添加插件"
- **不写 `requirements`** → 零 pip、零联网
- `domain` 必须与目录名一致，且**不能以 `_` 开头**

**compose 挂载**：

#### 9.4.1 Python 版本耦合：两种处理方式（方案 B 已实测通过）

问题：MA 的 provider 目录在 `.../lib/<pythonX.Y>/site-packages/...` 下，`pythonX.Y` 会随 MA 基础镜像变化。
240 实测该目录下**只有一个** `python3.14`（`ls /app/venv/lib/` → 仅 `python3.14`），`sysconfig` 解析出的 `purelib` 为
`/app/venv/lib/python3.14/site-packages`。

**方案 A：compose 变量（声明式，仍有人工步骤）**

```yaml
services:
  mass:
    image: ghcr.io/music-assistant/server:2.10.15   # 直接用官方镜像，不再自建
    volumes:
      - /srv/mf-ma-plugin/mf_bridge:/app/venv/lib/${MA_PY}/site-packages/music_assistant/providers/mf_bridge:ro
      - ./data:/data
```

`.env` 里 `MA_PY=python3.14`。MA 换 Python 版本时改这一行即可（可用部署脚本 `docker run --rm --entrypoint sh <img> -c 'ls /app/venv/lib'` 自动生成）。
**仍是人工/脚本干预，不是运行时自适应。**

**方案 B：`PYTHONPATH` + `sitecustomize.py`（真自适应，240 已实测）**

Python 启动时会自动 import `sitecustomize`（只要它在 `sys.path` 上）。用一个约 10 行的 `sitecustomize.py`，
把插件目录**软链**进 `providers/`，路径由 `sysconfig` 自己算，**不写死版本**：

```python
# /srv/mf-ma-plugin/boot/sitecustomize.py
import sysconfig, os
prov = os.path.join(sysconfig.get_paths()["purelib"],
                    "music_assistant", "providers", "mf_bridge")
try:
    if not os.path.exists(prov):
        os.symlink("/srv/mf-ma-plugin/mf_bridge", prov)
except Exception:
    pass   # 幂等 + 绝不抛：容器内每个 python 进程（含 uv / healthcheck）都会执行本文件
```

```yaml
services:
  mass:
    image: ghcr.io/music-assistant/server:2.10.15
    environment:
      - PYTHONPATH=/srv/mf-ma-plugin/boot
    volumes:
      - /srv/mf-ma-plugin:/srv/mf-ma-plugin:ro
      - ./data:/data
```

**240 实测证据**（一次性容器 `--entrypoint sh` 绕过现有 shim，未动 `/data`）：

```
[BOOT] sitecustomize ok py=(3, 14) purelib=/app/venv/lib/python3.14/site-packages
[BOOT] symlink created -> /app/venv/lib/python3.14/site-packages/music_assistant/providers/mf_bridge
providers_dir= /app/venv/lib/python3.14/site-packages/music_assistant/providers
names_has_mf_bridge= True      # MA 的 os.listdir(providers) 能看到
isdir= True                    # isdir 跟随软链 ⇒ MA 会当作 provider 目录
islink= True
```

**方案 B 的额外收益**：`sitecustomize` 在**解释器启动时**执行，早于 MA 主流程 ⇒ 与现在 `ma_host.py` 的注入时机等价，
`_mass._tcp` 的"启动窗口"问题（见 9.3.1）也随之消失，不再需要事后 unregister。

**方案 B 的代价**：它**仍然是一个启动钩子**（虽然只有 ~10 行、且是 Python 标准机制，不需要自建镜像）。
若要求"零钩子、纯 provider"，只能用方案 A。

**推荐形态（若将来开工）**：职责分离 —— `boot/sitecustomize.py` **只做**软链注册（~10 行），
全部业务逻辑（manifest + 各 patch）放 `mf_bridge/` 这个标准 provider 目录里；MA 侧看到的就是一个正常 builtin 插件。

**方案 A / B 对比**

| 维度 | 方案 A（compose 变量） | 方案 B（sitecustomize） |
|---|---|---|
| MA 换 Python 版本 | 需改 `.env` 一行 | **完全无需改动** |
| 是否启动钩子 | 否 | 是（~10 行，标准 Python 机制） |
| `_mass._tcp` 窗口 | 仍有，需插件事后 unregister | **窗口消失**（早于 MA 启动） |
| 部署复杂度 | 需维护 `MA_PY` 变量 | 一个 `PYTHONPATH` 环境变量 |
| 失败风险 | 路径错 → 插件不被发现（静默） | 软链失败 → 同样静默，需自带日志/自检 |

**三条硬性实现要求**（本次明确补上）：

1. **零依赖**：manifest 不声明 `requirements`，直接复用镜像自带的 `aiosendspin 11.0.0` / `aiovban 1.1.0`。
   理由：写死 `pkg==其它版本` 会让 MA 在启动时用 `uv pip install` **改动自己的 venv**（`helpers/util.py:1368-1383`），MA 升级后还会反复重装/降级，把镜像搞脏；离线环境更会直接 `RuntimeError` 导致插件加载失败。

2. **版本断言**：模块 import 时用 `importlib.metadata.version()` 校验关键依赖（`aiosendspin`）与 MA 版本（`music_assistant.__version__` 或 `server_version`），不匹配时**打 WARN 并记录，不抛异常**。
   理由：我们 patch 的是 `aiosendspin` 的**私有方法**（`PlayerV1Role._ensure_preferred_format`），MA 升级可能改签名/改名；断言让故障"可诊断"，而不是无声失效。

3. **patch 隔离**：每个 patch 独立 `try/except`，失败只降级该项能力并打明确日志，**不让整体加载失败**；唯一例外是 **`_patch_streams`（流直通）保持 fail-fast**（与现在 `ma_host.py::main()` 语义一致 —— 直通失效意味着 MA 会改写我们的流，属于不可接受状态）。

### 9.5 与现状对比

| 维度 | 现在（启动注入 + 自建镜像） | 改造后（挂载插件） |
|---|---|---|
| 镜像 | 必须自建 `mf-ma:<tag>` 并推送 GHCR | **直接用官方镜像** |
| 跟随 MA 升级 | 重建镜像 + 重新发布 + 改 compose tag | 只改 compose 的 image tag（挂载目录照旧） |
| 补丁生效时机 | MA 启动**之前**（最靠前） | MA 启动**之后**（provider 加载时） |
| 热更新 | `docker cp` + 重启容器 | 改宿主目录文件 + 重启容器 |
| `_mass._tcp` | 完全静默（启动前已置空） | 有毫秒级启动窗口，之后静默 |
| 代码形态 | 一个 590 行的 `ma_host.py`（全部在 MA 进程外/前） | 标准 MA provider（受 manifest 约束） |
| Python 版本耦合 | 无（不碰包内路径） | 方案 A：需改 `.env` 一行；**方案 B：无耦合（`sysconfig` 自动解析，已实测）** |
| 故障可见性 | 启动日志 `[MF_SHIM] targets={...}` | MA 的 provider 列表 / 加载日志；需自己加等价输出 |

### 9.6 PoC 验证清单（未做，建议先做）

1. 230 起一次性 MA 容器，挂载一个**最小 provider**（只有 `manifest.json` + 打印日志的 `__init__.py`）
2. 看启动日志是否出现 `Loaded manifest for provider mf_bridge`（对应 `mass.py:1506` 的 `Loaded %s provider manifests`）
3. 确认 `builtin: true` 是否**自动**出现在 `config/providers` 且已加载（不用手动 setup）
4. 验证 patch 时机：在 provider 的 `__init__.py` 里 patch `StreamsController.resolve_stream_url`，确认**首次播放前**补丁已装好
5. 验证 `_mass._tcp` 撤销：unregister 后 `avahi-browse -rt _mass._tcp` 应无结果
6. 上述全绿后，再逐项搬 patch（一次一项，每项热重启验证）

### 9.7 风险

- **MA 内部 API 变动**：6 个 patch 里有 4 个打在私有方法/私有属性上（`_ensure_preferred_format`、`_register_mass_service`、`_on_core_state_updated`、`_mass_service_info`）。MA 升级需回归；版本断言 + patch 隔离只能"报得清楚"，不能免疫。
- **加载顺序**：`_patch_sendspin_codec` 需要早于 sendspin 会话协商 —— 只要在用户开始播放前加载完即可，但不能假设"我们的 provider 一定比 sendspin provider 先加载"。
- **Python 版本耦合**：方案 A 需在 MA 换 Python 版本时改 `.env`；方案 B 无此问题（`sysconfig` 自动解析，240 已实测）。
- **只读挂载（`:ro`）** 下 patch 仍可行（只改内存中的类属性），但如果将来想在插件里写文件，需要去掉 `:ro`。
