# MusicFlow 群组（Player Group）权威方案文档

> ⚠️ **native 已退役（2026-12-10 v5.1.0，v5.1.1 清尾）**：本文描述的 MusicFlow 侧 native 播放实现（`backend/src/services/{airplay,dlna,sendspin}` 三棵子树：RAOP 子进程 / Sendspin 组泵与 pacing / DLNA SOAP 传输 / AirPlay↔Sendspin 桥接环）已于 v5.1.0 整树删除，渲染与组同步现全部由 Music Assistant 承担。**本文仅保留协议语义与历史设计价值，不得据本文排查现行故障**；现行链路口径见 `docs/renderer-plugin-migration-plan.md`、`docs/native删除-阶段二A-引用边与替代方案-20261210.md` 与 `backend/src/services/ma/**`。

## 文档关系（先读这一块）

> **本文件的角色**：**历史协议参考（native 已退役，见顶部横幅）**。群组维度的**设计依据** —— 组成员与命名空间、生命周期状态机、选歌推进硬约束、出流双路（组泵 / AirPlay 桥）、延迟补偿、组验收判据与失败速查全在这里。

**5 份相关文档（都在 `docs/`，链接可直接点开）**

| 文档 | 角色 | 一句话用途 |
|---|---|---|
| [airplay-权威方案文档.md](./airplay-权威方案文档.md) | 历史参考 | AirPlay/RAOP 协议正确做法、airplay 子进程、桥接环（帧格式/锚点/stats）与 AirPlay 侧守卫 |
| [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) | 历史参考 | Sendspin 协议链路、FLAC 链路、ESPHome 设备端配置、多房间组与组泵 |
| [group-权威方案文档.md](./group-权威方案文档.md) | 历史参考 | 群组数据模型与生命周期、选歌硬约束、出流双路、组成员、延迟补偿 |
| [AirPlay1-2与Sendspin桥接-最终实施方案.md](./AirPlay1-2与Sendspin桥接-最终实施方案.md) | **历史方案（Phase 计划）** | 桥接的开发执行版：Phase 0~8 分阶段实施、接口、守卫矩阵、逐轮审计修正索引 |
| [AirPlay1-2与Sendspin桥接落地方案.md](./AirPlay1-2与Sendspin桥接落地方案.md) | **历史方案** | 桥接的调研与落地方案：MA 精要、MusicFlow 现状盘点、Phase 拆解、230 模拟验收 |

> **全链路总入口**：[播放链路与队列流转权威文档-20261114.md](./播放链路与队列流转权威文档-20261114.md) —— 三条时间轴、队列权威与数据模型、各链路起播/切歌/seek、流转矩阵、失败自愈、接口与观测、已知约束。本文的协议细节仍以本文件为准，统辖口径以该文为总索引。
> **MA 组长 / 换主**：[MA-组长断电与换主判定-2026-12-09.md](./MA-组长断电与换主判定-2026-12-09.md) —— MA `sync_group` 换主的两条路径（进程退出→1ms 无缝换主 / 起流失败→无入口死循环）、日志签名与 `[PROBE]` 探针用法。

**硬口径**：**历史方案文档不再作为事实来源；任何冲突以三份权威文档为准。** 历史方案文档只保留「为什么这样设计」与「当时踩了什么坑 / 推翻了什么」两类价值 —— 其中的 Phase 条目、行号、字段名一律可能过期。

**三份权威文档的分工边界（排障时先按这张表定位文档）**

| 问题域 | 归属文档 |
|---|---|
| 协议（RTSP / RAOP / AP2 报文、Sendspin 帧与握手配对）、airplay 子进程模型、桥接环（28B 帧 / 锚点公式 / `stats` 判据） | [airplay-权威方案文档.md](./airplay-权威方案文档.md) |
| 设备协议（Sendspin 连接 / 编码协商 / 预填充水位 / pacing / 音量）与组泵（`SendspinGroup.pushFrame`、`pcm:100` 编码组、晚加入回填） | [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) |
| 组成员与命名空间、生命周期状态机、选歌推进硬约束、出流双路（组泵 / AirPlay 桥）、延迟补偿、组验收判据与失败速查 | [group-权威方案文档.md](./group-权威方案文档.md) |

---

> **定位**：群组维度的唯一权威口径。凡涉及「组是什么、成员怎么解析、起播走哪条路、选歌能不能绕、音量/延迟谁说了算、成员掉线怎么办」的问题，以本文为准。
> **代码基线**：`/workspace/MusicFlow`（桥投递窗口化 `1258eb6`、旧语义测试迁移 `34f8074`、组音量扇出修复 `68eedd9` 之后）。行号取自该基线。
> **方法论**：**代码即事实**。每条结论后括注 `文件:行号`；凡设计文档/历史结论与代码冲突，一律以代码为准，并集中列在 **附录 B「文档推断被代码推翻的点」**。
> **写法约定**
> - 路径省略公共前缀 `backend/src/`；前端标 `frontend/src/`，测试标 `backend/tests/`。例：`services/group/index.ts:29`。
> - 只给签名与 ≤5 行关键片段，不整段复制源码。
> - 「组」= 用户组；sendspin 内部还有「组泵/设备组」，出现时写全名。
> **不覆盖**：桥的 RTP/NTP 数学推导与 28B 帧格式（见 [airplay-权威方案文档.md](./airplay-权威方案文档.md) 第十/十一部分）、Sendspin 协议细节与组泵编码分组（见 [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) 第二/五部分）、DLNA 单机播放链、ESPHome 固件侧。

---

## 0 一分钟总纲

### 0.1 群组是什么

**群组是服务端的永久配置，不是客户端的临时状态。** 组存在 `player_groups` 表里（`db/schema.ts:366-381`），进程重启后从库加载进内存 Map（`services/group/index.ts:106-123 loadFromDb`）。组没有自己的进程、没有自己的设备；它只是一个实现 `ProtocolPlayer` 接口的**门面对象**，`playerId = "group:<gid>"`（`services/group/protocolPlayer.ts:224`，`const playerId = \`group:${groupId}\``）。所有播放控制（play/pause/resume/stop/seek/setVolume/pollState）都通过这个门面转派给真正的成员设备或组泵。

### 0.2 有哪两类成员

| kind | id 形态 | 谁出流 | 证据 |
|---|---|---|---|
| airplay | `airplay:<deviceId>` | 两种：①**组泵旁路**（桥接会话吐 PCM）②自己 cast 拉流（legacy） | `services/group/protocolPlayer.ts:326-334`（组泵 job 带 `sockets` 透传）、`:337-343`（`apSolo` 逐设备 cast） |
| sendspin | `sendspin:<clientId>` | 共享组泵（一个 pump 一条时间线） | `protocolPlayer.ts:326-334`（同一个 sendspin 组泵 job） |

**DLNA 不能加入群组**（2026-10-24 起）：DLNA 设备自己拉流、组内没有共享时间线（`services/group/index.ts:24-26`、`:382-383`）。

### 0.3 谁出流

一句话：**有 sendspin 成员的组，声音由 sendspin 组泵出；AirPlay 成员要么被桥接成泵的旁路接收者，要么自己 cast。**

| 路由 | 触发条件 | 声音来源 | 证据 |
|---|---|---|---|
| `bridge` | 桥开关开 且 sendspin 在线成员 > 0 且 AirPlay 在线成员 > 0 且至少一台桥准备成功 | 组泵 PCM → unix socket → AirPlay 桥会话 | `protocolPlayer.ts:292`（开关/无 AP ⇒ null）、`:295-306`（逐台 prepare）、`:307-308`（全失败 null / 成功返回）、`:322-324`（路由快照） |
| `legacy-cast` | 无 sendspin 成员，或有 sendspin 但桥全失败 | 各成员各自 cast 拉流 | `protocolPlayer.ts:322-324`（`bridgeRoute` 为 null ⇒ 全组 legacy） |
| `solo fallback` | 桥路由部分失败 | 失败那台回落普通 cast，成功那台仍走桥 | `protocolPlayer.ts:302-304`（`soloFallback.push`）、`:339-341`（`apSolo` 过滤） |

### 0.4 延迟补偿是什么（v4.8.0 权威口径：按成员一格）

**组里每个播放器（成员）独立一格**：存储 `player_groups.member_delays_json`（命名空间成员 id → ms 的 JSON map，键与 `memberIds` 完全同源：`airplay:<deviceId>` / `sendspin:<clientId>`）。**正数 = 该设备更晚出声**。范围 ±30000ms、步进 10ms（`services/group/delayCalib.ts`，现 178 行）。不再按协议（AP1/AP2/Sendspin）一刀切：同组两台同协议音箱的抵达延迟也可以不同——协议不决定抵达延迟，设备的链路才决定。旧三格列（`airplay_delay_ms` / `airplay2_delay_ms` / `sendspin_delay_ms`）已在 v4.8.0 幂等迁移中**删除，旧值不迁移**（升级后归零重调）；AP1 内置 300ms 播种（createGroup 播种 + 一次性迁移 + settings 键 `group.airplayAlignSeeded`）同批删除，新组/新成员默认 0（用户裁定 2026-10-27）。

**生效机制（按成员协议自然分流）**：
- **AirPlay 成员（桥侧）**：补偿的唯一落点 = **投递窗口/时戳位移**（`sendspin/server.ts:818-820` 与 `:885-887` 窗口 `lo/hi − shift`、`:908` 投递时戳同加 `shift`；`shift = bridgeAnchorShiftUs(deviceId)` **动态读**成员格，PUT 写缓存 ⇒ 下一补投 tick 生效）。桥内锚点 `anchorShiftUs` **恒 0**（守卫 G13-b 钉死）—— 锚点也平移则双加，对齐器把多出的那份判「内容超前」整段裁掉（v4.7.1 前真机实锤：切歌吞 2 秒、净补偿归零）。AirPlay 的可听落点随**桥会话建立**锚定：保存后该成员值变化触发重建/自愈（§6.5）。
- **Sendspin 成员**：帧级下发戳偏移（`c.sendAudio(ts + sendspinDelayUsOfClient(groupName, clientId), data)`，`server.ts:1522`；迟到回填逐客户端 `:1658`），真·实时，约 0.5~1s 内听到（取决于设备 `send_ahead`）。
- **重建触发**：仅 `airplay:` 成员值真的变化时（§6.5）；Sendspin 成员与 `mixedAnchorLeadMs` 无重建。


---

## 1 数据模型与命名空间

### 1.1 `player_groups`

| 列 | 类型/默认 | 语义 | 证据 |
|---|---|---|---|
| `id` | text PK | 组 id（也是队列宿主 `group:<id>` 的后半段） | `db/schema.ts:367` |
| `ownerUserId` | text | 归属用户 | `db/schema.ts:368` |
| `name` | text | 组名，`trim` 后非空、≤50 字符 | `db/schema.ts:369`、`services/group/index.ts:93`（`GROUP_NAME_MAX = 50`）、`:354-359`（`normalizeName`） |
| `memberIds` | text（JSON 数组） | **存带命名空间的整条成员字符串** | `db/schema.ts:370` |
| `volume` | integer default 20 | 组音量，缺省 `DEFAULT_GROUP_VOLUME = 20`（schema 注释：独立于成员设备音量，空组/全离线也持久） | `db/schema.ts:371-372`、`index.ts:55`（`DEFAULT_GROUP_VOLUME`） |
| `memberDelaysJson` | text notNull default "{}" | **v4.8.0 起（按成员一格）**：命名空间成员 id → ms 的 JSON map（§6.1）。取代旧三格列 `airplay_delay_ms`/`airplay2_delay_ms`/`sendspin_delay_ms`（v4.6.77~v4.7.2，已在幂等迁移中 DROP，**旧值不迁移**） | `db/schema.ts`（`memberDelaysJson`）、`db/index.ts`（CREATE TABLE 直含该列；v4.9.2 起无迁移代码，既有库手工补列） |
| `mixedAnchorLeadMs` | integer（**可空**） | **v4.9.0 起**：混合组切歌等待的组级覆盖 ms。NULL/0 = 自动（全局默认 `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_MS` = 5000ms），>0 = 用户值（0~30000，步进 100）。只被 `streamEngine` 混合组锚点分支消费；子进程读它**绕过 delayCalib cache 直查**（§6.7） | `db/schema.ts`（`mixedAnchorLeadMs`）、`db/index.ts`（CREATE TABLE 直含该列；v4.9.2 起无迁移代码，既有库手工补列） |
| `createdAt`/`updatedAt` | text（ISO） | 审计 | `db/schema.ts:379-380` |

> 迁移是**幂等**的（try/catch 逐列，重跑安全）：`member_delays_json` 不存在才 ADD；三旧列存在才 DROP（v4.8.0），**旧值不迁移**。v4.6.77 时代的「一次性继承 `bridge.avShiftMs`」与 v4.7.2 的「300ms 播种」均已随 v4.8.0 删除。

内存侧对外结构 `PlayerGroupWithMembers` 额外带 `members: GroupMemberInfo[]` 与 `delayView`（`services/group/index.ts:79-85`）。

### 1.2 关联表

**`group_queues`**：队列宿主就是组门面的 playerId `group:<gid>`（`protocolPlayer.ts:224`）。注意**列名是 `group_id`，不是 `deviceId`**（`db/schema.ts:384-386`）—— `deviceId` 只是 `QueueController` 侧的参数名，两者是概念映射，不是同名同列。字段：`itemsJson`（`db/schema.ts:386`）、`currentIndex`（`:387`，-1 = 空）、`playMode`（`:388`）、`isActive`（`:389`）、`updatedAt`（`:390`）。

> 推论：组队列与单机队列是**同一张表**、同一套 `QueueController` 代码，只是 `deviceId` 前缀不同。看门狗直接对组用 `qc.resumeActive` / `qc.resetGroupTracker`（`services/group/watchdog.ts:77`（`qc.resetGroupTracker`）、`:94`（`qc.resumeActive`）），不需要第二套实现。

**`sendspin_device_state`**：sendspin 成员的设备档案（`clientId`/`volume`/`muted`/`disabled`/`lastHost`…，`db/schema.ts:518-530`）。组成员离线时，名称/音量/静音回落到这里（取值函数 `getSendspinDeviceVolume`：import 在 `services/group/index.ts:20`，消费点在 `:322-337 resolveSendspinMember`）。

### 1.3 成员命名空间：必须原样透传整条字符串

| 输入 | 解析结果 | 组内合法性 | 证据 |
|---|---|---|---|
| `airplay:<deviceId>` | `{kind:"airplay", id}` | 合法 | `index.ts:38-41` |
| `sendspin:<clientId>` | `{kind:"sendspin", id}` | 合法 | `index.ts:34-37` |
| `dlna:<deviceId>` | `{kind:"dlna", id}` | 仅历史数据可解析，**新提交拒收** | `index.ts:42-45`、`:382-383` |
| 裸 id | `{kind:"dlna", id}` | 同上（历史写法） | `index.ts:49` |
| `group:*` / `local:*` | `null` | 组不能套组、不能含本机 | `index.ts:33` |
| 空/非字符串 | `null` | 拒 | `index.ts:32` |
| 前缀后为空（`sendspin:`/`airplay:`/`dlna:` 后面没内容） | `null` | 拒 | `index.ts:36`、`:40`、`:44` |
| 含冒号但未知命名空间（如 `foo:bar`） | `null` | 拒（**不得**落进裸 id 兜底，否则错报成 DLNA） | `index.ts:46-48` |

**历史 bug（必须写进契约）：客户端提交成员字符串时不允许再剥前缀。** 现状代码的成员比对是**整串精确匹配**：

- 增量删除：`const removeSet = new Set(remove); const kept = g.memberIds.filter(m => !removeSet.has(m));`（`index.ts:247-249`）
- 增量新增：`if (typeof m !== "string" || keptSet.has(m)) continue;`（`index.ts:253`）
- 全量替换直接覆写数组（`index.ts:216-234`，见 §1.4 差集说明）

也就是说，库里存的是 `airplay:AA:BB:CC`，客户端若提交 `AA:BB:CC`（剥了前缀），`applyMemberDelta` 会把它当作「不在组内」⇒ **移除变 no-op、静默成功返回 200**，症状就是「成员删不掉」。前端已按整串提交：候选 id 直接构造为 `airplay:${d.id}` / `sendspin:${c.clientId}`（`frontend/src/views/Groups/index.vue:952-969`），`formMembers` 里存的就是这些整串（`index.vue:817`、`:1817`）。

> **残留风险（附录 C-2）**：`applyMemberDelta` 对「remove 一个不存在的 id」是静默 no-op，没有回执提示。客户端一旦回归剥前缀的旧写法，问题会再次隐身。接口契约上应把「成员串必须带命名空间」写进 API 文档，或让 remove 未命中时返回 warning 字段。

### 1.4 DLNA 不能加入群组：三处过滤

| 层 | 位置 | 行为 | 证据 |
|---|---|---|---|
| 解析层 | `splitMemberId` | 裸 id 视为 DLNA（历史兼容），不做拒绝 | `index.ts:49`（`splitMemberId` 定义 `:31`） |
| 服务端校验层 | `assertMembersAvailable` | 命中 `dlna` 分支**直接抛错**：`DLNA 设备不支持加入群组(请先从成员中移除 ...)` | `index.ts:382-383`（`assertMembersAvailable` 定义 `:361-385`） |
| 前端候选层 | `selectableDevices` | 候选只由 `airplayDevices` + `sendspinClients` 拼出，DLNA 列表不参与 | `frontend/src/views/Groups/index.vue:951-975`（注释：「成员只有两种 kind:airplay / sendspin;DLNA 已禁止入组」） |

DLNA 设备区块仍然渲染在群组页左侧（`index.vue:51-123`，`data-lazy-section="dlna"` 区块），但那只是**单机设备控制**，不是组成员候选。

另外 `assertMembersAvailable` 对 airplay 与 sendspin 的强度不同，这决定了「能否离线建组」：

| kind | 校验 | 是否允许离线成员 | 证据 |
|---|---|---|---|
| sendspin | **仅格式**（前缀 + 非空） | 允许（组可持久化，在线态动态解析） | `index.ts:372-375` |
| airplay | 设备档案存在 + 未被禁用 | 允许（可用性动态解析） | `index.ts:376-381` |
| dlna | — | 不允许 | `index.ts:382-383` |

**准入的作用域：只校验「相对现有成员新出现的那部分」（2026-10-26 修正，洞 O1）。**

| 入口 | 校验对象 | 证据 |
|---|---|---|
| `createGroup` | **全量**成员列表 | `index.ts:167`（`:165` 定义） |
| `setMembers` | 差集 `newOnes = memberIds ∖ g.memberIds` | `:227` 计算 → `:228` 校验（`:216` 定义） |
| `applyMemberDelta` | 差集 `added`（已排除非法入参与重复项） | `:251-257` 构造 → `:260` 校验（`:239` 定义） |

为什么必须改成差集：组里只要还剩 **≥1 个历史 DLNA 成员**（旧版本留下的裸 id / `dlna:` 成员），全量校验就会让「**加减任何成员**都 400」；有 **≥2 个**时，逐个删也清不干净（删第一个就提交剩余列表 ⇒ 又撞上剩下的 DLNA 成员）⇒ **组被永久锁死、用户无法自救**。历史成员是既有事实，不该拖累本次提交。

代价：`assertMembersAvailable` 原本「顺带」做的**提交列表结构/重复校验**会漏（尤其是「已在组内的成员被重复提交」），因此这两条改为入口**显式**做 —— `setMembers` 在提交列表上先扫一遍（非字符串 `:223`、重复 `:224`），`applyMemberDelta` 靠 `keptSet` 天然去重（`:250-257`）。`assertMembersAvailable` 内部对**传入差集**仍保留 `:365-366` 的两条断言，属于「防御性冗余」，不是主检查点。

### 1.5 owner 语义：管理员 `isOwnedBy` 恒真 ⇒ 每个按 id 的路由都要额外判存在

`isOwnedBy(id, userId, isAdmin)` 对管理员**一律返回 true**（`services/group/index.ts:140-145`）。后果：只做权限判断的 id 路由，对「不存在的 id」也会放行，返回 200 + 空数据。

现行做法是**权限判断之后必须再确认组真的存在**：

| 路由 | 存在性检查 | 证据 |
|---|---|---|
| `GET /v1/groups/:id/delays` | `if (!gm.get(id) \|\| !gm.isOwnedBy(...)) → 404`，注释直接写明「管理员 isOwnedBy 恒真 ⇒ 必须先确认组真的存在，否则不存在的 id 会拿到 200/0」 | `routes/api/groups.ts:110-113` |
| `PUT /v1/groups/:id/delays` | `isOwnedBy` 之后 `if (!gm.get(id)) → 404` | `routes/api/groups.ts:127-134` |
| `PUT /v1/groups/:id` | 依赖 `renameGroup`/`setMembers` 返回 `undefined` 才 404；若 body 里既无 name 也无 memberIds，末段 `gm.getWithMembers(id)` 返回 `undefined` ⇒ 404 | `routes/api/groups.ts:55-73` |
| `POST /v1/groups/:id/members` | 依赖 `applyMemberDelta` 返回 `undefined` ⇒ 404 | `routes/api/groups.ts:92-93`、`index.ts:244` |

> 结论（写进 review checklist）：**新增任何 `/v1/groups/:id/*` 路由，必须显式 `gm.get(id)`**，不能只靠 `isOwnedBy`。

---

## 2 生命周期状态机

### 2.1 转换总表

| 转换 | 触发点 | 关键副作用 | 证据 |
|---|---|---|---|
| 建组 | `POST /v1/groups` → `GroupManager.createGroup` | 内存 Map + 落库 + `emit("group_updated")`；**不动设备** | `routes/api/groups.ts:32-46`、`index.ts:165-179` |
| 改名 | `PUT /v1/groups/:id`（body.name）→ `renameGroup` | 落库 + 广播 | `groups.ts:55-58`、`index.ts:199-207` |
| 全量改成员 | `PUT /v1/groups/:id`（body.memberIds）→ `setMembers` + `alignGroupMembers` | 落库 + 设备侧加入/摘除（DLNA rejoin / AirPlay bridgeJoin / sendspin join） | `groups.ts:59-70`、`shared.ts:670` |
| 增量改成员 | `POST /v1/groups/:id/members` → `applyMemberDelta` + `alignGroupMembers` | 同上，语义单源 | `groups.ts:84-101`、`index.ts:239-266` |
| 起播 | `playMedia` | 先拆旧桥路由 → 准备新桥 → 并行起 cast/组泵 | `protocolPlayer.ts:313-368` |
| 暂停 | `pause()` | `fanOut("pause")` + `spinOp(pause)` | `protocolPlayer.ts:376` |
| 恢复 | `resume()` | `fanOut("resume")` + `spinOp(resume)` | `protocolPlayer.ts:377` |
| seek | `seek(seconds)` | DLNA 扇出 + sendspin 组单发（两条独立路径） | `protocolPlayer.ts:378-390` |
| 切歌 | `QueueController` advance → `playCurrent` | 重置 tracker → 重新 `playMedia` | `QueueController.ts:103`、`:535` |
| 摘组（成员级） | `bridgeLeaveMember` / `alignGroupMembers` removed | 桥路由拆该成员；未确认同步时延后 `bridgeStop` | `protocolPlayer.ts:74-94` |
| 删组 | `DELETE /v1/groups/:id` | 删内存 + 删库 + 清延迟缓存 | `groups.ts:158-168`、`index.ts:268-275` |
| 悬挂 | watchdog 全员离线 | 记最后位置、清 tracker、**队列保留 isActive 不变** | `watchdog.ts:71-81` |
| 恢复 | watchdog 成员回归 | `qc.resumeActive(group)` → 位置校准 → sendspin 重入组 | `watchdog.ts:82-112` |

### 2.2 起播：三条路由怎么选

`playMedia(item, baseUrl)` 的执行顺序是硬编码的，不能调换（`protocolPlayer.ts:313-368`）：

