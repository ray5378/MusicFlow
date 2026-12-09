# MA-only 架构：逐 API 迁移清单与 MA 侧能力缺口（开工前调研）

> 调研日期：2026-12-09　基线：`origin/main` = `v5.0.0`（`907272c4`）
> 关联任务：`mfma-work/doc_api.md` §7.2 第 1 项（服务层原生栈清理）
> 关联文档：`docs/MA-only-服务层原生栈死代码清理-执行计划-20261209.md`（含证伪章节）
> 本文性质：**只读调研，不动任何运行时代码**。替代已被证伪的"整块删 4.9 万行"路线。

## 0. 结论摘要

原任务把 `services/{airplay,sendspin,dlna}` 整体当作死代码，实仓核对证明这是错的：三子树的 5 个共享函数仍被 **74 个无 MA 守卫的调用点**使用，其中 12 个是对外 HTTP API，其余是 ws 推送、播放控制链、设备台账与启动逻辑——都是 MA-only 模式下仍在服务的路径。

但进一步核对发现，**迁移工作量远小于"删 4.9 万行"的预估**，因为：

1. **设备表已被 MA 回写**：`index.ts:627 setMaDeviceSinks({ dlna: syncDlnaDevicesFromMa, ... })` 直接写 `getCachedDevices()` 读的 `cachedDevices`，所以设备列表类 API 的数据源**早已是 MA**，只是函数定义还留在 dlna 子树里。
2. **MA 已有实时状态能力**：`services/ma/player.ts:266-295` 已用 `players/get` + `player_queues/get` 读出 `state / position / duration / mediaUri`，只差抽成公共 provider。
3. **5 个符号里 3 个是纯搬迁**（无行为变化）、1 个是数据源切换、1 个是待决策。真正需要设计的是 `getDeviceStatus` 和 sendspin 配对态 API。

**新路线**：纯搬迁（P0/P1）→ 状态源切换（P2）→ sendspin API 决策（P3）→ 最后才删空壳子树（P4）。每步可单独 revert。

## 1. 盘点口径

- 脚本：`audit_reachability.py` / `audit_api_context.py` / `audit_routes.py`（本机 `.workbuddy/tmp/`）
- 统计对象：`backend/src` 中 5 个共享符号的调用点，排除定义所在子树自身
- 结果：**84 个调用点，其中 74 个 `ma_check_above=False`**（即前 25 行无 `isMaBackend()` 守卫）
- 涉及 19 个文件、5 个符号；`routes/api` 共 349 个路由注册，其中 **12 个直接依赖**原生子树函数
- ⚠️ 口径局限：脚本只看调用点前 25 行，少数调用可能在同一函数更上方有 MA 守卫，需在每层实施时逐个确认

### 1.1 五个符号的本质分类

| 符号 | 无守卫调用数 | 本质 | 迁移策略 |
|---|---:|---|---|
| `getCachedDevices` | 28 | 设备表读取；MA sink 已回写 `cachedDevices` | **纯搬迁**到中立层 |
| `getEffectiveBaseUrl` | 16 | MF 自身服务基址，与渲染协议无关 | **纯搬迁**到中立层 |
| `getSendspinFront` | 13 | MF 进程内 sendspin server front | **待决策**（MA-only 下是否仍运行） |
| `getDeviceStatus` | 13 | DLNA SOAP 实时状态查询 | **数据源切换** → MA 状态 provider |
| `listKnownDeviceIds` | 4 | sendspin 已知设备 ID 表 | **纯搬迁**或改读 MA 设备表 |

## 2. 逐 API 迁移清单（12 个直接依赖路由）