1. 取三个在线集合：`getOnlineMemberIds`（DLNA）、`getOnlineAirplayIds`、`getOnlineSendspinIds`；三者皆空 → 抛「组 X 无在线成员,无法播放」（`:314-319`）。
2. **先拆上一条桥路由** `teardownBridgeRoute()`（`:321`），旧 socket 会话随之回收。
3. 有 sendspin 在线成员才尝试建桥 `prepareBridgeRoute(apOnline)`（`:322-324`）。
4. 并行发 job：sendspin 组泵一路（带 `sockets` 透传）、DLNA 逐台、AirPlay **只对桥失败的**设备做 solo cast（`:325-344`）。
5. 桥成功时登记 `activeBridgeRoutes.set(groupId, sockets)`（`:342`）——这是对账器的事实源。
6. 任一 job fulfilled 即算成功；全失败抛「全部成员 cast 失败」（`:344-361`，D1 兜底在 `:346-361`）。

`prepareBridgeRoute` 的降级矩阵（`:289-309`）：

| 情况 | 结果 | 证据 |
|---|---|---|
| 桥开关关 或 无 AirPlay 在线成员 | 返回 `null` ⇒ 全组走 legacy | `:292` |
| 单台 `bridgePrepareDevice` 抛错 | 记入 `soloFallback`，该台本流回落 solo cast | `:302-304` |
| 全部失败（`sockets` 空） | 返回 `null` ⇒ 整组退回 legacy | `:307` |
| 至少一台成功 | 返回 `{sockets, soloFallback}` | `:308` |

> **MAJ-07 不变量**：绝不允许出现「在组里、状态正常、但没有声音」的成员 —— 桥失败必须显式回落 solo cast（`:337-341` 注释）。

### 2.3 「起播即落位」（AirPlay 侧硬约束）

**起点必须编进这一次 cast 的会话建立流程，绝不能「先起播、再 seek」。** AirPlay 的 seek 是**完整重建会话**，连续两次建会话会让 HiVi 这类单会话设备在第二次 RECORD 上永久等待（真机 2026-10-21：流转时第 3 次握手 RECORD 挂死 12s → 流转失败/无声）（`services/airplay/protocolPlayer.ts:33-37`）。

现行实现链路：

| 环节 | 实现 | 证据 |
|---|---|---|
| 起点折算 | `const seekSec = startMs > 0 ? startMs / 1000 : undefined;` 作为 `AirPlayCastOptions.seekSec` 传下去 | `airplay/protocolPlayer.ts:37`、`:48`、`airplay/control.ts:51` |
| 会话建立 | `castToAirPlayDevice(opts)` → `withDeviceGate` → `castUnlocked` → `startSession(opts, opts.seekSec)` | `control.ts:826-845` |
| 源侧起点 | `withPlaybackOffset(streamUrl, seekSec)` 往流 URL 注入 `timeOffset=<秒>`，让**喂给解码器的源**从中途开始 | `control.ts:173-179`、`:515` |
| 时间线起点 | `player.setStartPosition(seekSec)` —— 新会话的 RTP 时间线按目标秒重锚，否则上报位置从 0 起算 | `control.ts:552-556` |
| seek 的两条分支 | **默认走完整重建**（`AIRPLAY_SEEK_INPLACE != 1` ⇒ 带 `seekSec` 重投 `castUnlocked`/`startSession`，代价 ~1.5s 静音；2026-10-21 HiVi 真机原地 FLUSH 会彻底无声）；**原地 FLUSH 换 decoder 只在 `AIRPLAY_SEEK_INPLACE=1` 时启用**（实验开关） | `control.ts:1078 seekUnlocked`（重建分支 `:1084-1094`、原地分支 `:1095+`；`seekAirPlay` 门面 `:1072`） |

### 2.4 暂停 / 恢复 / seek / 切歌

- **暂停/恢复**：`fanOut` 扇给 DLNA + 非桥占用 AirPlay，`spinOp` 单发组泵（`protocolPlayer.ts:376-377`）。桥占用成员被 filter 掉（`:234` `isBridgeOwned` 过滤；`setVolume` 例外 `:239-243`），因为组泵才是它们的时间线主人。
- **seek**：两条独立路径同时下发 —— DLNA 逐台 `fanOut`，sendspin 组泵 `spinOp`。代码里专门打日志「一条成功一条失败时组内成员会停在两个不同时间轴」（`protocolPlayer.ts:378-390`）。
- **切歌**：`QueueController` 收到 advance/track_changed/idle_early 决策后调 `playCurrent`，**切歌后必须重置 tracker**，否则上一首的 PLAYING→IDLE 迁移会再次触发 advance（`QueueController.ts:103`、`:535`、`:1099`、`:1510-1515`）。

- **MA 后端的暂停/恢复（2026-12-10，240 真机）**：MA 只有「停传输、保留队列」一种暂停语义
  （ma-ref `player_queues/controller.py:1119` → `queue.resume_pos = corrected_elapsed_time`），
  暂停后 `pollState` 读回 `IDLE`（player idle / queue idle，进度仍留在 `queue.elapsed_time`）⇒
  `idle_early` 复查判「设备确实停了」、15s 后 `stalled` 再判一次，两条通道都会放行切歌/重投
  （用户观感「一按暂停就从头重播」）。修法两件套，都在 `QueueController.transport`：
  ① `pause` 成功后 `markPauseStopIssued`（`pauseStopSettle.ts`）—— `idle_early` / `frozen` /
  `stalled` 三条通道的 `withinPauseStopSettle` 守卫直接生效，暂停期不切歌、不重投；
  ② 记暂停位置（实时 `pollState` 优先，退 5s 轮询末次读数），`play` 用
  `playCurrent(startMs = 暂停位置, source="resume-pause")` 重投 —— MA 是拉流端，流的起点只能由
  推流侧（MF）决定，只发 `players/cmd/play` 会从 0s 重放。`stop` 与任意 `playCurrent` 入口作废快照。

### 2.5 摘组与删组

- **摘成员**：`bridgeLeaveMember(groupId, deviceId)` —— 若同步未确认，**延后** `bridgeStop`，避免在时间线未收敛时拆会话（`protocolPlayer.ts:74-94`）。
- **删组**：`deleteGroup` 删内存 + 删库（`index.ts:268-275`），路由层额外 `invalidateGroupDelays(id)` 清延迟缓存，避免 id 复用读到陈旧值（`groups.ts:193`、`delayCalib.ts` 的 `invalidateGroupDelays`）。
- **删设备**：`removeDeviceFromAllGroups(deviceId)` 只清组成员名单（按裸 id 比对，`dlna:X` 与 `X` 都清），不负责拆桥（`index.ts:341-352`）。

### 2.6 watchdog 悬挂 → 恢复（10s 心跳）

`TICK_MS = 10_000`（`watchdog.ts:17`），`runGroupWatchdogTick` 的逻辑（`:44-119`）：

| 阶段 | 行为 | 证据 |
|---|---|---|
| 清理僵尸状态 | 组已删除 → 清 `lastPosition` / `suspended` | `:49-50` |
| 跳过未激活队列 | `!q.isActive \|\| q.currentIndex < 0` → 清悬挂、`continue` | `:53-59` |
| 成员探活 | 只对 **DLNA** 成员逐台 `getDeviceStatus`（刷新 runtime available）；sendspin 不探（SOAP 不适用） | `:60-68` |
| 全员离线 | 进 `suspended`、`qc.resetGroupTracker`（清 lastPlaying，避免回归时被误判 ended）、**队列保留** | `:71-81` |
| 成员回归且已在播 | 读 `getGroupStatus().state`，若 PLAYING / PAUSED_PLAYBACK → **跳过自动恢复** | `:87-92` |
| 成员回归需恢复 | `qc.resumeActive(groupId, baseUrl)`；若 `resumePos > 0` 再逐台 DLNA `alignDeviceToPosition` | `:93-100` |
| sendspin 重入组 | 先灌持久组音量再 `sendspinGroupJoin`（ug 组懒创建缺省 100，不灌会跳档） | `:101-110` |
| 正常播放 | 记录 leader 进度到 `lastPosition`（供「最后成员离线瞬间」用） | `:113-117` |

> 悬挂期间组的 `pollState` 报 **BUFFERING 而不是 IDLE**（`protocolPlayer.ts:397 pollState`；悬挂分支 `:402-404` 直接返回 BUFFERING），注释写明原因：IDLE 会被 PlaybackTracker 当作「曲目自然结束」进而 deactivate 队列，看门狗就无从恢复了。
---

## 3 选歌与推进（硬约束，用户已锁定不可协商）

### 3.1 组与单机走同一条链

组的 `playMedia` 只是把「起播」这件事分派给成员/组泵（`services/group/protocolPlayer.ts:313-368`），**「放哪首、能不能放」完全由 `QueueController` 决定**，与单机播放无任何分叉。组队列的宿主 id 就是 `group:<gid>`（`db/schema.ts:384-386`）。

因此下面这套语义对组 100% 适用，且**不允许**为桥接另开捷径：

> 除第一首直接起播外，**第二首起每首必须预下载进内存并经 `judgePrefetchedBuffer` 完整性判定**；不完整 ⇒ `markUnplayable`（TTL 读 `negativeTtlSeconds` 配置，默认 2 小时）⇒ 跳过 / 组内换源（上限 3）。

### 3.2 预取五道闸门

进预取前逐条查（`services/source/prefetchCache.ts:44-49` 文件头 + 实现）：

| # | 闸门 | 参数 | 证据 |
|---|---|---|---|
| 1 | 同曲去重（已缓存 / 在途） | — | `prefetchCache.ts:45` |
| 2 | 全局并发 1（串行排队） | — | `prefetchCache.ts:46` |
| 3 | 预算：在途 + 预估 > 全局预算 × 0.5 → 放弃 | `prefetch.settings.budgetRatio`（默认 0.5） | `prefetchConfig.ts` |
| 4 | 单曲 > `STREAM_BUFFER_MAX_FILE_MB`(100MB) → 跳过 | `prefetchMaxFileBytes()` | `prefetchCache.ts:48`、`:478-480` |
| 5 | 只预取网络源（`w:` 行）；本地磁盘 `l:` 行不走 membuf | — | `prefetchCache.ts:49` |

预估用 `PREFETCH_ASSUMED_BYTES = 30MB`（无 size 信息时的兜底，取自 240 曲库 `w:` 行实测均值，`prefetchCache.ts:90-91`）。索引条目 TTL（`prefetch.settings.entryTtlSec`，默认 600s），与 membuf 未消费条目对齐。

### 3.3 完整性判官：四条判死线

`judgePrefetchedBuffer(buf, expectedSec)`（`services/source/prefetchCache.ts:169`）按四档判定（**判据顺序锁**见 `tests/source/integrityOrder.test.ts`；文件头 `:24-33`）：

| 档 | 判据 | 阈值 | 证据 |
|---|---|---|---|
| 1 非音频 | magic/sniff 不认（`sniffMagic`）——**必须先于体积判**（2026-10-27：几 KB 的 JSON/HTML 错误页是硬结论，不能落进 too-small 弱信号被放行） | — | `prefetchCache.ts:191` |
| 2 太小 | 整首字节数 < `prefetchMinAudioBytes()`（= **`prefetch.settings.minAudioKB` × 1024**，可调项，默认 64KB）；分支内**按序**再判两刀：①硬算术下界 `buf < expectedSec × PREFETCH_HARD_MIN_BYTES_PER_SEC(=4000，32kbps 地板)` ⇒ `too-small-hard` 判死；②**中段缓冲兜底** ≥64KB 时解析真实时长 `expectedSec - d > icfg.deltaSec` ⇒ `preview/via=metadata` 判死；两刀都不命中 ⇒ `too-small` 弱信号 | `prefetchCache.ts:111`、`:115-121` | `prefetchCache.ts:207-234` |
| 3 时长差（metadata 线） | 实际比曲库基准**短超过 15s** | `PREFETCH_INTEGRITY_DELTA_SEC = 15` | `prefetchCache.ts:104-109` |
| 4 时长差（码率推算线） | `duration` 缺失（ogg 等容器）时用 `bytes*8/bitrate` 推算，判死线放宽到 **80s** | `PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = 80` | `prefetchCache.ts:112-119` |

> 抓取层还有一道**上游截断对账**（v4.8.3，《纵身一跃》事故）：`bufferedFetch.ts` 的 `attemptOnce` 收尾拿响应头 `content-length` 与实收字节对账，实收 < 90% ⇒ 判 `stalled`（上游提前 EOF），残缺字节不再以 `ok:true` 交回判官。chunked（无 content-length）对不了账，由档 2 的硬算术下界兜底。
>
> **（v4.8.4 补刀：只按体积判是不够的）** `minAudioKB` 是**可调项**（240 实例 = 2048）——跟着它调，绝大多数 mp3 都会落进 too-small 分支；而《纵身一跃》972KB（129kbps 的 60s 试听）在 32kbps 地板（217s×4KB=868KB）下**装得下**，硬下界不命中 ⇒ 弱信号放行。故 too-small 分支内必须再按真实时长判一次死（**与主路径同一把尺子**，不另立阈值），解析不出时长才保守放过。顺序「硬下界 → 中段兜底 → 弱信号」由守卫 G17 钉死，颠倒则兜底永不执行。

**保守原则（写在代码注释里的红线）**：

- 无基准（曲库 `duration = 0`）**不杀**；magic 认是音频但 metadata 解析失败**不杀**（防冷门容器误杀）（`:32`）。
- `ffmpeg` 全解码档（decodable）**故意不做**：抓不到完整短文件，还每首几秒 CPU（`:33`）。
- `too-small` 是**弱信号**：主链先试完其他源，最后才回来重试一次；重试仍 too-small **也不写负缓存**，交给播放侧 probe 用 404/403 硬判（`:465-474`、`:510-516`）。**适用面（2026-10-27 收窄）**：只有「装得下期望时长（≥ expectedSec×4000）」「且解析出的真实时长不短于基准」的过小文件才配得上这份宽待；其余直接判死记负缓存——1KB 装不下 200s 是硬结论，不是「这次拿少了」。
- **（v4.8.4 闸 5）负缓存活得下来，判跳才看得见**（真凶是**并发竞态**）：VIP 试听源的直链**能 200/206 正常解析**，错的只是内容 60s ⇒ 队列预解析在 `await probe()`（≤12s）飞行期间判官落下 `markUnplayable(songId)`，probe 回来后 `addPlayable` 又把 1h 正缓存写回去，负缓存当场被盖，而 `getCachedPlayability` 读正缓存优先 ⇒ 判跳失效。修复两处：`markUnplayable` 立即 `playableCache.delete(songId)`（判死与可播不得并存）；`addPlayable` 写前 `if (isNegativeFresh(songId)) return;`（负缓存未过期一律拒绝写正缓存）。负缓存过期后自动解禁，源恢复即复活，不永久拉黑。竞态用例用「可控 gate 的 fetch 把 probe 悬停」复现，见 `tests/source/online/streamFallbackNegativeShadow.test.ts`。
- **（v4.8.5 闸 6）判死结论必须跨进程可见，起播决策必须先判内容**（《等你飞奔而来》事故）：v4.8.4 的五闸全部落在**主进程**，而 Sendspin 流泵跑在 fork 子进程里——`streamEngine` 的 `stream-truncated` 判死只写子进程那份 `streamFallback` Map，主进程判跳读的是自己那份 ⇒ 「已判死却还能重播」。且 `judgePlayable` 在可播性 unknown 时只找「URL 探测能过」的行就 play，而预取 `lookahead=1` 覆盖不到「跨过两首死歌后的落点」⇒ **首次必播出**。两道修复：① **跨进程回传**——IPC 事件 `songUnplayable` + `GroupPump.onUnplayable`（`pumpFor` 装填，不传 = 沿用已有，seek/泵复用/rehost 都不丢），判死拍回传 `markSongUnplayableInMain` ⇒ 主进程 `markUnplayable`；**回传口未装填不得静默**（判死时打告警，每首歌最多一条）。② **起播前第六闸** `precheckIntegrity`——`judgePlayable` 在 `resolvePlayableRow` **之前**，对「unknown/transient + 网络源 + duration>0 + 判官开」触发一次预取并**有界等待** `precheckWaitMs`（默认 3000ms、0=关闸、钳 ≤9000 < 10s 外层），判死 ⇒ skip；超时/抛错/仍 unknown ⇒ **一律 play**。③ **预取闸门 0**——`prefetchSong` 已判死 ⇒ 一个字节都不下。

### 3.4 判死之后：先换源，全死才跳下一首

用户 2026-10-12 拍板（`prefetchCache.ts:35-42`、`:93-96`）：

| 步骤 | 行为 | 证据 |
|---|---|---|
| ① 候选链 | 解析后首选行 + 同组其他网络源行（**WebDAV 行优先**于平台 web 行：自有曲库没有试听片段问题） | `prefetchCache.ts:36-37`、`:429-448` |
| ② 上限 | `PREFETCH_MAX_ALT_SOURCES = 3`（0 = 关闭换源回到旧行为） | `prefetchCache.ts:92-96` |
| ③ 逐个抓 + 判 | `attempt(cand)` 返回 `ok / dead / toosmall / skip` | `prefetchCache.ts:476-523` |
| ④ 通过即登记 | `registerMemStream(buf, ..., { songId: resolvedId, prefetched: true })` | `prefetchCache.ts:527` |
| ⑤ **双写索引** | membuf 存的是**内容**，ffmpeg 不关心字节来自组内哪一行 ⇒ 候选 id 与解析后 id 都要能命中 | `prefetchCache.ts:37-39` |
| ⑥ 逐个记负缓存 | 每个判死候选各自 `sf.markUnplayable(cand.id)` | `prefetchCache.ts:517-523` |
| ⑦ 全死才标队列行 | **所有**候选都判死时才把「队列行 id」也标上，否则会变成播 30s 试听片段 | `prefetchCache.ts:40-41` |
| ⑧ 知识不完整不标 | 有候选没被评估（取流失败 / 闸门拦下）时**不**标队列行：「不知道」不等于「死」 | `prefetchCache.ts:42` |

### 3.5 桥接绝不允许存在第二条选歌路径

**AirPlay 桥只是组泵 PCM 的旁路接收者。** 它拿到的是 `pushAudio(data, ts')` 的字节（`services/sendspin/server.ts:808`、`:888`），既不知道歌名、也不参与选源、更没有自己的 `ffmpeg` 取流。任何「桥自己拉流」的实现都属于违反本约束。

反向证据（代码事实）：桥的输入源唯一 —— 组 PCM ring `recentByGroup.get(encoderKey("pcm", 100))`（`server.ts:787`）；桥侧不存在歌曲侧输入。

### 3.6 出流侧的行 id = `resolvePreferredSong()` 换源后的 id

`resolvePreferredSong(song)`（`services/source/preferredSource.ts:34`）决定「这一行最终用哪个源」，**且切换前必须先验活**：本地文件不存在 / WebDAV 不可达就继续试下一个（`preferredSource.ts:8`、`:52-56`）。

出流链用的 id 必须是**换源后的那个 id**，不是队列行 id：

- 预取登记的 membuf 索引以 `resolvedId` 为 key（`prefetchCache.ts:527`）；
- 候选链的 `resolvedId` 与「解析后首选行」绑定（`prefetchCache.ts:434`、`:448`）；
- 双写索引的另一半就是候选 id（`prefetchCache.ts:37-39`）。

> 排障含义：日志里出现「解析到 A 行、实际出流是 B 行」是**正常**的换源行为，不是 bug；反之，若出流用的仍是队列行 id 而未过 `resolvePreferredSong`，就是错的。

### 3.7 跳过的边界

`playCurrent` 的跳过循环有**绕过圈上限 = 队列长度**（`skipLimit = Math.max(1, q.items.length)`，`services/player/QueueController.ts:1004-1008`），触顶则 `reportAllUnplayable` 并停止推进（`:1023-1027`）。为什么必须有这个上限：2026-09-11 改成「留队列不摘除」后，旧实现的隐式终止条件（队列越绕越短）消失，整队死源 + all/shuffle 会无限循环（`:1004-1007`）。

单首判定的超时是 10s，超时按「未知」处理 = 照常试播（`QueueController.ts:1012-1020`）；cast 超时 30s（见 §7）。

---

## 4 出流双路

### 4.1 数据流图（同源同拍）

```
                    ┌──────────────────── 同一份 PCM、同一个 tsUs 时间轴 ────────────────────┐
                    │                                                                        │
 [曲库/网络源] → resolvePreferredSong → membuf(预取) / ffmpeg → 解码 → PCM 48k s16le 2ch
                    │
                    ▼
        ┌───────────────────────┐
        │ sendspin 组泵 pushFrame│  ring: recentByGroup["pcm:100"]   ← 唯一内容源
        └───────────┬───────────┘   entries: {tsUs, data, durUs, ep}
                    │
        ┌───────────┴────────────────────────────┐
        │ 路 A: sendspin 直连成员                 │ 路 B: AirPlay 桥（旁路）
        ▼                                        ▼
 c.sendAudio(ts + dspDelayUs, data)     250ms bridgePushTick
 （逐拍、逐成员，server.ts:1479）         → deliverBridgeWindow: ts' = ts − commonSendAheadUs
        │                                   → b.pushAudio(data, ts')
        ▼                                        │
 ESP32/sendspin 客户端                            ▼
 （按自己的 send_ahead 缓冲排程）          MFAB 28B 帧 → unix socket
                                          <tmpdir>/mfab/<hash>.sock
                                                 │
                                                 ▼
                                        airplay 子进程 BridgeSession
                                        （planBridgeAnchor → startNtp 一次性算死）
                                                 │
                                                 ▼
                                        RAOP SETUP/RECORD → 按墙钟 pullChunk → RTP
                                                 │
                                                 ▼
                                        AirPlay 接收端（HiVi 等）
```

### 4.2 路 A：sendspin 组泵

| 环节 | 实现 | 证据 |
|---|---|---|
| 主循环 | `pushLoop`：按真实墙钟节奏取 PCM 段 → 编码 → 下发，时间戳按**实测样本数**推进 | `services/sendspin/streamEngine.ts:699-700` |
| 下发 | `for (const c of g.members) c.sendAudio(ts + dspDelayUs, data)` | `services/sendspin/server.ts:1479` |
| 迟到成员回填 | `seedLateJoin` 用**同一偏移**补历史，否则新成员会比老成员早/晚 `dspDelayUs` | `server.ts:1607-1610` |
| 时间轴原点 | 组泵首帧即 0 点，此后 tsUs 只增不减；时间线游标 `cursorUs` 与 `nowUs()` 同源 | `streamEngine.ts:684-696` |
| 位置上报 | `audiblePositionMs(pushedMs, cursorUs, floorMs)`：`深度 = cursorUs − nowUs()`，`可听 = pushedMs − 深度`，再夹到 `[floorMs, pushedMs]` | `streamEngine.ts:692-697` |

`dspDelayUs` 就是 §6 的 sendspin 侧延迟补偿，**只加在下发时间戳上，不进 ring**（`server.ts:1425` 注释明确 ring 的 tsUs 不被污染）。

### 4.3 路 B：AirPlay 桥

| 环节 | 实现 | 证据 |
|---|---|---|
| 内容源 | 同一个 `recentByGroup["pcm:100"]` ring | `server.ts:787`、`:852` |
| 投递节奏 | 每 250ms 一次 `bridgePushTick`（组级单一定时器，`unref` 不阻进程退出） | `server.ts:825-838`、`:842-860`；`constants.ts:79` |
| 窗口 | 原始 ts 域 `[now + 2.5s + ahead, now + 4.0s + ahead]`（2026-11-02 全局后移 1s，宽 1.5s 不变）；交付时 `ts' = ts − ahead` | `server.ts:854-857`、`constants.ts:86`、`:100` |
| 帧协议 | MFAB 28 字节小端头 + payload；`magic "MFAB" / version 1 / type / flags / generation / sequence / tsUs(i64) / payloadLen(u32)` | `services/airplay/bridgeChannel.ts:1-16`、`:30-51` |
| 帧类型 | `AUDIO=1 / BOUNDARY=2 / CONFIG=3 / HEARTBEAT=4 / STATS=5` | `bridgeChannel.ts:36` |
| 帧上限 | payload ≤ 1 MiB，超限立即抛错（调用方必须断连，不得错位续读） | `bridgeChannel.ts:33-34`、`:7-8` |
| 会合路径 | `<tmpdir>/mfab/<sha1(deviceId:token) 前 11 位 base36>.sock`；路径必须 <100 字节（`sun_path` 上限 108 留余量）；Windows 走命名管道 | `bridgeChannel.ts:13-15` |
| 起播锚点 | `planBridgeAnchor({firstFrameTsUs, latencyFrames, rate, resampled, nowUs, anchorShiftUs})` | `bridgeSession.ts:505-512` |
| 建流 | `player.streamBridge(pullChunk, session, {baseTs, startTs, headTs, startNtp, ...})` | `bridgeSession.ts:522-532` |
| 取内容 | `pullChunk` 凑满 352 帧 chunk（输出速率 s16le/2ch = 1408B）；欠料等待 `waitDataMs`，超时**补静音**（保持 RTP 时钟连续，宁出静音不断流） | `bridgeSession.ts:661-663` |