| # | API | 依赖符号 | 返回字段需求 | 迁移类型 | MA 能力 | 优先级 |
|---|---|---|---|---|---|---|
| 1 | `GET /v1/dlna/devices` | `getCachedDevices` | id/name/alias/displayName/manufacturer/model/hasVolumeControl/available/disabled | 纯搬迁 | ✅ sink 已回写；`hasVolumeControl` 缺 | P1 |
| 2 | `DELETE /v1/dlna/devices/:id` | `getCachedDevices` | 删除后设备数（事件广播用） | 纯搬迁 | ✅ | P1 |
| 3 | `PUT /v1/dlna/devices/:id/disabled` | `getCachedDevices` | 同上 | 纯搬迁 | ✅ | P1 |
| 4 | `GET /v1/dlna/devices/:id/status` | `getDeviceStatus` | state/position/duration/volume/muted/media/updatedAt + hold 覆盖 | **数据源切换** | ✅ `players/get`+`player_queues/get`；media 映射需补 | P2 |
| 5 | `GET /v1/peers/:peerId/queue` | `getSendspinFront` | currentMedia（sendspin 分支） | 待决策 | ⚠️ 依赖 front 是否运行 | P3 |
| 6 | `GET /v1/peers/:peerId/status` | `getDeviceStatus` + `getSendspinFront` | dlna 分支同 #4；sendspin 分支用 QueueController 泵状态；queueRevision/speed/capabilities 为 MF 自有 | **数据源切换**（仅 dlna 分支）+ 待决策 | ✅/⚠️ | P2+P3 |
| 7 | `PUT /v1/plugins/:id` | `getSendspinFront` | sendspin 服务启停配置 | 待决策 | ⚠️ | P3 |
| 8 | `GET /v1/sendspin/clients` | `listKnownDeviceIds` | clientId/name/roles/legacy/paired/pairedAt/lastUsedAt/approved/disabled/连接态 | **缺口**：配对凭据 MA 不提供 | ❌ | P3 |
| 9 | `PUT /v1/sendspin/devices/:clientId/disabled` | `getCachedDevices` | 禁用态 | 纯搬迁（表）+ 决策 | ⚠️ | P3 |
| 10 | `DELETE /v1/sendspin/devices/:clientId` | `getCachedDevices` | 删除态 | 纯搬迁（表）+ 决策 | ⚠️ MA 有 `players/remove` | P3 |
| 11 | `GET /v1/access/renderers` | `getCachedDevices` | kind/deviceKey/name/available/disabled/meta | 纯搬迁 | ✅ | P1 |
| 12 | `GET /v1/player-webhook/tokens` | `getEffectiveBaseUrl` | templateUrl | 纯搬迁 | ✅ MF 自有 | P0 |

### 2.1 间接依赖链路（非 HTTP API，但同样在 MA-only 下可达）

| 链路 | 调用数 | 符号 | 处理 |
|---|---:|---|---|
| `services/ws/index.ts` `sendSnapshot` | 4 | `getCachedDevices` + `getDeviceStatus` | 随 P1/P2 |
| `services/player/QueueController.ts` | 7 | `getEffectiveBaseUrl`×6 + `getDeviceStatus`×1 | 随 P0/P2 |
| `services/player/playerWebhook.ts` | 4 | `getCachedDevices` + `getDeviceStatus` | 随 P1/P2 |
| `services/group/{protocolPlayer,index,watchdog}.ts` | 7 | 全 5 符号 | 随 P0~P3；`protocolPlayer` 的工厂调用在 MA 早返回后不可达，可随 P4 删 |
| `index.ts` 启动/恢复 | 5 | `getCachedDevices` + `getEffectiveBaseUrl` | 随 P0/P1 |
| `routes/api/shared.ts` helpers | 14 | 全 5 符号 | 随 P0~P3（被多个路由复用，是迁移枢纽） |
| `routes/api/peers.ts` `getBridgePeerStatus` | 5 | `getDeviceStatus` + `getSendspinFront` | ⚠️ 无 MA 守卫且桥播放时进度靠它兜底，**不能短路** |
| `services/memory/pruneOrphans.ts` | 2 | `getCachedDevices` + `listKnownDeviceIds` | 随 P1 |
| `services/plugin/{playerPage,renderers}/…` | 5 | `getSendspinFront` + `listKnownDeviceIds` + `getCachedDevices` | 随 P1/P3 |
| `services/peer.ts` | 2 | `listKnownDeviceIds` + `getCachedDevices` | 随 P1 |
| `services/source/online/streamFallback.ts` | 1 | `getEffectiveBaseUrl` | 随 P0 |

## 3. MA 侧能力缺口矩阵

| 能力 | MA 现状（实仓证据） | 缺口 / 待办 | 影响 |
|---|---|---|---|
| 设备发现与 id 归一 | `services/ma/devices.ts` `listDiscoveredDevices`（`players/all`） | 无 | 全部设备类 API |
| 设备表回写 | `index.ts:627` sinks → `syncDlnaDevicesFromMa` / `syncAirPlayDevicesFromMa` / `getPeerManager().syncSendspinFromMa` | 无 | `getCachedDevices` 等已是 MA 数据源 |
| 播放状态 / 进度 / 时长 | `services/ma/player.ts:266-295`：`players/get` + `player_queues/get` → state/elapsed_time/duration/current_item | **未抽公共 provider**（现内嵌在 `createMaProtocolPlayer.getStatus`） | #4/#6、ws 快照、流转定格 |
| 当前曲 media 映射 | `current_item.streamdetails` / `current_media` → uri/duration | MF `media` 结构（songId/title/artist/album/art）的映射规则待定义 | #4/#5/#6 的 currentMedia |
| 音量写 / 组音量 | `players/cmd/volume_set` / `group_volume` | 读侧 `players/get.volume_level` 与静音字段映射待确认 | 状态回显、静音 |
| `hasVolumeControl` | MA 设备对象无等价字段 | **需补**：按 provider/capability 派生或保留缓存字段 | #1 |
| sendspin 配对态 / 禁用态 | MA sendspin provider 自管配对；MF `deviceState` 是旧栈表 | **真缺口**：`paired`/`approved`/`pairedAt`/`disabled` 无 MA 等价 | #8/#9/#10（决策：代理 MA 或废弃这些端点） |
| GENA 事件新鲜度 | MF `EventManager` + `updatedAt` 闸 | MA WS `PLAYER_EVENTS` 可替代，时间戳口径需设计 | #4/#6 的状态新鲜度 |
| “可听显示延迟” hold | MF `QueueController.displayHoldState` | **不需迁移**（MF 自有显示机制） | 全部 status/queue 端点 |
| `queueRevision` / `speed` / `capabilitiesFor` | MF `QueueController` / 权限层 | **不需迁移** | #6、peer 列表 |
| 服务基址 / webhook URL | MF `getEffectiveBaseUrl` | **不需迁移**（MF 自有），仅从 dlna 文件搬到中立层 | #12、streamFallback |

## 4. 推荐执行顺序（每步可单独 revert）

**Phase 0 — 搬 `getEffectiveBaseUrl`（P0，16 处）**
✅ **已实施（2026-12-09 10:34）**：新建 `backend/src/services/baseUrl.ts`（65 行，平移 CURRENT_PORT/LOOPBACK_RE/isPrivateLanHostname/recordBaseUrl/autoDetectBaseUrl/getEffectiveBaseUrl），`dlna/control.ts` 删函数体改 re-export。
**执行判断（对原计划的修正）**：13 处生产 import + 约 25 个 `vi.mock(dlna/control.js)` 测试**暂不改路径**——定义已脱离子树、依赖方向反转为 dlna→baseUrl；改 import 要连带重写 25 个 mock 且零运行时收益，留到 P4 删 `dlna/control.ts` 时一并改才是有意义的。
验证：`tsc --noEmit` EXIT=0；定向 6 文件/138 用例全绿；`npm run build` EXIT=0；热补丁 240（baseUrl.js md5 `f2647abd…` 两端一致）+ restart + `/ping`=5.0.0；全量兜底后台跑。

**Phase 1 — 搬设备表读取（P1，32 处）**
✅ **已实施（2026-12-09 10:50）**：新建 `backend/src/services/deviceRegistry/`（`index.ts` 29 行 + `types.ts` 15 行）。`index.ts` 持有 `cachedDevices` 表 + `getCachedDevices()` + 从 `sendspin/deviceState.ts` 平移的 `listKnownDeviceIds()`；`types.ts` 复制 `DlnaDevice` interface（`discovery.ts` 不动以避开 verbatimModuleSyntax，P4 删子树后自然收敛唯一真源）。`dlna/control.ts` 删表声明改为 import 别名（同一数组引用，**48 处 push/splice/索引赋值零改动**）+ re-export `getCachedDevices`；`sendspin/deviceState.ts` 改 re-export `listKnownDeviceIds`。**关键判断**：`cachedDevices` 从未整体重新赋值、只有元素级修改，且 `getCachedDevices()` 返回同一引用——搬表即可，无需动读写点；旧 import/mock 路径全保留。**对原计划的修正**：`syncDlnaDevicesFromMa` 继续留在 `dlna/control.ts`（它依赖 `upsertDeviceRow`/`markDeviceOfflineInDb` 等 dlna 私有函数），搬它等于搬半个 dlna 子树；它写的是同一数组引用，行为已正确，留到 P4 随子树一并处理。验证：`tsc --noEmit` EXIT=0；定向 26 文件/517 用例全绿；`npm run build` EXIT=0；热补丁 240（3 文件 md5 两端一致）+ restart + `/ping`=5.0.0；三 API 切前切后 JSON 对比——`sendspin/clients` md5 完全一致，`dlna/devices` 与 `access/renderers` 仅 `available` false→true（容器重启后 MA 设备重新同步上线，静态字段全一致，二次抓取稳定）；renderer-resolve 全 `code=OK`、无 ERROR；全量兜底后台跑。