### 4.4 「同源同拍」的四条硬约束

| # | 约束 | 为什么 | 证据 |
|---|---|---|---|
| 1 | 两条路必须吃**同一个 ring 的同一批 entry** | 否则内容不同步（不同源的歌听起来是「两首歌」） | `server.ts:787`、`:852` |
| 2 | tsUs **只在一个地方**被偏移：sendspin 侧 `+dspDelayUs`，桥侧 `−sendAhead` | 偏移写两处必然互相吃掉 | `server.ts:1425`（ring 不偏移）、`:1479`、`:888` |
| 3 | 桥的投递是**窗口制**，不是「来了就推」 | 直推会把 cursor 域的「未来 10s」灌进桥队列，撞 8s 硬上限 → 重连风暴 | `server.ts:780-782`、`:790-795` |
| 4 | 桥只能**旁路接收** PCM，不得自己取流 | 见 §3.5 | `server.ts:808` |
---

### 4.5 可听前状态上报：BUFFERING 瞬态（v4.8.1）

**问题**：切歌（混合组锚点 lead 5s + 预填充水位 ~10s，单设备同理）在真正可听前有静默窗口，期间 `pollCore` 报 `playing:true`（current 已注册）而位置钳在下界 ⇒ 三端（HA 卡片 / Web 前端 / MusicFlow 客户端）各自「2s 轮询 + 本地 PLAYING 插值」互相打架，进度「前进 ~2s 又跳回 0」无限循环。

**修复**：可听前上报 BUFFERING 瞬态——
- `SendspinGroup.audibleStarted` 标志：play()/seek()/rehost()/cast 起播**复位**；pushLoop 与曲末排空循环首次越过上报下界（严格大于 `floorMs`）**置位**。时间线重锚分支**不**复位（防 mid-play 重锚误报）。
  - **（v4.14.30 补充，原文保留）置位点其实是三处**：上述两处 + **暂停恢复重锚**（重锚只把时间线平移到「现在 + lead」，不改变「这首已经在出声」的事实；不置位会退化成假 BUFFERING，测试 `queueModes` 据此断言）。守卫 G14 的置位计数已同步为 3。出声的那一帧还会经 IPC 上报主进程，见 §4.6。
- `pollCore` 返回新增 `buffering`（stub 组 undefined 退化 false）；四处映射为 `BUFFERING`：`sendspin/protocolPlayer.ts` 组 / 单设备 in-proc / fork proxy 三处 + `group/protocolPlayer.ts::getGroupStatus` 两处 sendspin 分支。
- **三端零改动**：客户端 `playing => state=='PLAYING'`、Web 前端 `statePlaying` 白名单、HA 集成 `STATE_MAP` 早已映射 `BUFFERING` ⇒ 可听前自动停止本地插值，进度停在下界直到真正出声。
- 安全性：PlaybackTracker 把 BUFFERING 当瞬态（不判自然结束 / 不清 lastPlaying / 不计冻结宽限）；fork RPC 透传，旧子进程缺字段退化旧行为。

### 4.6 显示口径：displayHold + 显示位置上界 + 出声事件（v4.11.12 → v4.14.30）

同一条用户观感线索的三个阶段，**旧结论都仍然成立**，本节只记录它演进到了哪一步：

| 阶段 | 问题 | 当时的做法 | 遗留 |
|---|---|---|---|
| v4.11.12（A 方案） | 显示提前切到下一首（内部已 advance，新曲还没出声） | `QueueController.displayHold` 按住旧曲，`snapshot()` 返回旧 index/shufflePos | 放开判定靠 5s 轮询 ⇒ 出声后 ~3.1s 才切封面 |
| v4.11.20 | 上一首没播完就切封面 / 新曲第一眼 02 秒 | 400ms 轻量观察器（只做放开判定）+ 硬顶 `until + 20s` + 显示位置加**物理上界** | 观察器仍要问设备位置（fork RPC 往返 1~2s） |
| **v4.14.30** | 上面两个残余 | **出声即事件**：泵上报 `audibleStarted`，主进程立刻放开并按 `floorMs` 广播 | — |

**一、两个位置，各管一件事（唯一可信口径）**

- `positionMs`（**判定**）：可听位置 = 已推送 − 缓冲深度，被 `reportedFloorMs` 钳在 ≥0。曲末轮询拿它撞 `durationMs` 决定 advance。
- `displayPositionMs`（**显示**，纯派生）：`min(duration, framePos − depth + displayLeadMs)`，再过量级上界
  `capDisplayByElapsed()` = **内容起点 + 已流逝墙钟 × 倍速**（只在更小时生效，稳态不变）。
  - 上界存在的理由：接续切歌时时间线锚点可能落在过去，`framePos − depth + lead` 一上来就是 1~2 秒 ⇒ 界面「02 秒」。
  - **禁止**用 `Math.max(历史值)` 之类做单调保护：seek 往回拖会卡死。回退只有「换曲 / seek」两个合法来源，分别由 `displaySongId` 与 seek 的显式复位负责。
- `displayLeadMs`（**曲级粘住，只升不降**）：桥组加 `AUDIBLE_DEVICE_LEAD_MS`（2.05s；MUZO/Linkplay 收到即播、不等 RTP ts）。曲末桥会话收尾会让 `hasBridges()` 翻 false，跟着翻 0 会让显示位置当场掉 2.05s。

**二、displayHold 的生命周期**

`setDisplayHold`（advance 决策时）记录旧曲 index / 位置 / 可听尾长：

- `until = now + wallRemainMs`，其中 `wallRemainMs = remainSec × 1000 / speed` —— **倍速必须折算**，否则 2x 下按 1x 持有，声音先走、进度条还在旧曲爬。
- `releaseAt = until + 20000`：硬顶兜底（旧曲尾 ≈8.5s + 新曲 BUFFERING 起播 ≈8.5s ≈ 17s，取 20s 留裕量）。
- 放开三条路径（优先级从高到低）：
  1. **`audible-started`**（v4.14.30，主路径）：泵上报新曲出声 → 主进程立刻放开，实测时延 **~0.1s**；
  2. `maybeReleaseDisplayHold`：400ms 观察器（`watchTimer`，**只做放开判定**，不写 lastPos、不进 handleDecision，避免「poll 侧再造触发器」的链式跳歌）；
  3. `hard-timeout`：硬顶到点。
- 放开瞬间补推一次状态。`audible-started` 这条**不再补采样** —— 采样读数是 1~2s 后的位置，会把刚广播的精确 0 覆盖掉。

**二·补、对外状态必须与显示进度同源（v4.15.10，2026-11-27）**

hold 持有期间，**但凡某个出口把 `position/duration` 换成旧曲，就必须把 `state` 一并改成
`PLAYING`**。理由：`state` 取自泵/设备，而曲末交接窗口泵已换代，poll 出来是 `IDLE` /
`BUFFERING` / `STOPPED`；hold 的前提恰恰是「旧曲 tail 还在响」（任何非音量传输操作都会
`clearDisplayHold`，见 `QueueController` 入口 `op !== "volume"` 分支），此刻音频确实在播。

只换进度不换 state ⇒ 客户端拿到「暂停 + 旧曲进度」这个自相矛盾的组合：显示暂停、进度因
非 playing 停止外推而**冻结**，hold 结束后一次性跳到真实位置（240 实测《淘汰》：4:16 冻住 →
约 7 秒后 4:22，听感完全正常）。

覆盖点共 7 处，新增出口必须同步：`services/ws/index.ts` 的 `sendSnapshot` 与 `onState`、
`routes/api/peers.ts` 的 dlna / 组长 / airplay 桥 / sendspin 四个出口、
`routes/api/dlna.ts` 的 status。守卫 `backend/tests/player/displayHoldStateConsistency.test.ts`
按「凡窗口内出现 hold.position 必须同时出现 PLAYING」静态钉住，漏改直接红。

**三、出声事件链路（v4.14.30）**

```
泵 pushLoop / 曲末排空首帧越过下界 → audibleStarted = true
   └─ IPC `audibleStarted{clientId, songId, positionMs, durationMs}`（ipcProtocol 新事件）
        └─ supervisor.dispatchSendspinChildEvent → SupervisorHooks.onAudibleStarted
             └─ sendspin/index：组名归一化（group: / ug: / 裸 id → 裸 id）
                  ├─ qc.releaseDisplayHold(bareId, "audible-started")
                  └─ qc.broadcastState(bareId, {state: PLAYING, position: floorMs, duration})
```

- 上报值**必须是 `floorMs`（起播下界）**：新曲为 0、seek 为目标，天然精确。用 `positionMs` 或 `displayPositionMs` 都会在接续切歌时带上 1~2s（这两个值那时已经越过下界了）。
- 组名必须归一化：泵里可能是 `group:<id>` / `ug:<id>` / 裸 id 三种形态，不剥干净 `clearDisplayHold` 找不到持有者，会静默退回 400ms 轮询（实测时延回到 2s）。

**四、状态推送的节奏（v4.14.30）**

- 整个后端原先只有 DLNA 的 GENA 会 emit `state_changed`，**sendspin / 桥组一条都不发** ⇒ ws 的 `player_state_changed` 对这类组是断的（App 2s 轮询、HA 30s peer 轮询）。
- 现在：`pollAllDevices`（5s）每轮采样后 `broadcastState` 转发一次；显示持有放开与出声瞬间再各推一次。实测日志 `[ws][state]` 5s 一拍、切歌段 1s 一拍。
- `broadcastState` 会补 `state` 字符串（`state_changed` 消费方直接读），并做裸 id 归一化。

**五、验收（240 真机，v4.14.30 / v4.14.32）**

- 5 首连播 0.5s 采样：每首首样本 `0.00`、末位 ≈ `dur − 0.3`、速率 0.997~0.998、**回退 0、冻结 0**；6 次交界全部「末位 ≈ dur → 新曲 0.00」。
- 放开显示 8 次**全部** `audible-started`；`hard-timeout` 与「设备已进入新曲」兜底各 **0** 次。
- ws 在出声瞬间推的是 `pos=0`（250 / 224 / 229 / 216 四条实证）。

---

## 5 时间基准与同步（排障第一原则）

### 5.1 三个时钟，别跨域相减

| 时钟 | 定义 | 用途 | 证据 |
|---|---|---|---|
| host 单调钟 | 服务器 `nowUs()`（monotonic µs） | 所有超时/窗口/深度计算 | `sendspin/streamEngine.ts:684-696` |
| **组内时间戳基线** | 每个组**自身累计交付的内容位置** + 本批游标相对批前峰值的跳变（`deliveredByGroup` + `jumpUs`）。**不能**用共享游标 `tsUs` 直接打戳 | sendspin 下发戳、ring 条目 | `sendspin/server.ts:1454-1467` |
| 桥首帧 `firstFrameTsUs` | 桥侧**首个有效 AUDIO 帧的 tsUs**，即锚点候选 A | 桥锚点唯一输入 | `airplay/bridgeSession.ts:301-302`（声明）、`:402-403`（捕获）、`:199` |
| RTP/NTP | 子进程本地 RTP 戳 + `startNtp = ntpFromHostUs(A′ − L)` | 只用于设备侧排程 | `bridgeSession.ts:621-659`、`bridgeMath.ts:76+` |

> 三套时钟的完整对照（谁能被墙钟带歪、`tsUs` 生产规则）见 [airplay-权威方案文档.md](./airplay-权威方案文档.md) §10.1/§10.2 —— 本节只保留**组维度**的判据。

> **术语纠偏（重要）**：全仓 grep `contentClock` / `contentSec` / `contentEpoch` **零命中** —— 这三个词是**旧称，代码中不存在**（早期设计文档的概念名）。落到真实符号上必须写：**桥侧首帧 = `firstFrameTsUs`**（`bridgeSession.ts:301-302`、`:402-403`），**锚点 = `firstFrameTsUs + anchorShiftUs`**（`:209`），**组内时间戳基线 = 各组 `deliveredByGroup` 累计交付位置**（`sendspin/server.ts:1454-1467`）。凡本文旧称「内容时间线 0 点」的地方，一律按这三个真实符号理解。

**排障第一原则：跨域相减 = 作废证据。** 组内时间戳基线（`deliveredByGroup` 累计交付位置）比墙钟超前一个预填深度（240 实测约 10.584s）；桥侧的「可听域」又比它落后一个 `commonSendAheadUs()`。拿一个域的数值去减另一个域的 `now`，得到的差值毫无意义 —— 这正是桥投递窗口化之前 10.584s 指令超前 / 8s 硬上限重连风暴的根因（`server.ts:780-782` 的注释复盘）。

### 5.2 成员位置基准必须取内容时间线，不能取「会话已过时长」

**不能把「已推送量」当进度报。** 服务端是按快于实时的速度把缓冲灌满、设备仍按实时播 —— 于是 `framePosMs` 一开局就已经是 10s，而扬声器才刚要出第一个字节；直接上报的表现就是「10s 档开播瞬间进度条和歌词都显示 00:10」，声音却从头开始（真机 2026-09-24，`streamEngine.ts:680-683` 注释原文）。

正确公式（`streamEngine.ts:692-697`）：

```
depthMs  = (cursorUs − nowUs()) / 1000        // 设备侧当前缓冲深度
audible  = pushedMs − depthMs                 // 可听位置
audible  = min(audible, pushedMs)             // 缓冲被抽干时不得超前
audible  = max(audible, floorMs)              // 本轮目标（起播/seek）为下界
```

`floorMs` 同时满足两个语义：正常起播 `floor = 0`（「开播显示 00:00」的修复效果）与拖动后立刻显示目标值（`streamEngine.ts:687-689`）。

### 5.3 锚点 `startNtp` 一次性算死

`maybeBeginStream()` 是桥从「收到首帧」到「开始吐 RTP」的唯一入口（`airplay/bridgeSession.ts:496-532`），关键五行：

| 行 | 行为 |
|---|---|
| `:402-403` | 捕获首帧：`if (this.firstFrameTsUs === null && a.tsUs !== 0n) this.firstFrameTsUs = a.tsUs;` 并立即 `void this.maybeBeginStream()` |
| `:498` | **幂等闸门**：`if (this.aligner !== null) return;` —— 建过就永不重建 |
| `:504` | `latencyFrames = max(1, player.negotiatedLatencyFrames)`（L 不得归零，与 SYNC 用同一值） |
| `:505-512` | `planBridgeAnchor(...)` 一次算出 `anchorUs`/`commandedLeadUs`/`anchors`（含 `startNtp`）；`:513-515` 的 `reAnchored` 打 `anchor unreachable … → re-anchor`（设计内路径，非故障） |
| `:209` | 锚点公式：`anchorUs = firstFrameTsUs + BigInt(anchorShiftUs ?? 0)` —— 组延迟补偿的唯一乘法点 |

逐行表（`:497` 前置条件 / `:519` aligner 建立 / `:522-532` 交给 `streamBridge` 的字段）见
[airplay-权威方案文档.md](./airplay-权威方案文档.md) §10.5。

**推论（写进产品预期）：** 会话建立后改 AirPlay 延迟、改设备、改 resample 状态，都不会影响已建立的锚点 —— 只能拆会话重建（见 §6.5）。

### 5.4 `stats` 是内容同步的权威判据

每设备一行 JSON，默认 2s 一次（`statsIntervalMs` 默认 2000，`bridgeSession.ts:253`；发射点 `:621-659`）。**字段全表在
[airplay-权威方案文档.md](./airplay-权威方案文档.md) §10.6**，这里只列组维度判读要用的 6 个：

| 字段 | 判读 |
|---|---|
| `gen` | 内容代次。**变化 = 重锚/重投一代内容**；某台落后 ⇒ 它重建过会话（成员不同步） |
| `state` / `clock` | `live` 才在真正推流（`state` 全程 `live` 而 `queueMs` 只有 4-12ms 是**正常形态**，极易误判成「桥没在播」，`bridgeSession.ts:148` 注释）；`clock` 恒 `"local-rtp-ntp"`，出现别的值 = 时钟域已被改坏 |
| `deltaUs` | 已写入 RAOP 的内容前沿相对 `A′` 的超前量（≈ L + 队列 + 在途）。**锚点错 X ⇒ 恒偏 X**，与 `driftUs`/`late` 可区分（`:630-634`） |
| `deltaP95Us` / `samples` | 近 25 个 `deltaUs` 的 p95 / 样本数。判稳定性，峰值比均值更可信 |
| `queueMs` / `maxQueueMs` | 桥内待发队列深度。长期贴上限 = 投递过猛（旧实现症状） |
| `late` / `realigned` / `driftUs` | lead 不足次数 / 重锚次数 / 对齐残差。`late` 持续涨 = 锚点太近；`driftUs` 稳态应 ≈0 |

**判据（不依赖人耳）**：两台成员**逐拍**比对 `gen / clock / deltaUs / deltaP95Us / queueMs`。同 `gen`、`clock` 一致、`deltaUs` 差在噪声级（数百 µs）、`deltaP95Us` 形状相近 ⇒ 出流齐。

**另一条日志线：锚点事件 `ev:"anchor"`**（`bridgeSession.ts:596-612`），**只在建流那一刻打一次**，是「这个会话到底按什么锚点走」的唯一凭据：

| 字段 | 判读 |
|---|---|
| `scheduledAnchorUs` | 计划锚点 `firstFrameTsUs + anchorShiftUs`（已含组延迟补偿）；`shiftedAnchorUs` 是重采样路径下含群延迟的平移值 |
| `commandedLeadUs` | 指令超前量（应与 `tick.leadUs` 一致；不一致说明中间重锚过） |
| `latePackets` / `mapping` | `latePackets` 恒 `0`、`mapping` 恒 `"local-rtp-ntp"`；**诚实语义：只上报 scheduled anchor，绝不假装收到设备播放确认**（`:595` 注释） |
| `latencyFrames` / `baseTs` / `rate` / `resampled` / `reAnchored` | RECORD 协商值与 RTP 基戳 / 是否经重采样（决定 `A′ = A + 群延迟` 是否生效） / 是否走了「锚点不可达 → 热启重锚」 |

> 排障用法：`tick.anchorUs` 与 `anchor.scheduledAnchorUs` 对比 —— 相等 ⇒ 会话锚点没变；不等 ⇒ 中途重锚（内容被丢弃一部分）。

### 5.5 PCM 互相关必须用尾窗

这是**测量方法论**而非代码（代码里没有互相关实现）：

- 用**文件头**对齐：量到的是「两次会话的**起始时刻差**」，与用户听到的稳态 A/V 偏差无关 —— 属于假证据。
- 用**尾窗**（稳定播放若干秒后的一段）：量到的才是稳态相位差，与 `stats` 的 `deltaUs` 应一致。
- 交叉校验要求：尾窗互相关结果 ≈ `stats.deltaUs` 之差的量级；两者矛盾时以 `stats` 为准（`stats` 是设备侧排程前的内容前沿，互相关还叠加了设备 DAC/功放链路）。

---

## 6 延迟补偿（v4.8.0 按成员，必须写细）

### 6.1 语义与存储

**语义（所有成员一致）：正数 = 该设备更晚出声，负数 = 该设备更早出声。单位 ms。**

| 项 | 值 | 证据 |
|---|---|---|
| 存储 | `player_groups.member_delays_json`（text, notNull, default "{}"）：命名空间成员 id → ms 的 JSON map | `db/schema.ts`（`memberDelaysJson`） |
| 键 | `airplay:<deviceId>` / `sendspin:<clientId>`，与 `player_groups.memberIds` 完全同源 | `delayCalib.ts:7-12` |
| 类型 | `MemberDelays = Record<string, number>`（已钳制） | `delayCalib.ts:33-34` |
| 范围 | `GROUP_DELAY_MIN_MS = -30000` / `GROUP_DELAY_MAX_MS = 30000` | `delayCalib.ts:23-24` |
| 步进（前端） | `GROUP_DELAY_STEP_MS = 10` | `delayCalib.ts:26` |
| 钳制 | `clampGroupDelayMs`：非有限值 → 0，其余 `round` 后夹到 ±30000 | `delayCalib.ts:51-55` |
| 解析 | `parseMemberDelays`：非法/缺失/非对象 → `{}`，逐项钳制 | `delayCalib.ts:58-73` |

**历史口径（v4.6.77~v4.7.2，已被 v4.8.0 取代）**：按协议三格（`airplay_delay_ms` / `airplay2_delay_ms` / `sendspin_delay_ms`），三格互相独立、AP1 与 AP2 分格（44.1k 重采样+明文 RTSP vs 48k 直通+加密链路）。v4.8.0 起**按成员存**：协议差异被「每台设备一格」天然覆盖。旧三格列在 initDatabase 幂等迁移中 DROP（try/catch 逐列），**旧值不迁移**；`DEFAULT_AIRPLAY_ALIGN_MS = 300` 播种机制同批删除（`createGroup` 不再播种，无一次性迁移）。

### 6.2 读口与写口（`delayCalib.ts`，178 行）

| 导出 | 语义 | 证据 |
|---|---|---|
| `getMemberDelays(groupId)` | 读整表（懒加载 + 缓存）；返回**新建对象**（缓存命中也另拷一份），调用方改写不污染缓存 | `delayCalib.ts:77-94` |
| `getMemberDelayMs(groupId, memberId)` | 读单成员；没设过/组缺失 → 0 | `delayCalib.ts:97-100` |
| `setMemberDelay(groupId, memberId, ms)` | 写单成员：**内存先更新（立即生效），再落库**（`member_delays_json` 整表回写）；返回实际生效值（已钳制） | `delayCalib.ts:113+` |
| `invalidateGroupDelays(groupId)` | 组删除时清缓存（防 id 复用读到陈旧值） | `groups.ts:193` |

缓存策略：懒加载 + 写时更新（无 TTL）；延迟值只经 `setMemberDelay`/`setMixedAnchorLeadMs` 变更，不需要失效轮询。

### 6.3 AirPlay 成员生效链路（桥会话锚点，建会话时算死）

```
member_delays_json["airplay:<deviceId>"]
   ↓ getMemberDelayMs(groupId, "airplay:<deviceId>") * 1000     (control.ts bridgePrepareDevice)
   ↓ bridgePrepareDevice 的 anchorShiftUs
   ↓ BridgeSession.planBridgeAnchor: mapAnchorUs = sync ? anchorUs + shiftUs : anchorUs
   └→ 投递窗口/投递时戳: bridgeDeliveryShiftUs 在组时间线模式下恒 0n (server.ts:1452)
```

**v4.11.0 口径（MA `_anchor_stream` 语义：命令带设备的 `sync_adjust`，组时间线不带）**：成员补偿**只**平移该设备自己的**可听锚点**（`mapAnchorUs`），送包节拍 `beatAnchorUs` 只含全组同值的 `groupDelayUs(rate)` ⇒ **同一时刻投出去的内容全组一致**，只有出声时刻按成员错开。

> ⚠️ **旧口径已作废**：v4.7.1~v4.10.x 把补偿加在**投递窗口/投递时戳**上（并要求「桥内锚点恒 0」）。真机实测该形态会让同刻内容分发到不同成员时被 shift 平移 ⇒ +2000ms 成员 `skip 4.75s` + 两次 pacing rebase、-650ms 成员 `droppedFrames 12s`（抓包「同刻不同内容」+ 丢音）。回退开关 `MF_BRIDGE_SYNC_GROUP_TIMELINE=0` 恢复旧口径。

**`ring` 的 `tsUs` 一律不动**（§5）。补偿只进锚点、不进 ring、不进投递戳。

**生效时机**：锚点在**桥会话建立时**算死 ⇒ 改值必须重建该成员桥（§6.5，代价 1~2s 静音）；不再有「下一补投 tick 即生效」这种说法。

### 6.4 Sendspin 成员生效链路（帧级、真·实时）