**Phase 2 — 状态源切换（P2，13 处）**
✅ **已实施（2026-12-09 11:12）**：新建 `services/ma/playerStatus.ts`（106 行），抽出 `stateText`/`mapState` + `readMaPlayerStatus(opts)`（`players/get` + `player_queues/get` 解析、组 BUFFERING 例外、unavailable 不冒充 IDLE 原样保留）；`ma/player.ts` 的 `pollState` 改调 provider、`resolvePlayerId` 改导出。`dlna/control.ts` `getDeviceStatus` 在 `isMaBackend()` 时先 `resolvePlayerId("dlna", id)` → `readMaPlayerStatus`，映射 `PlaybackState`→DLNA 口径，position/duration/trackUri 取 MA 真值、volume/muted 维持 0/false、media 仍取 MF 自己 `getCurrentMedia`；读不到/抛错一律回落原 SOAP 路径（STOPPED/0），不改调用方契约。**对原验证口径的修正**：切前切后 JSON *本就应不同* —— 切前 DLNA peer 恒 `STOPPED/0/0`（MA-only 下 avTransportUrl 空，SOAP 早返回），切后才读到 MA 真实队列；所以判据改为「切后非 0 读数 + 真机进度递增」，而非 JSON 一致。新增 `tests/ma/maStatusBranch.test.ts` 4 用例（映射/回落）。验证：`tsc` EXIT=0；定向两轮 15 文件/283 + 19 文件/388 全绿（含 hold 守卫）；MA 分支测试 4/4；build EXIT=0；热补丁 240（3 文件 md5 一致）+ `/ping`=5.0.0；切前两台 peer `STOPPED/0/0/无trackUri`，切后 `FF310013…`=`STOPPED/10.56/257/带 builtin trackUri`，另一台无 MA 数据回落 `STOPPED/0`；无 ERROR、renderer 全 OK；全量兜底后台跑。hold 逻辑在 peers.ts 上层未动。

**Phase 3 — sendspin API 决策（P3，13 处）**
先确证 MA-only 下 MF sendspin server 是否仍启动（240 日志当前无启动行，倾向未启动）。若未启动：`/v1/sendspin/clients` 等端点改为读 MA `listMaDevices("sendspin")` 或标记 deprecated；`getSendspinFront` 调用点改走 MA 状态 provider。若仍启动：仅搬迁到中立层。