```
member_delays_json["sendspin:<clientId>"]
   ↓ sendspinDelayUsOfClient(groupName, clientId)       (delayCalib.ts；动态读缓存)
   ↓ SendspinGroup.sendspinDelayUsOf(clientId)           (server.ts:1933)
   ├→ 逐帧下发: c.sendAudio(ts + sendspinDelayUsOf(...), data)   (server.ts:2031)
   └→ 迟到回填: 每客户端各自偏移 dspDelayUs              (server.ts:2167-2168)
```

**`ring` 的 `tsUs` 绝不能被污染。** ring 里的时间戳是内容时间线的真相；偏移只在下发那一刻加。若把偏移写进 ring：① 改延迟后历史条目的戳就错了，回填会把老内容塞到错位置；② 桥的投递窗口判定（读同一 ring）跟着漂。下一次 `pushFrame`（约 0.5~1s，等于设备 `send_ahead`）即按新值打戳——无会话重建。

**桩口径（静默失效高发点）**：`SendspinServer.groupDelayUs(groupName, clientId)` 只是转发口（`server.ts:455`）；单测桩 server 若没有该方法，`sendspinDelayUsOf` 兜底 `0n` ⇒ 用例全绿而真机该成员永不生效。sendspin guard **P5** 已把「逐帧偏移」「迟到回填同偏移」「委托真实实现」三件事钉死。

### 6.5 重建/自愈（仅 `airplay:` 成员值变化时）

现行处置（`routes/api/groups.ts` 的 PUT delays，**v4.11.0 起 D9 三段兜底**，顺序不得改）：

| 条件 | 处置 | 代价 |
|---|---|---|
| `airplay:` 成员值变了 | ① `bridgeRebuildDelayDevice(devId, after * 1000)` → 子进程 `rebuildForShift`（记 `ev:"rebuild-shift"` + `reconnectRaop`）；返回 `true` 即完成 | **该成员** 1~2s 静音 |
| ① 不可用/失败 | ② `rebuildBridgeRoutes(id)` 重建整组桥 | **全组** AirPlay 成员 1~2s 静音 |
| ② 也不行，但桥登记缺失而桥在播 | ③ 逐 airplay 成员 `bridgeJoinMember(id, …)`（幂等：先建路由再 prepare 新会话，子进程自拆同设备旧会话，泵 sync 停旧句柄起新句柄并回填） | 同上；新值随新会话锚定立即生效 |
| 只改 `sendspin:` 成员 / `mixedAnchorLeadMs` | 不重建 | 无感（下一帧 / 下一首生效） |
| 三段全失败 | 保存仍成功 | 下次会话按新值建立 |

> ⚠️ 只剩 `bridgeSetDelay`（只改子进程内存 opts、不重连）是不够的：接收端只在 RECORD 阶段吃映射，**出声时刻其实没变**（用户现象：调了延迟没反应）。这就是 D9 要求「必须重建该成员会话」的原因。

### 6.6 接口

| 方法/路径 | 请求 | 响应 | 证据 |
|---|---|---|---|
| `GET /v1/groups/:id/delays` | — | `{memberDelays, mixedAnchorLeadMs, mixedAnchorLeadStepMs, mixedAnchorLeadMaxMs, minMs, maxMs, stepMs}` | `routes/api/groups.ts:113-127` |
| `PUT /v1/groups/:id/delays` | `{memberId, ms?, mixedAnchorLeadMs?}` | 同上 + `rebuilt` | `groups.ts:129-188` |

PUT 语义：`memberId` 必须是本组成员（命名空间 id **原样整条**），越组写入 400 `errors.group.memberNotInGroup`（i18n zh+en）；`ms` 经钳制后生效；`mixedAnchorLeadMs`（混合组锚点 lead 组级值，0 = 自动 5000ms，**下一首切歌生效**）可选独立写；切歌垫片组值手动口 `trackLeadMs` **已随 v4.9.1 移除**（垫片机制本身保留，动态自动挡）。两路由都要求 `PERM.RENDERER_USE` + 存在性/owner 双判（§1.5）。写入顺序**内存先更新、再落库**（播放正确性优先）。

### 6.7 持久化与迁移

| 项 | 说明 |
|---|---|
| 列 | `member_delays_json`（text, notNull, default "{}"；v4.8.0 新增）；`mixed_anchor_lead_ms`（integer, **可空**；v4.9.0 新增——混合组切歌等待组级覆盖：NULL/0 = 自动 5000ms，>0 = 用户值 0~30000） |
| 迁移 | **无（v4.9.2 起）**：`db/index.ts` 全部迁移代码已删除，CREATE TABLE 即最终形态；schema 变更 = 改 CREATE TABLE + schema.ts，**既有库手工补列**；新装一致性由 `tests/db/freshInstallSchema.test.ts` 钉住（新建库列集 == 生产库实录），守卫 G19-e 禁 `ALTER TABLE` 回流 |
| 旧列 | `airplay_delay_ms` / `airplay2_delay_ms` / `sendspin_delay_ms` 已废弃（v4.8.0 起**旧值不迁移**）；v4.9.2 起无迁移代码，新库 CREATE TABLE 不含旧列，旧备份恢复前须手工 `DROP COLUMN` |
| 兜底 | 无组上下文（设备直连/单测桩）一律 0；全局桥标定仍由 `airplay/bridgeCalib`（`bridge.avShiftMs`，±2000ms）管，不归本文件 |
| 缓存失效 | `invalidateGroupDelays`（组删除时调，`groups.ts:193`） |

### 6.8 前端入口

| 元素 | 说明（`frontend/src/views/Groups/index.vue`） |
|---|---|
| 成员 chip 点击 | 弹出**该成员的延迟补偿弹窗**（单数值输入 ±30000/步进 10；服务端按成员 id 与实际协议取值，用户无需关心 AP1/AP2/Sendspin） |
| chip 徽标 | 该成员非 0 补偿回显（`member-delay-badge`） |
| 已删除（v4.8.0 裁定） | 组级双 slider 弹窗、「延迟补偿」组级按钮、「复制设备 ID」交互 |
| 切歌等待（v4.9.0 新增） | 群组卡片操作区「切歌等待」按钮（Clock 图标 + 徽标回显 `自动`/`8000ms`）→ 弹窗 el-input-number（0~30000/步进 100，`:append-to-body="true"` 铁律）；0 = 自动（默认 5000ms）；保存 PUT `{mixedAnchorLeadMs}`，**下一首切歌即生效**（子进程每次重锚直查 db，无需重建/重启）；同协议组（无 AirPlay 成员）不受影响 |
| 测试延迟（v4.11.0 新增） | 群组卡片操作区「测试延迟」按钮（每组**独立**运行态/忙碌态，按 `g.id` 分表），见 §6.9 |

### 6.9 群组「测试延迟」（v4.11.0，`services/group/delayTest.ts`）

用途：用户调完成员补偿后，用**固定节拍咔哒声**确认「各台是否同时出声」。测的是**真实出声** —— 走的是组内正常出流路径，即按当前各成员已设置的补偿发声；不是只播一份「标准音」让人猜。

**测试音样本（参数钉死）**：总时长 `TONE_DURATION_SEC = 300`、节拍 `CLICK_INTERVAL_SEC = 5`（每 5s 一次）、单次咔哒 `CLICK_MS = 20`、`TONE_RATE = 16_000` 单声道 16bit（约 9.6MB）。固定 songs id `mf-delay-test`，文件路径 `l:delaytest:<数据目录>/delay-test/click-5s.wav`；文件已存在且 `statSync().size === expectSize` 时**复用**，不每次重写 9.6MB。

**播放方式**：`qc.playFrom(groupId, [item], 0, baseUrl)` + `qc.setPlayMode(groupId, "one")` —— 单曲队列 + 单曲循环。**不自建定时器**：循环语义与用户手动单曲循环同源，组内所有成员走的还是正常出流/补偿路径。

**songs 行的坑**：`ensureToneRow` 必须 **upsert**（`.onConflictDoUpdate`），**不得先删后插** —— `play_history` / `user_favorite_songs` / `playlist_songs` 都是 `NO ACTION` 外键，删主行必抛 `FOREIGN KEY constraint failed`。收尾 `removeToneRow` 顺序固定：先清 `playlistSongs` / `userFavoriteSongs` / `playHistory`，再删 `songs` 主行。

**起测前后现场保护（三态，按快照还原）**：

| 起测前 | 停止后 |
|---|---|
| 在播（有 current 且未暂停） | 按原下标重播并 `seek` 回原进度 |
| 暂停（有 current 且 paused） | 重播 + `seek`，然后**再 `pause`**（绝不把暂停态变成播放） |
| 只装载未播（有队列无 current） | 只 `qc.setQueue(...)` + `qc.stopPlayback(groupId)`，**绝不顺手起播**（全函数 `qc.playFrom(` 仅 1 处） |
| 无队列 | `qc.clear(groupId, { skipDeviceStop: true })`（设备已在停止流程停过，不重复停） |

起播失败（`playFrom` 抛错）⇒ `removeToneRow()` + `restorePrevQueue(...)` + 异常**仍上抛**：不吞错，也不留脏现场。

**停止**：`activeTests.delete(groupId)` → `qc.stopPlayback(groupId)` → `qc.transport(groupId, "stop")` → 按上面的快照还原；**只有 `activeTests.size === 0`（所有组都停了）才删测试音行** —— 提前删行 = 仍在别的组出声的那条链路被抽掉。

**接口**：

| 方法/路径 | 说明 |
|---|---|
| `POST /v1/groups/:id/delay-test` | 起测；`PERM.RENDERER_USE` + `gm.get(id)` + `gm.isOwnedBy` ⇒ 404；失败 `INVALID_PARAM` 400 |
| `POST /v1/groups/:id/delay-test/stop` | 停止（同上权限/归属/错误码） |
| `GET /v1/groups/:id/delays` | 多回显一个 `delayTest: isGroupDelayTestActive(id)`（刷新页面后按钮仍显示「停止」） |

**前端**：运行态/忙碌态用 `delayTesting` / `delayTestBusy` 两个 `Record<string, boolean>` 按组 id 分表，动作按当前态切 `.../delay-test` 或 `.../delay-test/stop`，并从 GET delays 回读状态。**不得用全局布尔** —— 否则一台设备在测试时全组按钮都变「停止」。按钮图标 `AudioLines` **必须**在 `frontend/src/components/MfIcon.vue` 的 import 与 `ICONS` 表里登记（v4.11.1 起 `ci` 的图标注册表守卫会拦：`ICONS` 是显式白名单，未登记 = 渲染空图标且 CI 红）。

**守卫与测试**：`check-group-invariants.mjs` **G20**（12 条：样本参数钉死 / 复用不重写 / upsert / 删除顺序 / 单曲循环 / 三态还原 / 绝不顺手起播 / 全部组停了才删行 / 两路由 + 回显 / 前端每组独立）；单测 `tests/group/delayTest.test.ts`（16 例）+ `tests/routes/apiGroupDelayTest.test.ts`（8 例）。


## 7 容量与预算

### 7.1 组起播 lead = 1.75s（不是 500ms，也不是 4.5s）

三档并存，由「有没有桥」「有没有直连成员」决定（`services/sendspin/streamEngine.ts:886-893`）：

| 组形态 | lead 取值 | 数值 | 证据 |
|---|---|---|---|
| 纯桥组（无直连成员） | `bridgeStartLeadUs([{warm:false}])` 深锚（与 `aheadUs` 取 max） | 深锚（秒级，见 `bridgeMath.ts:132`） | `streamEngine.ts:888` |
| **混合组**（既有直连 sendspin 又有桥） | `max(aheadUs, BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US)` | `1.5s + 250ms = 1.75s` | `streamEngine.ts:889`、`sendspin/constants.ts:96` |
| 无桥组 | 预填开 → `min(aheadUs, ANCHOR_SAFE_LEAD_US)`；否则 `reseedLead`/`aheadUs` | 亚秒级 | `streamEngine.ts:890-892` |
| 硬下限 | `lead = max(anchorLead, FIRST_FRAME_LEAD_US)` | — | `streamEngine.ts:893` |

**契约反转的历史（必读）**：原实现让混合组回落 800ms 截断 ⇒ `lead = min(sendAhead 500ms, 800ms) = 500ms`，而桥投递窗口下沿是 1.5s ⇒ 组开播就把「桥来不及排程」的前 1s 内容推过去，桥只能从窗口下沿接（水位推过）⇒ **用户实测「SENDSPIN 已出声、AirPlay 还没声、整首开头丢」**（真机 2026-10-26，`streamEngine.ts:879-885` 注释原文）。抬到「下沿 + 一个补投周期」后首帧即落窗内 ⇒ 开头零丢失；代价是每首歌起播多等 ~1.25s（全组一致，**仍不是** cold 深锚 4.5s，避免直连 esp32 承受秒级跳变）。

### 7.2 cast 与判定超时

| 项 | 值 | 证据 |
|---|---|---|
| cast 超时 | 30s（测试接缝 `MF_CAST_TIMEOUT_MS` 可缩短） | `services/player/QueueController.ts:1079-1095` |
| 单首可播性判定超时 | 10s，超时按「未知」= 照常试播 | `QueueController.ts:1015-1020` |
| 跳过圈上限 | `max(1, q.items.length)` | `QueueController.ts:1008`、`:1023-1027` |
| 组 watchdog 周期 | 10s | `services/group/watchdog.ts:17` |
| 桥路由对账周期 | 60s，孤儿宽限 55s（连续两轮才动手） | `protocolPlayer.ts:481`、`:484` |
| 桥补投周期 | 250ms | `sendspin/constants.ts:79` |

### 7.3 `send_ahead` 缓冲

| 项 | 值/规则 | 证据 |
|---|---|---|
| 缺省 `min_buffer` | 800ms（老版本硬编码值，ESP32 类实测够用） | `services/sendspin/group.ts:41-47` |
| 组公共 `send_ahead` | **全部成员取最大值**（MA 的 `_min_send_ahead_us` 语义：名 min 实为「所有活跃 audio role 的最大值」，余量必须满足最慢的那个） | `group.ts:71-89` |
| 空成员 | 返回**缺省 800ms 而非 0**（0 = 「本块应立即输出」= underrun 成因） | `group.ts:74-77` |
| 设备报 0 的处理 | 0/负数/非有限 → 视作「未提供」，回落缺省。理由：ESPHome 固件把 `output_delay/required_lead/min_buffer` **全报 0**，那是表达能力缺失，不是真实诉求 | `group.ts:59-69` |

> 这条缺省的取舍被写在注释里：**宁可多留余量导致起播稍慢，也不能少留导致断流**（`group.ts:41`）。

### 7.4 首包等待与 TTL 表

| 项 | 值 | 证据 |
|---|---|---|
| 出流首包等待 | `STREAM_BUFFER_HEAD_WAIT_MS = 8000`；env 同名可覆盖，但**钳 ≤ 8000** | `routes/rest/index.ts:2104`、`:2092`、`:2116` |
| 可播（正）缓存 | 1 小时 | `services/source/online/streamFallback.ts:58` |
| 负结果（探测无源） | **默认 2 小时**后重探（源恢复即自动复活；`core-pre-probe` 插件 `negativeTtlSeconds` 可覆写，2026-10-27 与插件默认 7200 对齐） | `streamFallback.ts:59` |
| 网络异常退避 | 5 秒（**不判不可播**：网络抖动 ≠ 没源） | `streamFallback.ts:60` |
| 内容型判死 `markUnplayable` | **同一份可配置 TTL（默认 2 小时）**——2026-10-27 统一，原独立固定 5min 废除 | `streamFallback.ts:539` |
| 预取索引条目 | 10 分钟（与 membuf 未消费条目对齐） | `prefetchCache.ts:97-98` |
| 探测超时 | 12 秒（预探测路径可传更短） | `streamFallback.ts:64-65` |

> 为什么负缓存统一 2 小时（2026-10-27 用户拍板）：内容问题是「这串字节本身不完整」，短期内重试没意义；原 5 分钟过期太快，重复播放场景每 5 分钟重蹈一次坏源。平台版权/VIP/试听策略会变，2 小时过期自动复活重探——开通 VIP 后最多 2 小时即恢复，不会被永久挡住。
---

## 8 失败模式速查（现象 → 根因 → 处置）

> 判读顺序建议：先看 `[group]` 日志路由（bridge / legacy / solo），再看 `[airplay-bridge] {"ev":"tick"}` 的 `gen/deltaUs/queueMs/late`，最后看 `[group][seek]` / `[group][cast]` 的成员级明细。

### 8.1 组起播即 IDLE 连跳

| 项 | 内容 |
|---|---|
| **现象** | 点播放，一两秒内直接跳到下一首，连续多首；客户端显示「播放中→空闲」反复 |
| **根因** | 组 `pollState` 报 `IDLE` ⇒ `PlaybackTracker` 把它当作「曲目**自然**结束」⇒ 触发 advance 切歌，并可能 deactivate 队列 |
| **代码事实** | 全员离线时组**故意**报 `BUFFERING` 而非 `IDLE`（`services/group/protocolPlayer.ts:397 pollState`，悬挂分支 `:402-404`），注释写明「报 IDLE 会被当作曲目自然结束从而 deactivate 队列，看门狗就无法悬挂/恢复」 |
| **处置** | ① 确认 leader 解析：`getGroupLeader` 为空才是这条路径（`protocolPlayer.ts:164-187`）；② 若 leader 有值但仍 IDLE，检查 leader 那条路的 `pollState` 派生分支（sendspin / 桥占用 airplay / solo airplay 三分支，`:373-406`）；③ 切歌后必须 `resetGroupTracker`，否则上一首的 PLAYING→IDLE 迁移会**再次**触发 advance（`QueueController.ts:1099`、`:1510-1515`） |

### 8.2 整首开头丢（SENDSPIN 有声 / AirPlay 无声）

| 项 | 内容 |
|---|---|
| **现象** | 每首歌开头约 1s 只有 esp32 出声，AirPlay 成员静音；1s 后两者齐 |
| **根因** | 混合组 lead 太浅：`lead = min(sendAhead 500ms, 800ms) = 500ms` < 桥投递窗口下沿 1.5s ⇒ 组开播就把「桥来不及排程」的前 1s 内容推过去，桥只能从窗口下沿接（水位推过） |
| **代码事实** | `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US = 1.5s + 250ms = 1.75s`（`sendspin/constants.ts:96`）在 `streamEngine.ts:886-889` 生效；注释原文记录了真机 2026-10-26 的这次事故（`:879-885`） |
| **处置** | ① 确认是混合组（`hasBridges() && hasDirectMembers()`）走了 1.75s 分支；② 若仍是纯桥组深锚/无桥分支，检查 `aheadUs` 是否被设备上报值压小（`group.ts:76-89`）；③ 查 `[airplay-bridge] tick` 的 `leadUs` 与 `late`：`late` 持续增长 = lead 不足 |

### 8.3 组音量丢失（滑到 0 / 拉不动 / 只有一台变）

| 项 | 内容 |
|---|---|
| **现象** | 真机 HiVi（在组里、被桥占用）音量 slider 无反应；日志 `[group][setVolume] <gid>: 无在线 DLNA/AirPlay 成员,跳过扇出` |
| **根因** | `fanOut` 为传输类指令（stop/pause/resume/seek）过滤掉 bridge-owned 成员，**把 setVolume 也一起过滤了**；而组泵不承担音量、桥会话只在建立时收到一次 initial volume ⇒ 没有任何人给它发音量 |
| **代码事实** | 过滤语句保留守卫钉定形态（`protocolPlayer.ts:216`），setVolume 例外以追加循环实现（`:217-225`），调试日志在 `:227` |
| **处置** | ① 确认走的是 `setAirPlayVolume`（先落库 → 同 host 优先 DLNA RenderingControl → 回落 RAOP `SET_PARAMETER`，`airplay/control.ts:1177`）；② 该链**纯控制**、不触 RTP/时间线，与泵不互踩（`protocolPlayer.ts:217-220` 注释）；③ 期望日志：桥会话 `SET_PARAMETER volume=`（真机 240 已见 `volume=-29.70 (no-wait)`）；④ sendspin 直连成员音量走独立路径 `spinOp(p => p.setVolume(vol))`（`protocolPlayer.ts:362`），不受此影响；⑤ 组音量权威始终是库值（`protocolPlayer.ts:358-361`、`getGroupStatus` `:414-415`、`:468`）；⑥ **播放中**改音量走另一条链（fork 模式下）：主进程 `control.ts:1226 applyVolumeDb` → 子进程 `setVolumeDb` → `runtime.setVolumeDb` 返回 `false`（native 未命中）时回落 `bridgeSessions.setVolumeDb`（`childMain.ts:127-128` → `bridgeSession.ts:833-838` → `:773-778`），详见 C-10 |

### 8.4 孤儿 bridge session

| 项 | 内容 |
|---|---|
| **现象** | 设备已经不在播、组也停了，但 `[airplay-bridge] tick` 仍在每 2s 刷（时间线继续泵）；新组播**不替换**旧会话；`/stop` 拆不掉；`stats` 里内容前沿持续增长 |
| **根因** | 路由登记（`activeBridgeRoutes`）与侧上会话（sendspin 泵句柄 / airplay 会话）不一致。历史来源写在注释里：摘除吞错拆 sock、空组回收不清桥、fork 组停不清桥（`protocolPlayer.ts:471-476`） |
| **代码事实** | 对账器 60s 一轮、**只摘不建**；孤儿宽限 55s（连续两轮仍在才动手），避开 `bridgePrepare 成功 → route.push` 与 `rebuildBridgeRoutes` 重锚定中的瞬态窗口（`protocolPlayer.ts:471-484`、`:511-560`、`:562-572`）；两侧对账口径不同：泵侧按 `deviceId`，airplay 侧按 `deviceId:token`（同设备换 token 的旧会话也算孤儿，`:538`） |
| **处置** | ① 查 `[group][bridge] 对账摘除孤儿句柄/会话` 日志（`protocolPlayer.ts:566`（句柄）、`:584`（会话），都在 `reconcileBridgeRoutesOnce` `:544` 内）；② 若反复出现，核对 `teardownBridgeRoute` 是否真的执行（`protocolPlayer.ts:278-283`）与 `bridgeLeaveMember` 的延后 stop（`:74-94`，延后判定在 `:86-92`）；③ 桥侧自证：`stats.gen` 长时间不变 + `deltaUs` 持续增长 = 泵在空转 |

### 8.5 组位置恒 0 / 握手 30s

| 项 | 内容 |
|---|---|
| **现象 A** | 组在播、有声音，但 `/status` 的 `position` 恒 0 或恒不变 |
| **根因 A** | 桥播放期间该 AirPlay 设备的 **solo 会话视图恒空**（solo 会话根本没建立），若从会话读位置就恒 0/STOPPED |
| **代码事实 A** | `pollState` 在 `isBridgeOwned(leader.id) && spin.length > 0` 时改从 sendspin 组泵派生（`protocolPlayer.ts:379-406`）；`getGroupStatus` 同款分支（`:437-452`），注释写明「否则全程恒报 STOPPED」 |
| **现象 B** | 起播握手卡满 30s 后失败，设备无声 |
| **根因 B** | cast 被 30s 硬顶掐断；常见于单会话设备（HiVi）在**第二次 RECORD** 上永久等待 |
| **代码事实 B** | cast 超时 30s（`QueueController.ts:1079-1095`）；「起播即落位」禁止「先起播再 seek」，因为 AirPlay seek = 完整重建会话（`airplay/protocolPlayer.ts:33-37`） |
| **环境因素（历史实测，非代码缺陷）** | 230 接收端每会话会泄漏一个忙转子进程，堆积后表现为握手变慢/失败 —— 属运行环境，需在该机 `ps` 侧核查，服务端抓不到 |

### 8.6 成员删不掉（前缀被剥）

| 项 | 内容 |
|---|---|
| **现象** | 前端点「移除成员」返回成功，刷新后成员还在 |
| **根因** | 客户端提交的是裸 id（`AA:BB:CC`），库里存的是 `airplay:AA:BB:CC`；`applyMemberDelta` 用 Set 精确匹配，裸 id 匹配不到 ⇒ 静默 no-op |
| **代码事实** | `index.ts:247-249`（删除集合）与 `:253`（新增去重）都是整串比较；前端候选 id 是整串（`Groups/index.vue:952-969`）、`formMembers` 存整串（`:1817`） |
| **处置** | ① 用抓包/DOM 校验请求体里 `remove[]` 是否带命名空间；② 服务端无幻觉余量：`splitMemberId` 只用于**解析**，不用于成员比对；③ 详见附录 C-2 的残留风险 |

### 8.7 `duration=0` 裸条目导致立刻 advance

| 项 | 内容 |
|---|---|
| **现象** | 某首刚播就跳；或进度条长度恒 0 |
| **根因** | 队列条目/曲库行 `duration` 为 0，且代码**不采信设备自报时长**（有设备恒 0 或乱报）⇒ 上报 `duration=0`，推进逻辑按「已到末尾」处理 |
| **代码事实** | 时长解析只认队列/曲库值且有 `> 0` 闸门（`QueueController.ts:1138-1143` 注释「只用曲库/队列项的值，不采信设备自报 duration」） |
| **处置** | ① 修数据（曲库 duration）而不是改播放器；② 判官侧的同类「无基准不杀」原则见 §3.3（`prefetchCache.ts:32`） |

### 8.8 其它高频现象对照表

| 现象 | 最可能位置 | 证据 |
|---|---|---|
| `[group][seek] ... DLNA 2/3 ... sendspin=1` 后成员不同步 | seek 两条独立路径一成一败 | `protocolPlayer.ts:378-390` |
| 组里某台「状态正常但没声」 | 桥失败但没回落 solo cast（违反 MAJ-07） | `protocolPlayer.ts:337-341` |
| 起播很慢（+1.25s） | 混合组 1.75s lead 的**设计代价** | `streamEngine.ts:884-885` |
| 改延迟后 AirPlay 短暂静音 1-2s | 桥重建的**设计代价**，响应里 `rebuilt>0` 可确认 | `groups.ts:152-188` |
| 改了 sendspin 延迟要等半秒多才听出来 | 帧级生效，受设备 `send_ahead` 影响 | `delayCalib.ts:10-12` |
| 群里两台 AirPlay 差几百 ms | 检查各自 `stats.deltaUs`；`gen` 不同 = 有一台重建过 | `bridgeSession.ts:642-658` |
| 组播完一首后再播没声，重启才好 | 查孤儿桥会话（§8.4）与 `activeBridgeRoutes` | `protocolPlayer.ts:471-560` |
| 4G 弱网下整队被跳空 | 死源整队 + skipLimit 触顶 `reportAllUnplayable` | `QueueController.ts:1004-1027` |

---

## 9 验收判据（不依赖人耳）

### 9.1 双端对账（首选判据）

| # | 判据 | 通过标准 | 依据 |
|---|---|---|---|
| A1 | 同一时刻两端 `audible position` 差 | ≤ TOL（建议 150ms；组内同步目标） | 位置派生自内容时间线（`streamEngine.ts:692-697`） |
| A2 | `stats` 逐拍比对 | 同 `gen`、同 `clock`、`deltaUs` 差在噪声级 | `bridgeSession.ts:642-658` |
| A3 | 正数 `late` / `realigned` | 稳态 `late` 不增、`realigned` 不增 | 同上 |
| A4 | `queueMs` 不贴上限 | 稳态远低于上限 | 旧实现贴 8s 硬上限是重连根因（`server.ts:780-782`） |

### 9.2 相对量判据（单端可判，不需要人耳也不需要第二台设备）

| # | 判据 | 通过标准 | 依据 |
|---|---|---|---|
| B1 | 响应落点 ≈ 源端定格值 | 源端在 T 秒定格（pause），目标端恢复后位置 ≈ T | `floorMs` 语义保证拖动/恢复后立刻显示目标值（`streamEngine.ts:687-689`） |
| B2 | 响应非 `null` ⇒ 目标端在落点附近起播 | `pos ≥ 定格值 − TOL` 且 `state=PLAYING` | 起播即落位：起点编进本次 cast（`airplay/protocolPlayer.ts:31-53`） |
| B3 | 播放中位置单调 | 不倒退（时间轴只增） | `streamEngine.ts:894-900` 注释明确「回跳只换内容，时间轴永不倒退」 |

### 9.3 判据的失效条件（避免拿假证据下结论）

| 反模式 | 为什么错 | 正确做法 |
|---|---|---|
| 拿「文件头」做 PCM 互相关 | 量到的是会话起始时刻差，不是稳态 A/V 差 | 取尾窗（§5.5） |
| 拿 cursor 域 ts 直接和 `now` 相减 | 差值是预填深度（240 实测 10.584s），不是延迟 | 先按域归类再相减（§5.1） |
| 用 `queueMs` 小判定「桥没在播」 | `state=live` + `queueMs 4-12ms` 是正常形态 | 看 `gen/deltaUs/late`（`bridgeSession.ts:148`） |
| 用单次 `tick` 下结论 | 2s 一次采样，单点噪声大 | 连看 ≥5 拍，或看 `deltaP95Us` |

---

## 10 回归守卫清单

### 10.1 现状：群组守卫已落地（`check-group-invariants.mjs`，G1~G20，103 条断言）

`backend/scripts/check-group-invariants.mjs`（2026-10-26 新增并挂 CI；v4.8.0 起 G10/G11 改钉成员级、新增 G13；v4.8.4 新增 G16/G17；**v4.11.0 新增 G20「测试延迟」**）。实测运行结果（`node backend/scripts/check-group-invariants.mjs`）：

```
[群组不变量守卫] 103 条断言全部通过;4 项 TODO 缺口已登记(不阻断 CI,见上);1 项已裁定例外(2026-10-26 裁定,勿当 bug 修)
```

| 类别 | 内容 |
|---|---|
| **已通过（G1~G19）** | G1 成员命名空间原样透传 / G2 DLNA 不得入组（后端 kind 校验 + 前端候选过滤）/ G3 起播即落位 / G4 位置基准取真实内容时间线 / G5 单泵（桥侧不得自建选歌）/ G6 换源上限 3 + 负缓存 TTL 统一（`markUnplayable` 读 `negativeTtlSeconds` 配置，默认 2 小时）/ G7 延迟补偿不进 ring 的 `tsUs` / G8 watchdog 走 `qc.resumeActive` / G9 tick 埋点字段仍在 / G10 延迟参数域 ±30s·步进 10·单一源（**v4.8.0 改钉成员级取值口**）/ G11 延迟写路径只走 `delayCalib`（**createGroup 禁播种，成员级默认 0**，不经 `PlayerGroup` 实体与 `persist`）/ G12 重复成员：全量口 `throw`、增量口 `no-op`（语义刻意分叉）/ **G12b** `setMembers` 必须自带重复判定且早于差集过滤（变异 32 条）/ **G13 延迟补偿按成员（v4.8.0）**：取值口按成员 id 查表不串格（`bridgeAnchorShiftUsOf(groupName, deviceId)` / `sendspinDelayUsOfClient`）、select 必须列 `member_delays_json`、写路径落库、**桥内锚点恒 0（G13-b）**、PUT 重建条件覆盖、垫片组值手动口已删(v4.9.1) / **G14 可听前 BUFFERING 瞬态（v4.8.1）**：`audibleStarted` 声明/复位/置位 + `pollCore.buffering` + 四处映射 + fork 兜底（9 条）/ **G15 预取完整性三闸（v4.8.3）**：`attemptOnce` 上游截断对账（`TRUNCATION_TOLERANCE = 0.9`，实收 < 90% ⇒ stalled）+ 判官硬算术下界（`PREFETCH_HARD_MIN_BYTES_PER_SEC = 4000`，装不下期望时长 ⇒ `too-small-hard`） / **G16 正缓存不得盖负缓存（v4.8.4）**：`isNegativeFresh` 单一声明 + `addPlayable` 写前 `if (isNegativeFresh(songId)) return;` + `markUnplayable` 立即 `playableCache.delete(songId)` / **G17 判官中段缓冲兜底（v4.8.4）**：分支内顺序「硬下界 → 中段兜底 → 弱信号」+ 按真实时长用同一把尺子 `icfg.deltaSec` 判死（返回唯一）+ 解析失败 `catch` 保守放行 / **G18 试听片段跨进程判死回传 + 起播前第六闸（v4.8.5）**：`SongUnplayableSink` 类型 + `GroupPump.onUnplayable` 字段 + 判死拍回传、`pumpFor` 装填语义（不传 = 沿用已有）、**未装填不得静默**（告警 + `warnedNoSink` 去重）、IPC `songUnplayable` 事件 + supervisor 分发 + 主进程 `markSongUnplayableInMain` ⇒ `markUnplayable`、childMain 双分支装填、第六闸四条保守条件（已有结论不重复 / 无基准不杀 / 仅网络源 / 判官开）+ 有界等待（`Math.min(9000,…)` < 10s 外层）、先于 `resolvePlayableRow`、预取闸门 0 双闸（同步入口 + doPrefetch 权威版） / **G19 混合组锚点 lead 组级可配（v4.9.0）**：streamEngine 混合组分支用 `mixedAnchorLeadUsOf` 且回退常量 `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US`（唯一表达式）+ 纯桥深锚与非桥分支原样 + delayCalib 读写口/钳制（0~30000·步进 100）/ **消费点绕 cache 直查 db**（子进程 cache 无失效广播，结构性陈旧）/ API GET/PUT 双向 + 新装一致性（CREATE TABLE 直含列；v4.9.2 起无迁移代码，G19-e 禁 ALTER TABLE 回流）/ 前端弹窗 `append-to-body` + step-strictly / **G20 群组「测试延迟」（v4.11.0，13 条）**：样本参数钉死（`mf-delay-test` / 5s / 300s / 16kHz / 20ms）、文件已存在且尺寸正确即复用、songs 行 **upsert**（禁先删后插）、收尾先清引用行再删主行、起测 = 单曲队列 + `playMode="one"`、起播失败回滚现场且异常上抛、三态还原（在播重播补进度 / 暂停再暂停 / 装载未播绝不顺手起播）、无队列 `clear(skipDeviceStop)`、停止后 `activeTests.size === 0` 才删行、两条路由权限+归属+`INVALID_PARAM`、GET delays 回显 `delayTest`、前端按组 id 分表 |
| **TODO 缺口（4，不阻断 CI）** | G1「`airplay:`/`sendspin:`/`dlna:` 前缀常量只有一处定义」、G3「`castLanding.applied` 语义」的命名、G4「位置基准必须取 `contentClock`」、G9「`stats` 的 `w=`/`m=`/`clock=`/`delta` 四字段」。**四条的共同点：都是旧文档口径与现状不符**（这三个名字在代码里不存在，见 §5.1 术语纠偏与附录 B-1/B-3）；守卫的处置是「登记缺口、要求产品侧确认后再改埋点，不由守卫凭空造」 |
| **已裁定例外（1）** | G3：**DLNA 路径**的「先起播再校准 seek」属既定例外；AirPlay 路径仍必须把起点经 `startMs`/`seekSec` 一次编入 |

> ✅ **已挂 CI（2026-10-26）**：守卫不再是「只能手动跑」。`.github/workflows/ci.yml` 里新增了 **`group-invariants-guard`（第 26 个 job）**，位置在 `workflow-paths-guard`（`ci.yml:345`）之后、`audio-output-format-guard`（`ci.yml:372`）之前，step 体就一句 `node backend/scripts/check-group-invariants.mjs`（`ci.yml:362`，仓库根为 cwd，零依赖 node 脚本、只剥注释读源码文本）。文件头守卫清单已补到第 26 条（`ci.yml:110`），第 25 条桥接守卫同步从 14 条更新为 **17 条（⑮⑯⑰）**（`ci.yml:95`、`:107`）。
>
> **不要**再往 `backend/package.json` 加 npm script：CI 直接 `node` 调用，多一层包装只会多一处可能与守卫文件路径脱钩的入口；本地复跑同一句命令即可。`backend/package.json:18` 的 `test:coverage:airplay` 覆盖 `tests/airplay` + `tests/group`，那是**用例覆盖**，不是静态守卫；两者不能互相替代（一处断代码契约、一处断测试覆盖）。

### 10.2 清单底稿（G1~G9）：设计意图与破坏后果

> 本节写于守卫落地前，「现状保护」列当时的取值多为「无守卫」；**实际状态一律以 §10.1 为准**。本表保留价值在「为什么需要这条守卫 / 破坏后会怎样」。

| ID | 不变量 | 钉法建议 | 现状保护（落地前口径） | 破坏后果 |
|---|---|---|---|---|
| **G1** | 成员命名空间**原样透传**：提交、存储、比对三处都必须是整串 | 断言 `applyMemberDelta` 内存在 `removeSet` 精确比较且**不得**出现 `splitMemberId(...).id` 参与成员比对 | 无守卫；仅前端构造正确（`index.vue:952-969`） | 成员删不掉（§8.6） |
| **G2** | DLNA **不得**入组：`assertMembersAvailable` 的 dlna 分支必须 `throw` | 断言该函数内 `kind === "dlna"` 后紧跟 `throw`（正则钉 `DLNA 设备不支持加入群组`） | 无守卫 | 组内出现无共享时间线的成员 |
| **G3** | **起播即落位**：`playMedia` 里起点必须经 `seekSec` 进 cast，不得出现「先 cast 后 seek」 | 断言 `airplay/protocolPlayer.ts` 的 `playMedia` 内不含 `seekAirPlay(` 调用 | 无守卫 | HiVi 第二次 RECORD 挂死（真机 12s） |
| **G4** | 组位置基准取**内容时间线**：`audiblePositionMs` 必须是 `pushed − (cursor − now)` 形态并有 floor/pushed 双向夹取 | 钉 `streamEngine.ts` 该函数的三处边界 | 无守卫 | 开播显示 00:10、位置漂移 |
| **G5** | **单泵、无第二条选歌路径**：桥侧不得出现取流/选源调用 | 断言 `airplay/bridgeSession.ts` + `bridgeChannel.ts` 不含 `fetchWholeSong\|resolvePreferredSong\|spawnDecoder` | 无守卫 | 绕过预取/判完整/跳过 |
| **G6** | 组内换源**上限 3** + 负缓存 TTL 统一（`markUnplayable` 读 `negativeTtlSeconds` 配置、默认 2 小时，`MARK_UNPLAYABLE_TTL_MS` 废除） | 钉 `PREFETCH_MAX_ALT_SOURCES === 3`、`NEGATIVE_TTL_DEFAULT_MS === 2h`、`markUnplayable` 走 `negativeTtlMs`、`MARK_UNPLAYABLE_TTL_MS` 全仓 0 处 | G6（check-group-invariants，5 条） | 无限换源 / 两套 TTL 再度分叉 |
| **G7** | **ring 的 tsUs 不被偏移污染**：`dspDelayUs` 只能出现在 `sendAudio(ts + dspDelayUs, ...)`，不得写进 ring 条目 | 断言 `pushFrame` 入 ring 的 `tsUs` 表达式不含 `dspDelayUs` | 无守卫 | 改延迟后回填错位、桥窗口漂 |
| **G8** | watchdog 恢复走**统一起播路径**：必须 `qc.resumeActive(groupId, baseUrl)`，不得自己拼 cast | 钉 `watchdog.ts` 内存在 `resumeActive(` 且不含 `castToAirPlayDevice(` | 无守卫 | 恢复路径与正常路径语义分叉 |
| **G9** | `airplay-bridge` `stats` **字段保留**：`ev/dev/gen/state/clock/queueMs/late/realigned/driftUs/deltaUs/deltaP95Us/samples/anchorUs/leadUs` 不得删改 | 钉 `bridgeSession.ts` 的 `emitStatsTick` 字段集（字段被删会让排障判据集体失效） | 无守卫 | §9 的判据全部不可用 |
| **G16** | **正缓存不得盖住未过期的负缓存**（《纵身一跃》闸 5）：`isNegativeFresh` 只有一处声明；`addPlayable` 写正缓存前必须判负缓存鲜活性并 `return`；`markUnplayable` 必须立即删正缓存 | 三处静态钉：声明唯一性 + `addPlayable` 函数体内拦截行 + `markUnplayable` 函数体内 `playableCache.delete(songId);` | G16（check-group-invariants，3 条）+ 竞态用例 `streamFallbackNegativeShadow.test.ts`（变异验证：摘任一处 ⇒ 对应用例红） | VIP 试听源直链 206 可解析 ⇒ 正缓存盖负缓存 ⇒ 判跳失效，照播 60s |
| **G17** | **判官中段缓冲兜底**（《纵身一跃》闸 4）：too-small 分支内必须「硬下界 → 中段兜底 → 才落弱信号」，中段兜底按真实时长用主路径同一把尺子判死，解析失败 `catch` 保守放行 | 钉三段 `indexOf` 顺序 + 段内 `expectedSec - d > icfg.deltaSec` + 判死返回串唯一 + `catch {` 存在 | G17（check-group-invariants，3 条） | `minAudioKB` 调大（如 240 的 2048）后所有 mp3 落 too-small ⇒ 32kbps 地板装得下 ⇒ 弱信号放行，残缺源永不判死 |

**优先级建议**：G3、G5、G7 是「静默错」（不报错但听感/时间线错），应先钉；G1、G2 是边界拒收，风险中等；G4、G8、G9 属结构性保护。

---

## 11 踩坑录（被推翻的旧结论）

### 11.1 「DLNA Stop 会误杀同 host 的 AirPlay 输出」

- **旧结论**：DLNA 与 AirPlay 是同一台物理设备的两个身份，可以随便分别控制。
- **现实**：同 host 下对 DLNA 下 Stop / 音量会连带影响该 host 的 AirPlay 输出。现行缓解：① AirPlay 音量优先走**同 host 的 DLNA RenderingControl 转发**，避免两条控制链互相打架（`airplay/control.ts:543-545` 的 `dlnaPeerOfAirPlay` 分支 + `setAirPlayVolume` `:1177`）；② 桥占用设备与 native cast **互斥**，owner=bridge 时直接拒绝 native cast（`control.ts:836-839`）。
- **教训**：控制链的「同一台设备两个身份」必须先判定身份归属，再选控制通道。

### 11.2 「桥恒晚 sendAhead」

- **旧结论**：桥收到的 tsUs 可以直接当可听时刻用。
- **现实**：ring 的 tsUs 是**内容时间线**，比墙钟超前一个预填深度（240 实测 10.584s）；直接把 cursor 域 ts 投给桥 ⇒ 指令超前 10.584s ⇒ 桥队列撞 8s 硬上限 ⇒ 重连风暴。
- **现行口径**：交付时 `ts' = ts − commonSendAheadUs()`，且投递窗口按**原始 ts 域** `[now + FLOOR + ahead, now + HORIZON + ahead]` 判定（等价于换算后域整体 +ahead）—— 注释特别写明「若窗口仍按原始 ts 判定、交付时再减 sendAhead，首帧 ts' 会落到 now+1.0s < RAOP 可达线 now+1.05s ⇒ 必然 self-anchor 2.5s」（`server.ts:790-795`）。
- **教训**：域变换只能做一次，且要在同一次判断里完成。

### 11.3 混组 anchor lead：从 `min(sendAhead, 800ms)` 抬到 1.75s（契约反转）

- **旧契约**：混合组为了「直连成员时间线零跳变」，让 lead 回落 800ms 截断。
- **新契约**：混合组必须抬到「桥投递下沿 + 一个补投周期」= 1.75s，否则每首歌开头丢 1s（真机 2026-10-26）。
- **代价被显式接受**：每首歌起播多等 ~1.25s，全组一致；**仍不是** cold 深锚 4.5s，因为直连 esp32 不承受秒级跳变（`streamEngine.ts:879-885`）。
- **教训**：这里两个目标（直连零跳变 / 桥不丢头）本质冲突，最终选择了「等得起，不能丢」—— 这类取舍必须写进文档，否则下一个人会「优化」回去。

### 11.4 跨口径对比作废

- **旧做法**：拿「会话起始时刻差」「首包时间差」当 A/V 偏差证据。
- **结论**：全部作废。有效的只有：同一域内的差值（`deltaUs`）、尾窗互相关、以及 `pos ≥ 定格值 − TOL` 这类相对量判据（§9.3 反模式表）。
- **教训**：先声明「这个数值属于哪个时钟域」，再决定能不能相减。

### 11.5 顺带记两条「注释与代码不一致」的历史残留

| 残留 | 现状 | 证据 |
|---|---|---|
| 延迟范围注释写 ±2000，常量是 ±30000 | ✅ 已修复（注释已改成 ±30000）；口径始终以常量为准 | `delayCalib.ts:3`、`:41` vs `:20-21` |
| 旧文档里的 `resync` / `clamped` 字段名 | 现行 `stats` 用 `realigned` / `late`，没有 `clamped` | `bridgeSession.ts:642-658` |

### 11.6 「接续是泵内部的事，组起播侧不用管」

- **旧结论**：接续只在 `pushLoop` 里判，`playGroupCore` 只要照着 `continuityReady()` 的结果走就行。
- **现实**：起播侧的 `interrupted` 判据本身就是接续的**否决权**。旧写法 `interrupted = pump.active`
  在「自然播完但 `pushLoop` 还没退出」的 **~350ms** 窗口内为真 ⇒ 组起播判不接续 ⇒ `clearPlayback()`
  清空 ring，而泵仍按 `contig` 锚点把新曲首帧放进一条已不存在的时间线（now+33.3s）⇒ 全组断粮
  3 分钟，两台桥一起静音（240，2026-11-24 17:26）。
- **现行口径**：`interrupted = pump.active && !pump.naturalEnded`（`sendspin/playerCore.ts:482`）；
  非接续分支还必须 `pump.dropContinuityHandover()`（`:512`）撤回接续承诺。详见文末增补 §G-2。
- **教训**：组级「起播一次」的动作里，任何一句状态判据都可能是否决上游不可逆决定的一票。

### 11.7 「自动换歌与手动切歌在泵看来是一回事」

- **旧结论**：只要泵还在跑（`active`）就说明这次起播是手动打断，天然不该接续。
- **现实**：自然播完时 `endedNaturally = contentEnded && !truncated` 已经置位（`streamEngine.ts:2186`），
  但 `pushLoop` 收尾后 `running` 仍为 true；`QueueController` 的 auto-advance 这时还在路上。
  区分二者靠 `GroupPump.naturalEnded` getter（`streamEngine.ts:720-722`）。
- **教训**：「谁在读状态」必须先问「这个状态在生命周期哪一段为真」，不能只看布尔值名字。

### 11.8 「按成员补偿扩投递视界，可以治负补偿设备的持续追发」

- **旧结论**：iEAST（补偿 −500ms）要提前出声 ⇒ 需要更早拿到料 ⇒ 把它的投递视界按 `|shift|` 放大。
- **局部证据（真实）**：`c4190985` 上线后 iEAST `inQ` 75ms→3175ms、`late` 39410→3。
- **为何仍被推翻**：同一组不同成员从此拿到**不同的投递视界** ⇒ 「同一时刻各成员包里的内容相同」
  这条组级不变量被打掉；现场 `newgenSkip` 7~9 万帧、`cursor-jump` 31 次，比原症状更糟，
  因而 `53f7c8c2` 整条 revert。
- **现行口径**：投递视界**全组一致**；成员补偿只落桥会话锚点（`airplay/control.ts:406`
  `bridgePrepare.anchorShiftUs`），`bridgeDeliveryShiftUs` 在 sync 组时间线开启时**恒 0**
  （`sendspin/server.ts:1798-1802`）。

### 11.9 「`inQueueMs` 当缓冲深度 / 父侧也按 backlog 做水位伺服」

- **旧结论**：`inQueueMs` 2.6s = 设备缓冲 2.6s；父侧按 backlog 伺服能让水位更稳。
- **现实**：`inQueueMs` 里含对齐器补入的静音（同一段 `insertedFrames=117866` ≈2.67s），
  forceNow 语义下设备「到包即播」，lead 拉长不转化为缓冲；父侧伺服与子进程 `startRingDrain`
  打架（**inQ 875↔5650** 振荡 ⇒ 可闻卡顿）。
- **现行口径**：真实提前量看 `deltaUs`；父侧只把 ring 填到投递上沿，水位由子进程按设备 inQ 伺服
  （`sendspin/server.ts:1551-1556`）。

---

## 12 代码地图

### 12.1 行为 → 文件:函数（≈行号）