✅ **已实施（2026-12-09 11:41，决策=标记弃用，零行为变化）**：
- **取证结论（只读）**：240 全日志 `sendspin server started` 计数=0、38927 无监听（仅 MA 占用 8927），确证 MA-only 下原生 sendspin server 未启动、`getSendspinFront()` 恒 null。`/v1/sendspin/*` 18 条路由因 `sendspinServerOr404` 返回 null 而恒空（clients → `{clients:[],enabled:false}`）或 404/no-bridge。13 个 `getSendspinFront` 调用点多数已安全降级（`srv?.currentMedia(...)` + 队列兜底、`if (srv)` 守卫、`if (!front) return []`），唯一会抛错的 `setSendspinMemberMuted` 属写操作且 MA-only 下前端不触发。
- **用户拍板方向（2026-12-09）= 标记弃用 + 隐藏入口**。前端经核实**早已清理**：后端全仓唯一 `pairing` action 下发点为 `airplay.ts`（AirPlay 配对，走 `ProtocolPairDialog`），`services/plugin/playerPage/{client,group}.ts` 在 MA 模式下只下发 `audio-output`/`airplay-latency`，不下发 pairing/esphome-key/device-volume；前端无 sendspin 设置页直达路由，`SendspinPairing.vue` 仅经 `PairingDialog.vue` 且 MA-only 下无 pairing action 触发 ⇒ 入口不可达，**前端无需改动**。
- **未选「改读 MA 设备表」的原因**：sendspin 配对态（`paired`/`approved`/`pairedAt`）、ESPHome 6053 密钥/音量 MA 侧无等价（文档 §3 缺口矩阵），改读只能填默认值造出「看似有数据实则无效」的行，反而误导；且前端已无可展示入口，改读无收益。
- **实施**：`backend/src/routes/api/sendspin.ts` 在 `registerSendspin()` 顶部加 16 行 DEPRECATED 标记块，注明 MA-only 下原生 server 不启动、端点恒空预期、前端入口已清理、能力归 `services/ma/**`、P4 整体删除、禁止新增逻辑。**不碰任何运行时逻辑与响应结构**——契约测试 `sendspinRoutesContract.test.ts` 用 mock server 钉正常路径 + 一条 front=null 响应，改结构会破契约。
- **验证**：`tsc --noEmit` EXIT=0；定向 6 文件/290 用例全绿（含 sendspin 路由契约、ESPHome、playerPage、apiScan、i18n）；`npm run build` EXIT=0；热补丁 240 + restart + `/ping`=5.0.0；编译产物注释进 dist、两端 md5 一致（`bdd1e760…`）；全屋群组播放位置连续推进（17.8→22.8→27.8s），无 ERROR/exception。commit `ef1003d0`（分支 `cleanup/deadcode-services`）。
- **⚠️ 部署插曲（已修复）**：首次热补丁用 `docker cp /dev/stdin` 经 ssh 管道，把 `sendspin.js` 写成了符号链接 `-> /proc/self/fd/0`（空文件效果），容器进入崩溃重启循环（`Named export 'registerSendspin' not found`）。修复路径：`docker update --restart=no` 停循环 → 删坏符号链接 → `cat 正确文件 > overlay UpperDir 路径` → `docker start` → 恢复 `--restart=always`。**教训：240 上禁止用 `docker cp /dev/stdin`，必须先 scp 到 240 本地再 docker cp；崩溃循环容器 docker stop 会卡住，先关 restart policy。**
- **全量兜底（11:57）**：`cd backend && vitest run` → **778/778 文件通过、9825 passed / 16 skipped**（与 P2 基线完全一致，符合 P3 只加注释零行为变化）。1 条 `EnvironmentTeardownError: Closing rpc while onUserConsoleLog was pending`（来自 `trackChangeKeepStream.test.ts` 的 worker teardown 竞态）属 flaky 基础设施噪声，所有测试文件与用例均绿。⚠️ 全量必须在 `backend/` 目录内跑（cwd=backend）；用 `vitest run --root backend` 从 worktree 根跑会让源码守卫测试读 `process.cwd()/src` 失败，造成 2 文件假红（已验证）。


**Phase 4 — 删空壳子树 + 测试清理**
上述调用点全部改完后，三子树才真正成为死代码；按 `sendspin → airplay → dlna` 顺序整体删（连同内联测试与守卫适配），每步 `tsc --noEmit` + 定向测试 + 全量兜底。

## 5. 验证口径与风险

- 每步遵循「①定向测试 → ②构建+热补丁到 240 → ③后台全量兜底」，全量与源码编辑互斥
- API 对比必须在**同一设备、同一曲目、同一播放状态**下做，忽略 `updatedAt` 等动态字段；跨口径对比一律作废
- 回退：开工前 tag `pre-deadcode-cleanup-20261209` 已在 230 本地打（未 push）；每步单独 commit，可逐 step revert
- 风险 1：74 个"无守卫"是脚本按前 25 行判定的粗口径，实施时逐点复核
- 风险 2：MA 静音字段与 `hasVolumeControl` 尚无等价，需在 #1/#4 实测前补齐映射
- 风险 3：sendspin 配对态无 MA 等价，P3 需要产品决策（保留旧表 vs 废弃端点），不是纯技术迁移

## 6. 与旧任务文档的关系

`docs/MA-only-服务层原生栈死代码清理-执行计划-20261209.md` 的"4 步整块删"路线已被证伪（见其证伪章节），保留作历史。本文是其替代路线：**先逐 API 切数据源，再删空壳子树**。