> 行号为 **2026-10-27 基线 v4.8.1（`191c19b`）实测**（`index.ts` / `protocolPlayer.ts` / `delayCalib.ts` 178 行——v4.8.0 重写为按成员）。函数体长短会随修复变化，**函数名是稳定锚点，行号是快照**——对不上时以函数名为准，顺手更新本节。函数体长短会随修复变化，**函数名是稳定锚点，行号是快照**——对不上时以函数名为准，顺手更新本节。

| 要查的行为 | 位置 |
|---|---|
| 组成员模型 / 增删 / 持久化 | `services/group/index.ts:GroupManager`（`:98` Map、`:165` createGroup、`:216` setMembers、`:239` applyMemberDelta、`:268` deleteGroup、`:387` persist） |
| 成员 id 解析（命名空间） | `services/group/index.ts:31 splitMemberId`（`:49` 裸 id ⇒ dlna） |
| 成员在线判定（单一真相源） | `services/group/index.ts:299 resolveMemberStates` → `:303 resolveMembers` → `:322 resolveSendspinMember` |
| 成员合法性校验（DLNA 拒收，**只作用于新加入的差集**） | `services/group/index.ts:361-385 assertMembersAvailable`（`:366` 重复判定、`:382-383` dlna 抛错）；调用点 `:167` 全量、`:228` 只校验 `newOnes`、`:260` 只校验 `added` |
| owner 权限（admin 恒真） | `services/group/index.ts:140 isOwnedBy` |
| 组起播路由决策 | `services/group/protocolPlayer.ts:313 playMedia`（路由快照 `:322-324`、`activeBridgeRoutes.set` `:342`） |
| 桥路由准备/拆除/登记 | `services/group/protocolPlayer.ts:289 prepareBridgeRoute`、`:278 teardownBridgeRoute`、`:25 activeBridgeRoutes` |
| 桥成员加入/摘除 | `services/group/protocolPlayer.ts:38 bridgeJoinMember`（泵侧 sync 失败回滚 `:56-67`，throw `:66`）、`:74 bridgeLeaveMember`、`:99 rebuildBridgeRoutes` |
| 传输指令扇出（含 setVolume 例外） | `services/group/protocolPlayer.ts:226 fanOut`（桥占用过滤 `:234`、setVolume 例外 `:235-243`）、`:265 spinOp` |
| 桥路由泄漏兜底（D1） | `services/group/protocolPlayer.ts:346-361`（全成员 cast 失败 ⇒ `:354` 先 `teardownBridgeRoute()`、异常只 warn，`:360` 再抛原始错误） |
| 组成员分组（dlna/airplay/spin） | `services/group/protocolPlayer.ts:138 splitGroupMembers` |
| 在线集合 | `protocolPlayer.ts:155 getOnlineSendspinIds`、`:168 getOnlineAirplayIds`、`:207 getOnlineMemberIds` |
| leader | `protocolPlayer.ts:182 getGroupLeader`、`:219 getGroupLeaderDeviceId` |
| 组状态派生 | `protocolPlayer.ts:397 pollState`、`:443 getGroupStatus` |
| 桥孤儿对账 | `protocolPlayer.ts:517 startBridgeRouteReconciler`、`:544 reconcileBridgeRoutesOnce`、`:596 reapOrphan`（调用点 `:564`/`:582`） |
| 悬挂/恢复 | `services/group/watchdog.ts:44-119 runGroupWatchdogTick`（悬挂 `:71-81`、恢复 `:82-112`） |
| 延迟读写/缓存/映射（v4.8.0 按成员） | `services/group/delayCalib.ts`（178 行）：`:77 getMemberDelays`（返回新建对象）、`:97 getMemberDelayMs`、`:113 setMemberDelay`（内存先更新再落库）、`:102 getTrackLeadMs`、`:51 clampGroupDelayMs`、`:58 parseMemberDelays` |
| HTTP 接口 | `routes/api/groups.ts`（`:24` GET 列表、`:32` POST、`:47` PUT、`:84` 增量成员、`:107` GET delays、`:124` PUT delays、`:158` DELETE） |
| 设备侧成员对齐 | `routes/api/shared.ts:670 alignGroupMembers` |
| 组 PCM 生产 | `services/sendspin/streamEngine.ts:699 pushLoop`、`:692 audiblePositionMs`、`:886-893` 起播 lead |
| 组公共 send_ahead | `services/sendspin/group.ts:76 computeCommonSendAhead`、`:47 DEFAULT_MIN_BUFFER_MS` |
| sendspin 下发（含组延迟） | `services/sendspin/server.ts:1479`（逐拍）、`:1607-1610`（迟到回填）、`:433 groupDelayUs`、`:1387 sendspinDelayUs` |
| 桥投递（窗口化） | `services/sendspin/server.ts:784 backfillBridge`、`:826 ensureBridgePushTimer`、`:842 bridgePushTick`、`:868 deliverBridgeWindow`、`:899 onBridgeHandleRemoved`、`:905 onBridgesCleared` |
| 桥投递参数 | `services/sendspin/constants.ts:79/85/88/96/98` |
| 桥帧协议 / socket | `services/airplay/bridgeChannel.ts`（头 `:1-16`、`FRAME_TYPE` `:36`、`encodeFrame` `:58`） |
| 桥会话（锚点/推流/统计） | `services/airplay/bridgeSession.ts:496 maybeBeginStream`、`:198 planBridgeAnchor`、`:622 emitStatsTick` |
| 桥锚点数学 | `services/airplay/bridgeMath.ts:76 computeBridgeAnchors`、`:132 bridgeStartLeadUs`、`:37(rates) BRIDGE_WARM_START_LEAD_US` |
| 桥准备（含组延迟注入） | `services/airplay/control.ts:296 bridgePrepareDevice`、`:319 anchorShiftUs` |
| 起播即落位 | `services/airplay/protocolPlayer.ts:31 playMedia`、`control.ts:173 withPlaybackOffset`、`:554 setStartPosition`、`:826 castToAirPlayDevice` |
| 音量控制链 | `services/airplay/control.ts:1177 setAirPlayVolume` |
| 队列推进/跳过 | `services/player/QueueController.ts:962 playCurrent`、`:854 judgePlayable`、`:417 resumeActive`、`:1138` 时长解析 |
| 预取与判官 | `services/source/prefetchCache.ts:166 judgePrefetchedBuffer`、`:477 attempt`、`:605 listPrefetchCandidates` |
| 换源验活 | `services/source/preferredSource.ts:34 resolvePreferredSong` |
| 负缓存 TTL | `services/source/online/streamFallback.ts:58-65`、`:537 markUnplayable` |
| 前端群组页 | `frontend/src/views/Groups/index.vue`（候选 `:940-975`、延迟 UI `:454`/`:490`/`:714`/`:1051`/`:1062`/`:1085`） |

### 12.2 表 → 代码

`player_groups` `db/schema.ts:366-382` · `group_queues` `:384-396` · `sendspin_device_state` `:518-530` · 延迟列迁移 `db/index.ts:790-808`。

---

## 附录 A 常量速查

| 常量 | 值 | 位置 |
|---|---|---|
| `DEFAULT_GROUP_VOLUME` | 20 | `services/group/index.ts:50` |
| `GROUP_NAME_MAX` | 50 | `services/group/index.ts:88` |
| `GROUP_DELAY_MIN_MS` / `MAX` | -30000 / 30000 | `services/group/delayCalib.ts:23-24` |
| `GROUP_DELAY_STEP_MS` | 10 | `delayCalib.ts:26` |
| watchdog `TICK_MS` | 10_000 | `services/group/watchdog.ts:17` |
| `BRIDGE_RECONCILE_GRACE_MS` | 55_000 | `protocolPlayer.ts:481` |
| 对账间隔 | 60_000 | `protocolPlayer.ts:484` |
| `BRIDGE_PUSH_TICK_MS` | 250 | `sendspin/constants.ts:79` |
| `BRIDGE_PUSH_HORIZON_US` | 4_000_000 | `sendspin/constants.ts:86` |
| `BRIDGE_PUSH_FLOOR_US` | 2_500 * 1000 | `sendspin/constants.ts:100` |
| `BRIDGE_CONTINUITY_MAX_WAIT_US` | **45_000**（2026-11-24 由 35000 抬高，与泵背压 30s + 投递视界 ≈5.5s 同源） | `sendspin/constants.ts:148` |
| `BRIDGE_CONTINUITY_STALE_US` | 15_000（接续点「太旧」阈值，二次复核唯一判据） | `sendspin/constants.ts:151` |
| `PUMP_LOOKAHEAD_DEFAULT_US` | 30_000_000（泵背压 = 内容前沿超前最落后消费游标的上限） | `sendspin/contentDemand.ts:95` |
| `BRIDGE_FEED_CAP_US` | 5_000_000（父侧投递视界，另 + `ahead`；8s 已两次证伪） | `sendspin/server.ts:1493` |
| `mixed_anchor_lead_ms` 默认 | 5_000（NULL/0 = 自动） | `group/delayCalib.ts`（`BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US` 已随 4.9.0 组级配置移除） |
| `BRIDGE_BACKFILL_MAX_US` | 6_000_000 | `sendspin/constants.ts:157` |
| `DEFAULT_MIN_BUFFER_MS` | 800 | `sendspin/group.ts:47` |
| `BRIDGE_WARM_START_LEAD_US` | 2_500_000 | `airplay/rates.ts:37` |
| `FRAME_HEADER_SIZE` / `MAX_PAYLOAD_BYTES` | 28 / 1 MiB | `airplay/bridgeChannel.ts:32-34` |
| `STREAM_BUFFER_HEAD_WAIT_MS` | 8000（env 覆盖上限同值） | `routes/rest/index.ts:2104`、`:2116` |
| `PLAYABLE_TTL_DEFAULT_MS` | 1h | `streamFallback.ts:58` |
| `NEGATIVE_TTL_DEFAULT_MS` | 2h（2026-10-27 统一，原 45s；`negativeTtlSeconds` 插件配置可覆写） | `streamFallback.ts:59` |
| `TRANSIENT_BACKOFF_DEFAULT_MS` | 5s | `streamFallback.ts:60` |
| `TRUNCATION_TOLERANCE` | 0.9（上游截断对账容差，实收 < cl×0.9 ⇒ stalled） | `bufferedFetch.ts` |
| `PREFETCH_HARD_MIN_BYTES_PER_SEC` | 4000（32kbps 地板，判官硬算术下界） | `prefetchCache.ts` |
| `PREFETCH_MIN_AUDIO_BYTES` | 64KB（**中段兜底的解析下限**，与可调的 `minAudioKB` 无关——够解析才谈得上判时长） | `prefetchCache.ts:223` |
| `prefetchMinAudioBytes()` | = `prefetch.settings.minAudioKB` × 1024（**可调**，默认 64KB；240 实例 = 2048KB） | `prefetchCache.ts` |
| `PREFETCH_MAX_ALT_SOURCES` | 3 | `prefetchCache.ts:96` |
| `prefetch.settings.entryTtlSec` | 600s（可调 60~3600） | `prefetchConfig.ts` |
| `PREFETCH_INTEGRITY_DELTA_SEC` | 15 | `prefetchCache.ts:109` |
| `PREFETCH_INTEGRITY_DELTA_SEC_BITRATE` | 80 | `prefetchCache.ts:119` |
| `PREFETCH_MIN_AUDIO_BYTES` | 64 KiB | `prefetchCache.ts:111` |
| `prefetch.settings.budgetRatio` | 0.5（可调 0.1~1） | `prefetchConfig.ts` |
| `PREFETCH_ASSUMED_BYTES` | 30 MB | `prefetchCache.ts:91` |
| cast 超时 | 30s | `QueueController.ts:1079-1095` |
| 判可播超时 | 10s | `QueueController.ts:1015-1020` |

---

## 附录 B 文档推断被代码推翻的点

> 本表记录「设计文档/口头约定/历史报告里的说法」与当前代码不符之处。**一律以代码为准。**

| # | 文档/旧结论的说法 | 代码事实 | 结论 |
|---|---|---|---|
| B-1 | 组泵有一条叫 `contentClock` 的对象，成员位置基准取 `contentClock`（旧称，代码中不存在） | 全仓 grep `contentClock` / `contentSec` / `contentEpoch` **零命中**。实际符号：桥侧首帧 `firstFrameTsUs`（`bridgeSession.ts:301-302`、`:402-403`）、锚点 `firstFrameTsUs + anchorShiftUs`（`:209`）、组内时间戳基线 `deliveredByGroup + jumpUs`（`sendspin/server.ts:1454-1467`）、位置深度 `cursorUs − nowUs()`（`streamEngine.ts:692-697`） | 「取 contentClock」的正确落地 = 取**组内时间戳基线**而非会话时长；代码里没有这个名字，写文档必须双写真实符号（见 §5.1 术语纠偏） |
| B-2 | 桥侧有一个类叫 `BridgeRing` | 仓库内**不存在** `BridgeRing`。等价物是组泵的 ring 容器 `recentByGroup`，键为 `encoderKey("pcm", 100)` | 谈「桥读 ring」时指 `server.ts:787` 的 `recentByGroup` |
| B-3 | cast 结果里有 `castLanding.applied` 字段，语义 = 起点真编进这次 cast 且 cast 成功（旧称，代码中不存在） | 仓库内**不存在** `castLanding`。现行实现：`seekSec` 进 `AirPlayCastOptions` → `withPlaybackOffset` 注入 `timeOffset` → `player.setStartPosition(seekSec)`；`castToAirPlayDevice` 返回 `{mediaUri}`，**不返回落位标志** | 判「落位是否生效」只能靠：①请求里 `seekSec` 存在 ②`[AirPlay][cast] ... seek=Ns` 日志 ③起播后位置 ≈ 目标值（`control.ts:492`、`:515`、`:554-556`、`:826-845`） |
| B-4 | 组状态在桥播放期间恒 STOPPED/位置 0 是「组不支持」，需专门字段 | 已在代码中修掉：桥占用且组内有 sendspin 时从组泵派生（`protocolPlayer.ts:379-406`、`:437-452`） | 该问题**已关闭**，不要按旧文档判断 |
| B-5 | 延迟补偿范围 ±2000ms | 常量是 ±30000ms；早期 ±2000 只出现在过时注释里，**注释已于 2026-10-26 改为 ±30000**（`delayCalib.ts` 文件头与 `clampGroupDelayMs` docstring） | 以 ±30000 为准 |
| B-6 | 桥 `stats` 有 `resync` / `clamped` 字段 | 现行字段：`late`（=`bridgeLateCount`）、`realigned`、`driftUs`、`deltaUs`、`deltaP95Us`、`samples`、`anchorUs`、`leadUs`、`queueMs`、`maxQueueMs`、`state`、`gen`、`clock`。**没有** `resync`，**没有** `clamped` | 排障按 `bridgeSession.ts:642-658` 的字段集 |
| B-7 | 组成员可以包含 DLNA | 2026-10-24 起禁止：`assertMembersAvailable` 直接抛错（`index.ts:382-383`），DLNA 仅历史数据可解析；2026-10-26 起该检查**只作用于新加入的差集**（历史 DLNA 成员不再让整组锁死，见 §1.4） | 见 §1.4 |
| B-8 | 客户端可以只传裸 deviceId，服务端会自动补前缀 | 不补。成员比对是整串精确匹配（`index.ts:247-249`、`:253`），裸 id 的 remove 是静默 no-op | 见 §1.3、§8.6 |
| B-9 | 混合组 lead 可以沿用 800ms 截断（「为了直连零跳变」） | 已被推翻：混合组固定 1.75s（`streamEngine.ts:886-889`），因为 800ms < 桥窗口下沿 1.5s ⇒ 每首开头丢 1s | 见 §7.1、§11.3 |

---

## 附录 C 发现的代码缺陷 / 口径不一致（逐行状态列为准）

| # | 位置 | 问题 | 影响 | 建议 |
|---|---|---|---|---|
| C-1 | `services/group/delayCalib.ts` vs `GroupManager.persist` | `setMemberDelay` 直接 `db.update(player_groups)` 写 `member_delays_json`，绕过 `GroupManager.persist` | ✅ **已随 v4.8.0 消除**：`PlayerGroup` 实体上的延迟字段已删除（只剩 JSON 列），不存在第二个可读脏值的内存镜像；读路径全部走 `delayCalib` 缓存 | 无 |
| C-2 | `services/group/index.ts:227-237` | `applyMemberDelta` 对「remove 一个不在组内的 id」静默 no-op（不报错、不回执），`add` 已在组内同样静默 | 客户端若剥前缀，移除会**静默失败**，与历史 bug 同症状 | 返回 `ignored: string[]`；或 remove 未命中时 warn 日志 |
| C-3 | `services/group/delayCalib.ts:3`、`:41` | 注释写「范围 ±2000 / 钳制到 ±2000ms」，常量实际 ±30000（`:20-21`） | 注释误导，易被当真相引用 | ✅ **已修复（2026-10-26）**：`:3` 与 `:41` 均已改为 ±30000 |
| C-4 | `services/group/watchdog.ts:89` vs `services/group/protocolPlayer.ts:427`/`:445`/`:455-456` | watchdog 判「已在播则跳过恢复」用的是 `state === "PLAYING" \|\| state === "PAUSED_PLAYBACK"`，而 `getGroupStatus` 只产出 `PLAYING` / `PAUSED` / `STOPPED`（`PAUSED_PLAYBACK` 是 DLNA 设备口径，不是组口径） | **`PAUSED` 分支永不命中**：用户手动暂停后成员回归，恢复流程仍会跑 `resumeActive` + `alignDeviceToPosition`，可能与用户的暂停意图冲突 | 组口径统一为 `PAUSED`；或在 `getGroupStatus` 里对 DLNA leader 保留 `PAUSED_PLAYBACK` 并同步两处 |
| C-5 | `services/sendspin/server.ts:852-853` | `bridgePushTick` 的 per-bridge 循环内，拿到空 ring 时用 `return`（应是 `continue`） | 语义上等价（ring 对所有桥相同），但会让「后续桥」在本轮被跳过；也与「单桥失败不连累其他桥」的注释风格不一致 | 改 `continue`，或把 ring 取到循环外但仍留在 try 内 |
| C-6 | `routes/api/groups.ts` | ~~PUT 先读库再判存在~~ | ✅ **已随 v4.8.0 消除**：现行 PUT（`:129-188`）先判 `gm.get(id)` 存在（404），再 `getMemberDelays(id)[memberId]` 取 before | 无（已落地） |
| C-7 | `backend/scripts/check-group-invariants.mjs` | ~~群组维度零守卫~~ | **已关闭（2026-10-26）**：`check-group-invariants.mjs` 覆盖 G1~G19（含 G12b）共 **83** 条断言（v4.8.0 起 G10/G11 改钉成员级 + 新增 G13；v4.8.1 新增 G14；v4.8.3 新增 G15；v4.8.4 新增 G16/G17；v4.8.5 新增 G18；v4.9.0 新增 G19） + 4 项 TODO 缺口登记，已挂 `ci.yml` 第 26 个 job（`group-invariants-guard`，`ci.yml:356/362`）。剩余的 4 项命名类缺口见 §10.1「TODO 缺口」行，属产品侧确认后再改埋点 | 无（已落地）；新增群组不变量请在该脚本里加 G 编号，不要另起脚本 |
| C-8（✅ **已修复（v4.7.x 暖复用）**） | `services/group/protocolPlayer.ts:320-324` | **每首歌无条件拆建桥路由**：`playMedia` 里先 `await teardownBridgeRoute()`（`:321`）再 `prepareBridgeRoute(apOnline)`（`:324`）—— 切歌并不改变成员构成，但每次都要 TEARDOWN + 新 SETUP | ①切歌时多一次桥会话重建（AirPlay 侧听感为一次重锚/短暂静默）；②新会话必然走一次 `pushInitialVolume(player, deviceId)`（`bridgeSession.ts:374`）**重推音量**；③放大单会话设备（HiVi）二次 RECORD 挂死风险 | 建议：成员集合与桥参数未变时复用既有桥路由，仅在「成员变化 / 延迟变化 / 锚点不可达 / 健康检查失败」时重建。**已修复（v4.7.x）**：`routeReusable` 判据（`group/protocolPlayer.ts:437-443`）—— spinOnline>0 且既有路由与目标一致时沿用旧路由与 token，不再每首拆建；守卫 G13「桥路由暖复用」两条断言钉死。保留本行记录历史根因 |
| C-9（待排期） | 全仓 | 成员命名空间前缀字面量**散落 30+ 处**（`services/playerRate.ts:296/316/317`、`services/player/QueueController.ts:34/36/37`、`services/playTarget.ts:74`、`services/dlna/announce.ts:51/74/78`、`services/peer.ts:664-667`、`services/sendspin/playerCore.ts:71`、`routes/api/peers.ts:309` …），没有单一常量源 | 改前缀/加 kind 时要逐处改，漏一处就是静默不匹配（历史 bug 同族） | 建议抽 `MEMBER_NAMESPACE` 常量并全量替换；因涉及 player/airplay/dlna/peer 四层且部分串被守卫正则钉定，需独立 change-set + 守卫同步更新，不宜与本次群组改动混做 |
| C-10（**已修复（commit 前）**） | `services/airplay/childMain.ts:119-130` | **修复前**：子进程 `setVolumeDb` 只调 `runtime.setVolumeDb(deviceId, db)`，作用面是 **native runtime**（`sessionRuntime` 的会话表）；桥占用设备的会话在 `BridgeSessions` 里、**不在** runtime 表中 ⇒ 播放中改音量对桥设备恒落空 | **修复后回落链（现行代码）**：主进程 `control.ts:1226 applyVolumeDb` → `rpcFireAndForget(supervisor,"setVolumeDb",{deviceId,db})`（`control.ts:1228`）→ 子进程 `childMain.ts:119-130`：先 `runtime.setVolumeDb(...)`（`sessionRuntime.ts:372` 返回 **boolean**）取 `ok`（`:127`），`ok===false` 时 `bridgeSessions.setVolumeDb(deviceId, db)`（`:128`）→ `BridgeSessions.setVolumeDb`（`bridgeSession.ts:833-838`，遍历会话 `s.setVolumeDb(db)` `:836`）→ `BridgeSession.setVolumeDb`（`bridgeSession.ts:773-778`）→ `this.player?.setVolumeDb(db)`（`:775`） | **状态**：播放中音量变更已能落到桥 player；设计说明见 `bridgeSession.ts:770` 的注释。桥侧仍只在会话建立时 `pushInitialVolume`（`:374`，重连路径另一次 `:586`）拿初始音量 —— 那只是「建会话时对齐一次」，不再限制播放中变更 |

---

## 附录 D 一分钟排障决策树

```
组播不出声
├─ 有 sendspin 成员吗？
│   ├─ 有 → 看 [airplay-bridge] tick 是否存在
│   │        ├─ 不存在 → 桥没建起来：查 [group][bridge] prepare 失败 → 该台应回落 solo cast
│   │        │            若「状态正常但没声」= MAJ-07 被破坏（protocolPlayer.ts:337-341）
│   │        └─ 存在 → 看 gen / deltaUs / late / queueMs
│   │                 ├─ late 持续涨 → lead 不足（§7.1）
│   │                 ├─ queueMs 贴上限 → 投递过猛（回退到窗口化逻辑）
│   │                 └─ 都正常但 AirPlay 无声 → 查 initial volume / setVolume 扇出（§8.3）
│   └─ 没有 → 纯 cast 路径：查每台 [AirPlay][cast] seek=? / 30s 超时
└─ 组状态不对（位置 0 / 恒 IDLE / 恒 STOPPED）
    ├─ 恒 IDLE 且连跳 → 是否走了 BUFFERING 之外的路径（§8.1）
    ├─ 位置 0 → leader kind 是什么？桥占用 airplay 必须从泵派生（§8.5-A）
    └─ 恒 STOPPED → 同上；再查 activeBridgeRoutes 是否登记（对账器会摘孤儿）
```

---

*（本文档为纯文档产出，未修改任何代码。事实基线见文首「代码基线」；如代码变动，请以 `文件:行号` 重新核对后更新本文。）*


---

## 附 E v4.9.3 增补(方向 A,2026-10-28)

> 正文各章保持 v4.8.x 事实;与正文冲突处以本节为准(代码为准)。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| E-1 | 纯 AirPlay 组强制走桥(方向 A) | playMedia 路由条件由「spin>0」改为「ap>0」:组内有在线 AirPlay 成员即 prepareBridgeRoute,不再要求组内有 sendspin 成员;暖复用判据同步改 ap 集合比对 | group/protocolPlayer.ts playMedia(routeReusable/bridgeRoute) |
| E-2 | 纯 AP 桥组照常起组泵 | 泵是桥唯一 PCM 源:spin job 条件改「spinOnline>0 ‖ bridgeRoute」;sendspin 组 playMedia 空成员+带桥规格放行(不再抛「无在线 sendspin 成员」) | group/protocolPlayer.ts jobs;sendspin/protocolPlayer.ts playMedia |
| E-3 | 纯 AP 桥组传输/音量/状态派生 | spinOp 对「无 spin 成员但有活跃桥路由」照常落泵(暂停/恢复/seek/音量/停);pollState 与 getGroupStatus 的「leader=airplay 且 isBridgeOwned」分支不再要求组内有 sendspin 成员(否则 solo 视图恒空 → 恒 STOPPED → idle_early 无限重启) | group/protocolPlayer.ts spinOp/pollState/getGroupStatus |
| E-4 | 纯 AP 桥组不回收 | reclaimSendspinOrphans 跳过 hasBridges() 的组(members=0 不是孤儿),回收即桥断粮静默 | sendspin/index.ts reclaimSendspinOrphans |
| E-5 | 同 host DLNA 互斥豁免细化 | bridgeOwners 升级 deviceId→{token,groupId};stopAirPlaySessionsForHost 对桥占用设备:组存在且设备仍是成员(含 prepare 窗口)⇒ 豁免(接管语义);组已解散/设备已移出 ⇒ 孤儿,bridgeStopDevice 回收;无组上下文守旧豁免 | airplay/control.ts(stopAirPlaySessionsForHost/registerBridgeOwner/bridgeOwnerGroupOf);group/protocolPlayer.ts isGroupBridgeSessionAttached |
| E-6 | 桥会话初始音量 = 组落库值 | prepareBridgeRoute 取 player_groups 落库值随 bridgePrepare.initialVolume 下发;pushInitialVolume 优先用之(0→-144dB),无组上下文才回落设备落库值 —— 流转/起播绝不把成员设备旧音量带给接收端;运行时变更仍走 fanOut setVolume → setAirPlayVolume | group/protocolPlayer.ts;airplay/control.ts;ipcProtocol.ts;childMain.ts;bridgeSession.ts |
| E-7 | 纯 AP 桥组锚点 lead(核实,无改码) | 深锚分支判据是运行时 hasBridges()/hasDirectMembers():纯 AP 桥组 hasBridges=true、hasDirectMembers=false → 自动落入纯桥深锚 bridgeStartLeadUs 分支,不落入 min(aheadUs,ANCHOR_SAFE_LEAD_US) | sendspin/streamEngine.ts anchorLead;sendspin/server.ts hasBridges/hasDirectMembers |


---

## 附 F v4.9.4 增补(桥 prepare DLNA settle,2026-10-28)

> 已随 v4.15.3 发版(2026-11-25);曾仅热补丁(240)。与正文冲突处以本节为准。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| F-1 | 桥 prepare 冷建补 DLNA settle | 根因:DLNA Stop 后 ~500ms 内即建 RAOP 会话,MUZO/HiVi 固件还在切输入 ⇒ RTP 全送达但设备不渲染(240 日志:28093 chunks / 230.5s, loss=0, 无声),且 warm-reuse 复用同一哑会话无法自愈。修复:bridgePrepareDevice 冷建(缺省)时对同 host 有 DLNA peer 的设备复用 `yieldSiblingDlnaForAirPlay`(①冻结 DLNA 队列字面形态→②SOAP Stop withDeadline→③wasActive 时轮询 STOPPED+300ms 宽限)再放行建会话;互斥保持单一实现(守卫 R1/R3 钉定,无第二份 stopDevicePlayback) | airplay/control.ts bridgePrepareDevice |
| F-2 | warm 复用不等待 | prepareBridgeRoute 按「同 token 沿用 = warm」判定:`settleDlna: !prevSpec` —— warm 路径 DLNA 早已让位,不拖慢快路径;bridgeJoinMember/rebuildBridgeRoutes(冷建)缺省 settle | group/protocolPlayer.ts prepareBridgeRoute |
| F-3 | 同组遗留 DLNA 成员防自杀 | 历史遗留组内 `dlna:<peer>` 若与该 AirPlay 同组,不 settle(组自己正要让它出流);新组本就禁 DLNA 入组,该分支只护遗留组 | airplay/control.ts bridgePrepareDevice(动态 import group/index 判成员) |
| F-4 | 锚点 lead 覆盖核实 | 冷桥深锚 `BRIDGE_COLD_START_LEAD_US`=4.5s、混合组默认 5000ms(组级可配):settle 典型增量 = SOAP Stop(<0.5s)+轮询 ≤2.5s+宽限 0.3s ≈ ≤3.3s,叠加 prepare ~1.7s ≈ 5s,lead 覆盖;极端(SOAP 挂到 6s 硬顶)由桥投递窗口水位/hold chunk 兜底,不产生额外吞音 | rates.ts BRIDGE_COLD_START_LEAD_US;streamEngine 混合组分支;group/delayCalib mixed_anchor_lead_ms |

---

## v4.9.4-ex 增补(RAOP now 锚实验,2026-10-28)

> **实验性质**:env `MF_BRIDGE_RAOP_NOW_ANCHOR`(缺省 ON,0/false 关闭);已随 v4.15.3 发版(2026-11-25),曾仅热补丁(240)。桥 RAOP 出口对 MUZO 类固件改 now 锚:`planBridgeAnchor` 增 forceNow 分支(anchorUs=now,首包即发;对齐器零点取首帧 tsUs,防 skip 跳段把 RTP 标回未来)。组语义影响:该成员的组 lead 段(~2.3s)相对组时间线**提前播** —— 单成员组无感;混合组同步待实验定论后定最终形态。泵侧投递与 AP2 出口零改动;`MF_BRIDGE_RAOP_NOW_ANCHOR=0` 一键回旧路径。详见 airplay 权威文档 v4.9.4-ex 节。

---

## v4.9.4-f1 增补(mDNS staleness 与群组桥在线判定,2026-10-28)

> playMedia 起播对 airplay 成员改走 `getOnlineAirplayIdsTolerant`(F1):全 stale 先 300ms 快速刷新;stale <10min 容错进桥(MAJ-07 兜底);≥10min 真离线照旧剔除;F4 活跃会话/桥 owner 豁免。sync 版判定仅供 watchdog/leader。动机与细节见 airplay 权威文档 v4.9.4-f1 节。

## v4.9.4-e3 增补(群组 status 的 media 元数据兜底,2026-10-28)

`getGroupStatus` 的 media 直接取泵侧 `gv.current`。泵起播(`streamEngine.play`)会把
**上一首**的 title/artist/album/coverArt 继承给新 current;上一首为空或恰好换曲时(流转后
首曲最常见),新 current 只剩 `songId + durationMs` → HA 卡片显示「未知」且无封面(偶发)。

修法:主进程 status 出口按 songId 从组队列回填缺字段(`enrichGroupCurrentMedia`,
`services/group/protocolPlayer.ts`)。子进程(泵)拿不到队列,故只能在出口补;命中即补,
找不到(队列已换曲/清空)原样返回。

## v4.9.4 流转增补(2026-10-28)

- **进度接续**:`transfer-from` 的源端进度改为无条件早读(起播/互斥前定格);目标为群组且源端
  与群内成员同 host 时不再从 0 秒开播。跨设备 DLNA 目标保持「先起播再 seek」例外。
- **成员回流**:群组→设备流转的自动摘组会记账(容量 128 LRU);设备→该群组流转时自动把成员
  加回成员表,起播路由随即把它编进桥。手动删组不回流。
- **出声前提**:桥 cold-settle 后对源端 DLNA 的 `reset` 只做服务端复位(见 airplay 文档
  「v4.9.4-e3 增补」),否则设备输入仲裁被顶回 DLNA,表现为「泵 loss=0 但无声」。
- **状态元数据**:`/v1/peers/group:<id>/status` 的 `media` 在泵侧只给 `songId+durationMs`
  时,出口按 songId 从组队列回填 title/artist/album/coverArt(见上方增补段)。


## v4.9.6 增补(桥换歌垫片窗静音续流,2026-10-29)

组内 AirPlay 成员(MUZO/Linkplay 类固件)在换歌垫片窗(~2.5-3s,RTP 断流)反复被饿到
接收端假死 ⇒ 该成员永久无声(组内其余成员正常)。修复 = 垫片窗内由桥会话层续发静音
(`MF_BRIDGE_RAOP_GAP_FILL`,缺省开)+ 设备主动信号停摆看门狗自动完整重握手
(`MF_BRIDGE_RAOP_LIVENESS_WATCHDOG`,缺省开,阈值 `MF_BRIDGE_RAOP_LIVENESS_MS`
缺省 120s)。垫片窗时长、0xE0 重锚、组同步语义全部不变;详见 airplay 权威文档 v4.9.6 增补。

## v4.10.0 增补(换歌链路 F1/F2/F3 + 排空钳制/可观测 + 桥失声 B/C/D 方案入档,2026-10-30)

### 1. 换歌链路三修复(已随 240 热补丁 v499 真机确认:换歌不卡、曲尾不被多砍)

- **F1 复播注入**:`transport` 的 `op=play` 分支在 `resume()` 后调 `primeExpectedDuration(playerId,
  playerId, 当前条目)`,把期望时长立刻回填(flowOwned 设备传 0),消掉复播后 evaluate 用 0 时长误判。
- **F2 自适应轮询**:QueueController 轮询从固定 `setInterval` 改自重排 `setTimeout`(`startPollLoop`;
  busy 时跳过本轮,`pollNearEnd` 近曲末 20s 内降到 1s),曲末决策延迟从最高 5s 压到 1s。
- **F3 evaluate 快路径**:PlayerController 的 `advance/track_changed/ended` 三个决策跳过 250ms+500ms
  两层去抖立即派发;`idle_early` 等仍走去抖(测试钉住两侧行为,`PlayerController.test.ts`)。
- **streamEngine 排空修复**:步长 `stepMs=min(drainStepMs, ceil(left))`(免砍歌尾 1.5s,25f88d08);
  有桥成员曲末排空量按桥队列上限钳制(ec2d4e29/c2c083c7);纯桥组判据=运行时 `hasBridges()`/
  `hasDirectMembers()`;排空期给桥续静音保 RTP 节拍(`pushBridgeOnlySilence`+
  `MF_BRIDGE_DRAIN_SILENCE`,549540f0);`ev=bridge-drain-fill`/`bridge-drain-fill-skip` 单行可观测日志。

> **[2026-11-26 方案A] 曲末续静音改为「按缺口补」—— 修复每首结尾 8s(单机) / 30s(群组) 可闻静音**
>
> **症状**：240 真机（solo 桥 + 全屋组）每首曲末都有一段可闻静音。出口 PCM 探针
> （`[pcm-probe]`）实证：`12:56:15~12:56:25 rms=0 zeroSamples=35200/35200` 连续 10s 全零，
> 同期 `silenceChunks=0`、`insertedFrames` 不变 ⇒ 零不是桥补的，是泵在排空期主动注入的共享静音块。
>
> **根因**：`bridge-drain-fill` 无条件按 `extraDrainMs` 灌满静音。而 2026-11-24 把泵前瞻从
> 6s 放宽到 30s（`PUMP_LOOKAHEAD_DEFAULT_US`，对齐 MA `_PRODUCER_BUFFER_LIMIT_US`）后，
> 曲末设备侧典型还剩 30s 真实音频 ⇒ `rawDrain = cursorUs − nowUs() − ANCHOR_SAFE_LEAD`
> 恒 ≈34.8s（实测 34784 / 34905 / 34995，**与歌长无关**），排空需求被
> `BRIDGE_END_DRAIN_SAFE_MAX_MS=8000` 钳成 8s（混合组走原值 ⇒ 30s）。这 8s/30s 静音排在
> 内容尾之后，被设备**完整播出**。`BRIDGE_END_DRAIN_SAFE_MAX_MS=8000` 那条真机判据
> （「设备侧真实可播 ≈ 8.06s」）是 6s 前瞻时代标定的，30s 前瞻下已失效。
>
> **修法（方案 A）**：桥侧把「设备已收未播」也上行 —— `bridgeSession` tick 的 `deltaUs`
> 新增为 `bridgeStats.deviceLeadMs`，与既有 `backlogMs` 同链：
> `bridgeStatsSink` → supervisor `bridgeHealth.record` → sendspin rpc `bridgeHealth`
> → `SendspinServer.bridgeDeviceLeadMs`。泵侧新增 `bridgeHoldMs()` = 组内**最薄**一座桥的
> `backlog + deviceLead`，续静音量改判：
> ```
> holdFloor    = max(BRIDGE_END_DRAIN_MARGIN_MS, bridgeHoldMs())
> deviceRemain = max(0, drainCap.contentMs − holdFloor)          // 设备还剩多少真音频
> silenceNeed  = max(0, min(drainCap.drainMs, PREFILL_MAX) − deviceRemain) / speed
> ```
> 存量盖得住排空 ⇒ `reason=covered`，**一帧不补**；盖不住才补缺口（不再补满排空时长）。
> 单机与群组**同一公式** —— 群组此前 30s 静音同源：`pureBridge=false` 只是不做钳制，
> 补料分支完全一样。
>
> **⚠️ 单位**：`drainCap.*` / `deviceRemain` 是**原始内容毫秒**，`extraDrainMs` 已除 `speed`；
> 缺口必须在原始域算完再除，否则倍速用例下两者不可比（speed=6 用例抓过一次）。
>
> **⚠️ 尾巴推进**：`pushBridgeOnlySilence` 返回 0（桥集合空）时**不得**推进
> `fillTsUs` / `fillMs`，否则 `contentTailUs` 落到空区间 ⇒ 下一曲锚点指向不存在的位置
> （可闻=吞开头）。失败后置 `fillBroken` 停试，但**继续走完 sleep 循环** —— 位置推进与
> 补料是两件事，提前 break 会让曲末位置整段停住。
>
> **可观测**：`bridge-drain-fill` 行新增 `needMs/holdMs/drainMs`；`-skip` 行新增
> `reason=covered` 与 `holdMs/remainMs/drainMs` —— 一眼分辨「没桥 / 没开关 / 存量够」。
>
> **回归**：`tests/sendspin/bridgeDrainFill.test.ts` 16 例（covered / 缺口精算 / 小数排空 /
> disabled / no-api / no-bridge）。回滚：`MF_BRIDGE_DRAIN_SILENCE=0` 整体关闭补料。


### 2. 桥失声根因与 B/C/D 方案(细节以 airplay 权威文档 v4.10.0 增补为准,此处只记群组侧结论)

- 根因(2026-10-30 取证):换歌时旧流停止→新流首包的无 RTP 窗口**中位 3.78s**(128 次实测)> 设备 1s
  音频延迟缓冲 ⇒ 接收端欠载进入「等流」态并停发 NTP 心跳,约 12.5% 概率不自行恢复 ⇒ 45s 后看门狗
  TEARDOWN+新 RECORD(纯断音 14s),重连瞬间 10.6s 预填充一次性灌入再把新会话打死
  (`backlog=8025ms` → `reason=closed` → 再等 ~6s rehost)。
- **B/C/D 为方案入档(2026-10-30 用户拍板,代码未实施)**:B=恢复分级(先原地重锚续流、RECORD 后泵从
  当下续投);C=熔断器上提设备级+阈值 45s→15s;D=`timing reply` 加 deviceId/端口、看门狗日志加 quietMs。
  **A(治本:换歌不断流,新流 anchor 抢在旧流排空前)单列待实施**。
- 群组口径验收判据(BCD/A 落地后必须过):换歌全程 RTP 不断流(pcap 旧流末包→新流首包间隔 <300ms)+
  桥 tick `deltaUs/deltaP95Us/queueMs` 连续无跳变 + 看门狗触发次数为 0 + 人耳无失声。

## v4.10.1 增补:prepareBridgeRoute 失败自动救回梯(S1)+ boot clear-probe(S3)

### 1. 桥准备失败的自动救回(接 MAJ-07 降级之前)

v4.10.0 语义:prepareBridgeRoute 单设备失败 → MAJ-07 回落 solo cast。但容器重建后
MUZO 固件保留半开会话,同一条握手**必挂**(ECONNRESET),solo 也挂 = 设备静默。
v4.10.1 在 MAJ-07 之前插入自动救回梯(细节以 airplay 权威文档 v4.10.1 增补为准):

- 判据 `isBridgeHandshakeDeviceError`:只认设备类连接失败;AP2 凭据缺失等语义
  错误直接走 MAJ-07(不重试)。
- 梯:TEARDOWN 探测(新 RTSP 连接,无 session 也发)→ 5s → 重试握手 → 再 probe
  → 15s → 重试握手;probe 不可达立即放弃。
- 救回 ⇒ 设备进桥(sockets);救不回 ⇒ 原 MAJ-07 回落 solo cast,行为不变。
- 日志口径:`[bridge-prepare] retry#N device=X probe=ok(options=… teardown=…)
  reason=…` / `retry#N 成功` / `probe 不可达 → 放弃重试`。

### 2. boot clear-probe(12s 首轮 + 45s 兜底,防误杀三原则)

- 容器重启后设备清单来自持久化恢复(不等 mDNS),**12s 即完成清理探测**;
  45s 兜底轮只补 mDNS 迟到设备。
- 防误杀:①首轮已确认设备兜底轮不碰(`bootProbedDevices`);②`isBridgeOwned`
  的设备(用户已起播)两轮都跳过 —— **blind TEARDOWN 无 session 也真杀会话**
  (HiVi 实测回 200);③清单为空整轮跳过。

### 3. S2(运维侧):优雅退出 TEARDOWN 已实抓验证(带 session id),240 compose 显式
`stop_grace_period: 30s`。gracefulShutdown 链路自 v4.10.0 起确认工作,无需再改。

---

## v4.11.2 切歌等待自适应（2026-11-02 真机实测）

> 本节为**最新口径**，与前文任何「混合组 5000ms / 1.75s / 手动切歌等待」表述冲突时以本节为准。

### 结论

1. **手动入口已移除**：组级 `mixed_anchor_lead_ms`（前端「切歌等待」弹窗、`PUT /delays` 的
   `mixedAnchorLeadMs`、`delayCalib` 读写口）全部停用。DB 历史列保留（禁迁移代码）；
   CI 守卫 G19 钉死「后端读写口 / API / 前端 / 旧全局常量」四类残留。
2. **起播 lead 由后端自动决定**：沿用分档 `暖 2.5s / 冷 4.5s`（`BRIDGE_LEAD_TIERED`），
   纯桥组与混合组同一口径；冷/暖由桥会话是否热复用判定，不再依赖组级用户值。
3. **自然换歌走「接续」或「预取交接」**，两者都不发 BOUNDARY / 不 `RAOP FLUSH`：
   - 无 S1 预取（混合组常态）：`continuity=1`，锚点 = 上一曲**内容尾**（含曲末续静音）；
   - S1 预取就绪（纯桥组）：`handoff=预取起点`，锚点精确等于上一曲内容尾。
4. **跨曲 ring 必须保留**：`close({keepBridgeDelivery:true})` 置一次性
   `keepRingForNextPush`，`resetPushMeter()` 消费后跳过 `recentByGroup.clear()`；
   seek / 真实停止 / 换组仍照旧清空（行为逐字节不变）。
5. **S1 预取路径同样保留 ring**：非接续分支改为
   `close({ keepBridgeDelivery: keepQueueForPrefetch })`，否则预取帧被清、边界后静默 ~3.8s。
6. **内容尾 = `contentTailUs`**：曲末续静音写进 ring 后，`lastContentEndUs` 必须后移到静音尾，
   否则下一曲首帧 ts 与静音区间重叠、被水位判「已投过」而跳过（= 吞歌开头）。

### 真机验收（240 容器，三首 44s/69s/73s，各两次自然换歌）

| 组合 | 路径 | 锚点 | 桥侧指标 |
| --- | --- | --- | --- |
| 纯桥 pb（S1 开） | handoff | +44.000s → +69.000s | `insertedFrames=83703` 恒定 / `skipped=0` |
| 混合 mix | continuity=1 | +73.000s → +69.000s | `insertedFrames=85993` 恒定 / `skipped=0` |
| 纯 Sendspin ss | 直连旧路径 | 不适用 | 无桥；行为与改前一致 |
| 双桥 pb2（S1 开） | handoff ×2 | +73.000s → +69.000s | 两台均 `insertedFrames=72707` 恒定 / `skipped=0` |

`insertedFrames` 定值全部来自开局首包前的一次 realign；换歌过程零新增。
全程无 `pad-insert`、无 `realigned ... skip=`、无 `timeline-reset warm-reuse-poisoned`、无 `RAOP FLUSH`。

### 回归

- `vitest`：146 文件 / 1968 用例全过；
- `node backend/scripts/check-group-invariants.mjs`：105 条断言全过（含 G19）。

---

## v4.11.16 增补(桥路由逐设备并发准备 + 首档退避 1.5s,2026-11-04)

> 与正文 §2.2 第 3 步、v4.10.1 §1「S1 救回梯」冲突处以本节为准:判据、TEARDOWN 探测、
> 负缓存、`soloFallback` 收集、MAJ-07 回落**全部不变**,只改**并行度**与**首档退避**。

| 项 | 改前 | 改后 | 位置 |
|---|---|---|---|
| `prepareBridgeRoute` 并行度 | 逐台 `for-await`,总耗时 = Σ | 逐设备 `Promise.all`,总耗时 = max | `group/protocolPlayer.ts:289-309` |
| S1 首档退避 | 5s | 1.5s(probe 可达即旧会话已清;第二档仍 5s 兜底) | `airplay/raopProbe.ts` |
| 负缓存 / 单设备硬顶 / `soloFallback` / MAJ-07 | — | 语义不变 | 同上 |

- **现场(240,2026-11-04 20:04)**:容器重建后首次 resume,两台桥各 `read ECONNRESET`
  → probe 可达(`options=200/teardown=200`)→ 退避 5s → 重试成功;串行叠加 ⇒
  补建路由 11939ms、`POST /play` 11993ms、请求到出声约 17s。
- **实测**:重启后首次 resume `POST /play` **2441ms**(-79.6%);单台 `ECONNRESET`
  由 `retry#1` 自愈,不拖累另一台(`bridge-prepare` 负缓存未误伤在线设备)。
- **回归**:退避梯钉值测试同步更新;`tests/airplay/raopProbe.test.ts` + `tests/group`
  15 文件 247 例全过。

---

## 未发布增补（曲末接续「一次定死」对组链路的影响，2026-11-24）

> 事故：240 自动换歌后**整组静音约 3 分钟**（两台桥同时断粮，2026-11-24 17:26）。
> 修复提交 `caed89ad`。本节只讲**组链路**（起播、边界、成员一致性）要跟着改的部分；
> 泵内细节见 `sendspin-权威方案文档.md` 文末增补 §E-1~§E-10，桥侧口径见
> `airplay-权威方案文档.md` 文末增补 §A-1~§A-10。

### G-1 结论先行

1. 组起播（`playGroupCore`）里那句 `interrupted` 判据**是否决接续的一票**，不是无害的状态读取；
   现改为 `pump.active && !pump.naturalEnded`（`sendspin/playerCore.ts:482`）。
2. 接续结论只有**一个产地**（泵的曲末那一拍）；组起播与泵侧都只读，不许重算。
3. 非接续分支清 ring 时必须同步撤回接续承诺（`dropContinuityHandover`，`:512`），
   否则组内所有桥成员一起断粮。
4. 组级不变量再补一条：**同组不同成员的投递视界必须完全一致**（见 §11.8 的证伪记录）。
5. 数据基线：15:41~17:18 有效（iEAST `late` 0.33/min、HiVi 0.71/min），17:18~18:10 是故障期，不可当基线。

### G-2 `playGroupCore` 里发生的事（组视角）

| 步骤 | 代码 | 组级后果 |
|---|---|---|
| ① 判定打断 | `playerCore.ts:482` `interrupted = pump.active && !pump.naturalEnded` | 旧写法在「自然播完 / `pushLoop` 未退出」的 ~350ms 窗口内为真 ⇒ 否决接续 |
| ② 读接续结论 | `:483` `continuity = !interrupted && pump.continuityReady(songId, seekPositionMs)` | `continuityReady()` 先读曲末承诺（`continuityCommitted` → true，`continuityDenied` → false），未承诺才回落结构门 + `continuityAgeOk` |
| ③ 停旧泵 / 可选 seek | `:484-485` `pump.stop()` / `pump.armSeek()` | 与改前一致 |
| ④a 接续分支 | `:493` `g.close({keepBridgeDelivery: true})` | **不发任何边界消息**；ring 与水位跨曲保留，桥侧不换代、不清队列 |
| ④b 非接续分支 | `:500` `g.close({keepBridgeDelivery: keepQueueForPrefetch})` + `clearPlayback()`/`finishPlayback()` + `:512` `dropContinuityHandover()` | ring 被清 ⇒ 泵必须放弃 `contig` 锚点，回落「墙钟 + lead」 |
| ⑤ 留痕 | `:514-517` `[Sendspin][continuity] … interrupted=… continuity=… keepPrefetch=…` | 组级唯一权威结论行 |

**为什么组侧必须关心 ④b**：组内桥成员消费的是同一份 ring。ring 被清而锚点仍指向旧内容尾
⇒ 投递窗口（上沿 now+8.5s）内一帧都没有 ⇒ **全组所有桥同时断粮**，泵被 30s 背压钉死，
只能等墙钟追上来（现场 `base=now+33.3s`、`bridge-servo cand=0 firstCandVsNow=33740`）。

### G-3 接续三态（组侧只需记这三句）

| 态 | 含义 | 组侧可见形态 |
|---|---|---|
| granted | 曲末跳过排空 + 窗口过 ⇒ 承诺不可撤回 | `曲末排空跳过 continuity=1` + `timeline anchored contig=<end> continuity=true`，桥侧 `bridge-generation … continuity=1 keep=queue,epoch,watermarks` |
| 未承诺 | 曲末没走到跳过排空（无槽位 / 走预取） | 泵侧回落结构门；预取路径走 `handoff`，不是接续 |
| denied | 曲末判过但窗口不过 | `sendspin 接续承诺被时间窗否决: 尾=… 差=…ms`，下一条边界会清队列（这是「宁可整段换时间线也不吞」的取舍） |

**同链四级一致判据（缺一不成立）**：`曲末排空跳过 continuity=1` →
`[Sendspin][continuity] continuity=true` → `bridge-generation … continuity=1 keep=…` →
`timeline anchored contig=<end> continuity=true`。

### G-4 接续上限 45s 与组的关系

`BRIDGE_CONTINUITY_MAX_WAIT_US` **45s**（`sendspin/constants.ts:148`）= 泵背压 30s
（`contentDemand.ts:95`）+ 投递视界 ≈5.5s（`server.ts:1493/1504`）+ 余量。
组里只要有桥成员，曲末游标就会**天然**领先墙钟这么多（预填 + 背压），阈值 35s 等于
「每次换歌都被否」：240 实测 `差=35317ms` vs 旧值 35000ms ⇒ 每首重建时间线、水位做薄到 1.1s
（接续正常时段实测 2.6s）。**改泵背压或投递视界，必须同步复核此值。**

### G-5 组级铁律（补充 §4.4 的四条）

1. **投递视界全组一致**：禁止 per-member 分叉（§11.8，`c4190985` → `53f7c8c2`）。
2. **投递窗口 `lo` 不可放宽**（`server.ts:1179`/`:1189`）：让更旧内容继续投 ⇒ 设备判 late 更多。
3. **成员补偿只落桥会话锚点**：`bridgeDeliveryShiftUs` 在 sync 组时间线开启时恒 0
   （`server.ts:1798-1802`），补偿走 `airplay/control.ts:406` 的 `bridgePrepare.anchorShiftUs`。
4. **父侧不做水位伺服**（`server.ts:1551-1556`）：父侧只填到投递上沿，水位由子进程
   `startRingDrain` 按设备 inQ 伺服；两边同时伺服 ⇒ `inQ` 875↔5650 振荡 ⇒ 可闻卡顿。
5. **组起播的状态判据要问「它在生命周期哪一段为真」**（§11.7 的教训）。

### G-6 数据基线与判据

| 时段 | 性质 | iEAST `late` | HiVi `late` | 备注 |
|---|---|---|---|---|
| 15:41~17:18 | **有效基线**（未改动版本） | 0.33/min | 0.71/min | 判「是否需要优化」用这一行 |
| 17:18~18:10 | **已知断粮故障期** | ≈20/min | ≈20/min | `silenceChunks=2140`；**不可作基线** |

对账前先对齐时段与代次（`gen`）：不同 `gen` 的两段日志比的不是同一件事。


## 2026-11-25 未发布增补(组级锚点同源 + 非接续换代重锚语义)

### G-7 非接续换代 track 边界强制重锚(1e9f6c08,用户裁决语义反转)

- 同代 track 边界 = 纯内容替换(旧行为,不变);
- **gen 变化**的 track 边界 = `track-reanchor`(stopGapFiller + 清 aligner/anchors/
  anchorUs/firstFrameTsUs + streamAborted + player.flush;socket 仍 warm 复用,
  **绝不 reconnectRaop**)。依据:上游 `notifyBridgeGeneration(continuity=true)` 在
  server.ts:1008 早退不发 BOUNDARY ⇒ 桥收到「gen 变了」的 track 必是非接续 ——
  MA 语义「换曲即重新 anchor,`_drop_until_us = anchor_us`,零点唯一」
  (sendspin_bridge.py:886-1030 `_anchor_stream`)。
- 手动 next/seek 走 bridgeSession「换代重启」分支(同语义清锚+flush),诊断
  `ev:"boundary-reanchor"` 与 `ev:"track-reanchor"` 同字段口径 —— 两条等价重锚
  路径一条 grep 覆盖。
- 静态守卫 D6 已按此语义改判(check-airplay-bridge ㉑/㉒)。

### G-8 组级锚点同源(BridgeGroupAnchorRegistry,MA "timeline is the group's")

- registry 携带组级 lead:`publish(gen, anchorUs, commandedLeadUs)` /
  `peek → {anchorUs, leadUs}`,**首规划者获胜**;
- 后到者消费侧单一约束点夹紧:`max(shared, now + max(minSafe, keepQueueTail))`,
  再钳 ≤ 首帧−200ms —— 组锚不得击穿本设备 splice 下限(MA :934-945 splice 链本就
  per-device),也绝不吞新头;
- 档位诊断 `ev:"group-anchor-floormiss"`(sharedAnchorUs/finalAnchorUs/raisedUs/
  sharedLeadUs):一眼看出哪台被抬高、多少、为什么;
- 真机(2026-11-25 F1/F7):换代后两台 publish 锚点差 <1ms(修复前 250ms 分裂);
  `bridge-start-seek` 种子两台 `cursorSeedVsNowMs` 恒等(4000/4000、2284/2284 多次)。
- 双桥扩例(startSeekDeadlock.test.ts ⑤)断言口径 = **内容时间线一致**(两台游标
  同拍对齐同一份重基准后的环时间线),非 gen_firstTs 逐字节相等 —— 后者含正常
  首帧时序差,钉它会误报。

### G-9 起播空窗(N-A)与三级自愈的关系

- 形态:起播后 8~16s 设备 inQ=0、late 以 ≈123 帧/s 暴涨(sendspin 守卫侧观测)。
- 根因锚点:`clock-stalled`(timingCount=0)每轮起播命中 ⇒ **设备时钟域未同步即锚定**
  (MA `_anchor_stream` 有 `AIRPLAY_CLOCK_READY_LEAD_MS` 与 clock-ready 等待,本仓
  尚无 —— 深层修复待办);在修复前,三级自愈分级(见 sendspin 权威文档附录 F)是
  兜底:armed(10s)→ retime(桥自估,超 10s 门 skip)→ light-restart 清管线拉回,
  真机闭环 inQ 0/late 4030 ⇒ 4950/late=2。

### G-10 组级补静音与时间线偏移(2026-11-25)

补静音(`pushBridgeOnlySilence`)与偏移(`bridgeTimelineOffsetUs`)都是**组级**动作:
ring 组内共享,`fillBridgeAutoTrackGap` 每 tick 只补一次,两台设备投同一份静音 ⇒
组内同步不破。偏移同样整组平移(成员下发/ring/桥投递 ts 同源)。

真机注意:切歌真空导致的连环死锁只在**环内内容真空**出现时发生,与组规模无关;
上游续静音(streamEngine)未覆盖 `continuity=1` 与提前切歌两条路径,故投递侧
自兜底(见 sendspin 文档 F-4)。诊断:`bridge-gap-fill-autostart` 出现=治本生效;
`bridge-start-seek-deadlock` 连环 + `timelineOffsetUs` 单向累加=旧形态复发。


### G-11 v3~v7 对组级时间线的收口(v4.15.3, 2026-11-25)

G-10 的组级补静音/组级偏移仍是正确底座,但仅靠它挡不住「坏 offset 随
`continuity=1` 传进新曲」的自我强化环。v4.15.3 在组级补齐五层(详见
sendspin F-4/F-5):

- **v3 投递洞填充**:组内共享 ring,cursor→环头真空时补 250ms 静音分片,
  两台投同一份 ⇒ 组内同步不破;填洞后置 `candCount=1` 防死锁误判。
- **v4 continuity 洁净门**:组级 `|offset|>1s` 时 `continuity=1` 降级 REBUILD,
  整组重新换代,不让单台的坏偏移拖着全组连环死锁。
- **v5/v7 轻重启收尾**:LR 后强制 `bridgeContentEpoch++` 并重置泵累计到 now
  等价样本数,保证组内新一轮打戳基准回到墙钟,不会因某台 LR 把组时间线打乱。
- **v6 组锚同源保护**:锚点向首帧靠拢时组锚 floor 用抬升前值 `useLeadPreLift`,
  避免组级 lead 被单台提前抬升污染(组锚分裂会直接破坏组内同步)。
- **显示进度**:组级 `displayDepthMs` 限速跟随,换代/重锚时两台进度条都不再
  视觉停顿(音频本就正常)。

**组级诊断口径(v4.15.3 验证后)**:稳态 56min 内死锁/LR/降级/填洞全 0,
17 次 `continuity=1` 自然切歌零误伤,双机进度差 397 条 `|残差| max=8ms`,
`realigned`/`dropped` 增量两台完全对称 ⇒ 组同步健康。出现
`bridge-start-seek-deadlock` 连环 + `timelineOffsetUs` 单向累加才是旧形态复发。
## v4.15.6 增补(组内改倍速:同 ts 变速,2026-11-25)

组内改倍速已改为**泵内热换解码窗口**，不再整泵重建（机制见 [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) v4.15.6 增补；桥侧零改动理由见 [airplay-权威方案文档.md](./airplay-权威方案文档.md) 同名增补）。对组语义的影响只有三条，且都不需要改既有代码：

1. **同 ts 变速，不是依次变速**：换源后所有帧仍走**唯一** ts 来源 `cursorUs`（按编码器实测样本数推进），而成员延迟补偿 `b.pushAudio(e.data, e.tsUs - ahead + shift)`（`server.ts:1281` / `:1664`）是**每帧独立施加的时间量**。故换源后自动一致：既不二次补偿，也不漏补。
2. **组位置 / 显示位置同比重锚**：`group.positionMs` / `group.displayPositionMs` 在换源那一拍 `×r0/r1`（输出轴毫秒），出口 `posOut = positionMs × rate` 因此连续。**显示值仍是纯派生量** —— 禁止 `Math.max` 历史值那类补丁（会让往回拖卡死）。
3. **混合组锚点与 lead 不动**：`mixed_anchor_lead_ms` / `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US` / `bridgeStartLeadUs` 在换速时**不重算、不重锚**。锚点是 µs 时间量，变速不改变采样率 ⇒ 仍然正确。换速也**不**重建 `bridgeSpec`。

**适用范围**：

| 拓扑 | 无缝（不断流） | 同步（不错位） |
|---|---|---|
| Sendspin 单设备 | ✅ | — |
| AirPlay 单设备（走桥） | ✅ | — |
| 纯 AirPlay 组（`isPureBridge`） | ✅ | ✅ 桥的 A 锚点是唯一时间基 |
| 混合组（AirPlay + Sendspin） | ✅ | ✅ 共享 ts 轴，同 ts 时刻变速 |
| DLNA | ❌ | — 拉流必须换 URL，**保留断点**（刻意例外，同 §3「起播即落位」性质） |

**验收判据**（不依赖人耳）：日志出现 `[pump][rate] ... 已提交 pump=<epoch>/<reseed>` 且 `epoch`/`timelineReseed` **均未变**；无 `[pump][play]`、无 `gen=...reason=track`、无 `newgen-skip`；`inQueueMs` 不塌（旧路径 2725→1200）、`realigned` 不变（旧路径 +100）、`droppedFrames` 不变（旧路径 +30 万）。`dur` 换算正确：265000/1.5 = 176667。

## v4.15.8 增补(容量投递对组语义的三条影响,2026-11-25)

机制见 [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) 的 v4.15.8 增补。对组语义只有三条，
且都不需要改 group 侧代码：

1. **`prefill_buffer_ms` 成为组内统一的「直连成员实收水位」**：闸③ 按组字段统一施加 ⇒ 各成员实收前沿
   `D` 相互差 ≤ 数帧，取 min 时重叠极小。用户在插件页改这个档位，直接等于「混合组改速延迟」
   （实测 5s 档 ≈4.9s；10s 档 ≈5.3s 且被设备容量封顶）。
2. **裁环在混合组的安全前提是 `D ≤ B`**（`B` = 最落后桥投递游标）。这条由闸②保证：一旦去掉
   `endUs <= b`，就回到「直连成员比桥多收 `(B, D]`」⇒ ts 重叠重发，或组内差一整个前瞻深度。
   守卫 S4 / S20 钉死。
3. **慢成员会拉慢全组**：提交点取 `min(B, D)` ⇒ 一台消费慢的设备会把「改速生效时间」拖到它自己的前沿。
   这是**刻意取舍**：宁可整组晚一点，也不要组内分叉（方案 C「对直连成员重锚」的 6~7s 断点已否决）。

⚠️ 纯 sendspin 组（无桥）不启用投递闸，行为与 v4.15.7 完全一致。
⚠️ DLNA 仍不能入组、仍无热换源（拉流必须换 URL，刻意例外），本节结论不适用于 DLNA。


## v4.15.9 增补(群组同源:曲中静音修复对纯桥组/混合组同样生效,2026-11-26)

本节不改群组逻辑,只登记**跨组形态的影响面**,避免「单机修好了群组又坏」的误判。

- 曲中静音的根因在**泵进程**,一个组只有一个泵 ⇒ 单机 / 纯桥组 / 混合组**同源**,修复自动覆盖全部形态。
- 桥侧断帧两级对每个桥会话独立判定:`bridges=1` 与 `bridges=2` 行为一致,不存在「多桥更容易触发」的额外路径。
- 方案 A(桥水位透传到泵侧,`bridgeHoldMs()` 取组内**最薄**桥)与本修复正交,可叠加:
  真机同时可见 `bridge-drain-fill-skip reason=covered holdMs=4784`(方案 A)与
  `stall` 归零(本节)。
- 验证群组时看三点:`bridges=2` 时 `holdMs` 是否取到较小者;`bridge-servo` 间隔 max ≤2.5s;
  420s 窗口内 `[bridge-server] stall` 为 0。

⚠️ 群组真机验证(全屋组 `bridges=2`)尚未执行,单机已验;待切组后按上面三点复核。

## v4.15.10 增补(群组曲末口径与验收缺口,2026-11-26)

### 群组曲末的两个历史事实

1. **群组比单机更狠**:`pureBridge=false` 时不套 `BRIDGE_END_DRAIN_SAFE_MAX_MS = 8000` 的钳制,
   实测灌满 **`durMs=30000 / chunks=1200`**(全天 7 次:`01:36 / 15:23 / 15:33 / 15:44 / 16:07 / 19:00 / 19:07`,CST)。
   单机同缺陷被钳成 8000ms(5 次)。所以「群组是干净的」这个假设是**错的**。
2. **方案 A 之后统一**:群组与单机走**同一个** `silenceNeed` 公式,
   `holdMs` 取组内**最薄**桥的 `backlogMs + deviceLeadMs`(最薄的那台先断粮,它决定组能撑多久)。
   实测 `bridge-drain-fill-skip reason=covered bridges=1 holdMs=4787 remainMs=30109` —— 一帧未灌。

### 曲末接续精度对组的意义

`v4.15.10` 的 `BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US = 1_500_000` 判据在组上更严格:
组内任一成员只要接不住曲末,整组都不许跳过排空。理由是组内 `holdMs` 取最薄值,
最薄的桥一旦断粮,全组一起可闻。

### 待办(明确记账,不要以为已验收)

| 项 | 状态 |
|---|---|
| 单机 `bridges=1` 曲末 covered + warm 起播 | 已验(22:38 一次完整曲末,cast 22ms,无 FLUSH) |
| 群组 `bridges=2` 曲末 covered + 最薄桥取值 | **未验**(需切全屋组,声音会进别的房间) |

完整取证见
[曲中静音与曲末空洞-判定全流程-20261126.md](./曲中静音与曲末空洞-判定全流程-20261126.md)。

---

## v4.15.11 增补:群组侧预取实现已删除(2026-11-26)

### 群组和单机一起受影响

预取的启动判据是**纯桥组**(`hasBridges && !hasDirectMembers`),与「单机 / 群组」无关:
DLNA 不能入组 ⇒ 常见群组正是纯桥组 ⇒ **群组每曲都在预取**。全天
`next-prefetch 开始` 48 次、`就绪` 41 次,其中群组 `bridges=2` 时段占相当比例。
故本次是整条路径删除,单机与群组同时消失。

### 群组侧删掉的东西

| 项 | 说明 |
|---|---|
| `pushBridgePrefetch()` | 把下一首前 3s 按「沿当前组游标的连续 ts」写进 ring 下一代次 |
| `dropBridgePrefetchFrames()` | 采纳时按代次移除预取帧 |
| `lastPrefetchFrames` | 供给侧加固用的「真的写进 ring 多少帧」记账 |
| `keepTail` 整块 | 换代时把**上一代次**帧重打成新代次并保留水位(只服务预取交接) |
| `notifyBridgeGeneration` 的 `prefetched` 参数 | 预取就绪时「不加切歌垫片 + 保队尾」 |
| `BRIDGE_KEEP_TAIL_MIN_US` | keepTail 的旧尾最小可投存量阈值 |

### 换代语义(非接续边缘)

删掉 `keepTail` 后,换代恒走:

```
bridgeContentEpoch++
bridgeWatermarks.clear()
bridgeShiftAtDelivery.clear()
bridgeBulkPending = 全部桥   // bulk 回填,把接收侧 inQueue 拉到 ~6s
```

原因:没有预取帧接住边界时,「保住旧曲尾但不回填」= 旧尾耗尽即断粮(历史 240 实测
`keptFrames=7250`(0.16s) ⇒ inQueue 0 ⇒ late 27928 ⇒ 卡顿数分钟)。宁可多灌 ~6s。

切歌垫片回到暖/冷动态挡(冷建 2500ms / 暖复用 800ms),不再有 `padUs=0 reason=prefetched`。

### 混合组:不变

混合组(桥 + 直连成员)本来就不预取 —— ring 里的未来帧会被直连成员实时消费造成内容重复。
它的曲末一直是 covered 排空 + 桥水位精算,本次删除对它**零影响**。

### 群组验收状态

| 项 | 状态 |
|---|---|
| 单机桥(HiVi)两个曲末边界 | **已验**:covered 零灌静音 / continuity 接续,均 0 FLUSH、0 seek |
| 群组 `bridges=2` 曲末 | **未验**(需切全屋组,声音会进别的房间)—— 待用户确认后补 |


## 2026-12-10 L3-b-2 增补:native 桥路由编排整块删除

**结论**:`services/group/protocolPlayer.ts` 已不含任何桥路由编排。删除清单（函数级）:

| 类别 | 已删符号 |
|---|---|
| 路由登记 | `activeBridgeRoutes`、`newBridgeToken`、`isBridgeRouteActive`、`groupIdOfBridgeMember` |
| 路由生命周期 | `bridgeJoinMember`、`bridgeLeaveMember`、`releaseBridgeForNativeCast`、`rebuildBridgeRouteForDevice`、`rebuildBridgeRoutes` |
| 降级/重入 | `degradeBridgeMember`、`BRIDGE_DEGRADE_POLL_MS`、`BRIDGE_REENTRY_DELAYS_MS`、`nextBridgeReentryDelayMs`、`shouldScheduleBridgeReentry`、`bridgeReentryTimers`、`cancelBridgeReentry`、`scheduleBridgeReentry`、`attemptBridgeReentry`、`startBridgeDegradeWatchdog`、`stopBridgeDegradeWatchdog` |
| 判死/接管 | `evictDeadBridgeMember`、`shouldEvictDeadBridgeMember`、`checkPumpDeadMembersOnce`、`bridgeRejoinedAtMs`、`isSecondaryFailureAfterRejoin` |
| 数据面重握手 | `dataPlaneRehandshakeStates`、`checkDataPlaneRehandshakeOnce` |
| 设备上下线联动 | `notifyAirplayDeviceOffline`、`notifyAirplayDeviceOnline`、`groupBridgeNowPlaying` |
| 对账 | `bridgeReconcilerTimer`、`bridgeOrphanFirstSeen`、`BRIDGE_RECONCILE_GRACE_MS`、`startBridgeRouteReconciler`、`stopBridgeRouteReconciler`、`resetBridgeRouteReconcilerForTest`、`setBridgeRoutesForTest`、`reconcileBridgeRoutesOnce`、`reapOrphan` |

**为什么可以整块删**:这些编排只在「MF 自建 airplay 子进程 + sendspin 组泵」这套 native 传输里才有意义。MA-Only 改造后 `control.ts` 的 `isAirplayBridgeEnabled()` 首行即 `if (isMaBackend()) return false`，桥路由的所有分支在 MA 下早已全部短路 —— 属死路，而非「暂时不用」。删完整文件由 1076 行降到 305 行。

**当前只剩两类东西**（本文件的事实源不变，只是成员少了）:
1. `createGroupProtocolPlayer` → MA 播放器（`createMaGroupPlayer`，唯一实现）；
2. 组状态派生 `getGroupStatus` + 成员在线/leader 工具（`splitGroupMembers` / `getOnline*Ids` / `hasOnlineMember` / `getGroupLeader*`）—— 路由层与 GroupManager 共用。

⚠️ **本文档正文（尤其 §11.2 索引表、§10 故障处置表、附录 C/D 的缺陷行）里所有指向
`protocolPlayer.ts:25/38/74/278/289/346/437/481/517/544/566/584/596` 的行号引用与
`bridgeJoinMember` / `bridgeLeaveMember` / `prepareBridgeRoute` / `teardownBridgeRoute` /
`reconcileBridgeRoutesOnce` 等符号，**均已随本次删除失效**，仅作历史根因记录保留，不要
按行号去代码里找。延迟补偿的权威落点未变，仍是 MA syncgroup 锚点
（`member_delays_json` 落库，见 §延迟补偿）；MF 侧不再有「重建成员会话 → 重建组桥 →
逐成员幂等 join」三段兜底（`routes/api/groups.ts` 已删），补偿只由 MA 承担。

**连带改动**:
- `routes/api/groups.ts`：三段兜底删除，只留注释说明补偿落点唯一。
- `routes/api/shared.ts`：`apAdded` 只走 `rejoinMembersAirplay`；`apRemoved` 整段删除（MA 下由 `ma/groups.ts` 的 `players/cmd/set_members` 接管）。
- `player/QueueController.ts::rejoinMembersAirplay`：去掉 `bridgeOn` 分支，只剩 MA 直连。
- `index.ts`：`startBridgeRouteReconciler()` 启动调用与「桥会话 TEARDOWN 收尾」块删除（MA-Only 下本进程不持有任何桥会话）。
- 守卫与用例：`tests/group/GroupProtocolPlayerRoutes.test.ts` 554→186 行（只保「成员分桶/在线判定」）；`bridgeReentry` / `nativeTakeover` / `airplayOnlineAttach` / `sendspin/bridgeLifecycle` 四个用例文件删除。
