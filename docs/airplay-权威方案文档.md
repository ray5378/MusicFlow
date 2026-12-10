# AirPlay（RAOP）权威方案与验收文档

> ⚠️ **native 已退役（2026-12-10 v5.1.0，v5.1.1 清尾）**：本文描述的 MusicFlow 侧 native 播放实现（`backend/src/services/{airplay,dlna,sendspin}` 三棵子树：RAOP 子进程 / Sendspin 组泵与 pacing / DLNA SOAP 传输 / AirPlay↔Sendspin 桥接环）已于 v5.1.0 整树删除，渲染与组同步现全部由 Music Assistant 承担。**本文仅保留协议语义与历史设计价值，不得据本文排查现行故障**；现行链路口径见 `docs/renderer-plugin-migration-plan.md`、`docs/native删除-阶段二A-引用边与替代方案-20261210.md` 与 `backend/src/services/ma/**`。

> # ★★★ 排障必读：曲中（同一首歌内）偶发失声的根因（修正版）★★★
>
> **现象**：播放**同一首歌的途中**偶发失声 2~10 秒（近期有更长），然后自行恢复。（注意：**不是**切歌间隙 ——
> 切歌时那约 2.25s 的静音是 AP↔Sendspin 协议对齐垫片，**设计如此，不是 bug**。）
>
> **⚠ 本块曾有一版错误结论（"设备 WiFi 丢包 + 重传缓冲太小"），已于 2026-10-31 被推翻**：
> v4.10.6 把重传缓冲抬到 2048 后真机仍失声，秒级对账证明 656/657 条重传请求要的是**未来包**
> （seq 超前，服务端尚未生成）——空口丢包假说不成立。下方为修正版。
>
> **根因（2026-10-31 真机抓包+日志+源码三位一体确证）**：
>
> ```
> 桥投递侧速率被精确钳在 1x（250ms bridgePushTick × [now+2.5s+ahead, now+4.0s+ahead] 窗口）
>   ⇒ airplay 子进程 outBuf 恒 0~8ms（供=耗=1x，缓冲永远攒不起来）
>     ⇒ late 以 ~22/秒（18%）单调累积 ⇒ 发送节拍抖动
>       ⇒ 设备 1.05s 播放缓冲被抽干 ⇒ 设备进追赶模式，2 秒内发 657 条重传请求
>         ⇒ 656/657 条是"未来包" ⇒ 服务端物理无法补发 ⇒ 哑音数秒 ⇒ 重新同步后自愈
> ```
>
> **修复（2026-10-31，投递侧 bulk backfill，v4.10.7 起（当前 4.14.33 在册））**：换代后 tick 内等新料 ≥6s，
> 分片（每 ≥250ms 一片 + `setImmediate` 让出）一次性灌入桥会话，让 outBuf 攒起 ~6s 余量；
> 消费端首填预算独立 300ms（`BRIDGE_PREFILL_WAIT_MS`）+ `hasInFlight` 门控。
>
> **v4.10.6 重传缓冲 128→2048 的定位更正**：对**真实小丢包**（一次几条）仍有效，**保留无害**；
> 但对上述"未来包"大爆发**无效**——服务端根本还没生成那些包，缓冲多大都补不回。
> 档位 `MF_BRIDGE_RAOP_BACKLOG_PACKETS` 照旧可配。
>
> 详见《[曲中失声-抓包取证方法论与复盘-2026-10-31.md](./曲中失声-抓包取证方法论与复盘-2026-10-31.md)》
> （完整误判-纠正链 + 抓包工具箱）与《[AirPlay排障总手册-监控与取证-2026-10-31.md](./AirPlay排障总手册-监控与取证-2026-10-31.md)》
> （六步排障流程 + 文档体系路由）。
>
> **一句话记住**：服务端侧最灵敏的指纹是桥 tick 的 `late` 单调累积 + `queueMs(outBuf)≈0`；
> 设备侧唯一证据仍是重传请求，但**必须做秒级对账分辨"过去包"还是"未来包"**——
> 未来包占多数 ⇒ 是追赶模式（欠料），过去包占多数 ⇒ 才是真丢包。

> # ★★ 2026-11-04 增补：空口突发「重复请求」是另一类故障（与"未来包追赶"并列）★★
>
> 4.11.9 修复后仍有偶发卡顿失声（240 实测 00:16:05–00:16:37，两台设备 20s 内约 1550 次 0x55，
> 平时 1–26 次/10s，约 500 倍）：服务端 `miss=0`、`nonlive=0`、`inQueue 1.7–1.8s` 全部健康，
> 但 ping 显示空口 RTT 106ms–1.25s。**与上文"未来包"不同：这次请求的是真实已发过的包**（可补），
> 旧 `onLoss` 逐包立即补发 ⇒ 答复包再挤同一条拥塞空口 ⇒ 风暴被自己放大。
>
> **两类必须分开判定（秒级对账）**：
>
> | 类型 | seq 特征 | 服务端可补? | 处置 |
> |---|---|---|---|
> | 未来包追赶 | `ahead > 0`（超前已发位置） | 否，物理不存在 | 修投递侧（bulk/水位），扩缓冲无效 |
> | 空口突发重复请求 | `behind ≤ 375 包(≈3s)`，且同 seq 150ms 内重复 | 是 | 发送端去重+限速+过期（4.11.10） |
>
> **4.11.10 发送端三道闸**（设备固件改不了，只能替它做接收端的 MA/libraop 逻辑）：
>
> - `MF_BRIDGE_RAOP_LOSS_DEDUP_MS`（默认 150ms，对齐 libraop `RESEND_TO`）：同 seq 窗口内只补一次；
> - `MF_BRIDGE_RAOP_LOSS_RATE_PPS`（默认 400 包/s ≈3.2s 音频/s）：令牌桶，答复不反噬空口；
> - `MF_BRIDGE_RAOP_LOSS_STALE_PACKETS`（默认 375 包 ≈3s）：落后超窗不补、计入 `stale`
>   （对齐 `too many missing frames` 前跳）。阈值下限由「一次 240 连续包突发 + 2s hold」钉住。
>
> **观测口径**：`[raop-loss]` 的 `req/实补/miss/future/dedup/thr/stale/budget` 与 tick 的
> `lossReq/lossResent/lossMiss/lossFuture/lossDedup/lossThr/lossStale`。
> `miss` 含 future 与 stale；`dedup/thr` 单列不计入 miss（避免把"主动压制"误读成"补不到"）。
> 稳态三者应为 0，只有大风暴才应出现。
>
> **验收记录（240，2026-11-04）**：61 分钟真实播放（HiVi+MUZO 同时出声）零
> `silence/skip/ins`、`nonlive=0`，重传 9 次全部 `miss=0`，`dedup/thr/stale=0`。
> 另：01:35–07:35 的 6 小时采样期间**无任何播放**，为空载样本，不得作为验收依据。

## 文档关系（先读这一块）

> **本文件的角色**：**历史协议参考（native 已退役，见顶部横幅）**。AirPlay/RAOP 与桥接环的**设计依据** —— 桥的 28B 帧格式、锚点公式（`firstFrameTsUs + anchorShiftUs`）、投递窗口/水位、`stats` 判据、AirPlay 侧守卫全在这里。

**相关文档（都在 `docs/`，链接可直接点开）**

| 文档 | 角色 | 一句话用途 |
|---|---|---|
| [airplay-权威方案文档.md](./airplay-权威方案文档.md) | 历史参考 | AirPlay/RAOP 协议正确做法、airplay 子进程、桥接环（帧格式/锚点/stats）与 AirPlay 侧守卫 |
| [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) | 历史参考 | Sendspin 协议链路、FLAC 链路、ESPHome 设备端配置、多房间组与组泵 |
| [group-权威方案文档.md](./group-权威方案文档.md) | 历史参考 | 群组数据模型与生命周期、选歌硬约束、出流双路、组成员、延迟补偿 |
| [AirPlay1-2与Sendspin桥接-最终实施方案.md](./AirPlay1-2与Sendspin桥接-最终实施方案.md) | **历史方案（Phase 计划）** | 桥接的开发执行版：Phase 0~8 分阶段实施、接口、守卫矩阵、逐轮审计修正索引 |
| [AirPlay1-2与Sendspin桥接落地方案.md](./AirPlay1-2与Sendspin桥接落地方案.md) | **历史方案** | 桥接的调研与落地方案：MA 精要、MusicFlow 现状盘点、Phase 拆解、230 模拟验收 |
| [曲中失声-抓包取证方法论与复盘-2026-10-31.md](./曲中失声-抓包取证方法论与复盘-2026-10-31.md) | **深度取证层** | 曲中失声完整误判-纠正链、环形 pcap/探针工具箱、伪证陷阱 9 条、两级对账方法 |
| [AirPlay排障总手册-监控与取证-2026-10-31.md](./AirPlay排障总手册-监控与取证-2026-10-31.md) | **排障入口** | 监控手册/取证方法论/已排除台账/权威文档四层路由 + 六步排障标准流程 |
| [MA-AirPlay-完整数据标准-2026-10-31.md](./MA-AirPlay-完整数据标准-2026-10-31.md) | **对标基线（实测）** | MA→HiVi 双向抓包得出的数据面/时序面标准（seq/ts、2 s 水位、自动换歌与手动操作签名、验收判据） |
| [AirPlay全量强制走桥-对齐方案-2026-10-31.md](./AirPlay全量强制走桥-对齐方案-2026-10-31.md) | **执行方案** | 把上述基线落到 MusicFlow：所有 AirPlay 强制走「发送端 + Sendspin 桥」、分阶段改造与验收 |

> **全链路总入口**：[播放链路与队列流转权威文档-20261114.md](./播放链路与队列流转权威文档-20261114.md) —— 三条时间轴、队列权威与数据模型、各链路起播/切歌/seek、流转矩阵、失败自愈、接口与观测、已知约束。本文的协议细节仍以本文件为准，统辖口径以该文为总索引。

**硬口径**：**历史方案文档不再作为事实来源；任何冲突以三份权威文档为准。** 历史方案文档只保留「为什么这样设计」与「当时踩了什么坑 / 推翻了什么」两类价值 —— 其中的 Phase 条目、行号、字段名一律可能过期。

**三份权威文档的分工边界（排障时先按这张表定位文档）**

| 问题域 | 归属文档 |
|---|---|
| 协议（RTSP / RAOP / AP2 报文、Sendspin 帧与握手配对）、airplay 子进程模型、桥接环（28B 帧 / 锚点公式 / `stats` 判据） | [airplay-权威方案文档.md](./airplay-权威方案文档.md) |
| 设备协议（Sendspin 连接 / 编码协商 / 预填充水位 / pacing / 音量）与组泵（`SendspinGroup.pushFrame`、`pcm:100` 编码组、晚加入回填） | [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) |
| 组成员与命名空间、生命周期状态机、选歌推进硬约束、出流双路（组泵 / AirPlay 桥）、延迟补偿、组验收判据与失败速查 | [group-权威方案文档.md](./group-权威方案文档.md) |

---

> **基线**：MusicFlow **v4.14.33**（本文起点 v4.6.77；2026-11-30 复核）· 后端 `backend/src/services/airplay/*`（实测 **28** 个 `.ts`） · 230 测试床 shairport-sync（AP1/AP2）· 真机 HiVi H5MKII / MUZO / WR320
> **文档来历**：合并此前分散在 `PLAYBACK_SEEK_MA_REWORK.md`、`archive/MusicFlow-AirPlay2(E2~E5)课题立项与实施计划-2026-10-20.md`、`CHANGELOG` 4.6.5x 条目、230 真机排障记录与 `check-airplay-playback-chain.mjs` 守卫注释，并以 **2026-10-20 / 2026-10-21 / 2026-10-22 三轮 HiVi 真机实测** 的最新结论为准。
> **怎么读**：**第一～五部分是正确做法，照做即可**；**第六部分是踩过的坑（含被推翻的旧结论），务必别重蹈**；第七部分是回归守卫清单（7 个脚本 / 338 个 `check()` 静态调用点(其中 1 处是 8 次展开的模板)，运行时 348 条断言；**以脚本实测为准（2026-11-30）**）；**第八部分是 DLNA + AirPlay 合一设备的流转权威方案**（同设备双身份、双向时序、失败表、验收矩阵）；
> **第九部分是实现级代码地图**（28 个文件清单 + 主要模块逐个 + 行为→代码反查表，排障从这里开始）；**第十部分是桥接环的时间基准**（`tsUs` 唯一口径、窗口/水位/锚点/stats 判据）；**第十一部分是群组 A/V 延迟补偿 R31**（v4.8.0 起按成员一格、±30s；AirPlay 侧改完要重建/自愈该成员桥，细节唯一出处 group 权威文档 §6）。
> **本文是 AirPlay 链路的唯一权威**。与其它文档冲突时，以本文为准。

---

## 0. 一分钟总纲

AirPlay 1（RAOP）链路 = **RTSP 控制面** + **加密 RTP 音频面** + **ffmpeg 实时转码**。

```
QueueController（队列 / 自动切歌 / 重启恢复）
        │  UniversalPlayer → ProtocolPlayer
        ▼
airplay/protocolPlayer.ts     ← 薄适配器（只做协议操作 + 起播落点）
        ▼
airplay/control.ts            ← 编排：设备闸 / DLNA 互斥 / peer / lastCast / 音量状态
        ├── raop.ts            ← RTSP 握手 + RSA/AES + RTP 定速推送
        └── decoder.ts         ← ffmpeg 解码 → 有界 PCM 队列（前 1.5s 预填充）
```

五条最容易翻车的铁律：

| 铁律 | 一句话 |
|---|---|
| **RTSP 请求行必须三段** | `METHOD url RTSP/1.0`，版本段缺一个字节，shairport-sync 这类合规接收端直接 `400 Bad Request` |
| **seek = 完整重建会话** | TEARDOWN → 新 ANNOUNCE/SETUP/RECORD；**不存在“原地换流”** |
| **一次流转只能建一条会话** | 起播落点通过 `seekSec` 交给**本次**握手，**禁止**“先起播、再 seek”（第二次 RECORD 会让 HiVi 永久不答） |
| **任何超时都不得在定时器里 throw** | `withTimeout` 的 fallback 在 `setTimeout` 回调里抛错 = 未捕获异常 = **整个后端进程退出** |
| **每一步都要有硬上限** | 握手 8s / TEARDOWN 2.5s / connect 12s / 互斥 6s / 收尾 4s；没有上限的一步会永久占住 per-device 串行闸 |

---

# 第一部分：架构与职责边界

## 1.1 模块职责

| 文件 | 职责 | 不做什么 |
|---|---|---|
| `protocolPlayer.ts` | 把 RAOP 接收端接进统一 `UniversalPlayer/QueueController`；`playMedia(item, baseUrl, startMs)` 把落点换算成 `seekSec` | 不做 RTSP、不碰 ffmpeg |
| `control.ts` | 编排层：设备级串行闸、DLNA 双协议互斥、peer 注册、`volumeState`/`lastCast`、状态查询 | 不做字节级推流 |
| `raop.ts` | RTSP（ANNOUNCE/SETUP/RECORD/TEARDOWN/FLUSH/SET_PARAMETER）、RSA-OAEP、AES-128-CBC、RTP/SYNC 包、重传 | 不做设备发现、不读 DB |
| `decoder.ts` | ffmpeg 解码 → 有界 PCM 环形队列（预填充 1.5s / 上限 10s / 背压） | 不持有会话态 |
| `session.ts` | 独立的 `/rest/airplay/stream/:token` 凭证（落 SQLite；同 song+device 复用） | 不参与出流实现（复用 `serveCastStream`） |
| `sessionRuntime.ts` | 纯推流运行时：会话起停 / seek / 快照 / `sessionEnded`（可整体跑在子进程） | 不碰 DB / DLNA / peer |
| `supervisor.ts` / `childMain.ts` | fork 模式下的子进程管理（心跳、快照、RPC、看门狗、退避重启） | 设备发现与 DB 留主进程 |
| `discovery.ts` | mDNS 发现（`_raop._tcp`）+ AP2 能力打标（`_airplay._tcp`） | 不产生纯 AP2 设备 |
| `plugin/renderers/airplay.ts` | 把上述能力暴露为内置 `renderer` 插件（**默认开启**） | 外置沙箱插件不可行（要绑 TCP/UDP、要 Node crypto） |

## 1.2 进程模型

- **默认 fork（2026-10-22 起，与 sendspin 对齐）**：RTSP 会话 + 7.98ms 墙钟节拍整体跑在常驻子进程
  （`dist/services/airplay/child.js`），由 `rendererHost` 通用宿主管理（心跳 / 快照 / RPC / 看门狗 / 退避重启）。
  - 主进程保留：mDNS 发现、DB（`airplay_devices`）、DLNA 互斥、token 化 streamUrl、peer 注册、`volumeState`/`lastCast`。
  - 子进程保留：会话、解码器、RTP 推送、快照。**子进程不碰 DB**。
  - 理由：7.98ms 节拍比 sendspin 的 25ms 更紧，主进程一次长阻塞（封面缩图 / 批量任务）就会直接变成 `reanchors++` 与真机断音。
  - 240 实测（本地曲，24 并发前端请求 × 15s）：子进程 `chunks` 增量 2381（≈125.3/s），
    `reanchors`、`maxGap`、`loss` 增量全部为 **0** —— 推流节拍与主进程负载完全隔离。
- **in-proc 回落**：`MUSICFLOW_AIRPLAY_INPROC=1`（排障用，免 fork）；单测（VITEST）永不 fork。
- **强制 fork**：`MUSICFLOW_AIRPLAY_FORK=1`（显式开关，默认已是 fork，一般无需设置）。

## 1.3 状态归属（排障第一原则）

| 状态 | 归属 | 重启后 |
|---|---|---|
| 设备表 / 别名 / 禁用 | `airplay_devices`（DB） | 保留 |
| 队列 / 当前曲 / 轮播模式 | `device_queues`（DB） | 保留，启动 10s 后 `resumeActive` |
| 会话（RTSP/RTP） | 进程内存（或子进程） | **丢失**，需重新 cast |
| `volumeState` / 静音 | 进程内存 + `airplay_device_state`（DB） | 保留（2026-10-21 起持久化） |
| stream token | `airplay_stream_tokens`（DB） | 保留（30min TTL） |

---

# 第二部分：协议正确做法

## 2.1 设备发现

- 设备表**只**由 `_raop._tcp` 产生；`_airplay._tcp` 只给已存在的设备打 `supportsAp2` 能力标记。
- 纯 AP2-only 设备**不进**设备表（AP2 发送端未落地，进来只会变成“点了报错”的死设备）。
- TXT 关键字段：`et`（含 `1` = 支持 RSA）、`pk`（设备公钥）、`am`（型号）、`deviceid`。
- **不得把 `.local` 当可路由 host**：mDNS 记录没有 A/AAAA 时 `host` 必须回退到解析出的 IPv4；`svc.host` 只能作最后兜底（守卫 R16）。

## 2.2 取流会话

- AirPlay 使用**独立命名空间**：`/rest/airplay/stream/:token`。
- 不许复用 `/rest/dlna/stream/:token`：DLNA 的兼容头（`contentFeatures.dlna.org`、12h 假 `Content-Length`、ICY）不属于 AirPlay，且会把滤镜通道键钉死成 `dlna`。
- 同 `(songId, deviceId)` 的未过期 token **必须复用**（只续期）。否则同歌 seek 后 `mediaUri` 变化，`PlaybackTracker` 会判“换歌”并自动 advance（守卫 R22）。
- token 表落 SQLite：fork 模式下主进程 mint、子进程经回环 URL 消费，内存 Map 跨进程不可见。

## 2.3 RTSP 握手

```
TCP connect（端口 4515 LinkPlay / 5000 标准）
  → ANNOUNCE（SDP：ALAC 44100/16/2、RSA aeskey、latency）
  → SETUP（transport: RTP/AVP/UDP;control_port;timing_port）
  → RECORD
```

- 请求行：`METHOD <url> RTSP/1.0`（**版本段必须存在**，守卫 R20）。
- 加密：设备公钥 RSA-OAEP 加密 `aeskey` → 音频 AES-128-CBC。
- 超时预算（守卫 R18/R23）：
  - 常规 RTSP：10s
  - `TEARDOWN` / `FLUSH`：2.5s（设备不答也必须尽快放行）
  - 握手三步**合计** 8s（单步取 `max(1.5s, min(10s, 剩余预算))`）
  - `connect` 整体 12s（含 UDP bind / TCP connect / 三步握手），任一卡死都必须失败返回
- 日志锚点：`RTSP ANNOUNCE|SETUP|RECORD <status> (<ms>, 握手总耗时 <ms>)`、`UDP bind 完成 <ms>`、`RTSP TCP 已连上 <ms>`。

## 2.4 音频推送

- 编码：ffmpeg 解码任意源 → PCM → **RAW-ALAC**（`pcm_to_alac_raw`，`CHUNK_LEN=352` 帧/包，1408 字节）。
- 节拍：按墙钟定速，352 帧 @44.1kHz ≈ **7.98ms/包**；不要用 `sleep(固定值)` 累积漂移，必须用绝对时间对齐。
- 缓冲：解码侧预填充 **1.5s**；PCM 队列上限 **10s**；超过上限 `pause` ffmpeg stdout（背压），回落到一半 `resume`。不丢帧。
- SYNC 包：NTP 锚点锚**推流墙钟**；`seek` 只改变内容偏移，**不得**把内容偏移当成未来时间（守卫 R12）。
- 丢包：依赖接收端的 NTP timing 请求做重传（libraop 同款语义）。
- 可观测：`RaopRealtimeStats`（发包数、`reanchors`、最大包间隔）。单次包间隔 > 50ms 打 `HEALTH_WARN_GAP_MS` 告警。

## 2.5 控制语义

| 操作 | 实现 | 注意事项 |
|---|---|---|
| pause | RTSP `SET_PARAMETER`（`rate: 0`） | 保持会话，不 TEARDOWN |
| resume | `rate: 1` | 不重建会话 |
| stop | `FLUSH` + `TEARDOWN` | 清理类请求用 2.5s 短超时 |
| seek | **完整重建会话**（TEARDOWN → ANNOUNCE/SETUP/RECORD） | 这是协议语义，不是实现偷懒 |
| volume | `SET_PARAMETER volume: <dB>`（0→-144，100→0dB） | LinkPlay（HiVi/MUZO 等）**忽略**该指令 → 必须转发同 host 的 DLNA `RenderingControl.SetVolume`（守卫 R21） |
| mute | 独立状态位 | 取消静音恢复**原音量**，不能靠“音量置 0”实现 |

## 2.6 与队列/播放器集成

- **PLAYING 主动上报**：会话建立成功立即上报一次（不等 5s 轮询）。这是“放完不自动下一首 / 从头重播 / 切歌无效”三类现场问题的共同修复点（守卫 R1）。
- **IDLE 必须带真实落点**：`sessionEnded` 携带 `positionSec/durationSec`，队列据此判断“自然结束”还是“异常停止”。
- **过期会话抑制**：被新起播/显式 stop 取代的旧会话，其 finalizer 上报的 `IDLE` 必须带 `current=false` 并被主进程**抑制**，否则会把新曲判成“已结束”。
- **状态词表归一**：内部 `PAUSED/IDLE` 在 API 出口翻译为 `PAUSED_PLAYBACK/STOPPED`（客户端只认这套，守卫 R15）。

## 2.7 双协议互斥（AirPlay ↔ 同一台 DLNA 设备）

HiVi / MUZO / WR320 都是 **同时广播 AirPlay + DLNA** 的双协议设备，同一台机器的两个入口必须互斥：

1. AirPlay 起播前：`QueueController.stopPlayback(dlnaPeer)` **冻结** DLNA 队列 → `stopDevicePlayback(dlnaPeer)` 发 SOAP `Stop`。
2. 反向：DLNA 起播时 `stopAirPlaySessionsForHost(host)`。
3. 顺序不可颠倒：必须先冻结队列再停设备，否则 DLNA 侧 `GENA` 的 `STOPPED` 会触发队列自动切歌。
4. 互斥让位有 **6s 硬上限**；旧会话收尾 **4s 硬上限**（守卫 R18）。上限放在助手内部，保证互斥守卫 R2 的两次直调计数不被破坏。
5. 起播分段日志：`AirPlay 起播分段耗时: 互斥DLNA=<ms> 旧会话TEARDOWN=<ms> RAOP握手=<ms>`。
6. **停稳窗（2026-10-22）**：DLNA `Stop` 的 SOAP 200 只代表指令已受理，固件切输入还要时间。AirPlay 起播前若 DLNA **确实在播**（`QueueController` 快照 `isActive`），必须轮询 `GetTransportInfo` 直到 `STOPPED`（上限 2.5s），再给 300ms 宽限，然后才建 RAOP 会话。日志：`双协议互斥:DLNA 已停稳,开始建 AirPlay 会话 … state=STOPPED ms=…`。
7. **反向收尾守卫（2026-10-22，关键）**：DLNA 侧的 `stop/reset` 在发 SOAP `Stop` 前必须检查同 host 是否有活跃 AirPlay 会话（`hasActiveAirPlaySessionForHost`）。**有则只清本地队列、不下发设备 Stop** —— 同一台 Linkplay/HiVi 的 DLNA Stop 会连带停掉 AirPlay 输出（详见 §2.11）。`stopDevicePlayback`（互斥让位）**不设**此守卫，AirPlay 起播前必须仍能硬停 DLNA。

## 2.8 起播即落位（流转接续）★ 2026-10-21

**唯一正确做法**：把源端进度交给**本次**握手。

```
transfer-from（源 DLNA → 目标 AirPlay）
  → 读源进度 inCastPos
  → playFrom(..., startPositionMs = inCastPos*1000)
  → UniversalPlayer.playMedia(item, baseUrl, startMs)
  → AirPlay protocolPlayer: seekSec = startMs/1000
  → castToAirPlayDevice({ seekSec }) → 唯一的 ANNOUNCE/SETUP/RECORD
  → 不再补 seek
```

反面做法（**已证伪**）：先 `cast`（从头起播）→ 再 `seekAirPlay` 对齐。AirPlay 的 seek 是完整重建会话，等于一次流转连开 2~3 条 RTSP 会话；HiVi 只认一条会话，第 2/3 次 `RECORD` **永久不答**，现场表现为“流转经常失败 / 接续无声”。

## 2.9 失败与恢复

| 现象 | 判定 | 处置 |
|---|---|---|
| 握手超预算 | `RTSP <method> timeout(<ms>)` | 快速失败，交上层重投；**不得**拖到 cast 30s 硬顶 |
| cast 超 30s | `playMedia 超过 30000ms 未返回(cast 挂死)` | 兜底回调返回 `null`（**不得 throw**）→ async 内抛错 → `player.stop()` 回收半开会话 |
| 设备离线 | `available=false` | 队列悬挂（不 deactivate），设备回归后 `resumeActive` |
| 容器重启 | 启动日志 `resuming N active device queue(s)` | 10s 后 `resumeActive`；设备缓存需先由 SSDP/mDNS 填充 |

## 2.10 重启后音量保持 ★ 2026-10-21

**现象**：容器重启后设备音量被改成 20。

**根因（最终结论）**：**HA 自动化**在设备上线/容器重启后调用 `media_player.volume_set` 把音量设为 20，**与本项目无关**。日志 `[peer-volume] <peer> <- 20 ua=HomeAssistant/…aiohttp` 可直接确认来源。

**本项目侧的职责边界**：只保证「重启后保留用户上次设置」这条不变量，不对第三方行为做拦截。

1. 服务端：`airplay_device_state` 设置即落库、`getAirPlayStatus` 用持久值播种；永久删除设备时清行。
2. HA 集成（`hass-musicflow` v2.1.2）：实体剪枝加 120s 恢复窗口 —— 避免后端重启时实体被瞬时剪掉再重建。属集成稳定性改进，与「20」无因果关系。

> **已否决的做法（4.6.57 移除）**：曾按「启动 120s 内 + HA UA + 每 peer 第一笔」静默丢弃音量/静音请求。这不合语义 —— 用户在重启后任何时刻调音量都必须生效；UA 匹配也脆弱。现在写入口只保留统一解析与永久观测日志，不做任何按来源/时间窗的过滤。

**真机验证**：设 48 → 重启容器 → `airplay` 状态 48、同 host DLNA 设备实测音量 48、DB 仍为 48；Sendspin 38、群组 70 均前后一致（前提：HA 自动化不介入）。

**观测锚点**：`[peer-volume] <peer> <- <value> ua=<UA>`、`[peer-mute] ...`。

## 2.11 同设备流转后的源端收尾（客户端 reset）★ 2026-10-22

**适用设备**：同时广播 AirPlay + DLNA 的合一设备（HiVi H5MKII、MUZO、WR320 等），
两个入口 `airplay:<id>` / `dlna:<uuid>` 共享同一个 `host`。

### 完整时序（客户端真实行为）

```
1. 主卧(DLNA) 正在播
2. POST /peers/airplay:<HiVi>/queue/transfer-from  { from: "dlna:主卧" }
     → 读源进度（起播前定格）→ playFrom(startMs) → 本次 RAOP 会话即落位
     → 互斥：冻结 DLNA 队列 → stopDevicePlayback(主卧) → 等 STOPPED + 300ms
3. 客户端随即 POST /peers/dlna:主卧/reset         ← 源端收尾
     → stopPlayback + stopDevice(主卧)
```

### 致命点：DLNA Stop 会连带停掉 AirPlay 输出

同一台设备的 DLNA `Stop` **不是**只作用于 DLNA 通道：固件会停掉整机播放器。
第 3 步若照旧向设备下发 SOAP `Stop`，刚建立的 AirPlay 会话立刻静音，而服务端
RAOP 仍在推流、位置照走 —— 用户看到的就是「队列和进度都过来了，但一点声音没有」。
此时再拖一次进度会重建会话，设备已处于停止态，反而出声。

240 现场（2026-10-22，逐秒取证）：

```
16:31:09.947 RTSP RECORD 200 → AirPlay 会话建立
16:31:10.167 [DLNA][Stop] 发起   ← 客户端 reset 源端，1.2s 后到达
16:31:11.180 [ws][state] STOPPED
16:31:11+   服务端 AP=PLAYING 位置持续前进；设备 getPlayerStatus=stop / curpos=0
```

### 正确方案（已实现）

1. `airplay/control.ts` 导出 `hasActiveAirPlaySessionForHost(host)`：同 host 是否存在
   活跃 AirPlay 会话（in-proc 看 `sessions`，fork 看子进程镜像；复用 `hasActiveSession`）。
2. `dlna/control.ts` 的 `stopDevice()` 在下发 Stop **之前**判定：
   - host 取 `device.avTransportUrl`（**不要用 `location`**：持久化/缓存记录可能缺该字段，
     得到空串会让守卫静默失效）；
   - 同 host 有活跃 AirPlay 会话时 → **只做本地收尾**（事件态置 `STOPPED`），直接 return；
   - 判定异常 → 按旧口径执行（宁可停，不可漏）。
3. `stopDevicePlayback()`（AirPlay 起播前的互斥让位）**保持原样**，不得加这个守卫；
   否则 AirPlay 起播时 DLNA 停不掉，设备仍占着 DLNA 输入。
4. DLNA 侧仍可 `stopPlayback` 清掉本地队列 / `isActive`，客户端感知与旧行为一致。

### 验收判据（不依赖人耳）

用设备自己的 Linkplay HTTP 接口取真实播放态，而不是只看服务端进度：

```bash
curl -s "http://<设备IP>/httpapi.asp?command=getPlayerStatus"
# 健康：{"status":"play","curpos":"<递增>","vol":"31","mute":"0"}
# 无声：{"status":"stop","curpos":"0"}（服务端仍报 PLAYING）
```

验收序列：DLNA 起播 → transfer-from 到 AirPlay → 立即 `POST /peers/<源端>/reset`
→ 连续采样 30s，`status` 必须保持 `play` 且 `curpos` 递增。
日志必须出现：`[DLNA][Stop] … 同 host AirPlay 会话在播 → 跳过设备 Stop(防误杀 AirPlay 输出)`。

> **部署注意**：该守卫曾以热补丁写入容器 `dist`，随后一次 `docker compose up --force-recreate`
> 用镜像重建容器把补丁覆盖，现场表现为「有时能出声、有时又不行」。热补丁验证通过后
> 必须尽快走正式发版（镜像内置），不要把热补丁当作最终交付。

## 2.12 独立子进程的 RPC 健壮性 ★ 2026-10-22

fork 模式首次真机验证暴露两处「子进程 RPC 永久挂起」，表现为拖动进度报
`airplay rpc 超时: cast (25000ms)`、随后起播报 `RAOP connect 总超时(12000ms)`：

1. **RTSP 连接关闭不 reject**：`sendRtsp` 在等响应期间对端关闭时只 `clearTimeout`，
   Promise 永不 settle ⇒ `player.stop()`/`cast()` 永久挂起。修复：`close`/`error`
   一律 reject（带 `socket closed`），并在 cleanup 时摘掉监听器。
2. **子进程收尾无上限**：主进程 in-proc 用 `withDeadline(4s)` 包住旧会话收尾，子进程却直接
   `await player.stop()`。修复：`AirplaySessionRuntime.stop()` 用 `STOP_DEADLINE_MS=4s`
   （可用 `AIRPLAY_STOP_DEADLINE_MS` 覆盖）包住；超时调用 `RaopPlayer.forceClose()`
   立刻释放 socket/RTP 端口，保证 RPC 一定回包。
3. **微任务饿死 IPC**：`producer` 有 10s 抖动缓冲时，追赶发包可连续数百次只走微任务，
   子进程的 IPC/RTSP 响应（poll 阶段）被饿死。修复：每追发 16 包 `setImmediate` 让出一次。

**fork 路径与 in-proc 的对齐（易漏）**：子进程的 `cast`/`seek` 也必须把偏移编进
**服务端回环流** `?timeOffset=N`，`spawnDecoder(url, undefined)`；绝不对 live FLAC 做
`-ss`（残帧 ⇒ 有进度无声，见 §2.11 / 4.6.66）。

**真机回归（240 + HiVi H5MKII，fork 默认）**：起播 / seek 60 / 暂停 → `/play` 恢复 /
音量 40（转发到同 host DLNA）/ 停止 / 主卧→HiVi 流转 + reset 源端 / AP→DL→AP 快速往返，
设备 `getPlayerStatus` 全程 `play` 且 `curpos` 前进；无 `rpc 超时`、无 `RAOP connect 总超时`。

## 2.13 组时间线同步（v4.11.0，D 族不变量）★ 2026-11-01

多台 AirPlay 设备同组时，「同源同拍」**不是**各台自己起播再事后校准，而是全组共享**一条组时间线**：
组泵产出的 48k PCM 带同一个组时间线 `tsUs`，每个成员的桥会话从**同一个内容零点**（`plan.anchorUs`，
由组锚点登记册下发）出发，只有各自的**可听锚点**再按自己的成员补偿平移。

总开关 `bridgeSyncGroupTimelineEnabled()`（`rates.ts`，缺省开；`MF_BRIDGE_SYNC_GROUP_TIMELINE=0` 回退旧口径）。

两条总纲（家族前提，改动前必读）：

- **成员补偿只落在「映射锚点 / AP2 出声锚点」**（`mapAnchorUs = sync ? anchorUs + shiftUs : anchorUs`），
  **绝不进送包节拍**（`beatAnchorUs` 只含全组同值的 `groupDelayUs(rate)`）。旧形态把补偿加进投递戳，
  实测直接造成「同刻送到各成员的内容不同」：+2000ms 成员 skip 4.75s / 两次 pacing rebase，
  -650ms 成员 `droppedFrames` 12s。
- **桥开关开启时，AirPlay 成员一律不得回落 solo cast**（`prepareBridgeRoute` 失败只记 `bridgeUnavailable`）。
  回落 solo = 该设备自拉流、脱离组时间线，组内「同源同拍」立刻失效。

| 编号 | 不变量 | 现状实现（唯一出处） | 破坏后的真机现象 |
|---|---|---|---|
| D4 | 对齐零点 = **组时间线锚点**，不是本会话首帧 | `maybeBeginStream`：`new BridgeTimelineAligner(bridgeSyncGroupTimelineEnabled() ? plan.anchorUs : plan.forceNow && firstFrameTsUs !== null ? firstFrameTsUs : plan.anchorUs, ...)`；锚点不可达时打 `anchor unreachable` 并 `this.anchorUs = plan.anchorUs` 重锚 | 重建/迟到加入的成员从「旧进度」起播，用户只看到「各台进度不一样」 |
| D5 | 早于内容零点（`_drop_until_us`）的输入**整块丢弃、不补静音** | 对齐器 `contentAnchorUs` getter = `anchorUs`；`resampleIn` 入口 `if (this.groupTimelineSync && entry.tsUs < aligner.contentAnchorUs)` ⇒ 只累加 `droppedFrames` 后 return，**绝不 `appendOut`** | 让对齐器去 drop：`outBuf` 被裁空 ⇒ 补静音 ⇒ 开头整段丢音 |
| D6 | 手动 next/prev 才回拨 RTP ts；自动换歌是**纯内容替换** | `BRIDGE_MANUAL_REWIND_MS = 1662`（44.1k 实际落 1.660s，基线来自 17 次实测 p50 1.662s）、`BRIDGE_MANUAL_REWIND_TTL_MS = 10_000`；只在 `this.ap2Session === null` 的手动分支登记并消费后清零；`onBoundary` 的 `if (reason === "track" && !manual)` 只 `stopGapFiller()`（0 FLUSH / 0 RECORD / 不 `reconnectRaop`）；暖复用 `prev.applyAnchorShift(opts.anchorShiftUs ?? 0)` | 不回拨 ⇒ 设备侧 RTP 时间线跳变被判非法包；回拨扩散到自动换歌 ⇒ 每首开头静音一下 |
| D7 | 同组同代次（generation）共享**一个**锚点 | `BridgeGroupAnchorRegistry.publish/peek`：`peek` 校验可达性（`anchorUs + GROUP_ANCHOR_LATE_TOLERANCE_US < nowHostUs + floorLeadUs` ⇒ `null`）；先 peek、未命中才 `publish(plan.anchorUs)`；仅 `bridgeSyncGroupTimelineEnabled() && !!groupKey` 时启用；管理器 `new BridgeSession(opts, this.groupAnchors, this.groupBoundaries)` 注入两本登记册 | 各成员 RECORD 握手时差直接变成内容错位（实测 `best_lag=6` 包） |
| D8 | 组级边界处置**全组一致**（clear 优先）+ 补静音上限抬到 10s + 内容轴污染即重规划 | `BridgeGroupBoundaryRegistry.publish(groupKey, generation >>> 0, !localKeep)` + `isClearRequired(...)`；组同步模式 `insertCapFrames = rate * 10`；超长断料本地跳段仍在（`act.insertFrames > rate * 2`）；`isContentAxisPoisoned()` = `stats.skippedFrames > 0` ⇒ `resetTimeline(reason)`（清锚点/对齐器、`streamAborted = true`、统计归零）；暖复用前 `if (prev.isContentAxisPoisoned()) prev.resetTimeline("warm-reuse-poisoned")` | 一台清队列、一台保留 ⇒ 组内内容轴分叉（跨换歌粘住 2.95s），只能整组重规划 |
| D9 | 改成员补偿**必生效** | `control.ts: bridgeRebuildDelayDevice` → `airplaySupervisor.rpc<boolean>("bridgeRebuildDelay", { deviceId, shiftUs })` → 子进程 `case "bridgeRebuildDelay"` → `bridgeSessions.rebuildForShift`（`ev: "rebuild-shift"` + `await this.reconnectRaop()` + `if (!this.applyAnchorShift(shiftUs)) return false`）；AP2 出口无 RTP 时间线 ⇒ 只 `applyAnchorShift` 后返回 false（交路由兜底）；`PUT /v1/groups/:id/delays` 三段兜底 = 重建成员会话 → `rebuildBridgeRoutes` → 逐成员 `bridgeJoinMember` | 只靠 SYNC 平移 ⇒ 接收端只在 RECORD 吃映射，**出声时刻其实没变**（用户：调了延迟没反应） |

**代价（必须提前告知用户）**：D9 生效要重建该成员 RTSP 会话 ⇒ 该设备 **1~2s 静音**；AP2 会话不重连，
要等下一次起流才完全对齐。自动换歌（D6）**没有**这个代价 —— 它是纯内容替换。

**守卫**：`check-airplay-bridge.mjs` 的 ⑯（锚点基准不含补偿）+ ⑳（D4~D9 共 22 条）已把这些形态钉死；
把它改回「看起来更合理」的写法会在 CI 直接失败，不会再靠听感发现。

---

### 2.13.1 桥投递最新口径（2026-11-30）

- **桥 → 泵的存量上行**：`bridgeSession` tick 现在同时上报 `backlogMs`（桥内垫子）与
  `deviceLeadMs`（设备已收未播）：`bridgeStatsSink` → supervisor `bridgeHealth.record` →
  sendspin rpc `bridgeHealth` → `SendspinServer.bridgeDeviceLeadMs`。泵侧 `bridgeHoldMs()`
  取组内**最薄**一座桥的 `backlog + deviceLead`。
- **曲末续静音按缺口补（方案 A）**：`holdFloor = max(BRIDGE_END_DRAIN_MARGIN_MS, bridgeHoldMs())`，
  `silenceNeed = max(0, drainMs − max(0, contentMs − holdFloor))`。存量盖得住 ⇒ 一帧不补
  （日志 `reason=covered`）；盖不住才补缺口。禁止再按 `extraDrainMs` 无条件灌满
  —— 曾造成每首结尾 8s（单桥）/ 30s（群组）可闻静音。
- **换曲起点 seek 吸收（2026-11-30）**：`reason=seek && prevReason=track && 同代次 && 距上一界 ≤10s`
  视为「本曲起点声明」吸收（`ev: track-initial-seek-absorbed`），不清队列、不触发 FLUSH。
  用户真实 seek 必然换代（240 实证 gen 变化），不受影响；冷启动独播时 initial-seek 实测 4–6s 才到，
  故窗口放宽到 10s。
- **组起播 idle 成员只读探活（2026-11-30）**：组起播对处于 idle 的 AirPlay 成员只读探活，
  不触发其自建会话/重连，避免把空闲设备拉进第二条 RTSP 会话。
- **组时间线 D4–D9 不变**（上表）：成员补偿只落在映射/出声锚点，绝不进送包节拍。

# 第三部分：超时与预算总表

| 项 | 值 | 常量 / 位置 | 破坏后果 |
|---|---|---|---|
| 常规 RTSP | 10s | `RTSP_TIMEOUT_MS` | 慢设备拖死操作 |
| TEARDOWN / FLUSH | 2.5s | `RTSP_CLEANUP_TIMEOUT_MS` | 新 cast 被旧会话拖着 |
| 握手总预算 | 8s | `HANDSHAKE_BUDGET_MS` | 三步各 10s = 撞 30s cast 硬顶 |
| 握手单步下限 | 1.5s | `RTSP_STEP_MIN_MS` | 预算将尽时设备没机会应答 |
| RAOP connect | 12s | `AIRPLAY_CONNECT_BUDGET_MS`（可覆盖） | `bindUdp` 卡死 → 永久占闸 |
| DLNA 互斥让位 | 6s | `DLNA_YIELD_DEADLINE_MS` | 慢 DLNA 拖死 AirPlay 起播 |
| 旧会话收尾 | 4s | `STOP_SESSION_DEADLINE_MS` | 同上 |
| cast 硬顶 | 30s | `MF_CAST_TIMEOUT_MS`（可覆盖） | 超时回调 throw → 进程退出 |
| 设备闸 | 串行 | `withDeviceGate` | 无上限的占闸 = 该设备后续全部静默排队 |
| 子进程会话收尾 | 4s | `STOP_DEADLINE_MS`（`AIRPLAY_STOP_DEADLINE_MS` 可覆盖） | 设备不答 TEARDOWN ⇒ cast/seek RPC 挂死 |

---

# 第四部分：设备兼容矩阵（实测）

| 设备 | 协议 | 端口 | RSA | 音量 | 已知限制 |
|---|---|---|---|---|---|
| HiVi H5MKII | AP1 + DLNA | 4515 | 是 | **忽略 RAOP 音量** → 走 DLNA 转发 | 单会话；连续建会话时后续 `RECORD` 永久不答 |
| MUZO | AP1 + DLNA | 4515 | 是 | 同上 | 同上 |
| WR320 | AP1 + DLNA | 4515 | 是 | 同上 | 同上 |
| shairport-sync（230 AP1/AP2） | AP1 | 7000 / 7100 | 是 | `ignore_volume_control=yes` | 严格校验 `RTSP/1.0`；用于 RIFF/PCM 双端对账 |
| 纯 AP2 设备 | AP2 | — | — | — | **暂不支持**（发送端未落地） |

---

# 第五部分：验收方案

## 5.1 判定原则：双端对账

**只看服务端 `/status` 不算通过。** 每一条用例必须同时满足：

1. 服务端：`state=PLAYING`、`position` 按 1:1 前进、队列 `currentIndex` 正确；
2. 播放器侧：目标接收端真实产出音频（PCM 字节增量 ≈ 176400 B/s 且 RMS > -60dB）；
3. 进程健康：`RestartCount` 不增长、日志无 `cast 挂死` / `RECORD timeout`。

## 5.2 用例矩阵

| # | 用例 | 操作 | 通过判据 |
|---|---|---|---|
| A1 | 起播 | `POST /v1/peers/airplay:<id>/queue/play` | ≤ 2s 进入 PLAYING；AP1 PCM 10s 内 ≥ 1.5s 音频；RMS > -60dB |
| A2 | 暂停/恢复 | `POST .../pause`、`.../play` | 会话不断、PCM 停止/恢复、position 不跳 |
| A3 | 停止 | `POST .../stop` | `RTSP TEARDOWN` 有应答；设备 PCM 停止；队列保留 |
| A4 | 拖动（seek） | `POST .../seek {seconds}` | 新会话建立；落点误差 ≤ 1s；position 继续 1:1 |
| A5 | 拖动后 3s 内再拖 | 连续两次 seek | 第二次仍成功；无 `RECORD timeout` |
| A6 | 自然结束 | 播放至结尾 | `IDLE` 带真实落点；自动切下一首（不重播本首） |
| A7 | 流转接续 | DLNA 播 30s → `transfer-from` 到 AirPlay | ≤ 7s 完成；**只有一条** RTSP 会话；落点一致；`RECORD 200` |
| A8 | 连续流转 ×10 | 重复 A7 10 次 | 10/10 成功；`RestartCount` 保持 0 |
| A9 | 双协议互斥 | AirPlay 在播时向同 host DLNA 发起 cast | DLNA 先 Stop；AirPlay 会话被正确清理；无交叉出声 |
| A10 | 容器重启恢复 | `docker restart musicflow` | 10s 后 `resuming`；队列续播；不重复建会话 |
| A11 | 音量/静音 | `POST .../volume {0..100}`、`.../mute` | LinkPlay 设备实际音量跟随（DLNA 转发）；静音恢复原音量 |
| A12 | 离线设备 | 断电接收端 10s 后回归 | 队列悬挂不丢；回归后 `resumeActive` 续播 |

## 5.3 230 测试床模拟器

| 链路 | 启动方式 | 真实数据源 |
|---|---|---|
| AirPlay AP1/AP2 | `<测试床脚本目录>/restart_players.sh`（shairport-sync 7000/7100） | `<测试床脚本目录>/ap1a_out.pcm`、`<测试床脚本目录>/ap2a_out.pcm` |
| DLNA | `node <测试床脚本目录>/dlna_mock.js 49500 <测试床IP>` | `http://127.0.0.1:49501/__state`（bytes/state/offset） |
| Sendspin SDK/C++ | 同上（`run_ss.sh` 守护） | `ss_pcm_out.pcm`、`ss_flac_out.pcm`、`ss_cpp.pcm` |

详细的启动/调试/判据见 [`播放器链路调试与模拟播放器验收手册.md`](./播放器链路调试与模拟播放器验收手册.md)。

## 5.4 一键验收脚本

| 脚本 | 用途 |
|---|---|
| `<测试床脚本目录>/ops2.py` | 全可能性操作矩阵（服务端 + 播放器侧逐条对账） |
| `<测试床脚本目录>/apdiag.py` | AirPlay 双端对账：空闲/播放/拖动/停止四段（RTP 锚点 + PCM 能量） |
| `<测试床脚本目录>/apwin.py` | 指定时间窗 PCM 截取 + `volumedetect` |
| `<测试床脚本目录>/hivi_one2.py` | HiVi 单次流转（DLNA→AirPlay）计时与状态 |
| `<测试床脚本目录>/hivi_stress3b.py` | HiVi 流转压测 + `RestartCount` 监控 |
| `<测试床脚本目录>/twoside.py` | 双端对账公共库（登录/peers/sizes/anchor/rms/snap） |

---

## 5.5 同一台设备的双协议流转（AirPlay ↔ DLNA，2026-10-21）

HiVi H5MKII 同时以 `airplay:00226C••••••`（HiVi）与 `dlna:FF31••••-…`（别名「主卧」）出现 —— 同一台设备两个身份。流转必须按「同一物理设备换协议」处理，五条判据（**完整方案见 §8**）：

| # | 判据 | 违反后的真机表现 |
|---|---|---|
| 1 | **同设备识别**：AirPlay host == DLNA renderer `location` 的 hostname（与双协议互斥同一套映射） | 流转被当成两台设备，双会话抢同一台机器 |
| 2 | **落点定格**：源端进度必须在**任何起播动作之前**读取（互斥会立刻停源端） | 落点恒 0 |
| 3 | **起播即落位**：DLNA 把 `startMs` 编进 `timeOffset` 并初始化位置基线；AirPlay 走 `playMedia(startMs)` 的 `seekSec` | 进度条从 0 重爬 |
| 4 | **反向互斥对称**：停 AirPlay 会话前先冻结它的队列 | 设备回 IDLE 被判「放完」→ advance → 反杀新建的 DLNA 会话 |
| 5 | **源端收尾不得碰设备**：`stopDevice` 用 `hasActiveAirPlaySessionForHost` 守卫，只清本地队列（详见 §2.11） | 客户端 reset 源端时连带停掉 AirPlay 输出 |

守卫：**R25**（同设备识别 / 落点定格 / timeOffset / 基线偏移 / 冻结后再停 / 单会话）、**R28**（偏移走服务端回环流 + 停稳窗）、**R29**（反向收尾守卫）。真机记录见 §8.10。

## 5.6 桥接与组时间线验收（2026-11-30 最新标准）

**采集（240）**：

```bash
docker logs --since 40m musicflow 2>&1 | grep -E '\[airplay-bridge\]|ring-diag|bridge-drain-fill|track-initial-seek-absorbed|group-boundary'
```

`ring-diag` 读法：`dropOld` 必须为 0；`bufferedMs` 与 `inQMs` 同向、无持续下滑；`budgetMs` 不得长期为 0。

**通过标准（每条独立判定，缺一不可）**：

1. 自动换歌 ×5：`[airplay-bridge]` tick 连续、无断档（相邻 tick 间隔 ≤ 1.5 × `BRIDGE_PUSH_TICK_MS=250ms`）；
   桥会话不重连（`RestartCount`=0，无 `reconnectRaop`）。
2. 曲末：`bridge-drain-fill` 中 `reason=covered` 占比 = 100%（缺口分支只在设备真实缺料时出现）；
   听感无曲末静音。
3. 换曲：`track-initial-seek-absorbed` 出现，且**不得**紧随 FLUSH / `realign` 风暴；
   用户真实 seek 仍必须换代（`generation` 变化）。
4. 群组（AirPlay + Sendspin 混合）切歌 ×5：桥 tick 连续、`silenceChunks` Δ=0、
   成员位置差 ≤ 100ms、`droppedFrames` 不增长。
5. 回归守卫全绿：`check-airplay-bridge.mjs`（含 D4–D9 的 ⑳）、`check-airplay-playback-chain.mjs`、
   `check-airplay-dlna-mutex.mjs`、`check-airplay-ap2-discovery.mjs`、`check-airplay-decode-af.mjs`、
   `check-airplay-rtsp-line.mjs`、`check-airplay-stream-auth.mjs`。

**判废**：任一换歌出现可闻静音/断音、桥 tick 断档 > 2s、或 `RestartCount` 增长 ⇒ 按 §9.2 回滚该阶段并留证。

# 第六部分：踩坑录（**被推翻的旧结论**）

1. **“seek 可以原地换流”** —— 错。AirPlay seek 必须 TEARDOWN 后重建会话；任何“复用旧会话换 streamUrl”的实现都会在真机上不出声。
2. **“流转时先起播再 seek 更简单”** —— 错，且是 2026-10-21 HiVi 流转失败的直接根因。一次流转只能建一条会话（§2.8）。
3. **“超时兜底可以在定时器里 throw”** —— 错。`setTimeout` 回调里的异常没有 Promise 承接，直接结束 Node 进程；现场表现为接口 connection refused + `RestartCount` 持续增长。
4. **“握手三步各 10s 就够了”** —— 错。合计 30s 正好等于 cast 硬顶，慢设备会让一次流转必然失败。必须有 8s 总预算。
5. **“TEARDOWN 反正设备会回，等 10s 无妨”** —— 错。旧会话收尾会阻塞新 cast，清理类请求必须短超时。
6. **“RTSP 请求行可以省版本段”** —— 错。LinkPlay 宽松、shairport-sync 严格；省版本段时只有部分设备 400，极难定位。
7. **“mDNS 给的 `.local` 主机名可以直接连”** —— 错。无 A 记录时连接必失败，必须用解析出的 IPv4。
8. **“AirPlay 音量走 SET_PARAMETER 就够了”** —— 错。LinkPlay 全系忽略该指令，音量条不动；必须转发同 host 的 DLNA RenderingControl。
9. **“静音就是把音量设 0”** —— 错。会丢原音量，取消静音无法恢复。
10. **“设备放完自然停 = 直接 IDLE 即可”** —— 不完整。IDLE 必须带落点，且过期会话的 IDLE 必须被抑制，否则会误判结束/误切歌。
11. **“AirPlay 可以复用 DLNA 取流路由”** —— 错。DLNA 兼容头与滤镜通道键会串链路；必须独立 token 命名空间。
12. **“重启后音量变 20 是项目里谁在回放”** —— 最终定位为 **HA 自动化**调用 `media_player.volume_set` 设 20，与本项目无关；`[peer-volume]` 日志的 UA 可直接确认来源。项目侧的职责只有「重启保留用户上次设置」（落库 + 持久值播种），**不得**用吞请求的方式兜第三方行为。
13. **“DLNA Stop 只影响 DLNA 通道”** —— 错。同一台 Linkplay/HiVi 上的 DLNA `Stop` 会停掉整机播放器，连带静音 AirPlay。客户端流转后 `reset` 源端 DLNA 时若照发 Stop，就会得到「进度在走、完全没有声」；必须在 `stopDevice` 里挡掉（§2.11）。
14. **“热补丁部署过的容器可以随便 force-recreate”** —— 错。`docker compose up --force-recreate` 会用镜像重建容器，热补丁写进 `dist` 的文件全部丢失，现场表现为「同一个操作有时能出声、有时不行」。热补丁验证通过后必须走正式发版。
15. **“接续由起播侧与泵侧各判一次，只要判据写成一样的就不会冲突”** —— 错。两次**求值时刻**不同，`waitUs`（`from − now`）在临界点必然翻转：240 实测曲末 `差=35317ms`（同一现场事件，早期记录写 35316，以 35317 为准）被旧阈值 35000ms 否决，1.5s 后起播侧再算却通过 ⇒ 起播侧 `continuity=true`、泵侧 `false`，两套时间轴并存（2026-11-24 10:16）。正解：曲末那一拍用 `cursorUs` **一次定死** granted/denied，两侧只读（文末增补 §A-2）。
16. **“`interrupted = pump.active` 足以区分手动打断与自然播完”** —— 错。240 现场 17:26:07：`pushLoop` 收尾（`running` 仍 true）与 QueueController auto-advance 之间隔了 **~350ms**，这段窗口被误判成「手动打断」⇒ `continuity=false` ⇒ `clearPlayback()` 清空 ring ⇒ 泵仍按 `contig` 把新曲首帧锚在**已清空的内容尾**之后（now+33.3s）⇒ 两台桥同时断粮 3 分钟。正解：`pump.active && !pump.naturalEnded`（§A-3）。
17. **“`inQueueMs` 就是缓冲深度，可以拿它当调参目标”** —— 错。里面含**对齐器补入的静音**在设备队列里排队：历史「缓冲 2.6s」中 `insertedFrames=117866`（≈2.67s）就是这部分；forceNow 语义下设备「到包即播」，lead 拉长不转化为缓冲（cold lead 3s 时 `deltaUs` 仍 1.56s）。真实提前量只看 `deltaUs`（§A-8）。
18. **“按成员补偿扩投递视界，能治负补偿设备的持续追发”** —— **已证伪**。`c4190985` 按 `|shift|` 给 iEAST 加视界（当时局部指标确实好转：inQ 75ms→3175ms、late 39410→3），但随即被 `53f7c8c2` revert：现场 `newgenSkip` 7~9 万帧、`cursor-jump` 31 次。正解：同组不同成员的投递视界**必须完全一致**，补偿只落桥会话锚点（§A-9 铁律 1/3）。
19. **“父侧也按 backlog 做水位伺服更稳”** —— 错，且会与子进程打架：父侧灌 2s 到 ring → 子进程只喂 105ms → 父侧 `due=0` → 子进程排空 → 父侧又灌 2s，真机 `inQueue` **875↔5650** 剧烈跳动 ⇒ 可闻卡顿。正解：父侧只填到投递上沿，水位由子进程 `startRingDrain` 按设备 inQ 伺服（`sendspin/server.ts:1551-1556`、`bridgeSession.ts:1495`，§A-9 铁律 4）。
20. **“8s 投递视界能把设备缓冲堆起来”** —— **两次证伪**。视界 8s 时游标贴到 8.5s，推给设备的内容超出其队列容量（实测 `maxQueueMs=4163ms`）⇒ 设备直接丢弃 ⇒ `inQMs=0`、`late=17006`（真机 iEAST `cursorVsNow=8494 / horizonMs=8500`）。当前 **5s**，且必须 > 设备目标缓冲 3.5s + ring 存货 1.5s（§A-5）。

---

# 第七部分：回归守卫（7 个脚本 / 338 个 `check()` 静态调用点(其中 1 处是 8 次展开的模板) ⇒ 运行时 348 条断言；2026-11-30 实测）

七个零依赖 node 脚本,全部挂 `.github/workflows/ci.yml`。**它们钉的不是风格,是
已经付过真机代价的静默故障** —— 每条断言都做过「最小违规反证」,删掉即回归对应 bug。

| 脚本 | 运行时断言 | 钉的面 | 失败时的现场表现 |
|---|---|---|---|
| `check-airplay-stream-auth.mjs` | 19 | 取流鉴权豁免面 / token 自校验 | 裸拉曲目、或新取流端 401/无限流 |
| `check-airplay-dlna-mutex.mjs` | 11 | 同 host 双协议互斥单一助手 | 「有进度没声音」 |
| `check-airplay-decode-af.mjs` | 21 | 解码 `-af` 只留协议输出段 | 动态被二次压缩 / 设备无声 |
| `check-airplay-playback-chain.mjs` | 149 | R1~R30 全链路契约 | 卡 PLAYING、误切歌、流转失败、RPC 挂死 |
| `check-airplay-rtsp-line.mjs` | 6 | RTSP 请求行三段 | 部分接收端 `400` |
| `check-airplay-ap2-discovery.mjs` | 18 | AP1 造表 / AP2 只打能力 / 投屏入口统一走桥 | 死设备、HAP 配对全挂 |
| `check-airplay-bridge.mjs` | 124 | 桥接环 ①~⑳ 组 + ㉑㉒ | 慢 3.7s / underrun / 切歌无声 / Lost sync / 同刻不同内容 |

> **条数口径**：上表 = 脚本**运行时**实际执行的断言数（`node <脚本> | grep -c '✓'`）。
> 静态 `check(...)` 调用点合计 **338**（`grep -c '^\s*check('`：ap2 18 / bridge 117 / decode-af 20 / dlna-mutex 10 / playback-chain 148 / rtsp-line 6 / stream-auth 19）。
> `check-airplay-bridge.mjs` 有 1 处 `check()` 写在 `uniq()` 模板体内、被调用 8 次 ⇒ 该脚本静态 117 ⇒
> **运行时 124**。七个脚本合计静态 **338** ⇒ **运行时 348**。数字与脚本对不上时**以脚本实测为准（2026-11-30）**。

```bash
cd backend
for f in scripts/check-airplay-*.mjs; do echo "== $f"; node "$f" || exit 1; done
```

配套单测(与静态守卫互补,行为锁不能只靠正则):

```bash
npx vitest run tests/airplay tests/services/airplayProtocolPlayer.test.ts tests/player/castTimeoutGuard.test.ts
# 反向收尾守卫(R29)
npx vitest run tests/dlna/controlTransportGuards.test.ts tests/airplay/mutex.test.ts
# 独立子进程 RPC 健壮性(R30)
npx vitest run tests/airplay/raopTransport.test.ts tests/services/airplaySessionRuntime.test.ts
# 群组 A/V 延迟补偿(R31)
npx vitest run tests/group/delayCalib.test.ts tests/routes/apiGroupDelays.test.ts
# 桥会话音量路由(native 未命中回落桥会话表;缺陷 D-1)
npx vitest run tests/airplay/bridgeVolumeRouting.test.ts
```

## 7.1 `check-airplay-stream-auth.mjs`(19 条)

**钉什么**:AirPlay 独立取流命名空间 `/rest/airplay/stream/:token` 的**鉴权豁免面**只能有
三条取流端(`/rest/dlna/stream/`、`/rest/membuf/`、`/rest/airplay/stream/`),判定只有一处实现
(`middleware/restExempt.ts::isRestAuthExemptPath`),豁免之外的 `/rest/*` 一律走 `authMiddleware`;
AirPlay handler 必须**自己校验 token**(`resolveAirPlaySession`,`403` 拒绝);出流复用公共核心
`serveCastStream(kind:"airplay")`,不复制出流逻辑;慢请求预算表与探针避让闸都要认出这条新前缀。

**删掉会回归什么**:放开豁免面 = 任何人可裸拉任意曲目(鉴权旁路);漏认 AirPlay 前缀 =
慢请求预算/探针避让对 AirPlay 出流失效(直播类卡顿排查失真);抄一份出流逻辑 = 两条链的
兼容头/DSP/统计口径立刻分叉。

| 行号 | 钉住的不变量 |
|---|---|
| **44** | **R1 豁免清单单一真源(middleware/restExempt.ts)** |
| 49 | 清单恰好是三条取流端且逐字一致(新增/改名必须同步改守卫与本行) |
| 54 | 单源导出 isRestAuthExemptPath(判定只能有一处实现) |
| 58 | 判定基于 includes(与既有 dlna/membuf 同一口径,不引入语义分叉) |
| **63** | **R2 index.ts 的 `/rest/*` 门禁接线** |
| 68 | 能定位到 `/rest/*` 门禁块 |
| 70 | 门禁走单一真源判定 isRestAuthExemptPath(c.req.path) |
| 75 | 门禁仍以 authMiddleware 兜底(豁免之外一律鉴权) |
| 80 | **常量断言**:旧的内联判定(裸 includes('/dlna/stream/'))已彻底移除,不得两套并存 |
| 85 | 第二道独立门禁仍在:/rest/api/* 之上另挂 authMiddleware(豁免放松不透穿到 API 面) |
| **90** | **R3 AirPlay 取流 handler 的自校验(token 即凭证)** |
| 95 | 能定位到 /airplay/stream/:token handler |
| 97 | handler 校验自己的 token(resolveAirPlaySession) |
| 102 | token 无效/过期必须拒绝(403),不得静默出流 |
| 107 | 出流复用共用核心 serveCastStream(kind: "airplay")(不复制出流逻辑) |
| 116 | 对照实现 DLNA 端仍是「自校验 + 403」 |
| **120** | **R4 出流族两处分类必须同步认 AirPlay** |
| 123 | 慢请求预算表含 GET /rest/airplay/stream/:token → SLOW_MS_STREAM(与 DLNA 同级) |
| 127 | 探针避让闸 isStreamRequest 认 /rest/airplay/stream/ 前缀 |
| 131 | 对照:DLNA 档仍在(防止改坏对照实现) |
| 137 | 无泛化误判:isStreamRequest 未出现 startsWith("/rest/") 这类整面放行 |
| **141** | **R5 用例在册(行为锁不能只靠静态断言)** |
| 144 | restExempt 行为单测在册(穷举放行/拒绝两面) |
| 149 | metrics 用例已覆盖 AirPlay 出流端(预算 + 避让闸) |

## 7.2 `check-airplay-dlna-mutex.mjs`(11 条)

**钉什么**:同 host 双协议互斥只有**一个助手** `yieldSiblingDlnaForAirPlay`,
助手内顺序固定为「先冻结 DLNA 队列(`getQueueController().stopPlayback`)→ 再 SOAP Stop
(`stopDevicePlayback`)」,且助手之外**不得出现裸 `stopDevicePlayback`**;in-proc(`startSession`)
与 fork(`castViaChild`)两个起播入口各调一次;反向互斥 `dlna/control.ts::castToDevice` 必须调
`stopAirPlaySessionsForHost`(动态 import 防循环依赖)。

**删掉会回归什么**:顺序颠倒 = GENA 异步回投把刚起播的队列反杀(「有进度没声音」);助手外
裸停 = 绕过冻结,DLNA 队列自动续播顶掉 AirPlay;漏一个入口 = fork/in-proc 行为分叉(排障
时换模式就复现)。

| 行号 | 钉住的不变量 |
|---|---|
| **48** | **R1 单一助手:同 host DLNA 互斥只能有一处实现** |
| 52 | 存在统一助手 yieldSiblingDlnaForAirPlay |
| 54 | 助手内冻结同 host DLNA 队列(getQueueController().stopPlayback) |
| 59 | 助手内下发 SOAP Stop(stopDevicePlayback) |
| 66 | 助手内顺序:先冻结队列,再 SOAP Stop(GENA 事件异步回投,冻结必须抢在前面) |
| 71 | 助手经动态 import 取 QueueController(避免 airplay↔player↔dlna 静态循环依赖) |
| **76** | **R2 两个起播入口都必须经过该助手** |
| 78 | startSession(in-proc)与 castViaChild(fork)各调用一次(共 2 处) |
| **83** | **R3 常量断言:起播路径不得再出现「只停 SOAP、不冻队列」的裸实现** |
| 87 | **常量断言**:助手之外无裸 stopDevicePlayback 调用(互斥只能走单一助手) |
| **92** | **R4 反向互斥(DLNA 起播 → 停同 host AirPlay 会话)仍在** |
| 95 | 能定位到 dlna/control.ts 的 castToDevice |
| 97 | castToDevice 仍调用 stopAirPlaySessionsForHost(动态 import 避免循环依赖) |
| **103** | **R5 反向互斥的实现仍在 airplay/control.ts** |
| 105 | 仍导出 stopAirPlaySessionsForHost(返回被停会话 id 列表) |

## 7.3 `check-airplay-decode-af.mjs`(21 条)

**钉什么**:解码侧 `-af` **只保留协议输出段**(44100Hz / 16bit / stereo 恒 pin),链中
**不得**出现 `loudnorm` / `alimiter` / `volume=` —— 响度归一由出流侧公共链路
(`resolveRequestAf → resolveLoudnessAf`)承担**唯一一遍**;`buildAirplayAf` 必须仍被
`spawnDecoder` 使用(不是死函数);两条会话路径(in-proc `control.ts` / fork `sessionRuntime.ts`)
共用同一解码器。

**删掉会回归什么**:解码侧再归一 = 同一段音频被压两遍,听感动态被二次压缩(静默故障,不报错);
输出段被一起删 = 设备按非 44.1k/16bit 收流直接无声;`buildAirplayAf` 变死函数 = 归一悄悄回到
解码侧而无人察觉。

| 行号 | 钉住的不变量 |
|---|---|
| **47** | **R1 解码侧不得引用响度归一(也不得再依赖 pipeline.airplay 开关)** |
| 49 | decoder.ts 不再引用 resolveLoudnessAf(归一改由出流侧公共链路承担) |
| 54 | decoder.ts 不再依赖 pipelineSwitches(解码侧与开关脱钩,开关只在出流侧生效) |
| 59 | decoder.ts 从 pipeline 只取 decodeArgs / outputFilters / isLoopbackUrl |
| **64** | **R2 输出段必须仍在,且 44.1k/16bit/stereo 参数锁定(RAOP 硬性要求)** |
| 65 | buildAirplayAf 仍走 outputFilters() |
| 66 | 采样率恒 pin SAMPLE_RATE(targetRate) |
| 67 | 位深恒 pin 16bit(targetBits) |
| 68 | 过渡期强采样率 forceRate 仍在 |
| 70 | hasLoudnorm 恒 false(链中确无响度段) |
| **72** | **R3 常量断言:解码侧不得再出现旧链三件套(loudnorm / alimiter / volume=)** |
| 73 | 剥注释后全文无 loudnorm |
| 74 | 剥注释后全文无 alimiter |
| 75 | 剥注释后全文无 volume= 增益段 |
| 76 | buildAirplayAf 仍被 spawnDecoder 使用(不是留了个没人调的死函数) |
| **78** | **R4 反向断言:归一与音色 DSP 必须仍在出流侧公共链路做一遍** |
| 79 | resolveRequestAf 仍调 resolveLoudnessAf(唯一的一遍归一) |
| 80 | resolveRequestAf 仍调 playerDspFilters(音色链未丢) |
| **87** | **R5 单一实现:buildAirplayAf 不得在别处被复制一份** |
| 89 | buildAirplayAf 的函数声明只出现在 decoder.ts |
| 95 | 两条会话路径共用同一解码器(control.ts / sessionRuntime.ts 均从 ./decoder.js 引入) |

## 7.4 `check-airplay-playback-chain.mjs`(149 条,R1~R30)

主守卫。**R 编号是契约编号,任何文档/PR 引用都不得重排或复用**(改规则只能新增 Rn 或
在原编号下改文案)。R1~R9 = 状态上报/契约面;R10~R18 = 传输面;R19~R21 = 插件/请求行/音量;
R22~R24 = 取流 token / 重启恢复 / 音量写入口径;**R25~R30 = 同设备双协议流转、慢源熔断、
flow 解析、回环偏移、DLNA Stop 反向守卫、独立子进程** —— 这一段是「有进度没声音」类事故的
固化防线,删一条就是把一个已经付过真机代价的 bug 重新放回来。

下表按 R 编号归并同行断言（**行号全部保留**，脚本 `backend/scripts/check-airplay-playback-chain.mjs` 是终裁；行号漂移时以 Rn + 断言文字为准）：

| 行号 | 钉住的不变量 |
|---|---|
| `57`·`59`·`66`·`71`·`76` | **R1 单一 PLAYING 上报出口，且 in-proc / fork 两入口都调用**：存在统一助手 `reportAirPlayPlaying`（会话建立即上报）；常量断言「出现且仅出现 3 次」（定义 1 + 两入口各 1）；`runStream` 与 `castViaChild` 都必须调它 |
| `81`·`86`·`88`·`93` | **R2 PLAYING 载荷必须带 `mediaUri`**（否则「uri 变 = 换歌」判据恒不可达）：能定位函数体；载荷 `playbackState = PlaybackState.PLAYING`、`mediaUri = 取流地址`（不得省略） |
| `98`·`103`·`110` | **R3 上报时点必须晚于「会话已就绪」**，不能挂在起播前的占位态上：`runStream` 在 `active.streamPromise = p;` **之后**；`castViaChild` 在 `lastCast.set(opts.deviceId` **之后** |
| `116`·`118`·`125`·`127`·`134`·`142` | **R4 IDLE 出口唯一 + 必须带真实落点（不得写死 0）**：`reportAirPlayIdle` 接收 `positionSec/durationSec`；载荷用 `Math.max(0, positionSec)`；常量断言「IDLE 载荷不得出现写死的 `position: 0,`」；`control.ts` 的 `reportState` 调用点恰为 2 |
| `147`·`149`·`155`·`165`·`176`·`181` | **R5 过期会话抑制：被取代的旧会话不得上报 IDLE**（切歌通路）：`handleAirplaySessionEnded` 收第 4 参 `endInfo`；`endInfo.current === false` 时**不上报**（else 支才调 `reportAirPlayIdle`）；in-proc finalizer 的 `stillCurrent` 判定**先于** `sessions.delete`，且 `endInfo` 带 `current: stillCurrent` |
| `187`·`189`·`197`·`205`·`210`·`217`·`223`·`230`·`235` | **R6 子进程（fork）侧同口径：事件带落点与 `current`**：`sessionRuntime` 导出 `AirplaySessionEndInfo(current/positionSec/durationSec)`、`hooks.onSessionEnded` 传 info 对象（不再是裸 stderr 字符串）、finalizer 同样「先判 `stillCurrent` 再删」；`ipcProtocol`/`childMain` 透传三字段；`supervisor` 原样交主进程、hook 类型用 `AirplaySessionEndInfo` |
| `240`·`244`·`246`·`253`·`260` | **R7 `pollState` 契约与 DLNA 对齐：PLAYING 必须带 `mediaUri`（且不得删其余字段）**：`getAirPlayMediaUri(deviceId)` 与 `playMedia` 同源；**反向断言**：`playbackState`/`position`/`duration` 不得为加 `mediaUri` 而删 |
| `266`·`280`·`285`·`291`·`297`·`303`·`308`·`314`·`319` | **R8 取流契约：解码器吃「本机回环的完整管道」，且不得静默重连**：`toLoopbackAirPlayStreamUrl` 只改 origin（路径仍是 `/rest/airplay/stream/`）；in-proc 起播与原地 seek 重建都用重编 `timeOffset` 的 `feedUrl`；**反向断言**：`control.ts` 不得再用 `resolvePipelineInput` 包装 AirPlay 出流地址；fork 路径的 `streamUrl` 同样必须是回环管道；解码器显式 `reconnect: false`，但**反向断言**该开关缺省仍为 `true`（其它链路零变化） |
| `324`·`326`·`331`·`336` | **R9 解码器回收必须 SIGKILL**（SIGTERM 对卡在重连/阻塞写的 ffmpeg 无效）：`decoder.ts` 导出 `killDecoder` 且实现为 SIGKILL；常量断言「airplay 两个模块的 kill 调用一律走 `killDecoder`」；`control`/`sessionRuntime` 都从 decoder 模块引入 |
| `342`·`349`·`354`·`359`·`364` | **R10 上游超时只约束「建连+响应头」，不得挂到 body**（否则长流每 15s 被掐断）：`fetchHeadersWithTimeout` 拿到响应头即解绑；**反向断言**不得再把 `AbortSignal.timeout` 交给 `fetch` 挂全程；两个入口（`openUpstream`/`passthrough`）都走它 |
| `370`·`376`·`381`·`386`·`391`·`396`·`401` | **R11 设备级串行闸：「流转 + 拖动」并发不得交错建 RTSP 会话**：`withDeviceGate`（per-device promise 链）必须可重入（`AsyncLocalStorage` 记录已持有设备）；常量断言「六个会话入口都走闸」（cast/seek/stop/pause/resume/stopAirPlaySession）；**反向断言**闸内实现（`castUnlocked`/`seekUnlocked`）不得再调公开入口（防自锁） |
| `408`·`416`·`421`·`426`·`431`·`436` | **R12 SYNC 包 NTP 锚点必须锚「推流墙钟」，不得把内容偏移（seek）当成未来时间**：`RaopPlayer` 持 `startNtp`；RECORD 记 `ntp0 → startNtp`；`stream()` 起播（含 seek 重建）重锚 `startNtp = ntpNow()`；`sendSync: ntp = startNtp + ts2ntp(headTs − startTs)`；**反向断言**不得再用 `ts2ntp(this.headTs)` |
| `442`·`446`·`451`·`456`·`461` | **R13 seek 语义：默认完整重建 + seq 连续**：`prepareSeek` 不得随机重置 `seq`（接收端会判丢包/持续 NACK）；`setStartPosition` 只重锚时间线不发 FLUSH；默认完整重建（`AIRPLAY_SEEK_INPLACE=1` 才走原地实验路径），重建起播按 seek 目标重锚 RTP 时间线 |
| `467`·`471`·`476`·`481` | **R14 stop/reset 容错：离线设备也必须停得掉、清得掉**：cast 端 stop 统一 best-effort（transport 抛错不回 500，但 `stopPlayback` 必落）；**反向断言** reset 不得在 catch 里直接回 500 跳过 clear |
| `487`·`491`·`496`·`501`·`506` | **R15 AirPlay 状态词表归一**（与 dlna/sendspin/local 对齐）：出口把 `PAUSED → PAUSED_PLAYBACK`、`IDLE → STOPPED`；归一必须是拷贝（不得改写共享状态对象）；group 状态同样归一 |
| `513`·`517`·`522`·`528` | **R16 mDNS 无 A 记录时不得把 `.local` 当可路由 host**：维护 hostname → IPv4 旁路表；无可路由地址时不登记；**反向断言**不得再 `|| svc.host ||` 兜底 |
| `534`·`539`·`544` | **R17 陈旧 GENA 不得覆盖 SOAP**：status 路由对 GENA state 有新鲜度闸（15s）；`castToDevice` 成功后同步事件缓存 PLAYING |
| `550`·`557`·`563`·`568`·`575`·`581`·`587`·`593`·`598`·`605`·`611`·`616` | **R18 流转接续：起播即落位 + 建会话硬预算**（HiVi 真机 2026-10-21）：cast 超时兜底回调**不得 throw**（定时器里抛错 = 未捕获异常 = 进程退出）、超时后 best-effort 回收设备侧半开会话；`playFrom`/`playCurrent` 透传 `startPositionMs`、`UniversalPlayer` 透传 `startMs`、AirPlay 的 `seekSec` 由 `startMs` 派生、transfer 到 AirPlay 把源进度交给本次 cast 且**不再补 seek**；RAOP 握手/connect 有总预算（单步等待按剩余预算收缩，清理类 RTSP 用短超时）；互斥收尾有硬上限 |
| `625`·`629`·`634`·`639`·`647`·`654` | **R19 插件默认开启 + 启停零残留**（2026-10-21 用户拍板）：manifest `defaultEnabled` 必须 `true`、文案不得再称「默认关闭」；停用必须回收设备/会话/discovery；默认开启 ≠ 不可手动关闭，且有「关→停在播会话 / 开→起监听」回归用例 |
| `662`·`669` | **R20 RTSP 请求行必须带 `RTSP/1.0`**（缺了标准接收端直接 400）：两处请求行都带 |
| `675`·`679`·`685`·`690`·`697`·`703` | **R21 音量链路：0-100 → dB、同 host DLNA 转发、静音独立**：0 → −144（静音）、100 → 0dB；LinkPlay（HiVi/MUZO）必须转发同 host 的 DLNA RenderingControl；静音与音量独立（取消静音恢复原音量，不把 volume 归零）；音量/静音必须落库并用持久值播种（不得写死缺省） |
| `711`·`715`·`720` | **R22 取流会话：独立 token 命名空间 + 同 (song,device) 复用**：走 `/rest/airplay/stream/`；未过期时复用 token（否则 uri 变会误判换歌） |
| `727`·`731`·`738` | **R23 起播/重启恢复不得绕开统一起播路径**：`resumeActive` 仍走 `playCurrent`；设备闸排队必须可观测（排队耗时日志） |
| `744`·`752`·`757`·`762`·`767` | **R24 音量/静音写入口径统一 + 永久观测日志**：音量/静音写入各有永久日志（UA/peer/值）；不得按来源或启动窗口丢弃请求（用户否决的兜底做法）；body 只在写入口解析一次（五个 kind 分支不得各自解析） |
| `773`·`779`·`784`·`790`·`796`·`802`·`807`·`812` | **R25 同设备双协议流转（AirPlay ↔ DLNA）**：识别同一 host 双身份（AirPlay host == DLNA location host）；起点在任何起播/互斥动作**之前**定格（`srcPosEarly`）；DLNA `playMedia` 把 `startMs` 编进 `timeOffset`、基线带 `timeOffset`（进度不归零）；起播前**先冻结同 host AirPlay 队列再停会话**（防 IDLE→advance 反杀）；flow 会话把下游取消接到 `session.abort()`；新 flow 会话接管旧会话 |
| `818`·`823`·`830` | **R26 慢源熔断**：DLNA 阶段2 窗口 25s（其余 5s）；跨曲连续卡死 3 首即停队列 |
| `838`·`846`·`853`·`858`·`863`·`870`·`876`·`885`·`890`·`899`·`907` | **R27 flow 起播不得被整队预解析阻塞 + 大文件直通 + 负缓存失效**：只同步解析首曲（禁止起播前整队解析）、上一首播放期间预解析下一首、预热前 3 首（并行、不阻塞首字节）、连续流实时节流；解析失败跳过时先把上一曲 carry 吐出去；大文件直通默认关（DLNA 插件开关 + DLNA 链路同时满足才生效）；复用预取判官（preview/not-audio 判死 + 负缓存，too-small 装不下期望时长 ⇒ too-small-hard 判死(v4.8.3),装得下只回退直通）；too-small 不立即判死（先换源再重试一次、不写负缓存）；整曲字节完整后失效负缓存（预取 + 播放两条链路） |
| `914`·`919`·`926`·`931`·`938`·`946` | **R28 流转/seek 落位走服务端回环流，不在 live FLAC 上 `-ss`**：起播偏移编进 feed URL（`timeOffset`）；原地 seek 同样重编 `feedUrl`；AirPlay + web 源 seek 先整曲缓冲（服务端 `-ss` 落在可定位 membuf）；同设备 DLNA→AirPlay 等 DLNA 报 STOPPED + 宽限后再建会话；DLNA 侧提供轻量 `GetTransportInfo`（不得用 full status 轮询） |
| `953`·`958`·`964`·`970`·`980`·`985`·`990` | **R29 DLNA Stop 不得误杀同 host AirPlay 输出**（流转后 reset 源端）：`hasActiveAirPlaySessionForHost` 判定；`stopDevice` 在 AirPlay 会话活跃时跳过**硬停**（只做本地收尾）；常量断言「硬停分支必须在守卫之后」（不得先发 Stop 再判）；守卫 host 取 `avTransportUrl`（不得用可能缺失的 location）；常量断言「SOAP Stop 调用点恰为 4 处」；`stopDevicePlayback` 保持无守卫（AirPlay 起播前必须仍能硬停 DLNA） |
| `1002`·`1008`·`1013`·`1019`·`1024`·`1031`·`1037` | **R30 AirPlay 独立子进程：默认 fork + RPC 不得被收尾挂死**：`defaultFork: true`；RTSP 等待响应期间连接关闭必须 reject；`RaopPlayer.forceClose` 强制释放；子进程收尾硬上限（`STOP_DEADLINE_MS` + `stopPlayerBounded`）；子进程 cast/seek 与 in-proc 同口径（偏移编进服务端流、解码器不做 `-ss`）；推流追赶每 16 包 `setImmediate` 让出事件循环 |

## 7.5 `check-airplay-rtsp-line.mjs`(6 条)

**钉什么**:``${this.url} RTSP/1.0`` 全仓**恰好 2 处**(`sendRtsp` + `sendRtspNoWait`),
不存在缺版本段的请求行模板;`raopTransport.test.ts` 必须覆盖三条握手请求行与 fire-and-forget
分支(`SET_PARAMETER`)的版本段。

**删掉会回归什么**:省版本段时 LinkPlay 宽松、shairport-sync 严格 —— 只有部分设备 `400`,
现场表现为「同一功能有的机器能用」,极难定位(见 §6 第 6 条)。

| 行号 | 钉住的不变量 |
|---|---|
| **49** | **R1 两个发送函数的请求行都拼成三段式(METHOD url RTSP/1.0)** |
| 53 | **常量断言**:`${this.url} RTSP/1.0` 出现且仅出现 2 次(sendRtsp + sendRtspNoWait) |
| 58 | sendRtsp 存在且在其体内拼接请求行 |
| 63 | sendRtspNoWait 存在且在其体内拼接请求行(fire-and-forget 同样不得漏版本段) |
| **68** | **R2 反向钉死:不得再出现只拼两段的请求行** |
| 72 | 不存在 `METHOD url`(缺版本段)的请求行模板 |
| **77** | **R3 动态契约:单测必须断言请求行以 RTSP/1.0 收尾** |
| 79 | raopTransport.test.ts 断言三条握手请求行以 RTSP/1.0 收尾 |
| 84 | raopTransport.test.ts 覆盖 fire-and-forget 分支(SET_PARAMETER)的版本段 |

## 7.6 `check-airplay-ap2-discovery.mjs`(18 条)

**钉什么**:`_raop._tcp` 造设备表、`_airplay._tcp` **只打能力**(`upsertAp2` 不得写
`devices` 表,`ap2Caps.set` 恰好 1 处);`supportsAp2` 必须同时满足「能力表命中」与
`protovers ≥ 1.1`(`AP2_MIN_PROVERS=[1,1]`),缺省/非法值返回 false;`_airplay` 的 `down` 走
`dropAp2`(只清能力,不标设备离线),`_raop` 的 `down` 才标离线;音乐投放**统一走桥** ⇒
renderer 插件的 `cast()` **不得自建投屏会话**(只保留 `RendererPlugin` 契约并直接抛错),
`castToAirPlayDevice` 仍留在 `control.ts` 且由桥(`airplay/protocolPlayer.ts`)调用。

> **v4.11.1 口径修正**:`b350c188` 把音乐投放统一到桥之后,渲染器插件不再自建 RAOP 会话、
> `cast()` 改为抛错指路 ⇒ 旧断言「`cast()` 只调 `castToAirPlayDevice`」恒假,把整条 `ci` 打红
> (与 v4.11.0 的功能改动无关)。现改为**双向**钉:R4-a「`cast()` 不得自开投屏会话」+
> R4-b「`castToAirPlayDevice` 仍在 `control.ts` 且由桥调用」—— 既禁回潮,也不许顺手删掉 AP1 直连能力。

**删掉会回归什么**:`upsertAp2` 写设备表 = 纯 AP2 广播造出「点了报错」的 AP1 死设备;能力判定
写死 true = 不支持 AP2 的设备被当 AP2,后续 HAP 配对全挂;down 走错分支 = 一次 `_airplay`
记录抖动就把整台设备标成离线。

| 行号 | 钉住的不变量 |
|---|---|
| **48** | **R1 两种 mDNS 记录都浏览,但设备表只有一个来源** |
| 49 | 同时浏览 `_raop._tcp` 与 `_airplay._tcp` |
| 54 | `_raop` 常驻 browser 仍由 upsert(建表)驱动 |
| 59 | `_airplay` 常驻 browser 由 upsertAp2(只打能力)驱动 |
| 66 | **upsertAp2 不得写 devices 表**(纯 AP2-only 广播不能造出 AP1 设备) |
| 71 | upsertAp2 只往能力表写(ap2Caps.set 恰好 1 处) |
| 76 | `_airplay` 缺 deviceid 时直接忽略(不靠名字猜设备) |
| **82** | **R2 判据:protovers ≥ 1.1 且必须同时有 `_airplay` 记录** |
| 84 | 存在唯一写 supportsAp2 的助手 applyAp2 |
| 89 | supportsAp2 = 同时依赖 ap2Caps 命中与 protovers 下限(不得写死 true) |
| 94 | protoversAtLeast 对缺省 / 非法值返回 false(宁可不认 AP2,也不误判) |
| 99 | AP2 协议版本下限常量为 1.1(与 230 接收器 protovers 实测一致) |
| **105** | **R3 down 必须清能力(否则关掉 AP2 仍长期显示支持)** |
| 107 | 存在 dropAp2 且删除能力表条目 |
| 112 | `_airplay` 的 down 走 dropAp2(不是把设备标记离线) |
| 117 | `_raop` 的 down 仍只把设备标记离线(AP1 行为未变) |
| 122 | stop 时清空能力表(避免下一轮启动残留旧能力) |
| **128** | **R4 AP1 零回归:对外能力透出存在,投屏入口统一走桥** |
| 129 | listAirPlayDevices 透出 supportsAp2 与 ap2 原始能力 |
| 134 | renderer 的 discover meta 带 supportsAp2 |
| 139 | **renderer 的 cast 不得自开投屏会话**(只保留契约并抛错,音乐投放统一走桥) —— R4-a |
| 146 | **castToAirPlayDevice 仍在 control 层且由桥调用**(AP1 直连能力未丢) —— R4-b |

> 行号 = 脚本里该条 `check(` 的起始行。v4.11.1 新增 `BRIDGE` / `bridge` 两行常量后整体下移 2 行;
> 与脚本对不上时**以脚本实测为准**(`grep -n '^check(' backend/scripts/check-airplay-ap2-discovery.mjs`)。

## 7.7 `check-airplay-bridge.mjs`(①~⑳ 组 + ㉑㉒ / 117 个静态 `check(` 点(含 1 处 `uniq()` 模板) ⇒ 运行时 124 条)

### 7.7.1 ①~⑰ 与脚本 `console.log` 小节逐条对齐（一条不差）

> 脚本现为 **1170 行 / 23 节**（`grep -c 'console.log("====='` = 23；含第二个 ⑳ 与 ㉑㉒ 三节）。下方表格的行区间与逐节条数是
> **v4.11.0 之前**的实测值：v4.11.0 新增了 ⑱（RAOP 重连先 TEARDOWN）/ ⑲（进程退出先 TEARDOWN）/
> ⑳（D4~D9 组时间线族，22 条）三节，原有各节整体**向下位移**；其后脚本又新增 ㉑（传输恢复守卫 + rejoin 上限）
> 与 ㉒（自愈三级分级 + lateTotal 上行），最新行号以脚本实测为准。

| 序号 | 行区间 | `console.log` 小节标题（逐字） | 运行时断言 |
|---|---|---|---|
| ① | 161-204 | 锚点链不得出现 Date.now / performance.now / Unix 毫秒来源 | 6 |
| ② | 205-236 | latencyFrames 不得被赋 0 / 不得 Math.min(...,0) 钳零 | 4 |
| ③ | 237-283 | 常量唯一源 + 取值钉死(禁止散落硬编码) | **11** = 3 固定 + 8 动态 `uniq()` |
| ④ | 284-312 | PCM 不得走 JSON IPC(必须二进制帧) | 3 |
| ⑤ | 313-331 | 不得存在 start(anchorUnixMs) 旧接口 | 2 |
| ⑥ | 332-357 | 组指令 fanOut 必须跳过桥占用设备(避免与桥会话互踩) | 3 |
| ⑦ | 358-390 | members 不得退化为 Set<any>,桥集合绝不并入 members | 4 |
| ⑧ | 391-417 | commonSendAheadUs 体内不得出现 bridge/lead(MAJ-01 回归防线) | 3 |
| ⑨ | 418-440 | pushFrame 必须含 pcm:100 虚拟组补偿(BLK-01) | 3 |
| ⑩ | 441-493 | playGroupCore 不得清桥;clearGroupBridges 只许两处终态(stopGroupCore/空组回收) | 6 |
| ⑪ | 494-522 | generation 必须取 epoch * 1_000_003 + timelineReseed,rehost 不得 epoch++ | 4 |
| ⑫ | 523-565 | RAOP RECORD 后四锚点同域:baseTs 在列表、先 >>> 0 再 % CHUNK_LEN、禁 & 0xFFFFFFFF | 5 |
| ⑬ | 566-592 | 不得伪造 acked,上报字段名必须是 scheduledAnchorUs | 3 |
| ⑭ | 593-635 | 桥 socket 路径必须是 mfab/<短 hash>(deviceId/token 不进文件名) | 6 |
| ⑮ | 636-657 | 锚点一次性:aligner 非空必须早退(改延迟只能重建桥) | 2 |
| ⑯ | 658-680 | 群延迟补偿只有一个落点(mapAnchorUs;组时间线基准不含补偿) | 2 |
| ⑰ | 681-707 | RAOP 重连退避必须双层封顶(指数项与抖动项都 clamp) | 2 |
| **合计** | 161-707 / **17 节** | — | **69**（61 固定 + 8 动态） |
| ⑱·⑲·⑳(v4.11.0) | 729-981 / **3 节** | 重连先 TEARDOWN / 退出先 TEARDOWN / D4~D9 组时间线族 | **36**（全固定） |
| **全脚本（2026-11-30）** | 1170 行 / **23 节** | — | **124**（117 静态 − 1 模板 + 8 动态） |

**两处口径必须说清（否则条数对不上）**:

1. **③ 是唯一带动态断言的小节**。脚本里 `uniq(needle)` 是模板（体内一句 `check(…)`，文案是
   「字面量 <needle> 全仓只允许出现 1 次」），被调用 **8 次**（依次 `"= 147"`、`"= 160"`、
   `"4_500_000"`、`"2_500_000"`、`"BRIDGE_MIN_BUFFER_US = 1_000_000;"`、`"384 * 1024"`、`"1536 * 1024"`、`"0.3627"`）
   ⇒ 静态扫描在 ③ 只数到 **4** 处，运行时实际执行 **11** 条。
2. **`grep -c '^\s*check('` = 117**（含 `uniq()` 模板体内那 1 处）；减掉模板、按展开次数补回 ⇒ **116+8 = 124**。

**⑮⑯⑰ 钉什么**（⑭ 之外的三条「改延迟/重连」侧不变量）：⑮ 锚点一次性（`if (this.aligner !== null) return;` 必须恰好 1 处 + `new BridgeTimelineAligner(` 全仓只 1 处）—— 若改成「热改锚点」又不换 aligner ⇒ 延迟调了没反应、或新旧锚点同时在用（整组缓慢飘音，无报错）；⑯ 群延迟补偿**只有一个落点**（`mapAnchorUs = sync ? anchorUs + shiftUs : anchorUs`，组时间线锚点基准 `anchorUs` 本身**不含**补偿），sendspin 侧不得出现 `anchorShift`、airplay 侧不得出现 `dspDelay`，否则同一偏移两头各加一次 = 双倍补偿（调 100ms 实际偏 200ms）；⑰ RAOP 重连退避**双层封顶**（`min(maxMs, base·2^(n-1))` 再 `min(maxMs, exp·jitter)`）—— 指数项不封顶 ⇒ 离线久了永不重连；抖动项不封顶 ⇒ 实际间隔超上限（重连风暴）。

**钉什么**:桥接环的 20 组不变量（见上表小节标题，编号与脚本 `console.log` 完全一致）。

**删掉会回归什么**:这些缺陷**全都不报错**,只表现为「声音慢 3.7 秒」「周期性 underrun」
「切歌后整组无声」「真机 Lost sync 风暴」。⑧ 被破 = 全组时间戳 +3.7s;⑩ 被破 = 桥会话被重建
路径掐断(整首无声);⑫ 被破 = 设备侧 RTP 时间线与内容错位(长曲后段爆音);⑯ 被破 = 延迟补偿翻倍。

**①~⑭ 逐条断言（行号 = 现 HEAD `6c13bd6` 的 706 行版；同一行号组内以「·」分隔）**:

| 行号 | 钉住的不变量 |
|---|---|
| `163`·`168`·`174`·`181`·`188`·`193` | ① `hostClock` 剥注释后无 `Date.now`/`performance.now`；`nowUs` 取 `hrtime.bigint()/1000n`；`sendspin/clock.ts` 只 re-export；`bridgeMath.ts` 无墙钟；`raop.ntpNow()` 体内是 `ntpFromHostUs(nowUs())`；RECORD 的 `ntp0` 取 `ntpNow()` 而非 `Date.now()` |
| `206`·`213`·`219`·`225` | ② 全仓无 `latencyFrames = 0`/`latencyFrames: 0`；不得用 `Math.min(…,0)` 钳零；RECORD 的 `Audio-Latency` 用 `Math.max` 抬高；`bridgeSession` 取 L 时 `Math.max(1, …)` 兜底 |
| `238`·`265`·`270` | ③ `rates.ts` 是速率唯一源（`SENDSPIN_RATE=48000`/`AIRPLAY1_RATE=44100`）；`ANCHOR_SAFE_LEAD_US` 全仓只在 `rates.ts` 声明一次（800_000）；`RESAMPLE_L/RESAMPLE_M` 只在此声明，`resampler.ts` 不得内联 147/160 |
| `285`·`294`·`301` | ④ `ipcProtocol.ts` 无 `JSON.stringify`、载荷不得 `toString("base64")`、`stringify` 200 字符邻域内不得出现 pcm/audio 载荷 |
| `314`·`320` | ⑤ 全仓无 `anchorUnixMs`、无 `.start(anchorUnixMs)` 调用形态 |
| `336`·`341`·`346` | ⑥ `fanOut` 的 airplay 成员必须 `.filter((d) => !isBridgeOwned(d))`，且该过滤全仓唯一；回落 solo cast 的设备由 `soloFallback` 单独记名 |
| `359`·`368`·`374`·`379` | ⑦ `members` 必须是 `new Set<SendspinConnection>()`；桥接相关模块不得出现 `new Set<any>()`；`bridgeAttach.ts` 内 `members.add` 应为 0 次；`bridges` 是与之并行的独立字段 |
| `392`·`399`·`406` | ⑧ `commonSendAheadUs` 体内不得出现 bridge/lead 任一标识（含 camelCase 复合名），且只由 `members` 的 `sendAheadInputOf` 汇总 |
| `419`·`424`·`429` | ⑨ `pushFrame` 内以 `encoderKey("pcm",100)` 建虚拟组键、`members=[]`、**只在有桥时创建**（不给无桥场景加编码开销） |
| `443`·`449`·`458`·`466`·`476`·`481` | ⑩ `playGroupCore` 内不得调 `clearGroupBridges`/`bridges.clear`/清 `bridgeSpecs`；`clearGroupBridges` 全仓恰好两处（`stopGroupCore` + `onConnectionClosed` 空组回收）且定义只在 `bridgeAttach.ts` |
| `495`·`500`·`505`·`511` | ⑪ `get generation()` 返回 `this.epoch * 1_000_003 + this.timelineReseed`，基数必须是 `1_000_003`；`rehost` 分支不得自增 `epoch`；`FrameSequencer.reset` 用 `>>> 0` 归一 |
| `525`·`530`·`537`·`545`·`554` | ⑫ `headTs` 由 `ntpToRtpMod(ntp0, sampleRate, CHUNK_LEN)` 产出；四锚点同域赋值且 `baseTs` 必须出现在 RECORD 的赋值列表里；`ntpToRtpMod` 必须**先 `>>> 0` 再 `% chunkLen`**（反了残 32 破坏 352 对齐）；不得用 `& 0xFFFFFFFF`（边界得 −1） |
| `567`·`573`·`581` | ⑬ 全仓无 `acked` 字段；上报字段名必须是 `scheduledAnchorUs`；不得用 `anchorUsMs`/`scheduledAnchorMs`/`anchorMs` 等毫秒口径 |
| `594`·`596`·`601`·`609`·`616`·`621` | ⑭ `bridgeSocketPath`：Unix 侧 `path.join(os.tmpdir(), "mfab", `${name}.sock`)`；短 hash 恒 11 位 base36（sha1 前 64bit → base36 → `padStart(11).slice(0,11)`）；文件名不得拼 `deviceId`/`token`（只进 sha1 输入 `${deviceId}:${token}`）；bind 前断言路径 < 100 字节 |


# 第八部分：DLNA + AirPlay 合一设备的流转权威方案

> **适用设备**：HiVi H5MKII / MUZO Cobblestone / WR320 等 Linkplay 系——同一 IP 上同时广播
> AirPlay(RAOP) 与 DLNA，两个入口在 MusicFlow 里是**两个 peer、一台机器**：
> `airplay:<MAC>` 与 `dlna:<UUID>`。音频输入互斥，且 **DLNA `Stop` 会停掉整机播放器**。
>
> **定位**：本部分是这类设备「流转」的唯一权威方案。实现细节分别见 §2.7（互斥）、
> §2.8（起播即落位）、§2.11（源端 reset）、§2.12（子进程 RPC）；验收见 §5.5。

## 8.1 识别与建模

| 项 | 规则 |
|---|---|
| 同一台设备 | AirPlay 设备 `host` == DLNA renderer 的 `location` hostname（`peers.ts::isSamePhysicalDevice`） |
| 不要用名字匹配 | 两个入口别名常不同（DLNA 叫「主卧」、AirPlay 叫「HiVi H5MKII」），只能按 host 配对 |
| 不要合并 peer | 两个入口都保留：用户可以分别投；合并会丢失 DLNA 单独使用的场景 |
| 停止判定的 host | `stopDevice` 的反向守卫取 `avTransportUrl` 的 hostname（`location` 在缓存/持久化记录里可能缺失，空串会让守卫静默失效） |
| owner（当前出声方） | AirPlay：子进程镜像 `sessions` 非空（in-proc 看 `sessions`）；DLNA：`QueueController` 快照 `isActive` |
| 设备真实播放态 | Linkplay HTTP：`http://<ip>/httpapi.asp?command=getPlayerStatus` → `status/curpos/vol/mute`（**唯一不依赖人耳的判据**） |

## 8.2 五条不变量（缺一条就会「有进度没声音」）

1. **单一 owner**：同一台设备同一时刻只允许一条音频链路在推。AirPlay 起播前停 DLNA；DLNA 起播前停 AirPlay。
2. **先定格、再起播**：源端进度必须在**任何互斥动作之前**读取（互斥会先把源端停掉，晚读恒为 0）。
3. **起播即落位**：落点通过**本次** cast 交出去（AirPlay `seekSec` / DLNA `startMs`），**禁止**「先起播、再 seek」——第二次 RECORD 会被 HiVi 永久忽略。
4. **先冻队列、再停设备**：先 `QueueController.stopPlayback`（冻结），再发传输 Stop；顺序颠倒会让 `IDLE → advance` 把刚建立的目标端反杀。
5. **收尾不得碰设备**：客户端流转后 `reset` 源端时，若同 host 的 AirPlay 会话在播，DLNA 侧**只清本地队列、不下发设备 Stop**（DLNA Stop 会连带静音 AirPlay）。

## 8.3 所有权状态机

```
                ┌──────────────┐
                │ none / idle  │
                └──────┬───────┘
     cast AirPlay      │      cast DLNA
   ┌───────────────────┴───────────────────┐
   ▼                                       ▼
┌──────────────────┐   transfer AP→DL   ┌──────────────────┐
│ owner = airplay  │ ─────────────────► │ owner = dlna     │
│ (RAOP 子进程)    │ ◄───────────────── │ (DLNA renderer)  │
└──────────────────┘   transfer DL→AP   └──────────────────┘
   │  stop / 自然结束                      │  stop / 自然结束
   └──────────────► none ◄───────────────┘
```

切换 owner 的**唯一**入口是 `QueueController` 的 cast/transfer；任何“旁路停设备”都会被
§8.2-5 的守卫拦下（DLNA 侧）或被队列冻结拦下（AirPlay 侧）。

## 8.4 两个方向的完整时序

### A. 主卧(DLNA) → HiVi(AirPlay)

```
Client                Server(QueueController)             AirPlay 子进程        DLNA 设备(同一台)
  │ POST transfer-from {from: dlna:主卧}
  │ ───────────────────►
  │                      │ ① 定格源进度 srcPosEarly（此刻源端还在播）
  │                      │ ② playFrom(airplay, startMs=srcPosEarly)
  │                      │    ├─ 冻结 DLNA 队列（stopPlayback）
  │                      │    ├─ stopDevicePlayback(主卧)：SOAP Stop
  │                      │    ├─ 若 DLNA wasActive：轮询 GetTransportInfo
  │                      │    │   直到 STOPPED（≤2.5s）+ 300ms 宽限
  │                      │    └─ RPC cast → 子进程 ANNOUNCE/SETUP/RECORD
  │                      │                                        │ ③ 设备切到 AirPlay 输入
  │                      │    └─ seekSec 编进 /rest/airplay/stream/:token?timeOffset=N
  │ ◄── 200 {position} ──│
  │ POST /peers/dlna:主卧/reset       ← 客户端源端收尾
  │ ───────────────────►
  │                      │ ④ stopPlayback(清本地) + stopDevice()
  │                      │    └─ 守卫：同 host AirPlay 活跃 ⇒ 跳过 SOAP Stop
  │                      │       日志「同 host AirPlay 会话在播 → 跳过设备 Stop」
```

**关键点**：第 ④ 步如果照旧向设备发 DLNA Stop，设备会整机停止，AirPlay 立刻静音而服务端
进度继续走；用户再拖一下进度重建会话才恢复。这是 2026-10-22 现场定位的根因（§2.11）。

### B. HiVi(AirPlay) → 主卧(DLNA)

```
Client                Server(QueueController)             AirPlay 子进程        DLNA 设备(同一台)
  │ POST transfer-from {from: airplay:HiVi}
  │ ───────────────────►
  │                      │ ① 定格源进度 srcPosEarly
  │                      │ ② playFrom(dlna, startMs)
  │                      │    ├─ stopAirPlaySessionsForHost(host)
  │                      │    │   ├─ 先冻结 AirPlay 队列（防 IDLE→advance 反杀）
  │                      │    │   └─ 再 TEARDOWN 会话（子进程 RPC）
  │                      │    ├─ SetAVTransportURI（timeOffset=N）+ Play
  │                      │    └─ 基线位置初始化为 N（设备不报 RelTime 也不从 0 爬）
  │ ◄── 200 {position} ──│
  │ POST /peers/airplay:HiVi/reset    ← 源端收尾：只停 AirPlay 会话（已停，幂等）
```

**关键点**：AirPlay 的 `reset` 只会 TEARDOWN RAOP，不会向 DLNA 设备发 Stop，因此这个方向
不需要反向守卫；但仍必须「先冻队列、再停会话」，否则设备回 IDLE 会被判自然结束并重新 cast。

## 8.5 客户端行为契约

| 客户端动作 | 服务端要求 | 备注 |
|---|---|---|
| `queue/transfer-from {from, position?}` | `position` 优先用客户端本地读数（更接近真实出声点）；缺省回落到服务端读数 | 同设备流转必须在起播前定格 |
| 流转成功后 `POST /peers/<源端>/reset` | 必须安全：只清源端运行态，不得影响目标端设备 | DLNA 源端走守卫；AirPlay 源端天然只停 RAOP |
| 流转后 `seek` | 允许；AirPlay 走完整重建（新会话带新 `seekSec`），DLNA 走 `timeOffset` 重投 | 不再「先起播再 seek」 |
| `pause` / `play` | 路由到目标 peer；AirPlay 暂停只冻结 RTP 时钟，不 TEARDOWN | 恢复用 `/peers/:id/play`（不是 `/resume`） |
| 音量 / 静音 | AirPlay 音量转发同 host DLNA RenderingControl（LinkPlay 忽略 SET_PARAMETER） | 流转不改变用户音量 |
| 停止 | 目标 peer `/stop`；源端 `/reset` | 两者都不得误伤另一协议的活跃会话 |

**MA 后端的暂停/恢复（2026-12-10）**：上表 `pause`/`play` 那一行描述的是 native 语义（冻结 RTP 时钟）。
MA 后端不同：MA 的 pause 只停传输并保留队列（`player_queues/controller.py:1119`），`pollState`
随即读回 `IDLE`；恢复必须由 MF 从暂停位置重投（`playCurrent(startMs, "resume-pause")`），
否则 MA 会重新拉 `/rest/membuf` 这条流、从 0s 重放。暂停期靠 `pauseStopSettle` 的持久标记
压住 `idle_early` / `frozen` / `stalled` 三条切歌通道。详见 group 文档 §2.4 同名条目。

## 8.6 预算与硬上限

| 步骤 | 上限 | 常量 / 位置 | 超时处置 |
|---|---|---|---|
| 定格源进度 | 一次读取 | `readPeerPositionSeconds` | 读不到则回落到服务端快照 |
| AirPlay 互斥让位（停 DLNA） | 6s | `DLNA_YIELD_DEADLINE_MS` | 跳过继续，仍建会话 |
| DLNA 停稳窗 | 2.5s + 300ms | `DLNA_SETTLE_MAX_MS` / `DLNA_SETTLE_GRACE_MS` | 读到 STOPPED 即提前结束 |
| 旧 AirPlay 会话收尾 | 4s | `STOP_SESSION_DEADLINE_MS`（主进程） | 跳过继续，避免拖死 cast |
| 子进程会话收尾 | 4s | `STOP_DEADLINE_MS` / `AIRPLAY_STOP_DEADLINE_MS` | `forceClose()` 强制释放 |
| RAOP 握手 | 8s | `HANDSHAKE_BUDGET_MS` | 快速失败交上层重投 |
| RAOP connect | 12s | `AIRPLAY_CONNECT_BUDGET_MS` | 快速失败，回收半开会话 |
| cast 总硬顶 | 30s | `MF_CAST_TIMEOUT_MS` | 兜底返回 null，**不得 throw** |
| DLNA 侧 Stop | 无额外等待 | `stopDevicePlayback` | SOAP 失败忽略，继续起播 |

## 8.7 失败模式速查（现象 → 根因 → 处置）

| 现象 | 根因 | 正确处置 |
|---|---|---|
| 流转后进度在走、完全没声；拖一下进度又有声 | 客户端 `reset` 源端 DLNA → SOAP Stop 连带停掉同一台设备的 AirPlay | `stopDevice` 反向守卫（§2.11，守卫 R29） |
| 起播就有进度但没声，且没有任何 `-ss` 报错 | 偏移用 `-ss` 落在 live FLAC 帧中间（残帧） | 偏移编进 `?timeOffset=N`，解码器不做 `-ss`（守卫 R28） |
| AirPlay 刚出声 1 秒就被切走 | 停 AirPlay 前没先冻结其队列 → `IDLE` 被判自然结束 → advance → 重 cast | `stopAirPlaySessionsForHost` 先冻结再 TEARDOWN |
| 流转接口卡到 30s | 互斥 / 旧会话收尾无上限，占住 per-device 串行闸 | 各步硬上限（§8.6） |
| 目标端从 0 秒开始 | 源端已被互斥停掉，落点读得太晚 | 起播前定格 `srcPosEarly` |
| 设备显示在播但无声（DLNA→AP 刚切） | SOAP Stop 返回 ≠ 固件切完输入 | 停稳窗：等 `STOPPED` + 300ms |
| 两个入口同时“在播” | 双向互斥缺失或队列未冻结 | 单一 owner + 双向互斥（§8.2-1/4） |
| 快速往返后无声 / `rpc 超时` | 旧 RAOP 连接 close 不 reject、子进程收尾挂死 | `sendRtsp` close reject + `forceClose`（§2.12，守卫 R30） |
| 流转后音量变了 | 把 AirPlay 音量写死 / 未转发 DLNA | 用户音量持久化 + 同 host DLNA 转发（§2.10） |

## 8.8 队列与播放模式语义

- **冻结（freeze）**：流转让位时使用——保留队列内容、清 `isActive`/tracker 的 prev 状态，之后可原地续播。
- **清空（clear/reset）**：客户端源端收尾使用——清 items / 游标 / 洗牌序列 / 设备端 currentMedia；`playMode` 保留。
- **播放模式随队列流转**：`order/one/all/shuffle` 搬到目标端；目标端按自己的 shuffle 序重建，不复制源端随机序列。
- **单曲/多曲一致**：流转只搬 `currentIndex` + 落点；后续自动续播由目标端队列负责。
- **同一首歌重复流转**：`createAirPlaySession` 对同 `(song, device)` 复用 token，避免 token 泄漏。

## 8.9 验收矩阵（不依赖人耳的判据）

判据统一用设备 `getPlayerStatus`：健康 = `status=play` 且 `curpos` 递增；无声 =
`status=stop/curpos=0`（即使服务端 `/status` 报 PLAYING）。

| # | 场景 | 操作 | 期望 |
|---|---|---|---|
| 1 | DLNA→AP 普通流转 | 主卧播放 10s → transfer 到 HiVi | 设备 `play`、`curpos` 从落点递增；日志 `DLNA 已停稳` |
| 2 | DLNA→AP + 源端 reset | 同上，成功后立即 `reset` 主卧 | 设备保持 `play`；日志 `跳过设备 Stop(防误杀 AirPlay 输出)` |
| 3 | AP→DL 流转 | HiVi 播放 → transfer 到主卧 | 设备 `play`；DLNA 拉 `?timeOffset=N`；AirPlay `STOPPED` 不再反抢 |
| 4 | 快速往返 | AP→DL→AP（间隔 ≤5s） | 两端不互杀；最终设备 `play`、`curpos` 递增 |
| 5 | 流转后 seek | 场景 2 后 seek 60 | 新会话 `pos=60` 继续；设备 `play` |
| 6 | 流转后暂停/恢复 | pause → `/play` | `PAUSED_PLAYBACK` → `PLAYING`；设备 `play` |
| 7 | 客户端直投（无 DLNA） | 客户端 → HiVi 起播 | 设备 `play`；互斥让位耗时 ≈0（未等停稳窗） |
| 8 | 多曲自动续播 | 两首以上队列流转 | 当前曲放完自动下一首，落点/模式不丢 |

**关键日志锚点**：`双协议互斥`、`DLNA 已停稳`、`跳过设备 Stop(防误杀 AirPlay 输出)`、
`AirPlay 起播分段耗时`、`RTSP RECORD`、`stream done (… reanchors/loss)`。

## 8.10 240 真机验收记录

| 日期 | 场景 | 结果 |
|---|---|---|
| 2026-10-21 | 主卧(DLNA)→HiVi(AirPlay)，源进度 12.6s | 目标 13.0s 起播并前进；队列 295 首 / idx 33 保持；DLNA 被冻结 |
| 2026-10-21 | HiVi→主卧，源进度 16.95s | 设备拉 `?timeOffset=17`，17.0→25.9s；AirPlay `STOPPED` 不反抢 |
| 2026-10-22 | DL→AP + 客户端 reset 源端 | 修复前设备 `stop`（服务端 PLAYING）；修复后 `play` 且 `curpos` 递增 |
| 2026-10-22 | fork 默认下的全量回归 + 前端负载隔离 | 起播/seek/暂停恢复/音量/停止/流转/快速往返全通过、无 `rpc 超时`；24 并发请求 ×15s：`chunks` 增量 2381（125.3/s），`reanchors/maxGap/loss` 增量 0 |

## 8.11 代码坐标与守卫

| 环节 | 文件 / 函数 |
|---|---|
| 流转入口 | `backend/src/routes/api/peers.ts` → `queue/transfer-from`、`/reset`、`/stop` |
| 同设备判定 | `peers.ts::isSamePhysicalDevice`（host 比对） |
| AirPlay 起播互斥 + 停稳窗 | `airplay/control.ts::yieldSiblingDlnaForAirPlay` |
| AirPlay 反向互斥 | `airplay/control.ts::stopAirPlaySessionsForHost` |
| 反向收尾守卫 | `airplay/control.ts::hasActiveAirPlaySessionForHost` + `dlna/control.ts::stopDevice` |
| 起播落位 | `airplay/control.ts::withPlaybackOffset` + `sessionRuntime.ts::withOffset` |
| 互斥让位（必须无守卫） | `dlna/control.ts::stopDevicePlayback` |
| 轻量停稳读取 | `dlna/control.ts::getTransportState` |
| 子进程 RPC 健壮性 | `airplay/raop.ts::sendRtsp/forceClose`、`sessionRuntime.ts::stopPlayerBounded` |

| 守卫 | 覆盖 |
|---|---|
| R25 | 同设备双协议流转：识别 / 落点定格 / 起播即落位 / 冻结后再停 / 单会话 |
| R28 | 偏移走服务端回环流 + DLNA 停稳窗 |
| R29 | DLNA Stop 不得误杀同 host AirPlay 输出 |
| R30 | 默认独立子进程 + RPC 不挂死 |

```bash
cd backend
node scripts/check-airplay-playback-chain.mjs
node scripts/check-airplay-dlna-mutex.mjs
npx vitest run tests/airplay tests/dlna/controlTransportGuards.test.ts tests/services/airplaySessionRuntime.test.ts
```

---

# 第九部分：实现级代码地图（`backend/src/services/airplay/` 全 28 个文件）

> 本部分解决一个具体问题:**看到现象后 30 秒内定位到该读哪个函数**。
> 所有 `文件:行号` 的**行号基线**是 **v4.6.77（commit `1b2a57b` 之后的 main）**;
> 行号为函数**声明行**(`export ...`/`function`/方法名所在行),常量行号为 `export const` 所在行。
> **2026-11-30 复核**：目录实际 **28 个 `.ts`**(不含 `ap2/` 子目录)，9.0 列全 28 个，9.1~9.21 逐个展开其中 21 个主要模块，
> 9.22 给「行为 → 代码」反查表。函数行号仍建议按**函数名 grep**，不要按 v4.6.77 的旧行号跳转。

## 9.0 文件清单与一句话职责

| # | 文件 | 行数 | 一句话 | 状态归属 |
|---|---|---|---|---|
| 1 | `control.ts` | 2104 | 编排层:设备闸 / 双协议互斥 / peer / lastCast / 音量 / 桥 owner | 主进程内存 + DB |
| 2 | `raop.ts` | 1880 | RAOP 协议实现:RTSP 握手 + ALAC + AES + RTP/SYNC 定速推送 | 会话对象(主进程或子进程) |
| 3 | `bridgeSession.ts` | 3655 | 桥接环接收端:listener + 对齐器 + 锚点 + RAOP 出声 | 子进程(或 in-proc) |
| 4 | `sessionRuntime.ts` | 399 | 纯推流运行时(会话起停 / seek / 快照),可整体跑在子进程 | 子进程 |
| 5 | `bridgeServer.ts` | 450 | MFAB 帧服务器:unix socket listener + 粘包解码 + stall 判定 | 子进程 |
| 6 | `discovery.ts` | 379 | mDNS `_raop` 造表 + `_airplay` 打 AP2 能力 | 主进程内存 |
| 7 | `bridgeSource.ts` | 355 | 桥接环发送端:会合连接 + 队列 + 硬上限 + 退避重连 | sendspin 子进程 |
| 8 | `bridgeChannel.ts` | 301 | MFAB 帧格式(28B 头)编解码 + 流式解析 | 纯函数 |
| 9 | `decoder.ts` | 266 | ffmpeg 解码 → 有界 PCM 队列(预填充 1.5s) | 会话内(随会话销毁) |
| 10 | `resampler.ts` | 208 | 48k↔44.1k 多相重采样(147/160,33 抽头) | 会话内 |
| 11 | `childMain.ts` | 308 | 子进程 RPC 分发器 | 子进程 |
| 12 | `bridgeMath.ts` | 187 | 时间↔样本换算唯一出处(锚点 / 漂移 / 发送时刻) | 纯函数 |
| 13 | `rates.ts` | 298 | 采样率 / 重采样 / 桥接全部常量唯一源 | 常量 |
| 14 | `session.ts` | 90 | AirPlay 独立取流 token(落 SQLite,同 song+device 复用) | DB `airplay_stream_tokens` |
| 15 | `protocolPlayer.ts` | 302 | `ProtocolPlayer` 薄适配器(起播即落位) | 无状态 |
| 16 | `deviceState.ts` | 90 | 按设备音量/静音持久化 | DB `airplay_device_state` |
| 17 | `ipcProtocol.ts` | 144 | 主↔子进程业务载荷类型(含 `BridgePrepareArgs`) | 类型 |
| 18 | `supervisor.ts` | 275 | 子进程宿主(心跳/快照/RPC/看门狗/退避重启) | 主进程 |
| 19 | `child.ts` | 65 | 子进程入口(装配 runtime → mainReady → 消息循环) | 子进程 |
| 20 | `bridgeCalib.ts` | 44 | 全局 A/V 标定位移 `bridge.avShiftMs`(无组上下文时回落) | DB `settings` |
| 21 | `mode.ts` | 22 | fork/in-proc 三开关判定(leaf,零依赖) | 环境变量 |
| 22 | `raopProbe.ts` | 211 | RAOP TEARDOWN 探测(S1 握手失败重试 / S3 启动 blind probe) | 主进程 |
| 23 | `anchorCalib.ts` | 115 | S8 锚点校准判定(纯函数 + `globalThis` 状态,测量在 bridgeSession) | 纯函数 / globalThis |
| 24 | `bridgeHealth.ts` | 94 | 桥侧缓冲水位(主进程共享单例,消费方 streamEngine) | 主进程内存 |
| 25 | `bridgeSettleMarks.ts` | 58 | 桥 cold-settle 过的 DLNA peer 标记(TTL 20s) | 主进程内存 |
| 26 | `selfhealExec.ts` | 36 | 自愈分级动作执行器(主进程侧,经 RPC 下发桥子进程) | 主进程 |
| 27 | `lateFrameGuard.ts` | 13 | 过期帧判据纯函数(`LATE_FRAME_GRACE_US=1.5s`) | 纯函数 |
| 28 | `volumeDefault.ts` | 8 | AirPlay 音量缺省值(主进程/子进程共用,无 DB 依赖) | 常量 |

> 行数为 **2026-11-30 `wc -l` 实测**（合计 12357 行）；22~28 是 v4.6.77 之后新增、尚未在 9.x 逐个展开的文件。

**另**:`group/delayCalib.ts`(170 行,目录外但属本链路)见 §11.1;`group/protocolPlayer.ts` 的桥路由编排见 §11.2。

**`airplay/ap2/` 子目录（不在上表 28 个之内）**:15 文件 3067 行(`alac`/`ap2Session`/`ap2Stream`/`ap2Trace`/`bplist`/
`hapCredentials`/`hapCrypto`/`hapPairing`/`hapSocket`/`pairingContract`/`rtpAudio`/`rtspClient`/`srp6a`/`timingClient`/`tlv8`)。
**已实现并有 7 个协议级 QA 用例直接覆盖**(`tests/airplay/ap2Session|ap2Transport|ap2HapPairing|ap2HapCredentials|ap2Trace|ap2Audio|ap2Contract.qa*.test.ts`),
但**未接入生产链路**:`control.ts` / `childMain.ts` 无任何静态引用,也无 flag 入口 ⇒ 设备仍一律走 `raop`。
**不是「空目录」,也不要当成可删死代码**;接入点与验收口径见《最终实施方案》§4 P6a/P6b 与 §5。

## 9.1 `control.ts`（2104 行）

| 项 | 内容 |
|---|---|
| 职责 | 主进程编排层:**设备级串行闸**、**同 host DLNA 双协议互斥**、peer/lastCast 登记、音量/静音唯一咽喉、桥 owner 与 bridgePrepare/bridgeStop 编排、状态派生 |
| 对外导出(关键) | `toLoopbackAirPlayStreamUrl(streamUrl: string): string`(:150)<br>`withPlaybackOffset(streamUrl: string, seekSec?: number): string`(:173)<br>`isAirplayBridgeEnabled(): boolean`(:270)<br>`registerBridgeOwner(deviceId: string, token: string): void`(:280) / `clearBridgeOwner`(:284) / `isBridgeOwned(deviceId: string): boolean`(:289)<br>`bridgePrepareDevice(deviceId: string, token: string, protocol: BridgeProtocol, groupId?: string \| null): Promise<{ listening: true; socketPath: string }>`(:296)<br>`bridgeStopDevice(token: string, deviceId?: string): Promise<void>`(:326)<br>`hasActiveAirPlaySessionForHost(host: string): boolean`(:356) / `stopAirPlaySessionsForHost(host: string): Promise<string[]>`(:373) / `stopAirPlaySession(deviceId: string): Promise<void>`(:404)<br>`castToAirPlayDevice(opts: AirPlayCastOptions): Promise<{ mediaUri: string }>`(:826)<br>`getAirPlayMediaUri(deviceId: string): string \| undefined`(:922)<br>`handleAirplaySessionEnded(...)`(:936) / `pauseAirPlay`(:1021) / `resumeAirPlay`(:1033) / `stopAirPlay`(:1058) / `seekAirPlay(deviceId: string, seconds: number): Promise<void>`(:1072)<br>`setAirPlayVolume(deviceId: string, volume: number): Promise<void>`(:1177) / `setAirPlayMuted(deviceId: string, muted: boolean): Promise<void>`(:1205)<br>`getAirPlayStatus(deviceId: string): AirPlayDeviceStatus`(:1278) / `getAirPlayPeerStatus(deviceId: string)`(:1321)<br>`startAirPlayService(): void`(:1351) / `isAirPlayEnabled()`(:1380) / `stopAirPlayService(): Promise<void>`(:1392)<br>`makeProducer`/`killDecoder` 转出(:35/:37) |
| 关键常量 | `DLNA_YIELD_DEADLINE_MS = 6_000`(:230,互斥硬顶)<br>`DLNA_SETTLE_MAX_MS = 2_500`(:232) / `DLNA_SETTLE_GRACE_MS = 300`(:234) / `DLNA_SETTLE_POLL_MS = 200`(:236)(停稳窗)<br>`STOP_SESSION_DEADLINE_MS = 4_000`(:237,收尾硬顶)<br>**为什么是这些值**:互斥 6s < cast 硬顶 30s,保证「互斥卡住」不会吃掉整次 cast;停稳窗 2.5s 是 HiVi/Linkplay 报 STOPPED 的实测上限(超过即按宽限放行) |
| 状态归属 | 主进程内存 `sessions: Map<string, ActiveSession>`(:103)、`volumeState: Map`(:104)、`bridgeOwners: Map<string,string>`(:278)、`lastCast`;DB `airplay_devices` / `airplay_device_state` |
| 上下游 | 上游:`protocolPlayer.ts`(六个传输 op)、`group/protocolPlayer.ts`(bridgePrepare/Stop)、`routes/api/*`(音量/静音/状态)、`dlna/control.ts`(反向互斥)<br>下游:`raop.ts`、`decoder.ts`、`supervisor.ts`(RPC)、`discovery.ts`、`session.ts`、`deviceState.ts`、`group/delayCalib.ts`(取 `anchorShiftUs`) |
| 失败模式 | ①设备闸内自锁(闸内再调公开入口)→ 永久排队,日志 `[AirPlay][gate] … 排队 Nms`;②互斥顺序颠倒 → IDLE 回投反杀;③`bridgePrepare` 成功但 owner 未登记 → native cast 与桥互踩;④音量只走 SET_PARAMETER → LinkPlay 全系音量条不动 |

## 9.2 `raop.ts`（1880 行）

| 项 | 内容 |
|---|---|
| 职责 | RAOP 协议实现:TCP RTSP(ANNOUNCE/SETUP/RECORD/TEARDOWN/FLUSH/SET_PARAMETER)+ RSA-OAEP 交 aeskey + AES-128-CBC + RAW-ALAC 打包 + RTP/SYNC 定速推送(墙钟锚点) |
| 对外导出 | 常量:`SAMPLE_RATE=44100`(:28)/`SAMPLE_SIZE=16`(:29)/`CHANNELS=2`(:30)/`CHUNK_LEN=352`(:31)/`PCM_BYTES_PER_CHUNK=1408`(:32)/`RAOP_LATENCY_MIN=11025`(:33)/`NTP_EPOCH_DELTA=2208988800`(:34)<br>超时:`RTSP_TIMEOUT_MS=10_000`(:37)/`RTSP_CLEANUP_TIMEOUT_MS=2_500`(:39)/`HANDSHAKE_BUDGET_MS=8_000`(:45)/`RTSP_STEP_MIN_MS=1_500`(:47)/`rtspTimeoutFor(method, remainingHandshakeMs)`(:50)<br>时间:`ntpNow()`(:73)/`ntpFromDate`(:86)/`ts2ntp`(:92)/`ntp2ts`(:97)/`ms2ts`(:101)/`ts2ms`(:105)/`ntpToMs`(:109)/`seekStartTs`(:116)/`seekPositionSec`(:124)<br>编解码:`pcmToAlacRaw(sample, frames, bsize): Buffer`(:133)/`resolveRsaPublicKey(pkBase64?)`(:186)/`rsaOaepEncrypt`(:227)/`aesCbcEncrypt`(:234)<br>类型:`RaopSession`(:243)/`RaopConnectOptions`(:250)/`PcmProducer`(:262)/`RaopBridgeAnchor`(:266)<br>类:`class RaopPlayer`(:286);`connect()`(:577)、`sendChunk`(:728)、`stream(producer…)`(:807)、`streamBridge(producer, session, anchor)`(:908)、`bridgeSkipFrames(frames)`(:401)、`prepareSeek`(:1019)、`setStartPosition`(:1045)、`setVolumeDb(db)`(:1053)、`flush()`(:1059)、`stop()`(:1065)、`forceClose()`(:1082) |
| 关键常量(为什么) | `CHUNK_LEN=352`(≈7.98ms@44.1k)= libraop 的 `DEFAULT_FRAMES_PER_CHUNK`,与接收端 SYNC 语义绑定,改它等于换协议<br>`RAOP_LATENCY_MIN=11025`(0.25s)= libraop `LATENCY_MIN`,RECORD 回包的 Audio-Latency 只允许**抬高**不得下沉<br>`HANDSHAKE_BUDGET_MS=8_000`:三步各 10s 合计 30s 正好撞 cast 硬顶,慢设备必然失败(§6 第 4 条)<br>私有 `latencyFrames` 初值 = `SAMPLE_RATE`(:312,即 1s),`negotiatedLatencyFrames`(:388)是锚点 L 的唯一来源 |
| 状态归属 | `RaopPlayer` 实例:RTSP socket、UDP audio/control/timing socket、`baseTs/startTs/headTs/startNtp`、`latencyFrames`;不读 DB |
| 上下游 | 上游:`control.ts`(in-proc)、`sessionRuntime.ts`(fork)、`bridgeSession.ts`(`streamBridge` 走「桥锚点」而非内容墙钟)<br>下游:设备 RTSP/RTP |
| 失败模式 | ①请求行缺版本段 → 严格接收端 400(:427 注释即事故记录);②`latencyFrames` 归零 → 设备跑空 underrun;③SYNC 锚用 `ts2ntp(headTs)`(含 seek 偏移)→ 内容被当成未来时间;④RECORD 期间连接关闭不 reject → 子进程 RPC 挂死(靠 `forceClose` :1082 兜底) |

## 9.3 `bridgeSession.ts`（3655 行）

| 项 | 内容 |
|---|---|
| 职责 | 桥接环**接收端**:unix socket 收 MFAB 帧 → 对齐器 → 重采样 48k→44.1k → 按「四锚点」以 RAOP 出声到 AirPlay 设备 |
| 对外导出 | `realignedLogLevel(act): "debug" \| "warn"`(:79,无动作降噪)<br>`class BridgeTimelineAligner`(:100):`onFrame(tsUs): BridgeAlignAction`(:124)/`produced(n)`(:160)/`padded(n)`(:165)/`takeDrop(n)`(:170)<br>`planBridgeAnchor(opts: {firstFrameTsUs, latencyFrames, rate, resampled, nowUs, anchorShiftUs?}): BridgeAnchorPlan`(:198)<br>`class BridgeSession`(:272):`start()`(:338)/`ingest`(:380)/`pullOutChunk()`(:387)/`stop()`(:743)/`**setVolumeDb(db: number): void**`(:773,桥占用设备音量唯一落点)/`snapshot()`(:782);私有 `ingestAudio`(:394)/`onBoundary(gen, reason)`(:422)/`onLinkStall`(:453)/`onBridgeHeartbeat(paused)`(:469)/`scheduleRaopReconnect`(:549)/`emitAnchorReport`(:596)/`emitStatsTick`(:622)/`resampleIn`(:695)/`pullChunk`(:660)<br>`class BridgeSessionManager`(:818):`prepare`(:844)/`stop`(:858)/`stopAll`(:866)/`list`(:821)/`has`(:825)/`**setVolumeDb(deviceId, db): boolean**`(:833,按 deviceId 遍历桥会话表)<br>`bridgeSocketPath` 转出(:875) |
| 关键常量 | `anchorShiftUs` 语义见 `planBridgeAnchor`(:207-209):`anchorUs = firstFrameTsUs + anchorShiftUs`(**只平移内容落点,不动 latencyFrames**)<br>lead 常量来自 `rates.ts`:`BRIDGE_COLD_START_LEAD_US=4.5s`/`BRIDGE_WARM_START_LEAD_US=2.5s`/`BRIDGE_MIN_BUFFER_US=1s`/`ANCHOR_SAFE_LEAD_US=800ms`/`BRIDGE_MAX_HELD_AUDIO_US=45s`<br>stats 周期 `statsIntervalMs ?? 2000`(:615) |
| 状态归属 | 会话内存:`inQueue/outBuf/inBytes`、`aligner/anchors/anchorUs/commandedLeadUs`、`generation`、`firstFrameTsUs`、`streamAborted`、`pausedState`、`deltaSamples`;RAOP 会话对象 `raopSession` |
| 上下游 | 上游:`bridgeServer.ts`(AUDIO/BOUNDARY/HEARTBEAT 回调)、`childMain.ts`(`bridgePrepare`/`bridgeStop`)、`bridgeCalib.ts`(全局位移)、`group/delayCalib.ts`(按组位移,经 `control.ts` 下发)<br>下游:`raop.ts::streamBridge`、`resampler.ts`、`bridgeMath.ts` |
| 失败模式 | ①`aligner` 非空即不再立锚 ⇒ **锚点一次算死**(:498),改 `anchorShiftUs` 必须重建会话(§11.2);②BOUNDARY`{track/seek/rehost}` 只清队重锚(:422-444),**不拆 RAOP 会话**;③欠料 `pullChunk` 补静音(:660-690)→ 宁可静音不断流;④drop 累计(8cb4742 修过)会把重叠算成秒级裁头 = 长时间无声 |

## 9.4 `sessionRuntime.ts`（399 行）

| 项 | 内容 |
|---|---|
| 职责 | 纯推流运行时:**会话起停 / seek / 快照 / `sessionEnded`**,可整体跑在子进程;不碰 DB/DLNA/peer |
| 对外导出 | `class AirplaySessionRuntime`(:132):`cast(a: AirplayCastArgs): Promise<void>`(:149)/`stop(deviceId)`(:272)/`stopAll()`(:304)/`pause(deviceId): boolean`(:311)/`resume(deviceId): boolean`(:320)/`seek(deviceId, seconds): Promise<boolean>`(:339)/`setVolumeDb(deviceId, db): boolean`(:372)/`snapshot()`(:380)/`has`(:140)/`activeIds`(:144)<br>类型:`AirplaySessionMirrorRow`(:51)/`AirplayCastArgs`(:66)/`AirplaySessionEndInfo`(:113)/`AirplayRuntimeHooks`(:124) |
| 关键常量 | `HEALTH_LOG_INTERVAL_MS=15_000`(:19,健康行节流)<br>`HEALTH_WARN_GAP_MS=50`(:20,单包间隔告警,与 §2.4 同值)<br>`STOP_DEADLINE_MS=4_000`(:28,单会话收尾硬顶,>TEARDOWN 2.5s) |
| 状态归属 | `sessions: Map<deviceId, {player, decoder, streamPromise, …}>`(子进程内存) |
| 上下游 | 上游:`childMain.ts`(RPC)、`control.ts`(fork 路径经 RPC);下游:`raop.ts`、`decoder.ts` |
| 失败模式 | ①`setVolumeDb` 只查 native `sessions`(:372-377),**桥会话不在其中** ⇒ 桥占用设备的播中音量到不了 RAOP(见 附录 D-1);②收尾无硬顶 → 子进程被不答 TEARDOWN 的设备挂住 |

## 9.5 `bridgeServer.ts`（450 行）

| 项 | 内容 |
|---|---|
| 职责 | MFAB 帧服务器:**unix socket listener** + 首帧必须 CONFIG + 粘包解码 + AUDIO/BOUNDARY/HEARTBEAT 分发 + 2s 无帧判 stall |
| 对外导出 | `class BridgeServer`(:99):`listen(socketPath)`(:131)/`close()`(:157)/`destroySessions()`(:182)/`stats()`(:126)<br>类型:`BridgeServerOpts`(:34)/`BridgeAudioEvent`(:50)/`BridgeSessionEvent`(:58)/`BridgeServerHandlers`(:63,`onAudio/onSession/onBoundary/onStall/onHeartbeat/onOverflow/log`)/`BridgeServerStats`(:75)<br>`runBridgeServerMain(env)`(:376,独立跑一个 listener,测试/落盘用) |
| 关键常量 | `BRIDGE_STALL_NO_FRAME_MS=2_000`(`rates.ts`,:336 使用)/`BRIDGE_RECEIVE_OVERFLOW_MS=16_000`(:271-277 溢出回调)/检查周期 `checkIntervalMs ?? 500`(:151) |
| 状态归属 | 每个连接一个 `BridgeSession`(configOk/deviceId/token 校验态,见 :205-247) |
| 上下游 | 上游:`bridgeSource.ts`(发送端 connect);下游:`bridgeSession.ts` 的 handlers |
| 失败模式 | ①首帧不是 CONFIG / deviceId 或 token 不匹配 → `rejectSession`(:349),桥侧表现为反复重连;②粘包解析错位(magic/version/len 非法必须立即断连,:213-224);③2s 无帧(stall)→ 停推流等重连(不写静音) |

## 9.6 `discovery.ts`（379 行）

| 项 | 内容 |
|---|---|
| 职责 | mDNS 发现:`_raop._tcp` **造设备表**,`_airplay._tcp` **只打 AP2 能力** |
| 对外导出 | `startAirPlayDiscovery(): void`(:242)/`stopAirPlayDiscovery(): void`(:295)/`rescanAirPlayDevices(windowMs = 2500): Promise<void>`(:325)/`getAirPlayDevices()`(:352)/`getAirPlayDevice(id)`(:360)/`addPersistedAirPlayDevice`(:367)/`removeAirPlayDevice`(:374)/`onAirPlayEvent(cb)`(:70)/`setAirPlayPersist(fn)`(:84)/`normalizeAp2DeviceId(raw)`(:108)/`protoversAtLeast(v, min)`(:117)<br>类型:`AirPlayDevice`(:32)/`AirPlayAp2Info`(:22)/`AirPlayEvent`(:66) |
| 关键常量 | `STALENESS_MS = 90 * 1000`(:53,90s 无 mDNS 刷新才标 unavailable)<br>`AP2_MIN_PROTOVERS = [1, 1]`(:56,与 230 接收器 protovers 实测一致)<br>周期重查 `spinQuery(3000, …)` 每 `30_000`ms(:281-295):直连 HiVi 会忽略同句柄 `browser.update()`,必须靠**新短命 browser** 续 `lastSeen` |
| 状态归属 | 主进程内存 `devices: Map<deviceId, AirPlayDevice>` + `ap2Caps`;持久化(alias/disabled)由 `control.ts::wireAirPlayPersistence` 注入 |
| 上下游 | 上游:插件启动/关闭、`rescanAirPlayDevices`;下游:`control.ts`(设备解析)、renderer discover meta |
| 失败模式 | ①`upsertAp2` 写设备表 → 纯 AP2 广播造出 AP1 死设备(守卫 7.6);②无 A 记录时用 `.local` → 连接必失败(守卫 R16);③进程内存设备表与 DB 不同步 → 重启丢别名 |

## 9.7 `bridgeSource.ts`（355 行）

| 项 | 内容 |
|---|---|
| 职责 | 桥接环**发送端**(跑在 sendspin 侧):unix socket 会合连接、发送队列、背压/硬上限、退避重连 |
| 对外导出 | `computeBridgeBackoffMs(attempt: number, rand: () => number): number`(:35)/`class BridgeSource`(:100):`start`(:134)/`stop`(:142)/`enqueue(frame)`(:156)/`sendNow(bytes)`(:187)/`clearQueue()`(:198)/`stats()`(:204);私有 `drain`(:332)/`handleClosed`(:292)/`scheduleReconnect(forcedDelayMs?)`(:308)/`attach`(:265)<br>类型:`BridgeLinkState = "idle" \| "connecting" \| "live" \| "stalled"`(:23)/`BridgeSourceStats`(:61)/`BridgeSourceOpts`(:76)/`BridgeSocketLike`(:26) |
| 关键常量 | `BRIDGE_ENOENT_PERMANENT_AFTER = 12`(:48,连续 12 次 ENOENT 判永久失败,路径不可能再出现)<br>来自 `rates.ts`:`BRIDGE_QUEUE_HIGH_WATER_BYTES=384KB`/`BRIDGE_QUEUE_HARD_CAP_BYTES=1536KB`/`BRIDGE_BACKOFF_BASE_MS=5_000`/`BRIDGE_BACKOFF_MAX_MS=30_000`/`BRIDGE_PCM_BYTES_PER_SEC=192_000`/`BRIDGE_QUEUE_HIGH_WATER_MS=2_000`/`BRIDGE_QUEUE_HARD_CAP_MS=16_000`<br>为什么 16s（2026-11-02 由 8s 抬高）:240 真机 2h 实测,组泵按设备 `buffer_capacity × 0.6` 预填充后投递领先量 `bridge-window.tailVsHiUs` p50=7.57s / p99=max 11.96s,接收侧积压 `inQueueMs` p50=7.63s / p90=7.75 / max=7.98s —— 稳态就贴着旧 8s 红线,于是 `recv-overflow`(83 次,backlog 全在 8001–8025ms)→ 清 8s 积压 → `pad-insert` 8s 静音 → 会话换代,形成 overflow→换代→再 overflow 循环。抬到 16s 覆盖实测 p99 且留 4s 余量(代价内存 3MB/会话)。**曲末排空上限独立固定 8s**(`BRIDGE_END_DRAIN_SAFE_MAX_MS`),换歌等待不受影响。**历史语境豁免**:本段的 `inQueueMs p50=7.63s` 是 2026-11-02 抬高硬顶时的取证值,只作历史依据,不可当调参目标 —— 新口径「`inQueueMs` 不是缓冲深度、不得用它调 lead」见 §A-4 与 §10.6 |
| 状态归属 | 发送端内存:`queue/queuedBytes/maxQueueMs/backpressureActive/reconnects/state` |
| 上下游 | 上游:`sendspin/bridgeMember.ts::pushAudio`(经 `enqueue`)、`sendBoundary`/`notifyGeneration`;下游:`bridgeServer.ts` listener |
| 失败模式 | ①硬上限触发 → 断连重连(:163-171),日志 `bridge hardCap <ms>ms > <cap>ms,断连重连`;**排查要点:出现即说明对端 16s 没读**,常见于对端推流被 boundary/stall 中止或泵侧一次灌太多;②ENOENT 无限重连 = socket 路径已废而 stop 未走(:48) |

## 9.8 `bridgeChannel.ts`（301 行）

| 项 | 内容 |
|---|---|
| 职责 | MFAB 帧格式:**28 字节头**(magic 4 + ver 1 + type 1 + flags 2 + generation 4 + sequence 4 + tsUs 8 + payloadLen 4)+ 流式解析(粘包/半包安全) |
| 对外导出 | `FRAME_MAGIC="MFAB"`(:30)/`FRAME_VERSION=1`(:31)/`FRAME_HEADER_SIZE=28`(:32)/`MAX_PAYLOAD_BYTES=1MiB`(:34)/`FRAME_TYPE={AUDIO:1,BOUNDARY:2,CONFIG:3,HEARTBEAT:4,STATS:5}`(:36)/`FRAME_FLAG_KEYFRAME=0x0001`(:40)/`FRAME_FLAG_PAUSED=0x0002`(:42)<br>`class FrameDecoder`(:92):`push(chunk): BridgeFrame[]`/`get pendingBytes`<br>`encodeFrame(frame): Buffer`(:58)/`encodeConfig`/`encodeBoundary`(:166)/`encodeAudio`/`encodeHeartbeat`/`encodeStats`/对应解析函数;`interface BridgeFrame`(:43)/`BridgeConfigPayload`(:140) |
| 关键常量 | `BOUNDARY_REASONS = ["track","seek","stop","rehost"]`(:151);`tsUs` **只对 AUDIO 有效**(其余帧恒 0n,:49) |
| 状态归属 | 纯函数 + 解析器缓冲(每个连接一个 `FrameDecoder`) |
| 上下游 | 上游:`bridgeSource.ts`(encode)/`bridgeServer.ts`(decode);下游:对端 |
| 失败模式 | ①magic/ver/type/len 非法必须**立即断连**(错位续读会永久失步);②把 PCM 塞进 JSON/base64 → 守卫 ④ 直接红(带宽与抖动都不可接受) |

## 9.9 `decoder.ts`（266 行）

| 项 | 内容 |
|---|---|
| 职责 | ffmpeg 解码 → **有界 PCM 队列**(预填充 1.5s、上限 10s、背压);**不做响度归一** |
| 对外导出 | `PREFILL_BYTES`(:23)/`MAX_BUFFER_BYTES`(:27)/`RESUME_BUFFER_BYTES`(:28)<br>`degreesToDb(volume: number): number`(:31,0→−144 静音 / 100→0dB)<br>`killDecoder(ff): void`(:47,**SIGKILL**)<br>`buildAirplayAf(): string[]`(:79,只输出段)/`spawnDecoder(input, seekSec?, opts?): ChildProcessWithoutNullStreams`(:102)/`makeProducer(ff): () => Promise<Buffer \| null>`(:161) |
| 关键常量 | `PREFILL_MS = 1500`(:22,吸收抖动)/`MAX_BUFFER_MS = 10_000`(:26,超限 pause stdout 背压)/`RESUME_BUFFER_BYTES = MAX/2`(:28)<br>为什么 1.5s:真机验证的最小可用水位;真正的起播缓冲深度由 sendspin 侧独立控制,两者解耦 |
| 状态归属 | 随会话:ffmpeg 进程 + 队列;无全局态 |
| 上下游 | 上游:`control.ts::startSession`、`sessionRuntime.ts::cast`;下游:ffmpeg(lavfi 输入 / 回环 token URL) |
| 失败模式 | ①解码侧再挂 `loudnorm` → 二次压缩(守卫 7.3);②`-reconnect_streamed` 开着 → 每 20s 从头重播(:124-131 事故记录);③SIGTERM 收不掉卡在阻塞写的 ffmpeg → 僵尸解码器 |

## 9.10 `resampler.ts`（208 行）

| 项 | 内容 |
|---|---|
| 职责 | 48kHz ↔ 44.1kHz **多相 Kaiser 窗重采样**(桥接环唯一用到重采样的地方:RTP 硬要求 44.1k) |
| 对外导出 | `RESAMPLE_TAPS=33`(:20)/`RESAMPLE_GROUP_DELAY_OUT=(33-1)/2=16`(:22)<br>`class PolyphaseResampler`(:55):`process(input: Float32Array): Float32Array`<br>`pcmS16ToFloat(input: Int16Array): Float32Array`(:185)/`floatToPcmS16(input: Float32Array): Int16Array`(:191) |
| 关键常量 | 私有 `KAISER_BETA=6.0`(:25)/`CUTOFF_HZ=19_000`(:28,略低于 22.05k 奈奎斯特,抑制镜像)<br>**147/160 只在 `rates.ts`**(`RESAMPLE_L`/`RESAMPLE_M`),本文件不得内联(守卫 7.7 组③) |
| 状态归属 | 实例:`hist` 历史样本、`histBase/histLen`、累计 in/out 帧数 |
| 上下游 | 上游:`bridgeSession.ts::resampleIn`;下游:RAOP 打包 |
| 失败模式 | ①内联 147/160 或改抽头 → 与 `RESAMPLE_GROUP_DELAY_MS=0.3627` 不一致 ⇒ 桥整体偏移(且极难发现);②有状态但每帧重建实例 → 每帧丢失 group delay 补偿,爆音 |

## 9.11 `childMain.ts`（308 行）

| 项 | 内容 |
|---|---|
| 职责 | 子进程 RPC 分发器:11 个 op + 快照 + 就绪标记 + `bridgePrepare/Stop/Status` |
| 对外导出 | `class AirplayChildController extends ChildRpcHost<AirplayChildToParent, AirplaySnapshot>`(:28):`handleMessage(raw)`/`buildState(): AirplayStateEnvelope`(:71)/`markReady()`;私有 `dispatch(op, p)`(:77) |
| op 清单 | `cast`(:78,桥占用设备**直接拒绝**)/`stopSession`(:87)/`stopAll`(:95)/`hasSession`(:100)/`pause`(:102)/`resume`(:107)/`seek`(:113)/`setVolumeDb`(:119,先 native,`!ok` 回落桥会话表)/`bridgePrepare`(:131)/`bridgeStop`(:136)/`bridgeStatus`(:141) |
| 关键常量 | 无(阈值全在 `rates.ts` 与各自模块) |
| 状态归属 | 持有 `runtime: AirplaySessionRuntime`(:32 附近)与 `bridgeSessions: BridgeSessionManager`(:32) |
| 上下游 | 上游:`child.ts` 消息循环、主进程 `airplaySupervisor.rpc`;下游:`sessionRuntime.ts`、`bridgeSession.ts` |
| 失败模式 | ①op 里 await 设备不答的请求 → 子进程 RPC 挂死(靠各步硬顶 + `forceClose`);②`bridgePrepare` 前不停同设备 native 会话 → 两条链路抢同一台设备(:155);③**`setVolumeDb` 只查 native 会话表**(桥占用设备不在表里且无人接手)⇒ 桥设备音量冻结在起播值(2026-10-26 修复:`!ok` 回落 `bridgeSessions.setVolumeDb`) |

## 9.12 `bridgeMath.ts`（187 行）

| 项 | 内容 |
|---|---|
| 职责 | **时间↔样本换算唯一出处**:RTP 取模、锚点组装、漂移量化、桥启动 lead、发送提前量 |
| 对外导出 | `ntpToRtpMod(ntp: bigint, rate: number, chunkLen: number): number`(:26,**先 `>>> 0` 再 `%`**)<br>`rtpAt(tUs, anchorUs, baseTs, rate): number`(:34)/`audibleAtUs(sampleIndex, anchorUs, rate): bigint`(:41)<br>`groupDelayUs(rate: number): number`(:61,重采样群延迟)<br>`computeBridgeAnchors(opts): BridgeAnchors`(:76,四锚点:baseTs/startTs/headTs/startNtp/anchorUsShifted)<br>`driftCorrection(targetFrames, actualFrames, opts?): DriftPlan`(:113)<br>`bridgeStartLeadUs(bridges: ReadonlyArray<{warm:boolean}>): number`(:132,冷 4.5s / 暖 2.5s 取 max)<br>`sendAtUs(audibleUs: bigint, latencyFrames: number, rate: number): bigint`(:139) |
| 关键常量 | 漂移阈值 `441` 帧(=10ms@44.1k,`driftCorrection` 的 `thresholdFrames` 缺省);冷/暖 lead 取自 `rates.ts` |
| 状态归属 | 纯函数 |
| 上下游 | 上游:`bridgeSession.ts`、`raop.ts`(:525-530 四锚点);下游:无 |
| 失败模式 | ①用 `& 0xFFFFFFFF` 截断 → 边界 −1,352 对齐失效(守卫 ⑫);②换算里出现墙钟 → 锚点被 NTP 回拨带歪(守卫 ①) |

## 9.13 `rates.ts`（298 行）

| 项 | 内容 |
|---|---|
| 职责 | 采样率 / 重采样 / 桥接全部**常量唯一源**(改值只能改这里) |
| 对外导出 | `SENDSPIN_RATE=48000`(:6)/`AIRPLAY1_RATE=44100`(:9)/`AP2_RATES=[48000,44100]`(:12)/`RESAMPLE_L=147`(:19)/`RESAMPLE_M=160`(:21)/`RESAMPLE_GROUP_DELAY_OUT_SAMPLES=16`(:25)/`RESAMPLE_GROUP_DELAY_MS=0.3627`(:28)<br>`BRIDGE_COLD_START_LEAD_US=4_500_000`(:35)/`BRIDGE_WARM_START_LEAD_US=2_500_000`(:37)/`BRIDGE_MIN_BUFFER_US=1_000_000`(:39)/`ANCHOR_SAFE_LEAD_US=800_000`(:54)<br>`BRIDGE_QUEUE_HIGH_WATER_BYTES=384*1024`(:61)/`BRIDGE_QUEUE_HARD_CAP_BYTES=1536*1024`(:63)/`BRIDGE_BACKOFF_BASE_MS=5_000`(:65)/`BRIDGE_BACKOFF_MAX_MS=30_000`(:67)<br>`BRIDGE_PCM_BYTES_PER_SEC=192_000`(:80,48k×2ch×2B)/`BRIDGE_QUEUE_HIGH_WATER_MS=2_000`(:83)/`BRIDGE_QUEUE_HARD_CAP_MS=16_000`(:95)/`BRIDGE_RECEIVE_OVERFLOW_MS=16_000`(:101)/`BRIDGE_HEARTBEAT_INTERVAL_MS=1_000`(:103)/`BRIDGE_STALL_NO_FRAME_MS=2_000`(:105)/`BRIDGE_END_DRAIN_MARGIN_MS=2_500`(:134,随 floor 2.5s 同步)/`BRIDGE_END_DRAIN_SAFE_MAX_MS=8_000`(:148,曲末排空独立上限,不随队列硬上限抬高)<br>`RAOP_SAFETY_MS=50`(:155,RAOP 可达安全余量)/`BRIDGE_MAX_HELD_AUDIO_US=45_000_000`(:188)/`BRIDGE_RESUME_REBASE_US=2_000_000`(:191)/`BRIDGE_REBASE_LAG_US=150_000`(:199,节拍滞后判据)/`BRIDGE_REBASE_PERSIST_MS=1_000`(:203,滞后持续时长)/`BRIDGE_REBASE_MIN_AHEAD_US=1_500_000`(:211,前沿最小余量判据)<br>`PROTOCOL_CAPS: Record<BridgeProtocol, ProtocolCaps>`(:123) |
| 关键常量(为什么) | `ANCHOR_SAFE_LEAD_US=800ms` = 真机验证可用的**最浅**水位(再浅 esp32 就 underrun);`BRIDGE_MIN_BUFFER_US=1s` 是桥的最浅;`RAOP_SAFETY_MS=50`:桥首帧必须 ≥ `now + L/rate + 50ms` 才可能被 RAOP 排上 |
| 状态归属 | 常量 |
| 上下游 | 全链路 import;守卫 7.7 组③ 钉「唯一声明」 |
| 失败模式 | 任何常量在别处内联/重复声明 → 守卫红;真机改一处漏一处 = 半新半旧阈值(最难查) |

## 9.14 `session.ts`（90 行）

| 项 | 内容 |
|---|---|
| 职责 | AirPlay **独立取流凭证**:`/rest/airplay/stream/:token`,落 SQLite,同 `(songId, deviceId)` 未过期**复用 token 仅续期** |
| 对外导出 | `createAirPlaySession(songId: string, deviceId: string, baseUrl: string): { token: string; streamUrl: string; expiresAt: number }`(:29)/`resolveAirPlaySession(token: string): { songId: string; deviceId: string } \| null`(:68) |
| 关键常量 | `AIRPLAY_SESSION_TTL_MS = 30 * 60 * 1000`(:20) |
| 状态归属 | DB `airplay_stream_tokens`(token/song_id/device_id/exp)+ 降级内存表 `memoryTokens`(:65) |
| 上下游 | 上游:`protocolPlayer.ts::playMedia`;下游:`routes/rest/*` 取流 handler、`assertAirPlayStreamAuth` |
| 失败模式 | ①每次都 mint 新 token → 同曲 seek 后 `mediaUri` 变 → tracker 判「换歌」自动 advance(守卫 R22);②只放内存 Map → fork 模式下子进程看不到(<100B 之外的经典坑) |

## 9.15 `protocolPlayer.ts`（302 行）

| 项 | 内容 |
|---|---|
| 职责 | `ProtocolPlayer` 薄适配器:把 `playMedia/stop/pause/resume/seek/setVolume/pollState` 映射到 `control.ts`;**起播即落位** |
| 对外导出 | `createAirPlayProtocolPlayer(deviceId: string): ProtocolPlayer`(:27) |
| 关键常量 | 无(落点换算 `seekMs/1000` 见 :37) |
| 状态归属 | 无(每次调用新建,`playerId = airplay:<deviceId>`) |
| 上下游 | 上游:`player/UniversalPlayer`、`player/QueueController`、`group/protocolPlayer.ts` 的 fanOut;下游:`control.ts`、`session.ts` |
| 失败模式 | ①`playMedia` 里「先起播再 seek」→ 第二次 RECORD 让 HiVi 永久等待(§2.8);②`pollState` 漏 `mediaUri` → 换歌判据对 AirPlay 恒不可达(守卫 R7) |

## 9.16 `deviceState.ts`（90 行）

| 项 | 内容 |
|---|---|
| 职责 | 按设备音量/静音**持久化**(`airplay_device_state`),重启后回吐上次值 |
| 对外导出 | `DEFAULT_AIRPLAY_VOLUME = 80`(:26)/`getAirPlayVolumeState(deviceId): AirPlayVolumeState \| null`(:39)/`saveAirPlayVolumeState(deviceId, patch: {volume?, muted?}): void`(:54)/`deleteAirPlayVolumeState(deviceId): void`(:80)/`interface AirPlayVolumeState`(:28) |
| 关键常量 | `DEFAULT_AIRPLAY_VOLUME=80`(:26,与改造前内存缺省逐字一致 ⇒ 无持久行的旧行为不变) |
| 状态归属 | DB `airplay_device_state`(device_id 主键 / volume / muted / updated_at) |
| 上下游 | 上游:`control.ts::setAirPlayVolume/setAirPlayMuted`(**唯一写口**)、`bridgeSession.ts::pushInitialVolume`(读);下游:无 |
| 失败模式 | ①写死缺省 80 → 重启后所有播放器被强制成 80(§2.10);②删除设备时连带删行 → 设备重新上线即被重置 |

## 9.17 `ipcProtocol.ts`（144 行）

| 项 | 内容 |
|---|---|
| 职责 | 主↔子进程**业务载荷类型**(信封在 `rendererHost/ipcProtocol.ts`) |
| 对外导出 | `AirplaySnapshot`(:22)/`AirplayReadyInfo`(:27)/`AirplayChildEvent`(:36,`sessionEnded` + `AirplaySessionEndInfo`)<br>`BridgePrepareArgs`(:44,**含 `anchorShiftUs?: number`** :55)/`BridgePreparedResult`(:60)/`BridgeStopArgs`(:66)<br>`AirplayHostExtra = never`(:71)/`ParentToAirplayChild`/`AirplayChildToParent`/`AirplayStateEnvelope`(:76) |
| 关键常量 | 无 |
| 状态归属 | 类型 |
| 上下游 | 上游:`supervisor.ts`、`child.ts`、`childMain.ts`;下游:`rendererHost` 信封 |
| 失败模式 | ①在载荷里带 PCM → 守卫 ④(必须二进制 MFAB 帧);②`anchorShiftUs` 字段名改动而 CPU 两侧不同步 → 标定静默失效(值 0) |

## 9.18 `supervisor.ts`（275 行）

| 项 | 内容 |
|---|---|
| 职责 | 子进程宿主接线:心跳/快照/RPC/看门狗/退避重启,业务钩子只两条 |
| 对外导出 | `airplaySupervisor`(:75)/`interface AirplayMirror`(:26)/`interface AirplayHostHooks`(:30,`onSessionEnded`(:34)/`onBridgeChildRestarted`(:37)) |
| 关键常量 | `CHILD_ENTRY = resolveChildEntry(import.meta.url)`(:24,prod=dist/child.js / dev=src/child.ts) |
| 状态归属 | `airplaySupervisor.mirror.sessions: Map<deviceId, AirplaySessionMirrorRow>`(主进程只读镜像) |
| 上下游 | 上游:`control.ts`(`airplaySupervisor.rpc(...)`)、`group/protocolPlayer.ts`(重启钩子);下游:`child.ts` |
| 失败模式 | ①崩溃重启后不重建桥路由 → 泵侧顶着死 socket 无限退避(:60-63 的 `respawn` 钩子就是为此);②把会话态搬进主进程 → 7.98ms 节拍被前端请求打散(§1.2) |

## 9.19 `child.ts`（65 行）

| 项 | 内容 |
|---|---|
| 职责 | 子进程入口:致命兜底 → 装配 `AirplaySessionRuntime` → `mainReady` → 消息循环 |
| 对外导出 | 无(纯入口;`createProcessSend`/`installChildMessageLoop`/`exitChildSoon` 来自 `rendererHost/childBootstrap`) |
| 关键常量 | `LOG_NAME="airplay-child"`(:27)/`LABEL="airplay 子进程"`(:28)/`stop` 后 `exitChildSoon(200)`(:50) |
| 状态归属 | 进程本身 |
| 上下游 | 上游:`supervisor.ts` fork;下游:`childMain.ts` |
| 失败模式 | ①启动期消息先到 → controller 为 null 时**安全丢弃**(:47),不得抛错;②收尾不给自己留下 socket/UDP 端口 → 重启即 EADDRINUSE |

## 9.20 `bridgeCalib.ts`（44 行）

| 项 | 内容 |
|---|---|
| 职责 | **全局** A/V 标定位移 `bridge.avShiftMs`(无组上下文时的回落值;有组上下文一律走 `group/delayCalib.ts`) |
| 对外导出 | `BRIDGE_AV_SHIFT_KEY = "bridge.avShiftMs"`(:22)/`BRIDGE_AV_SHIFT_MAX_MS = 2000`(:23)/`BRIDGE_AV_SHIFT_MIN_MS = -2000`(:24)/`parseBridgeAvShiftMs(raw: string): number`(:27)/`getBridgeAvShiftMs(): number`(:39)/`getBridgeAvShiftUs(): number`(:42) |
| 关键常量 | 范围 ±2000ms;语义「正 = 桥整体延后」 |
| 状态归属 | DB `settings`(5s 缓存) |
| 上下游 | 上游:`routes/api/settings.ts`(`GET/PUT /v1/bridge/av-shift`)、`control.ts::bridgePrepareDevice`(:319 无组上下文分支);下游:`BridgePrepareArgs.anchorShiftUs` |
| 失败模式 | ①只改 settings 不重建桥 → 值不生效(锚点一次算死,§11.2);②误把它当 `latencyFrames` 调小 → 设备 underrun(见 §11.4 铁律) |

## 9.21 `mode.ts`（22 行）

| 项 | 内容 |
|---|---|
| 职责 | fork / in-proc 三开关判定(leaf,零依赖,避免循环依赖) |
| 对外导出 | `isAirPlayForkMode(): boolean`(:15) |
| 关键常量 | `defaultFork: true`(:20);`childEnv=MUSICFLOW_AIRPLAY_CHILD`(:17)/`inprocEnv=MUSICFLOW_AIRPLAY_INPROC`(:18)/`forkEnv=MUSICFLOW_AIRPLAY_FORK`(:19) |
| 状态归属 | 环境变量(VITEST 恒 in-proc) |
| 上下游 | 全模块 import;下游:`rendererHost/mode.ts` |
| 失败模式 | 文档/注释与实际默认值不一致会被误读(本文件头注释已在 2026-10-22 更新为「默认 fork」) |

## 9.22 行为 → 代码反查表（排障入口）

| 可观测行为 / 判据 | 代码坐标 |
|---|---|
| 设备发现(谁把设备加进表) | `discovery.ts::upsert`(:197) / `startAirPlayDiscovery`(:242) / `getAirPlayDevices`(:352) |
| AP2 能力判定 | `discovery.ts::upsertAp2`(:147) → `applyAp2`(:133) → `protoversAtLeast`(:117) |
| 取流 token 复用(同曲 seek 不换 uri) | `session.ts::createAirPlaySession`(:29,复用分支 :44-47);守卫 R22 |
| RTSP 握手三步与预算 | `raop.ts::connect`(:577):ANNOUNCE :626 / SETUP :634 / RECORD :659;预算 `rtspTimeoutFor`(:50) |
| RECORD 的 Audio-Latency → L | `raop.ts` :661-669(`Math.max(audioLatency, sampleRate)`),读:`negotiatedLatencyFrames`(:388) |
| 音频推送(RTP 定速) | `raop.ts::stream`(:807) / `sendChunk`(:728);桥接走 `streamBridge`(:908) |
| 音量 / 静音 | `control.ts::setAirPlayVolume`(:1177,先落库再 DLNA 转发)/`setAirPlayMuted`(:1205);映射 `decoder.ts::degreesToDb`(:31) |
| 桥会话初始音量 | `bridgeSession.ts::pushInitialVolume`(:45,读 `deviceState`) |
| seek 落位(默认重建) | `control.ts::seekAirPlay`(:1072,原地分支在 `AIRPLAY_SEEK_INPLACE=1` 才走 :1072+56 `prepareSeek`);`raop.ts::prepareSeek`(:1019)/`setStartPosition`(:1045) |
| 起播即落位(流转接续) | `protocolPlayer.ts::playMedia`(:31 `seekSec` 派生)→ `control.ts::castToAirPlayDevice`(:826) |
| 双协议互斥(AirPlay 起播前停 DLNA) | `control.ts::yieldSiblingDlnaForAirPlay`(:432),调用点 :501 / :982 |
| 反向互斥 / 收尾守卫(DLNA 不得误杀 AirPlay) | `control.ts::hasActiveAirPlaySessionForHost`(:356)/`stopAirPlaySessionsForHost`(:373) |
| 重启音量保持 | `deviceState.ts::getAirPlayVolumeState`(:39) + `control.ts::volumeStateOf`(:118) + `startAirPlayService`(:1351) |
| 源端收尾(客户端 reset) | `control.ts::stopAirPlaySession`(:404) / `stopAirPlay`(:1058);守卫 R29 |
| 子进程 RPC 超时/挂死 | `supervisor.ts::airplaySupervisor`(:75) → `childMain.ts::dispatch`(:77) → `sessionRuntime.ts::stop`(:272,`STOP_DEADLINE_MS`);兜底 `raop.ts::forceClose`(:1082) |
| 桥接环投递(谁推 PCM 给桥) | `sendspin/server.ts::bridgePushTick` → `bridgeBroadcastTick`(每设备游标 `bcCursor` 扫共享环);发送端 `bridgeSource.ts::enqueue` |
| 桥侧出声时刻(锚点) | `bridgeSession.ts::maybeBeginStream`(:496)→`planBridgeAnchor`(:198)→`raop.ts::streamBridge`(:908) |
| 桥代次切换(track/seek/stop/rehost) | `bridgeSession.ts::onBoundary`(:422);发送侧 `bridgeMember.ts::sendBoundary` / `notifyGeneration` |
| 解码归一(为什么这里没有 loudnorm) | `decoder.ts::buildAirplayAf`(:79) + `spawnDecoder`(:102);归一唯一出处 `routes/rest::resolveRequestAf` |
| 桥接 A/V 标定(按成员,v4.8.0) | `sendspin/server.ts::bridgeAnchorShiftUs`(:947)→`group/delayCalib.ts::bridgeAnchorShiftUsOf`→投递窗口/时戳位移(`server.ts:818-820`/`:885-887`/`:908`);桥内 `planBridgeAnchor` 的 `anchorShiftUs` **恒 0**(G13-b);无组上下文兜底仍走 `control.ts::bridgePrepareDevice`→`bridge.avShiftMs` |
| 桥降噪(realigned 刷屏) | `bridgeSession.ts::realignedLogLevel`(:79) |

# 第十部分：桥接环（BridgeRing）时间基准

> 一句话:**桥接环里只有一个时间基准 —— `tsUs`(组内容时间线,µs,host 单调时钟域)。**
> 投递窗口、水位、late-join 回填、对齐器、锚点全部以它为唯一输入;任何偏移(按组的
> Sendspin 延迟、桥 A/V 标定)都**只能作用于成员下发或内容落点**,绝不能改环里的 `tsUs`。
> 本部分逐条给出代码坐标,便于现场对照日志判断「到底哪一层歪了」。

### 10.0 「概念 → 代码符号」对照表（先对表，再读下文）

> ⚠️ 本部分此前使用的 `contentClock` / `contentSec` / `contentEpoch` **旧称，代码中不存在** —— 它们在 `backend/src/` 全库 grep 零命中,
> 是叙述用词、不是代码符号。下表把三个概念逐个映射到真实标识符,后文一律用右列的名字。

| 概念（叙述用词） | 代码符号（真实标识符） | 声明 / 赋值位置 | 含义 |
|---|---|---|---|
| 内容时钟；「0 点 = 桥首帧(pump 首帧)」 | `firstFrameTsUs` | 声明 `airplay/bridgeSession.ts:199`（`BridgeSessionOpts.firstFrameTsUs: bigint`）、字段 `:302`（`private firstFrameTsUs: bigint \| null = null`）、**首次赋值** `:402-403`（`if (this.firstFrameTsUs === null && a.tsUs !== 0n) { this.firstFrameTsUs = a.tsUs;`） | 本代内容的第一个非零 `tsUs`；之后的锚点、`deltaUs` 全部相对它 |
| 锚点（设备侧出声时刻） | `anchorUs = firstFrameTsUs + anchorShiftUs` | `airplay/bridgeSession.ts:209`（`let anchorUs = opts.firstFrameTsUs + BigInt(opts.anchorShiftUs ?? 0);`） | `anchorShiftUs` **现恒 0**(G13-b:补偿唯一落点 = 投递窗口/时戳位移,见第十一部分);`firstFrameTsUs` 是 0 点,`anchorUs` 是 0 点在设备时钟上的落点 |
| 内容位置基线（组时间戳推力基线） | `groupDelivered` / `peakBaseUs` / `jumpUs` | `sendspin/server.ts:1454`（`// 组内时间戳基线 = 本组自身累计交付的内容位置 + 本批游标相对批前峰值的跳变`，实算 `:1454-1463`） | 每编码组按自身累计交付字节打戳,不用共享游标(b93efc1 行为,见 10.2) |
| stats 里的 `w` / `m` / `clock` / `delta` | 真实字段 `ev` / `dev` / `gen` / `state` / `clock:"local-rtp-ntp"` / `queueMs` / `maxQueueMs` / `late` / `realigned` / `driftUs` / `deltaUs` / `deltaP95Us` / `samples` / `anchorUs` / `leadUs` | `airplay/bridgeSession.ts:637-660`（`emitStatsTick` 的 `console.log` JSON） | **没有 `w=` / `m=` 这两个字段**;见 10.6 判据表 |

**判据（两台成员是否齐）**:逐拍比对**两台**的 `deltaUs` / `deltaP95Us` / `queueMs` 三个字段
（**不是** `w` / `m` —— 代码里不存在），差异应落在同一数量级(< 10ms);若一台 `queueMs` 持续爬而另一台平稳,
则不平衡在**投递侧**;若 `queueMs` 都平稳但 `deltaUs` 差 > 20ms,则不平衡在**锚点/标定侧**。

## 10.1 三套时钟,先分清

| 时钟 | 记号 | 出处 | 谁在用 | 能不能被墙钟带歪 |
|---|---|---|---|---|
| **host 单调时钟** | `nowUs()` | `utils/hostClock.ts`(`process.hrtime.bigint()/1000n`,守卫 ⑦ 组①钉死) | 全链路唯一「现在」 | **不会**(NTP 回拨/系统时间调整都影响不到) |
| **组内容时间线** | `tsUs` | `sendspin/server.ts` 的 `pushFrame` 打戳(:1470-1481),`group.timelineBaseUs`(:645) | 成员下发、桥投递窗口、水位、late-join | 不会(纯 host 域推导) |
| **设备 RTP/NTP** | `baseTs` / `startNtp` / `headTs` | `raop.ts` RECORD 回执 + `bridgeMath.computeBridgeAnchors`(:76) | RTP 包头与 SYNC 包 | 不会(`ntpNow()` = `ntpFromHostUs(nowUs())`,守卫 ⑦ 组①) |

**结论**:三套都是 host 单调时钟的派生量,彼此只差常数偏移(锚点、L、标定位移)。

## 10.2 `tsUs` 的生产规则（唯一出处 `sendspin/server.ts::pushFrame`）

| 步骤 | 代码 | 说明 |
|---|---|---|
| ① 组时间戳基线 | :1455-1463 | `peakBaseUs = round(before / 48k)`、`jumpUs = tsUs − peakBaseUs`、`ts = round(groupDelivered / 48k) + jumpUs`。**每编码组按自身累计交付量打戳**,不用共享游标 |
| ② 成员下发 | :1479 | `c.sendAudio(ts + dspDelayUs, data)` —— **按组 Sendspin 延迟只加在这里** |
| ③ 入环 | :1480 | `ring.push({ tsUs: ts, durUs, data, ep })` —— **环里存裸 `ts`,不含 `dspDelayUs`** |
| ④ 逐帧推进 | :1490-1495 | `ts += round(frameSamples / 48k)`;**同一批多帧绝不复用同一 ts**(第 2 帧会被判过期 → 设备吐字节 → underrun) |
| ⑤ 逐出 | :1534-1548 `pruneRecent` | `ts + dur ≤ now − LATE_JOIN_KEEP_PAST_US(1s)` 逐出;总量上限 `LATE_JOIN_RING_MAX_US = 35s` |

**为什么必须按组打戳(b93efc1,别再改回去)**:桥在场时 BLK-01 的 `pcm:100` 虚拟组每 25ms
交付一次、`flac` 每 4096 样本(85.33ms)才交付,共享游标被 pcm 拉成连续步进;flac 若用共享
游标打戳,戳间距在 75/100ms 间振荡(内容恒 85.33ms),esp32 的硬同步阈值只有 5ms ⇒ 真机
`Lost sync 14.68 / 64.7 / 89.7ms` 三元组风暴(桥在场即现、移出即愈)。

## 10.3 「0 点」到底在哪（纠正一个常见误读）

时间线的原点**不是 0,也不是设备时钟**,而是**每次起播/重锚时落定的锚点**:

```
streamEngine.ts::pushLoop（锚点段）
  anchor = nowUs() + lead          // lead 见下表
  clamped = max(anchor, cursorUs)  // ⚠️ 严格大于上一帧 ts,时间轴永不倒退
  group.timelineBaseUs = clamped
  tsUs = cursorUs = clamped        // 首帧 tsUs 就是它
```

| 组形态 | `lead` | 代码 | 为什么 |
|---|---|---|---|
| 纯桥组(`hasBridges && !hasDirectMembers`) | `max(sendAhead, bridgeStartLeadUs([{warm}]), BRIDGE_PUSH_FLOOR_US + BRIDGE_PUSH_TICK_MS*1000)` = **暖 2.75s / 冷 4.5s** | `streamEngine.ts::pushLoop` / `bridgeMath.ts::bridgeStartLeadUs` / `sendspin/constants.ts`(`BRIDGE_PUSH_FLOOR_US`、`BRIDGE_PUSH_TICK_MS`) | 暖档 2.5s 恰等于投递下沿 ⇒ 显式抬到 `floor + tick`(2.75s);进程内首次起播仍走 cold 4.5s |
| **混合组**(桥 + 直连 sendspin) | 与纯桥组**同一口径**：`max(sendAhead, bridgeStartLeadUs([{warm}]), BRIDGE_PUSH_FLOOR_US + BRIDGE_PUSH_TICK_MS*1000)` = **暖 2.75s / 冷 4.5s** | `streamEngine.ts::pushLoop` / `sendspin/constants.ts`(`BRIDGE_PUSH_FLOOR_US`、`BRIDGE_PUSH_TICK_MS`) | 2026-11-02(P3) 起**不再**有独立的混合组 lead 常量/组值：旧 `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US` 与 `mixed_anchor_lead_ms`(默认 5s、前端可逐组覆盖)已移除（DB 列保留但不再读写）；自然换歌由 P2 接续锚点接上一曲时间线尾 |
| 无桥 + 预填充开 | `min(sendAhead, ANCHOR_SAFE_LEAD_US)` = 800ms | `streamEngine.ts::pushLoop` | 起播延迟与缓冲深度解耦 |
| 其余 / seek 重锚 | `reseedLead ?? aheadUs` | `streamEngine.ts::pushLoop` | 保时间轴单调 |

可 grep 的日志锚点(`streamEngine.ts::pushLoop`):
`sendspin timeline anchored: base=<µs> lead=<µs>us (sendAhead=<µs>us) frameMs=… frameSamples=…`,
seek 后为 `sendspin timeline RE-anchored after seek: pos=<ms>ms base=…`。

## 10.4 桥投递窗口与水位（`sendspin/server.ts`）

> **[2026-11-30 现状]** 本节的「窗口投递 / bulk 回填 / 每桥水位」是 **2026-11-25 之前的 legacy 路径**，代码已整体移除：
> `bridgePushTick()` 现在只做曲末/断粮补静音与 `bridgeBroadcastTick()` —— 每设备独立游标 `bcCursor` 扫共享内容环，
> 投递上沿由 `bridgeBroadcastTick` 内的 `BRIDGE_FEED_CAP_US` + `ahead` 决定，tick 仍是 `BRIDGE_PUSH_TICK_MS=250ms`；
> `deliverBridgeWindow` / `bridgeBulkPending` 已不存在。下表保留为历史口径；现网排查以 `bridge-cursor-jump` /
> `bridge-cursor-skip` 与 per-device `bcCursor` 为准。

| 概念 | 代码 | 规则 |
|---|---|---|
| 窗口下沿 | `bridgePushTick`(:842) + `BRIDGE_PUSH_FLOOR_US = 2_500 * 1000`(`constants.ts:100`) | `ts' < now + 2.5s` 的帧**丢弃并推水位**(桥来不及排程) |
| 窗口上沿 | `BRIDGE_PUSH_HORIZON_US = 4_000_000`(`constants.ts:86`) | `ts' > now + 4.0s` **顺延**到下一 tick,不投不推 |
| 投递换算 | `deliverBridgeWindow`(:868) | `pushAudio(e.data, e.tsUs − commonSendAheadUs())` —— 桥的对齐器是 `send_ahead=0` 语义,换算后「桥可听时刻 = 设备出声时刻」 |
| 补投周期 | `BRIDGE_PUSH_TICK_MS = 250`(:828) | 1.5s 宽窗口,每 250ms 投一次,字节平滑 |
| 水位 | `bridgeWatermarks`(:720) | 每桥一份「已投到哪个 ts」;`0n` = 本代次尚未投递 |
| 回填 | `backfillBridge`(:784) | 播中新桥加入:只投窗口内的**当前代次**帧,总量封顶 `BRIDGE_BACKFILL_MAX_US = 6s`(`constants.ts:98`) |
| 代次戳 | `bridgeContentEpoch`(:724) + `notifyBridgeGeneration`(:742) | 换代即 `epoch++` + 清水位 + 停旧代次帧;`ep` 缺失 = 不可信 = 不投 |

**排障口径**:投不出音频先看三件事 —— ①`ep` 是否等于当前 `bridgeContentEpoch`;②水位是否
已经被推过(`ts < lo` 的帧会被水位吃掉,永不补投);③`commonSendAheadUs()` 是否被桥污染
(守卫 ⑦ 组⑧ 钉死「体内不得出现 bridge/lead」)。

> **[2026-11-24 增补]** 本节 `BRIDGE_PUSH_HORIZON_US` 是**桥侧投递窗口**上沿(决定「投哪一段」);
> 父侧 `bridgeServoTick` 还有一层**投递视界** `BRIDGE_FEED_CAP_US`（2026-11-24 当时 5s + `ahead`；2026-11-25 广播投递终版改用
> `bridgeBroadcastTick` 内常量，见本节顶部现状）。两层别混。8s 视界的历史争论详见文末增补 §A-5;
> 窗口下沿 `lo` 不可放宽,见 §A-9 铁律 2。

**窗口迁移(2026-11-02,全局,无按设备分支)**:`1.5s/2.5s ⇒ 2.5s/4.0s`(宽度保持 1.5s)。
老 LinkPlay(HiVi H5MKII)实测有效设备缓冲只剩 ~200ms,原窗口下桥侧可听余量不足 ⇒ 每秒欠一块。
同批强耦合落点:`BRIDGE_END_DRAIN_MARGIN_MS 1_500 ⇒ 2_500`、桥组锚点 lead 取
`max(ahead, floor + tick) = 2.75s`、自然接续锚点 `contigUs` 按下沿 + 一补投周期抬升。
240 实测(23:31–00:19,跨多首):音频 125.3pps、单流 `maxGap` ≤ 41ms、`>100ms` 空洞 0、
三桥 `deltaUs` +2.06/+4.46s 稳定、单首 `latePackets` 87~206(旧版 34857)。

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


**内容前沿判据(front-rebase,2026-11-02)**:stats tick 里 `deltaUs < 1.4s` ⇒ 调
`player.requestPacingRebase(1.6s − deltaUs)`(单次 ≤4s,只动 `sendAt`,RTP 映射不动)。
门控 = `frontier` 本 tick 仍在推进 且 `!closed && !streamAborted && player.isStreaming`
—— 排空/停流期 `deltaUs` 深度为负属「内容轴走完」,不得重锚(实测旧代次排空期曾空转 37 次 ×4s)。
另有节拍判据:滞后 >150ms 且持续 1s ⇒ 同样向前重锚(`raop.ts`)。

## 10.5 桥侧出声：锚点一次性算死

```
bridgeSession.ts:496  maybeBeginStream()
  :498  if (this.aligner !== null) return;      // ← 已经立过锚就不再算
  :500  latencyFrames = max(1, player.negotiatedLatencyFrames)   // RECORD 协商值,不得归零
  :501  plan = planBridgeAnchor({ firstFrameTsUs, latencyFrames, rate, resampled, nowUs, anchorShiftUs })
  :514  this.aligner = new BridgeTimelineAligner(plan.anchorUs, rate)
  :515  this.streamAborted = false
  :518  player.streamBridge(pullChunk, session, plan.anchors, …)
```

`planBridgeAnchor`(`bridgeSession.ts:198`)的完整公式:

```
A  = firstFrameTsUs + anchorShiftUs                     // 标定位移只在这里生效
可达 ⇔ A − L − SAFETY ≥ now                            // L = latencyFrames / rate,SAFETY = 50ms
不可达 ⇒ A = max(now + warmLead(2.5s), A),reAnchored = true   // 更早内容由对齐器 drop 出清
四个锚点 = computeBridgeAnchors({A, L, rate, chunkLen:352, compensateGroupDelay: resampled})
commandedLeadUs = A − now
```

**关键结论(直接影响标定工作流)**:`aligner` 一旦建立,`maybeBeginStream` 直接 return ⇒
**`anchorShiftUs` / `latencyFrames` 在会话存活期间不可能改变**。改标定值必须让桥会话重立锚:

| 触发方式 | 代码 | 代价 |
|---|---|---|
| 组播中 PUT `/v1/groups/:id/delays`(airplayMs 变化且桥在跑) | `routes/api/groups.ts:141-145` → `rebuildBridgeRoutes(id)`(`group/protocolPlayer.ts:99`) | 该组 AirPlay 成员约 1~2s 静音,Sendspin 不受影响 |
| 桥收到 `BOUNDARY{track}` | `bridgeSession.ts:422` → `aligner = null`(:430-433) | 下一次 `maybeBeginStream` 用**当时的** `opts.anchorShiftUs` 重算;但 `opts` 由 `bridgePrepare` 一次下发,会话内不会自刷新 |
| 桥代次 `rehost`(泵重连) | `bridgeMember.ts::onConnected`(:193-217) | 新 generation + 重锚 |

## 10.6 stats 判据（`[airplay-bridge] {ev:"tick"}`，每设备 2s 一行）

代码:`bridgeSession.ts::emitStatsTick`(:622),日志 :640-661。**字段全表**(实测 v4.6.77):

| 字段 | 含义 | 判据 |
|---|---|---|
| `dev` / `gen` / `state` | 设备 / 代次 / 状态(`listening\|connected\|live\|paused`) | `state=live` 才在推流 |
| `clock` | 恒 `"local-rtp-ntp"` | 出现别的值 = 时钟域已被改坏(守卫 ⑦ 组①) |
| `queueMs` / `maxQueueMs` | 出缓冲积压(ms) | 稳态 1~5ms;>25ms 说明泵一侧供料不匀;接近 1000ms 说明整秒积压 |
| `late` | `player.bridgeLateCount`(lead 不足的包数) | 恒 0 才是健康;增长 = 锚点过紧/设备 L 偏小 |
| `realigned` | 对齐动作累计次数 | 稳态不涨(无动作的恒定漂移已降 `debug`,见 `realignedLogLevel`) |
| `driftUs` | 当前对齐残差(µs) | \|drift\| ≤ 1ms;持续 ±几十 ms = 内容与锚点错位 |
| `deltaUs` / `deltaP95Us` / `samples` | 已写入 RAOP 的内容前沿相对 A′ 的超前量(≈ L + 队列 + 在途) | **A/V 同步的权威判据**:两台成员同一时刻的 `deltaUs` 应几乎相同;恒偏 X 就是锚点错 X(与 drift 可区分) |
| `anchorUs` / `leadUs` | 落定锚点 / `commandedLeadUs` | 切歌那次应 ≈ `base + lead`;`leadUs` 稳定 = 未自锚 |

> ⚠️ 旧文档/口头常见的 `w=` / `m=` / `contentClock` 三个名字 **旧称，代码中不存在**
> (全仓 `grep contentClock` 无命中;`stats` 事件名亦为 `ev:"tick"`)。请以本表字段为准。

**「两台成员逐拍相同才算齐」的操作口径**:同一组、同一首歌,分别 grep 两台设备的
`{ev:"tick"}` 行,按时间抖动 ±100ms 内配对比较 `deltaUs` 与 `queueMs`:差值 < 5ms 视为齐;
`deltaUs` 相差一个常量 = 其中一台的锚点/标定不同(纯桥组见 §11)。

## 10.7 五个必踩的坑（已固化在守卫里）

1. **环里的 `tsUs` 不许加任何偏移** —— 加了会把桥投递窗口/水位/late-join 一起带偏(§11.4)。
2. **不许用共享游标给成员打戳** —— 见 §10.2 末尾的 b93efc1 事故。
3. **不许让 `latencyFrames` 归零** —— 它是设备保持深度 + SYNC 广告值(守卫 ⑦ 组②)。
4. **不许在换算里引入墙钟** —— `Date.now()` 出现在 `hostClock`/`clock.ts`/`bridgeMath.ts`/`raop.ntpNow` 即红。
5. **不许把桥集合并进 `members` 或 `commonSendAheadUs`** —— 前者破坏成员语义,后者让全组 +3.7s(MAJ-01)。

# 第十一部分：群组 A/V 延迟补偿（R31，v4.6.77 引入；v4.8.0 起按成员）

> **问题**:同一台机器两种身份(AirPlay 桥 / Sendspin)出声时刻差一个常量。
> 桥的可听时刻 = `startNtp + L_true`,而 `startNtp = A − L_assumed`(我们用 RECORD 回包的
> `Audio-Latency`,缺省 1s)。HiVi(00226CFFA0C0,MUZO 固件)**根本不回 `Audio-Latency`**
> ⇒ `L_true` 协议上不可知 ⇒ 桥整体早/晚 `(L_true − L_assumed)`。Sendspin 侧是按帧头
> `ts − send_ahead` 出声的确定性实现 ⇒ 只能靠**人工标定**把这个常量补掉。
> R31 把这条能力做成**按成员、独立可调**(v4.8.0 起存储为 `player_groups.member_delays_json`,
> 每个成员一格,不再按协议三格)。

## 11.1 语义与存储（**正数 = 该设备更晚出声**）

| 项 | 说明 |
|---|---|
| 存储 | `player_groups.member_delays_json`(text, default "{}"):命名空间成员 id → ms 的 JSON map |
| 键 | `airplay:<deviceId>`(桥投递窗口/时戳位移) / `sendspin:<clientId>`(帧级下发戳偏移) |
| 范围 | ±30000ms / 步进 10ms / 越界钳到边界 / 缺省 0(新组与旧三格**均归零**,v4.8.0 旧列删除不迁移) |
| 读写 | `services/group/delayCalib.ts`(178 行):`getMemberDelays` / `getMemberDelayMs` / `setMemberDelay` / `getTrackLeadMs` / `clampGroupDelayMs` |

范围、解析、缓存语义、DB 迁移、接口与前端入口,**唯一出处是
[group-权威方案文档.md](./group-权威方案文档.md) §6**(坐标:`delayCalib.ts:23-26`、`:51-55`、`:77-100`、`:113+`;
`db/schema.ts` 的 `memberDelaysJson`;`routes/api/groups.ts:113-188`)。本文件只保留
**AirPlay 侧链路**与**铁律** —— 这两处是「改完必须重建/自愈桥」的成因,属 airplay 侧独有。

> ⚠️ 口径**以常量为准**:`GROUP_DELAY_MIN/MAX_MS = ±30000`(`delayCalib.ts:23-24`)。
> 历史「±2000」是过期口径。v4.8.0 前的「三格(airplay/airplay2/sendspin_delay_ms)」与
> 「AP1 内置 300ms 播种」均已删除,不要在任何新代码/文档里引用。

## 11.2 AirPlay 成员侧链路（投递窗口/时戳位移 + 重建/自愈）

```
member_delays_json["airplay:<deviceId>"]
  └─ bridgeAnchorShiftUsOf(groupName, deviceId)          // delayCalib.ts，动态读缓存
       └─ SendspinGroup.bridgeAnchorShiftUs(deviceId)     // server.ts:947-949
            ├─ 补投窗口: lo/hi = now + FLOOR/HORIZON + ahead − shift   // server.ts:818-820 / 885-887
            └─ 投递时戳: 与窗口同一取值, ts' 同加 shift                 // server.ts:908

routes/api/groups.ts:129  PUT /v1/groups/:id/delays  {memberId, ms}
  └─ members.includes(memberId) 校验(越组写入 400 memberNotInGroup)
  └─ setMemberDelay(id, memberId, ms)                    // 内存先更新,再落库
  └─ 仅 memberId 以 airplay: 开头且 after !== before:
       ├─ isBridgeRouteActive(id) → rebuildBridgeRoutes(id)  // 重建该组桥(该组 AirPlay ~1-2s 静音)
       └─ 桥在播但路由登记缺失 → bridgeJoinMember 逐成员兜底自愈(2026-10-27,幂等)
```

**为什么 AirPlay 侧要重建/自愈**:补偿随**桥会话建立**锚定(`maybeBeginStream` 幂等闸门,
`bridgeSession.ts:498`),已建会话不会中途重算;投递窗口/时戳虽是动态读,其位移的完整可听
效果要等下一次会话建立才兑现。Sendspin 成员无此问题(帧级)。

> **铁律(G13-b,别改回去)**:桥内锚点 `anchorShiftUs` **恒 0**。v4.6.77 曾把补偿接在
> `planBridgeAnchor.anchorShiftUs`,真机实锤「锚点也平移 = 双加,对齐器把多出的那份判
> 内容超前整段裁掉」——切歌吞 2 秒、净补偿归零。v4.7.x 起补偿唯一落点 = 投递窗口/时戳位移。

## 11.3 Sendspin 成员侧链路（帧级实时）

- 链路:`sendspinDelayUsOfClient(groupName, clientId)`(delayCalib.ts,动态读)→ `server.ts:1428 sendspinDelayUsOf(clientId)` → 逐拍下发 `:1522 c.sendAudio(ts + …, data)`;迟到回填逐客户端各自偏移(`:1658`)。
- 实时性:PUT 写缓存 ⇒ 下一次 `pushFrame`(约 0.5~1s,取决于设备 `send_ahead`)即按新值打戳,无会话重建。
- **late-join 回填必须同偏移(逐客户端)**:回填不同步会让新成员「一进场就错位、后进门」。
- 完整链路图与环语义见 [group-权威方案文档.md](./group-权威方案文档.md) §6.4。

## 11.4 铁律（导致「AirPlay 被一起带偏」的那条）

> **偏移只作用于「成员下发戳」与「桥内容落点」;`recentByGroup` 里的 `tsUs` 一律不动。**

`ring` 的 `tsUs` 是桥投递窗口(`sendspin/server.ts:842-894`)、水位(`:720`)、late-join 回填
(`:1569-1610`)、对齐器的唯一时间基准。若把 `dspDelayUs` 提前加到 `ts` 上,
`seedLateJoin` 会把延迟算两遍(成员下发 +1 次、回填 +1 次),且桥投递窗口整体平移
⇒ 表现为「调 Sendspin 延迟,AirPlay 反而更糟」。代码里 `ring.push` 明确用裸 `ts`(:1480),
`sendAudio` 才带偏移(:1479),注释也写在同一处。

## 11.5 验收判据（不依赖人耳）

| 步骤 | 期望 |
|---|---|
| ① 未标定(成员值全 0)的同组播放 | 两台设备的 `{ev:"tick"}` 行 `deltaUs` 相差一个**恒定**量(即 `L_true − L_assumed`),`driftUs` 均 ≤ 1ms |
| ② PUT `{memberId:"airplay:<dev>", ms:+X}` 且桥在跑 | 响应 `rebuilt ≥ 1`;日志 `[group][bridge] … bridge-sync` 重新出现;桥侧先 `sessions: stop` 再 `prepare`(同 token)或走 join 自愈 |
| ③ PUT 后重放同一首歌 | 两台 `deltaUs` 差值缩小 \|X\|;调到 0 附近即对齐 |
| ④ 只改 `sendspin:` 成员 | 不重建桥(`rebuilt = 0`),下一批 `pushFrame` 生效;`frame` 戳与 ring `tsUs` 的差 = 新偏移 |
| ⑤ 纯 AirPlay 组 / 纯 Sendspin 组 / 同协议两台 | 各自单独调,互不影响(按成员一格) |
| ⑥ 重启后端 | GET 回读值不变(落库);GET 的 `memberDelays` map 带全部当前值 |

## 11.6 守卫与用例

| 项 | 内容 |
|---|---|
| 单测 | `tests/group/delayCalib.test.ts`(成员级钳制 / 落库回读 / 单成员写 / 单位换算 / 非法 JSON 兜底)、`tests/routes/apiGroupDelays.test.ts`(默认 0 / 越组 400 / 越界钳制 / 单成员更新 / `trackLeadMs` 隐藏口 / 组不存在 404) |
| 静态守卫 | `check-group-invariants.mjs` G7(`tsUs` 不进 ring)/ G10 / G11 / **G13(按成员,含 G13-b 锚点恒 0)**;`check-airplay-bridge.mjs` 组⑧:`commonSendAheadUs` 体内不得出现 bridge/lead |
| 回归风险 | ①`ring.tsUs` 被加偏移;②重建范围写成「全部组」而非 `onlyGroupId`;③只改 Sendspin 成员时也重建桥(白掉 1~2s 静音);④取值口串格(airplay 成员读成 sendspin 格);⑤`parseUserGroupId` 放宽到裸 clientId(设备组会被套上组的偏移) |


# 附录 A：日志锚点速查

| 场景 | 关键字 | 关键字段/判据 |
|---|---|---|
| 起播分段 | `AirPlay 起播分段耗时` | — |
| 握手各步 | `RTSP ANNOUNCE` / `RTSP SETUP` / `RTSP RECORD` | 后接 `<status> <ms>`;`(握手总耗时 <ms>)` |
| RECORD 协商 L | `audio latency: <n> frames -> sync latency <m> frames (<ms>ms)` | **不出现这行 = 设备没回 Audio-Latency**(HiVi/MUZO 现场即如此 ⇒ 必须靠 R31 标定) |
| 互斥 | `双协议互斥` / `互斥:开始` | — |
| 设备闸 | `[AirPlay][gate] <id> 排队 <ms>ms 后开始` | 排队 >1s = 有并发 cast/seek 撞闸 |
| 超时 | `RTSP <method> timeout` / `cast 挂死` | 后者说明硬顶到了,会话已被回收 |
| 音量 | `SET_PARAMETER volume=` / `volume <n> forwarded to DLNA device <id>` | 后者是 LinkPlay 真正生效的那条 |
| 桥初始音量 | `push initial volume: <-x>dB (vol=<n>%) device=<id>` | 每次桥会话建立一行;**复用会话后不再出现属正常** |
| 会话结束 | `sessionEnded` / `IDLE pos=` | `current:false` 的 IDLE 被抑制(不打印) |
| 桥代次 | `[airplay-bridge] {"ev":"gen",…,"reason":"track\|seek\|stop\|rehost"}` | 换代必伴随 `ev:"stale"`(若确有旧帧) |
| 桥锚点 | `[airplay-bridge] {"ev":"anchor",…}` | 看 `scheduledAnchorUs` / `commandedLeadUs` / `latencyFrames` / `reAnchored` |
| 锚点不可达 | `anchor unreachable: … → re-anchor <µs>(丢弃更早内容)` | 桥自己等太久才立锚(首帧过旧) |
| 桥稳态 | `[airplay-bridge] {"ev":"tick",…}` | 判据见 §10.6;A/V 权威字段 `deltaUs` |
| **桥投递断粮** | `bridge-window-dead dev=… reason=content-beyond-horizon\|no-frame-in-window …` | 环里有本代内容、这一拍**零帧**投出 = 桥断粮在父侧的唯一直接证据(增补 §A-7,`sendspin/server.ts:1620-1626`) |
| 桥投递伺服 | `bridge-servo dev=… cursorVsNow=… horizonMs=… firstCandVsNow=… cand=… deliveredMs=… oldEp=…` | `cand=0` + `deliveredMs=0` 是断粮指纹;`horizonMs` = 当前投递视界(5s + ahead) |
| 桥锚点取值 | `[anchor-content] dev=cold\|warm contentVsNowMs=… minSafeMs=… finalLeadMs=… picked=…` | 起播锚点实际值;`dev=warm` 走 warm 保底 2.5s 路径(增补 §A-4) |
| 桥环下泄 | `[ring-diag] dev=… pull#N n=… buffered=…（帧） bufferedMs=… inQMs=… budgetMs=… pushed=… dropOld=…` | 子进程水位伺服;`bufferedMs=0` 而 `budgetMs≈1950` = 供需 1.0x、无货可追(`bridgeSession.ts:1564`) |
| 接续承诺 | `sendspin 曲末排空跳过:接续下一首 continuity=1 …` / `sendspin 接续承诺被时间窗否决: …` / `sendspin 接续承诺撤回(ring 将被清空,放弃 contig 锚点) …` | 曲末接续 granted / denied / 撤回三态(增补 §A-7) |
| 桥背压/硬上限 | `bridge backpressure <ms>ms > 2000ms` / `bridge hardCap <ms>ms > 16000ms,断连重连` | 后者 = 对端 16s 没读,必然重连 |
| 桥投递 | `bridge-backfill group=… frames=… durUs=…` / `bridge-sync group=… before=… after=…` | 播中加入 / 路由变化 |
| 桥对齐降噪 | `[airplay-bridge] realigned …` | 无动作恒漂移已降 `debug`(WARN 只剩真动作) |
| 组延迟补偿 | `[bridge] A/V 标定位移已更新 ms=<n>`(全局)/ PUT 响应 `rebuilt` | 按组改走 `/groups/:id/delays` |
| 桥子进程重启 | `bridge reconnected, new generation=<n>` / `onBridgeChildRestarted` 触发重建 | 重建日志:`子进程重启重建: x/y 座桥已重锚定` |

# 附录 B：环境变量与端点

| 项 | 值 |
|---|---|
| `MF_CAST_TIMEOUT_MS` | cast 硬顶(默认 30000) |
| `AIRPLAY_CONNECT_BUDGET_MS` | connect 总预算(默认 12000) |
| `MUSICFLOW_AIRPLAY_FORK` | `1` 显式启用子进程模式(**默认已启用**) |
| `MUSICFLOW_AIRPLAY_INPROC` | `1` 强制主进程内装配(排障回落;VITEST 恒 in-proc) |
| `MUSICFLOW_AIRPLAY_BRIDGE` | `0` 关闭整条桥接路径(路由不 prepare、组不挂桥) |
| `AIRPLAY_SEEK_INPLACE` | `1` 才走「原地 FLUSH 换解码器」实验路径(默认 = 完整重建会话) |
| `AIRPLAY_STOP_DEADLINE_MS` | 子进程单会话收尾硬上限(默认 4000) |
| 取流 | `/rest/airplay/stream/:token` |
| 设备表 | `airplay_devices`(DB) |
| 会话凭证 | `airplay_stream_tokens`(DB,TTL 30min,同 song+device 复用) |
| 设备音量态 | `airplay_device_state`(DB,`volume` / `muted`) |
| 组延迟补偿(按成员,v4.8.0) | `player_groups.member_delays_json`(DB,成员 id → ms,±30000ms) |
| 全局标定位移 | `settings['bridge.avShiftMs']`(±2000ms,仅无组上下文兜底) |
| 组延迟接口 | `GET/PUT /rest/api/v1/groups/:id/delays` |
| 全局标定接口 | `GET/PUT /rest/api/v1/bridge/av-shift` |

# 附录 C：本文覆盖的版本变更

| 版本 | 变更 |
|---|---|
| 4.6.52 | 流转接续三层根因修复:起播即落位 / cast 超时不杀进程 / 全链路硬预算 |
| 4.6.53 | 互斥硬上限移入助手内部(修复 R2 守卫计数) |
| 4.6.66 | 流转/seek 落位改走服务端 `?timeOffset=N`(解码器不再对 live FLAC 做 `-ss`,守卫 R28) |
| 4.6.67 | DLNA 停稳窗 + `stopDevice` 反向守卫(流转后 reset 源端不再误杀 AirPlay 输出,守卫 R29;§2.11) |
| 4.6.70 | AirPlay 默认独立子进程(与 sendspin 对齐):RTSP close reject / 收尾 4s 硬顶 / 追赶让出事件循环 / fork 偏移对齐,守卫 R30(§1.2、§2.12) |
| 4.6.7x | 桥接环落地:MFAB 通道 / 可听域窗口化投递 / 组内按组打戳(b93efc1)/ 深锚仅纯桥组 / aligner drop 钳制 / `realigned` 降噪;详见 §9~§10 |
| **4.6.77** | **群组 A/V 延迟补偿(R31)**:`player_groups.airplay_delay_ms` / `sendspin_delay_ms`(±30s,步进 10ms,正=更晚);AirPlay 侧接 `bridgePrepareDevice.anchorShiftUs`(取代全局 `bridge.avShiftMs`,迁移一次性继承),改完只重建**该组**桥;Sendspin 侧帧级实时(`pushFrame` 戳偏移 + `seedLateJoin` 同偏移);接口 `GET/PUT /v1/groups/:id/delays`(响应带 `rebuilt`);**铁律:环里 `tsUs` 一律不动**(§11) |
| 4.6.77 同时 | 混合组锚点 lead 由 `min(sendAhead,800ms)=500ms` 抬到 `BRIDGE_PUSH_FLOOR_US + BRIDGE_PUSH_TICK_MS*1000`(修「每首歌开头丢 1s」;2026-11-02 floor 1.5s→2.5s 后该值由 1.75s 抬到 **2.75s**,`sendspin/constants.ts:100` + `streamEngine.ts`);桥投递恢复 `ts' = ts − sendAhead` 并把窗口边界整体 +sendAhead 搬回原 ts 域(修桥恒晚 500ms + 首帧自锚 2.5s) |
| 4.7.x | 延迟三格化(AP1/AP2/Sendspin 独立格)+ 补偿落点改**投递时戳位移**(桥内锚点恒 0,G13-b,修「锚点双加被对齐器裁掉」)+ join 兜底自愈 + 混合组锚点 lead 抬到 5s(`BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US`,修切歌吞新歌开头) |
| **4.8.0** | **延迟补偿改按成员**:`member_delays_json`(成员 id → ms)取代三格列(旧列 DROP,值不迁移);取消 300ms 播种;取值口 `bridgeAnchorShiftUsOf(groupName, deviceId)` / `sendspinDelayUsOfClient`;PUT 改 `{memberId, ms}`(越组 400);前端改成员弹窗(§11 全节重写) |
| **4.9.0** | **混合组切歌等待按组可配**:`player_groups.mixed_anchor_lead_ms`(可空;NULL/0 = 自动 5000ms,>0 = 用户值,0~30000 步进 100)取代混合组锚点 lead 的全局常量;消费点 `streamEngine` 混合组分支组值优先回退 `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US`,读值**绕 delayCalib cache 直查 db**(cache 懒加载+写时更新、无失效广播 ⇒ 子进程结构性陈旧);`GET/PUT /v1/groups/:id/delays` 收发 `mixedAnchorLeadMs`,前端群组卡片「切歌等待」弹窗;PUT 后下一首切歌生效、无需重建;纯桥组深锚与非桥分支不变;守卫 G19(+7 条,76→83) |
| **4.9.1** | **删除切歌垫片组值手动口**:`player_groups.track_switch_lead_ms`(幂等 DROP 迁移)+ `getTrackLeadMs`/`setTrackLeadMs`/`trackSwitchLeadUsOf` + API 收发 `trackLeadMs` 全部移除;垫片机制本身(pendingTrackLeadUs 冷/暖动态 + 逐帧消耗)一行不动,动态自动挡不变(默认 0=自动从未生效,前端零引用);守卫相关断言反转为不存在性防复活;与混合组锚点 lead(4.9.0)是两道独立防线,分工注释已补 |
| 已发布（v4.7.x 起；当前 4.14.33 在册） | 桥会话音量回落修复(缺陷 **D-1**):`BridgeSession.setVolumeDb` + `BridgeSessionManager.setVolumeDb` + `childMain.ts` 的「native 未命中回落桥」——桥占用设备的 volume RPC 不再恒落空;回归用例 `tests/airplay/bridgeVolumeRouting.test.ts`(7 个 `it`)。缺陷 **D-2**(每首歌无条件 teardown+prepare 桥路由)已由 v4.7.x「桥路由暖复用」修复，见附录 D |
| 未发布(`caed89ad` + `228603b2`,2026-11-24) | **曲末接续「一次定死 + 双侧只读」**:`continuityCommitted/Denied`(曲末一拍用 `cursorUs` 定死)+ `continuityNext/NextDenied`(`play()` 快照,消费即清);`continuityAgeOk()` 二次复核只判「太旧」不判「太远」;`interrupted = pump.active && !pump.naturalEnded`(修 pushLoop 收尾~auto-advance 的 ~350ms 误判);新增 `dropContinuityHandover()`(非接续分支清 ring 时同步撤回 contig 锚点);接续上限 35s→45s(与泵背压 30s + 投递视界 ≈5.5s 同源);warm 锚点 lead 保底 2.5s(已实证:240 18:51 后 `dev=warm finalLeadMs=2500` ×2;**改三重门**见 `228603b2`,仅显式 warm 且 env 未上调时生效);新增 `bridge-window-dead` / `接续承诺撤回/否决` 诊断日志。**桥侧协议与窗口不变**,口径见文末「未发布增补」§A-1~A-10 |

# 附录 D：已知缺陷 / 待排期（2026-10-26 盘点）

> 只写**代码此刻的真实行为**与影响，不写「本应如何」。修完请回来把该行状态改成「已修（版本/commit）」。
> 判断依据一律是代码坐标，不引用聊天记录。

| # | 现状（代码事实） | 线上影响 | 状态 | 代码坐标 |
|---|---|---|---|---|
| D-1 | 桥占用设备的音量 RPC 曾经只查 native 会话表（`sessionRuntime.ts` 的 `this.sessions`），而桥会话在**另一个**表（`childMain.ts` 的 `bridgeSessions`），且该表没有按 deviceId 下发的入口 ⇒ `setVolumeDb` RPC 对桥占用设备**恒落空** | 桥设备（现场 HiVi）切歌 / 拖音量条 / 进出静音后，音量**冻结在起播值**；`push initial volume` 只在建会话（`bridgeSession.ts:374`）与 RAOP 重连（`:586`）各推一次 | **已修（2026-10-26）**：`BridgeSession.setVolumeDb`（:773）+ `BridgeSessionManager.setVolumeDb`（:833）+ `childMain.ts:119` 的「native 未命中回落桥」；回归用例 `backend/tests/airplay/bridgeVolumeRouting.test.ts`（7 个 `it`） | `bridgeSession.ts:773` / `:818` / `:833`、`childMain.ts:119-129` |
| D-2 | `group/protocolPlayer.ts::playMedia` 每次起播**无条件**先 `teardownBridgeRoute()` 再 `prepareBridgeRoute()`（`:320-324`），即使路由存在、deviceId 集合与 `apOnline` 完全一致、每个设备都 `isBridgeOwned` | 每首歌拆一次桥：① 设备侧 TEARDOWN/SETUP/RECORD 重握手（现场约 1~2s 静音）② 新 token ⇒ 新桥会话 ⇒ 音量走 `pushInitialVolume` 而非「保持当前值」（D-1 修好后不再表现为**音量丢失**，只剩**重建开销**）③ `maybeBeginStream` 的锚点一次性算死（`:498` `if (this.aligner !== null) return`），重建必然重锚 | **已修（v4.7.x 暖复用）**：复用条件 = 路由存在 + deviceId 集合与 `apOnline` 完全一致 + 每个 device `isBridgeOwned`；命中则跳过 teardown/prepare，并打 debug `[group][bridge] <gid>: 复用既有桥路由(切歌不重建)` | `group/protocolPlayer.ts:313`（`playMedia`）、`:320-324`（无条件拆/建：`:321` teardown、`:324` prepare）、`teardownBridgeRoute`(:278)、`prepareBridgeRoute`(:289)、`bridgeSession.ts:498` |

**D-2 与 D-1 的关系（别混）**：D-2 是**性能/重锚**问题，D-1 是**功能**问题（音量落不到设备）。两者均已修复：D-1 见上；D-2 由 v4.7.x「桥路由暖复用」修复（`routeReusable` 判据，`group/protocolPlayer.ts:437-443`，守卫 G13 钉死）——成员集合与桥参数未变时切歌复用既有路由与 token，不再无条件拆建桥。


---

## v4.9.3 增补(方向 A,2026-10-28)

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| A-1 | 桥 owner 带组归属 | bridgeOwners 由 deviceId→token 升级为 deviceId→{token,groupId};registerBridgeOwner 增第三参(groupId 缺省 null);新增 bridgeOwnerGroupOf 读取 | airplay/control.ts |
| A-2 | 同 host DLNA 互斥豁免细化(接管语义) | stopAirPlaySessionsForHost 对桥占用设备:归属组仍存在且设备仍是成员(含 bridgePrepare 进行中窗口)⇒ 豁免;组已解散/设备已移出 ⇒ 孤儿桥会话,走 bridgeStopDevice 回收并计入 stopped;无组上下文守旧豁免。MAJ-06 原语义(活跃组桥不杀)不变,孤儿不再永久挡同 host DLNA cast | airplay/control.ts stopAirPlaySessionsForHost;group/protocolPlayer.ts isGroupBridgeSessionAttached(动态 import,避免静态环) |
| A-3 | 桥会话初始音量 = player_groups 落库值 | bridgePrepare RPC 载荷新增 initialVolume(0-100,主进程 prepareBridgeRoute 从 GroupManager 取好下发,子进程不碰 DB);pushInitialVolume 优先用之(0→-144dB),无组上下文回落 airplay_device_state(旧行为);RAOP 重连路径同样带组值。用户裁定语义:流转/起播绝不采用成员设备自身音量 | control.ts bridgePrepareDevice;ipcProtocol.ts BridgePrepareArgs;childMain.ts prepareBridge;bridgeSession.ts(pushInitialVolume/BridgeSessionOpts/两处调用点) |
| A-4 | 纯 AP 组全量走桥后本模块的联动 | 纯 AirPlay 桥组(无 sendspin 成员)同享「活跃组桥会话」豁免 —— 组内对齐由组泵承担,DLNA cast 不再能杀掉组桥会话 | airplay/control.ts;sendspin/index.ts reclaimSendspinOrphans(有桥组不回收) |


---

## v4.9.4 增补(桥 prepare DLNA settle,2026-10-28)

> 已随 v4.15.3 发版(2026-11-25);曾仅热补丁(240)。互斥章节补充:**桥路径也走同一 settle 助手**。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| B-1 | 双协议互斥第三入口 | 互斥 settle 原有两个入口(startSession in-proc / castViaChild fork,直连 cast);v4.9.4 起桥 prepare 冷建为第三入口 —— `bridgePrepareDevice` 缺省对同 host DLNA peer 调用**同一个** `yieldSiblingDlnaForAirPlay`(无第二份实现;守卫 R2 的两处 `opts.deviceId` 计数不受影响,桥路径传参为 `deviceId`) | airplay/control.ts |
| B-2 | warm/cold 分流 | 编排侧 prepareBridgeRoute 以「token 是否沿用」为判据传 `settleDlna: !prevSpec`:冷建 settle(等设备切完输入),warm 复用跳过(快路径);流内加入/子进程重启重建走缺省 settle | group/protocolPlayer.ts;airplay/control.ts |
| B-3 | 同组 DLNA 成员豁免 | `dlna:<peer>` 是同一用户组成员(历史遗留组)时不 settle,防组内自杀;经动态 import group/index 判成员 | airplay/control.ts bridgePrepareDevice |
| B-4 | 实证根因 | 240 真机日志:`bridge stream done: 28093 chunks / 230.5s, loss=0` 全程送达但无声 —— 会话建立在 DLNA→AirPlay 输入切换完成之前;直连路径 2026-10-22 已修同款问题(yieldSiblingDlnaForAirPlay 注释段),本次补齐桥路径 | 本文件互斥章节 |

---

## v4.9.4-ex 增补(RAOP now 锚实验,2026-10-28)

> **实验性质**:env `MF_BRIDGE_RAOP_NOW_ANCHOR` 门控(缺省 ON,显式 0/false 关闭回旧路径);已随 v4.15.3 发版(2026-11-25),曾仅热补丁(240)。根因定性(240 实证 + 代码考古):MUZO/Linkplay 类固件只支持「到包即播/now 锚」语义,对「SYNC 未来锚 2.3s + 首包延迟 1.25s」的桥会话永不开始渲染;v4.7 时代出声的桥路径即 Phase 3 旧墙钟 stream()(now 锚),Phase 4 四锚点改造后无出声实证。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
> **exp2 追记(2026-10-28)**:真机实测 now 锚(偏移 0)下设备抖动缓冲≈0 → 「秒级循环卡顿」。forceNow 锚改为 (缺省 400ms=设备抖动缓冲;非法值回退;显式 0=回到到包即播;应 <L+SAFETY 1050ms 保首包立即发)。对齐器零点仍取首帧 tsUs;WARN 日志带偏移量。
| C-1 | planBridgeAnchor forceNow 分支 | `forceNow: true` ⇒ anchorUs = now(+anchorShiftUs),跳过可达性检查,首包 sendAt(0) = now−L−SAFETY ≤ now ⇒ 立即发;commandedLeadUs=0;锚点四字段照常产出(SYNC 把音频标到「现在」,设备到包即播) | bridgeSession.ts planBridgeAnchor |
| C-2 | 对齐器零点重锚(关键) | forceNow 时 BridgeTimelineAligner 零点取**首帧 tsUs**(内容序)而非 plan.anchorUs(=now):否则泵 lead 段 target−pos ≈ +2.3s > 2s 补静音上限 ⇒ skip 跳段把 startTs 前移,RTP 重新标回未来,now 锚失效(定向测试 bridgeSessionForceNow 钉住两侧行为) | bridgeSession.ts maybeBeginStream |
| C-3 | env 开关 | raopNowAnchorEnabled():未设置=ON,0/false=关闭;仅 RAOP 出口透传(`this.ap2Session === null && …`),AP2 出口路径零改动 | bridgeSession.ts |
| C-4 | 已知代价 | 组 lead 段(~2.3s)相对组时间线**提前播**(MUZO 不缓冲未来锚的必然结果);单成员组无感;混合组同步待实验定论后定最终形态(候选:首传延迟吸收 lead / 组级补偿) | 本节 |
| C-5 | E3 观测性修复 | ① tick JSON 补 silenceChunks/insertedFrames/droppedFrames/skippedFrames 四字段;② deltaUs 改用 plan 落定时刻 chunksOut 快照的**增量**(修 warm-reuse 会话跨 gen 累积的恒偏谬值,240 曾见 35.68s) | bridgeSession.ts emitStatsTick |

> 影响面排查:守卫 ⑮(锚点一次性/对齐器全仓唯一 ctor)⑬(scheduledAnchorUs 字段名)⑯(firstFrameTsUs+anchorShiftUs 落点)全部保持;raop.ts streamBridge 零改动(headTs 每包按 startTs+idx 重算,天然兼容锚点前移)。

---

## v4.9.4-f1 增补(mDNS staleness 与群组桥在线判定,2026-10-28)

> 背景(240 实证):MUZO/HiVi 类接收端**空闲期停止应答 mDNS**,90s staleness(`STALENESS_MS`,discovery 读时判定)会把刚离手几分钟的设备错标 offline → `getOnlineAirplayIds` 剔除 → `prepareBridgeRoute` 静默返回 null(群组 play 11ms 完成、零桥日志,用户视角 =「群组播放器坏了」)。API 视图与 playMedia 同源同规则,矛盾纯系采样时刻差。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| D-1 | F1 快速刷新 | playMedia 起播改走 `getOnlineAirplayIdsTolerant`:组含 airplay 成员但 strict 判定全部离线 ⇒ 先 `rescanAirPlayDevices(300)`(≤300ms 窗,给「空闲静默但仍在网」设备一次应答机会)再判 | group/protocolPlayer.ts |
| D-2 | F1 容错进桥 | 刷新后仍 stale 但 `lastSeen < AIRPLAY_STALE_TOLERANT_MS`(10min,常量唯一出处)⇒ 容错按在线进桥;桥 prepare 的握手预算兜底,失败按 MAJ-07 逐设备回落 solo。`lastSeen ≥ 10min`(真离线,如长期下线成员)照旧剔除,不拖慢起播 | group/protocolPlayer.ts |
| D-3 | F4 会话豁免 | 桥 owner(`isBridgeOwned`)或有活跃投屏会话(`hasActiveSession`,本次从 control.ts 导出)的设备豁免 staleness —— 会话在播 = 在线的事实 | group/protocolPlayer.ts;airplay/control.ts |
| D-4 | F2 路由决策日志 | playMedia 每次起播打一行 `[group][route] <gid> dlna=N spin=N ap=N apDetail=[{id,ageMs,online}…]`(守卫 check-group-invariants ㉓ 钉格式);临时诊断 [diag-v494ex] 已移除 | group/protocolPlayer.ts |

> 语义分工:sync 版 `getOnlineAirplayIds` 仅供 watchdog/leader 判定(零 IO,不拖慢周期路径);起播路径独占 async 容错版。测试:tests/group/airplayOnlineTolerant.test.ts(七用例:fresh 直返/刷新恢复/5min 容错/10min 剔除/双 F4 豁免/disabled 剔除)。

## v4.9.4-e3 增补(桥占用期抑制 DLNA 源端 reset,2026-10-28)

### 症状
主卧(HiVi H5MKII 的 DLNA 身份)流转到含同 host AirPlay 成员(HiVi AirPlay 身份)的群组后,
桥泵一切健康(125.3 包/秒、loss=0、可跑满 240s),**但该设备一点声音都没有**。
同一流转改成 solo 直投(主卧→HiVi 单设备)则正常出声 —— 差别只在「solo 会话」与「桥会话」。

### 根因(240 真机时序实证)
卡片流转链是 `transferFrom(to, from)` + 成功后 `resetPeer(from)`。`resetPeer(主卧)` 会向
**同一台物理设备**下发 SOAP `Stop`(先经 `reset` 路由的 `stopDevice`,再经 `queue.clear()`
内 `player.stop()`),而这两条 Stop 落在桥会话 `RECORD` 之后 0.1~0.2 秒:

```
22:18:22.64  prime silence 10 chunks -> 192.168.10.30:47435   (桥已建会话)
22:18:22.64  sessions: prepare token=a59d7e88... sessions=1
22:18:22.80  [DLNA][Stop] 主卧 发起 tid=4eaf1fe6               ← 卡片 reset 的设备命令
22:18:23.84  [DLNA][Stop] 成功;23.847 再次发起;23.907 成功
22:18:27.53  bridge first packet
```

设备固件的输入仲裁被这两条 Stop 顶回 DLNA:AirPlay 的 RTSP/TCP 仍活着、timing reply 照答、
RTP 全收(loss=0),但音频不渲染。所有出声实例(群组直接播放、源端是 AirPlay 的流转)在
`RECORD` 之后都**没有任何 DLNA 命令**,与该结论完全对应。

### 修法(常开)
`services/airplay/bridgeSettleMarks.ts` 记录「DLNA peer 刚被桥 cold-settle」标记
(TTL 20s、容量 64 LRU,写点在 `control.bridgePrepareDevice` 的同 host settle **成功之后**)。
`routes/api/peers.ts` 的 `/stop` 与 `/reset` 命中标记时:**只做服务端复位,不下发任何设备端
DLNA 命令** —— `stopDevice` 跳过、`queue.clear(peerId, { skipDeviceStop: true })` 跳过
`player.stop()`(否则 clear 内部那条 Stop 会漏出去,exp5b 实测过一轮)。

- 设备端并非完全不停:settle 阶段(桥接管前)已经 Stop 过一次,那次是必要的让位动作;
  被抑制的只是**桥已经接管之后**的重置副作用。
- 应急回滚:容器环境变量 `MF_BRIDGE_RAOP_SUPPRESS_DLNA_RESET_AFTER_BRIDGE=0`(缺省开启)。
- 守卫:`check-airplay-playback-chain.mjs` 的 reset-clear 断言允许带
  `{ skipDeviceStop: suppressDlnaDevice }` 一种带参形态(见 R15 段注释)。

### 排查提示
判断该设备的桥是否"假活":看 tick 是否 deltaUs 稳定、loss=0 但用户无声;再看日志里
`RECORD` 之后有没有 `[DLNA][Stop]`。有 → 命中本坑;没有 → 转去查固件自身状态机。

## v4.9.4-exp3 增补(流转双缺陷,2026-10-28)

### 1. 源端进度:早读从「同设备特例」放宽为「无条件」
`srcPosEarly` 原本只在 `sameDevice(from, to)` 为真时读。判据漏了一种情形:**目标是群组**,
而源端与群内某成员是同 host 双身份设备(主卧 DLNA ↔ HiVi AirPlay)。群组 `playFrom` 的桥
settle 会先把源端 DLNA 停掉 → 晚读恒 0 → 群组从 0 秒开播且不回 seek(用户看到「进度消失、
从头播放」)。

修法:`const srcPosEarly = askPosition ?? await readPeerPositionSeconds(fromPeerId)`
——**在任何 playFrom / detach / 借流之前**无条件定格。红线保持不变:跨设备 DLNA 目标仍是
「先起播再 seek」,`inCastPos` 收紧为 `sameDevice ? srcPosEarly : null`,早读值不得漏进
`startMs`;airplay 目标的 `inCastPos`(读当下值)也不动。

### 2. 成员回流:群组 → 设备 → 群组 往返不再丢成员
`detachFromActiveGroups` 的「显式操控自动摘组」是 cast-to-member 的设计行为,但它会**永久**
从 `memberIds` 删掉成员;此前反向流转(设备 → 该组)不会把它加回来,于是该设备在之后的每次
群组播放里都缺席(症状:群组里某台永远不出声)。

修法:`bridgeSettleMarks` 同款思路的模块内 Map `autoDetachedFromGroup`(bare id → {gid,
memberKey, at},容量 128 LRU)在 `detachFromActiveGroups` 成功摘组后写入;`transfer-from`
目标为 `group` 且源端是 dlna/airplay/sendspin 时,命中同 gid 就把 memberKey
`applyMemberDelta({add})` 加回(不调 `alignGroupMembers`,紧跟的 `playFrom` 会全量重算路由,
把新成员编进桥)。

边界:用户在群编辑里**手动**删的成员没有记录,不会被回流;已在组内则幂等跳过。

### 3. 与 E3 的关系(必须一起看)
流转成功后卡片会 `resetPeer(源端)`;若源端是 DLNA 且刚被桥 settle 过,那两条 SOAP Stop 会
打死刚接管的桥(见「v4.9.4-e3 增补」)。两者共同构成「主卧 → 全屋」的完整修复:
**进度(早读) + 成员(回流) + 出声(E3 抑制)**。

### 4. 验收序列(240 真机口径)
1. 群组→主卧:`POST /peers/dlna:主卧/queue/transfer-from {from:"group:<gid>"}` → 主卧出声;
2. 主卧→群组:`POST /peers/group:<gid>/queue/transfer-from {from:"dlna:主卧"}` → 群组进度接续、
   同 host 的 AirPlay 成员出声;
3. 模拟卡片收尾:`POST /peers/dlna:主卧/reset` → 日志只出现「源端 DLNA 重置跳过设备命令」,
   `RECORD` 之后**不得**再出现 `[DLNA][Stop]`;
4. 往返:群组→HiVi→群组,`GET /v1/groups` 成员表里 HiVi 仍在。


## v4.9.6 增补(垫片窗静音续流 + 消费停滞看门狗,2026-10-29)

**现场**:HiVi(MUZO/Linkplay)在组里播放 ~1 小时后接收端假死——服务端数据面全程健康
(缓冲 1.05s、首包偏差 5-10ms、maxGap≈1s 全被覆盖),但设备零 timing 回复、零重传请求、
`getPlayerStatus` 假播放(`uri=""`、curpos 空走)。只有完整重握手(TEARDOWN → 新
ANNOUNCE/SETUP/RECORD)能唤醒;服务端内部换泵(bridge-server 层重建)无效。

**根因(与 v4.9.5 的歌中饿死不同)**:每次换歌,`onBoundary(track)` 停掉旧 stream →
~2.5-3s 垫片窗(冷垫片 pendingTrackLeadUs 2500 + TTFB)内 **RTP 完全断流**(静音也不发,
实证:每 gen silenceChunks 只 +4~6 块,断流 3s 应 +375 块)→ 设备 1.05s 缓冲放完后真饿
~2s → MUZO 固件「欠载即假死、不自动重缓冲」,反复数次后接收端彻底放弃。

**A. 垫片窗静音续流(根治)**:`RaopPlayer.fillGapSilence({shouldStop,maxMs})` ——
`onBoundary(track/seek/rehost)` 后由会话层(`startGapFiller`)按 8ms 节拍继续发静音块:
seq 连续、时间戳续走旧时间线、**无 SYNC**;结束复位 `started` ⇒ 新流真·首包仍带 0xE0
marker,新流重锚语义**不变**(0xE0 + 新 startTs + 垫片窗照旧)。`maybeBeginStream` 起新流
前 `stopGapFiller()` 收尾(仅 filler 在跑时 await,保持无 filler 时的同步语义);maxMs 8s
封顶,下一首真不来就回到旧断流行为。可听间隙不变(仍是静音),变的只是 RTP 包不断。
仅 RAOP 出口;AP2 不启用。开关 `MF_BRIDGE_RAOP_GAP_FILL`(缺省 ON,0/false 关)。
守卫:测试桩/旧 player 无 `fillGapSilence` 方法时静默跳过。

**B. 消费停滞看门狗(兜底)**:设备**主动**信号(NTP timing 请求、重传请求,都是设备发起)
在推流中停摆超阈值 ⇒ 判接收端假死 ⇒ 自动 `reconnectRaop()`(完整新 RECORD,等待新代次
首帧重锚)。纯判据 `livenessWatchdogShouldFire`(暂停/AP2/未连接/重连中一律不触发),
挂在 stats tick(2s)上。开关 `MF_BRIDGE_RAOP_LIVENESS_WATCHDOG`(缺省 ON)、阈值
`MF_BRIDGE_RAOP_LIVENESS_MS`(缺省 120000,下限 30000)。

**为什么不取消垫片窗**:切歌垫片(冷 2500/暖 800)是 HiVi 0xE0 就绪窗口的实测定案,
与「FLUSH/排空/aligner 续走」三条被真机否决的捷径无关 —— 本增补不消除可听间隙、
不续走内容、不动 aligner,只在窗内让 RTP 不断流。

---

## v4.9.7 增补(看门狗缺省关闭 + 重连互斥门 + 结束原因,2026-10-29)

**现场(240 实测)**:一首 365.1s 的曲子 `bridge stream done: 45739 chunks / 365.1s`
**全程健康播完**,但紧接其后的 36 秒里设备完全无声,日志呈 6 轮循环:

```
05:33:00.204  liveness watchdog: 设备主动信号已停 ≥120s ⇒ 判假死,自动完整重握手
05:33:00.219  bridge stream done: 45739 chunks / 365.1s     ← 该曲健康播完
05:33:00.388  anchor gen=43000129                            ← 新流起在 oldPlayer 上
05:33:00.705  raop reconnected(新 RECORD)
05:33:00.708  bridge stream break: sendChunk false destroying=true
05:33:00.708  bridge stream done: 40 chunks / 0.3s           ← 刚起 0.3s 即被掐死
05:33:00.708  raop reconnect in 5491ms (attempt 1, stream ended)
... 重复 6 轮,共 ~36s,直到 onBoundary 换代把流起在正确实例上才恢复
```

**根因(三个缺陷叠加,v4.9.6 新引入其中两条)**:

1. **B 的判据对主力设备结构性失效**(v4.9.6 引入)。`lastDeviceSignalAt` 只认设备**主动**
   发起的两类包:ctrl 重传请求、NTP timing 请求。HiVi/MUZO(2017 固件)在**曲目后半段
   正常播放时就会停止发送 timing 请求** —— 240 实证该机 3s 一次的心跳(20 次/分钟)在
   05:31、05:32 两个整分钟**完全消失**,而同一段该曲数据面 `deltaUs` 稳、`driftUs=0`、
   包流未断。于是**每首歌播到 120s 必被误判假死一次**。用户观察到的「播放一会就没声」
   就是这个 120s 定时器。

2. **`reconnectRaop()` 掐死刚起的新流**(v4.9.6 之前已有,被 1 引爆)。它的
   `await player.connect()` 是一个真实的时间窗口(实测 ~320ms),窗口内
   `maybeBeginStream` 因 `streamAborted` 被复位而在 **oldPlayer** 上起了新流;connect
   返回后无条件 `oldPlayer.forceClose()` ⇒ 把刚跑 0.3~0.6s 的新流连根掐断。

3. **`.then()` 不区分结束原因**(v4.9.6 之前已有,是放大器)。`streamBridge()` 结束时
   一律 `scheduleRaopReconnect("stream ended")`,而 `pullChunk()` 返回 null 的条件是
   `closed || streamAborted` ⇒ **曲目播完必然等于「断流」** ⇒ 每首歌播完都触发一次重连,
   与 2 组成死循环的闭环。

**修复(三处,互相独立)**:

- **B 缺省关闭**。`raopBridgeLivenessWatchdogEnabled()` 改为只有
  `MF_BRIDGE_RAOP_LIVENESS_WATCHDOG=1|true` 才开(原缺省 ON)。理由:判据在这台设备上
  误报率 100%,而它想捕获的真·假死可由用户切歌 / 整组 play 恢复(已实证)。代码与
  纯判据 `livenessWatchdogShouldFire` 全部保留,供将来有可靠判据时复用。
- **重连互斥门**。新增 `raopReconnectInFlight`:`reconnectRaop()` 全程置位(含
  `await connect()` 窗口),`maybeBeginStream()` 在门内直接 return,并把起流推迟到
  下一帧 AUDIO 自然触发。重连重入也由同一道门挡掉(内层早退**不得**在 finally 复位
  外层门)。`oldPlayer.forceClose()` 另加守卫 `if (this.player === player)`。
- **结束原因上报**。`streamBridge()` 返回 `BridgeStreamEndReason`
  (`producer` | `send` | `destroy` | `stopped`),`.then()` **只在 `send` 时重连**
  —— 即仅 `sendChunk` 返 false(设备侧真断开)才算断流;`producer`(曲目播完/上层停流)、
  `destroy`、`stopped` 一律不重连,交 onBoundary 换代处置。

**验证**:`tests/airplay/bridgeReconnectGate.test.ts`(3 条)钉死「门内不起流」「门内重入
不新建 player 且不复位外层门」「门关闭后恢复可起流」;`raopGapFill.test.ts` 同步改为
断言看门狗缺省 OFF。240 热补丁后实测 `WATCHDOG=[]`、liveness 日志 0 条、
`deltaUs≈1060ms`、`driftUs=0`、`silenceChunks=0`。

**A 保留**:垫片窗静音续流(gap-fill)已实证有效(换歌瞬间 282 chunks / 2251ms 盖满
2.5s 垫片窗),缺省仍 ON,本次不动。

---

## v4.9.8 增补(看门狗判据换成 ctrl 重传请求停摆,2026-10-29)

**现场(240 实测 15:43 CST)**:v4.9.7 修复后播放一直正常,15:43 一次换歌后整段无声。
服务端数据面**全程健康**(deltaUs≈1060ms、driftUs=0、gap-fill 正常、无 reconnect 无掐流),
设备 timing 请求每 3s 照答、DLNA 假会话清掉后仍无声、音量确认已下发(60%)。分水岭证据:

```
失聪前那首(134s):loss 增量 3315  ← 设备在收包、在持续请求重传
失聪后那首(292s):loss 增量 0     ← 整整 292s 一次重传请求都没有
```

**根因**:warm-reuse 长会话(13:44 起续用 4h+、15 次换歌)的 **audio RTP 通道死亡** ——
control/timing UDP 仍活,但音频流进不了设备,固件连重传请求都停发(正常 ~10/s)。
整组 stop→play(完整重握手 TEARDOWN→ANNOUNCE/SETUP/RECORD)立即救活 —— 与 v4.9.6
定案的「真·假死只有完整重握手能救」一致,但这次的活性信号不是 timing,而是 **ctrl
重传请求**。

**修复**:v4.9.6 的 B(消费停滞看门狗)判据源从「设备主动信号停摆」(合流 timing+ctrl,
`lastDeviceSignalAt`)换成 **ctrl 重传请求停摆**(新字段 `lastCtrlSignalAt`,只在 ctrl
通道 0x55 重传请求分支刷新):

- 正常收包时 ctrl 请求持续活跃(240 实证每首增量 1314~3315 次,≈10/s)⇒ 不会误报;
- audio 通道死亡后归零 ⇒ 5 分钟静默(缺省 `MF_BRIDGE_RAOP_LIVENESS_MS=300000`)触发
  `reconnectRaop()` 自动完整重握手;
- timing 信号不再参与判据(MUZO 正常播放会停发 timing,结构性不可靠 —— v4.9.7 的教训);
- 残余误报面=长期零丢包的完美 UDP 链路(2.4G 125 包/s 现实中不存在),误报代价是一次
  reconnect(~1-2s),远小于通道死亡无人理睬;
- 缺省恢复**开启**(`MF_BRIDGE_RAOP_LIVENESS_WATCHDOG` 缺省 ON,0/false 关)。

**保留**:v4.9.6 A(gap-fill)、v4.9.7 三修复(看门狗缺省关→本版换判据后恢复开/重连
互斥门/结束原因上报)全部在位。v4.9.7 关看门狗是因为旧判据误报;v4.9.8 换判据后恢复
开启,不是回退。

## v4.10.0 增补(看门狗判据换 timing 心跳 + 优雅退出 TEARDOWN + 失声根因取证与 B/C/D 方案入档,2026-10-30)

### 1. 看门狗判据第三次换源:ctrl(300s) → timing 心跳(lastTimingAt,45s)

- v4.9.8 判据(ctrl 重传请求停摆 300s)被 2026-10-29 10:03–10:48 的**十连炸**证伪:间隔精确 300s 共 10 次,
  而同期 `timing reply` 每分钟稳定 17~21 条(心跳完全健康)。重传请求是**丢包驱动**信号,流越干净越不发,
  ctrl 静默 300s ≠ audio 通道死亡 ⇒ 纯误杀,每次 9~14s 静音。
- 新判据 = **timing(NTP) 心跳停摆 ≥45s**(`raop.ts` 的 `lastTimingAt`,timeSocket 收包即刷新)。
  240 实测健康期恒为 20 次/分钟(每 3s 一次),跨换歌不断流;会话内最大间隔仅 6.0s(4611 包/9 会话/≈4.1h pcap 实测)。
  开关 `MF_BRIDGE_RAOP_LIVENESS_WATCHDOG` 缺省 ON,阈值 `MF_BRIDGE_RAOP_LIVENESS_MS` 缺省 45000(下限 30000),
  纯判据 `livenessWatchdogShouldFire` 与熔断 `livenessBreakerActive`(10min 内 ≥2 次 ⇒ 停 30min)保留。
- ⚠️ 熔断器当前**结构性失效**:`livenessFireAt` 挂在 session 实例上,每次触发都重建 session ⇒ 历史清零 ⇒
  永远攒不到 2 次(十连炸即为证据)。修复入下文 B/C/D-C,本版**未改**。

### 2. 优雅退出补 TEARDOWN(重启后设备挂死会话的根治)

- 根因(2026-10-29 20:54 tcpdump/4515 实证):容器重启只发 ANNOUNCE/SETUP/RECORD,TEARDOWN=0。原因链:
  `supervisor.stop()` → `rpc("stop")` → 子进程 dispatch 无 "stop" 分支 ⇒ 抛错 ⇒ `killChild("SIGKILL")`;
  真正停桥会话的 `onStop()` 从未被调用。设备(MUZO)对「服务器突然消失」不做清理,接收端挂在死会话上,
  新进程握手虽 200 但不切会话 ⇒ 不出声、不发 timing,只能靠显式 TEARDOWN 重置。
- 修法(`src/index.ts` `gracefulShutdown()`):退出前走「组/端级 transport stop」——真机上被反复验证会
  下发 TEARDOWN 的同一条路(用户点停止/组级 stop 后设备立刻能重新接管),再退进程。

### 3. 「偶发失声」根因取证(2026-10-30,240 线上 pcap+日志闭环)

- **方法论两坑(先对齐再取证)**:① `docker logs -t` 打 UTC、`tcpdump -r` 打本地 CST,混用会得出完全相反
  的结论(本次曾据此误判「看门狗误杀」,对齐后反转);② `timing reply` 日志无 deviceId/端口,多台 AirPlay
  成员的回包混在一条序列里,用它量「心跳静默」是脏数据,必须走 pcap(host 过滤,UDP 载荷过滤用 `udp[4:2]=40`)。
- **换歌断流基线**:128 次换歌,旧流 DONE → 新流 anchor 的无 RTP 窗口**中位 3.78s**(p90 13.45s),而设备
  音频延迟缓冲 `latencyFrames=44100`≈1.0s ⇒ **每次换歌都必然欠载**。
- **因果链**:换歌欠载 → 设备进入「等流」态并停发 NTP(约 12.5% 概率不自行恢复)→ 45s 后看门狗
  TEARDOWN+新 RECORD(**纯断音 14s**,握手本身仅 497ms)→ 重连瞬间泵把 10.6s 预填充一口气灌入 →
  `[bridge-server] overflow backlog=8025ms` → 桥会话被自己打死(`reason=closed`)→ 再等 ~6s rehost,
  `staleFrames=385200`(8.7s 内容被丢)。两次事件 backlog 都精确顶到 8025ms。
- 现行 timing 判据的 4 次触发(10-29 13:07/14:37、10-30 04:09/04:21)**全部紧跟换歌**(新流首包距触发
  28.4~68.9s)。完整证据链见 `docs/AirPlay播放中断-根因排查与已排除方向.md`。

### 4. B/C/D 方案(2026-10-30 用户拍板入档,**代码未实施**,实施时须同步 group/sendspin 两份权威文档)

- **B(恢复分级)**:心跳静默先「原地重锚续流」(不拆会话、不停 RTP),无效再升级新 RECORD;RECORD 后泵
  **从当下续投**,禁止把预填充水位(10611ms 档)一次性灌入(直接消掉二次崩的 ~6s)。
- **C(兜底)**:熔断器上提到**设备级**(不随 session 销毁);阈值 45s→15s(自然上限 6s 的 2.5 倍,实测无
  10~45s 区间样本)——每次事件失声从 ~45s 压到 ~15s。
- **D(观测)**:`timing reply` 加 deviceId+端口;看门狗日志加 quietMs/thresholdMs;桥 tick 加
  「距上次上行心跳 ms」。
- **A(治本,单列待实施)**:换歌不断流——新流 anchor 抢在旧流排空前,或跨轨同一 RTP 时间线补静音,
  把 3.78s 断流压到 0。

## v4.10.1 增补:S1/S3 容器重建僵死会话自愈(TEARDOWN 探测)——2026-10-30 用户拍板并验收

### 1. 事故与根因链(接 v4.10.0 增补)

容器重建后,MUZO 固件保留对**旧容器**的半开 RTSP 会话;新容器对同一设备
ANNOUNCE/SETUP 即 `read ECONNRESET`。旧行为:prepareBridgeRoute 失败 → 该设备
回落 solo cast(同一条握手必挂)= 「在组里但无声且状态正常」,唯一救法是人工
stop → 等 10s → play(2026-10-30 16:30 实测一次成功:ANNOUNCE 331ms → SETUP 155ms
→ RECORD 20ms,握手总耗时 507ms)。

### 2. S1:握手失败自动 TEARDOWN 探测 + 退避重试(代码已实施)

- **新模块 `backend/src/services/airplay/raopProbe.ts`**(主进程编排):
  - `raopProbeDevice(deviceId)`:RPC `raopProbe` 到 airplay 子进程;**host/port 必须
    主进程查好随载荷下发**(子进程 discovery 注册表恒空,不能按 deviceId 反查,
    与 bridgePrepareDevice 同一契约)。
  - `retryBridgePrepareWithProbe`:重试梯 = probe → 退避 → 重试完整握手,
    两档 **5s/15s**(每档重试前各 probe 一次);probe 不可达立即放弃,不空耗 20s。
  - `isBridgeHandshakeDeviceError`:只认设备类连接失败(ECONNRESET/ECONNREFUSED/
    ETIMEDOUT/EHOSTUNREACH/EPIPE/socket hang up/连接超时);AP2 凭据缺失等语义
    错误不重试(必复现)。
  - 测试钩子 `setBridgePrepareRetrySleepForTest` / `resetBootProbeStateForTest`。
- **`raop.ts` 加 `raopTeardownProbe(host, port)`**:纯协议一次性连接(不复用
  RaopPlayer,不建 UDP、不加密协商):OPTIONS → TEARDOWN(**无 session 也发**,
  设备回 454/451 无害),OPTIONS 不答(TCP 活但 RTSP 层哑)按不可达处理。
  子进程 `childMain.ts` 加 `raopProbe` RPC 分支。
- **落点**:`group/protocolPlayer.ts` prepareBridgeRoute catch 分支 —— 仅设备类
  失败走重试梯,救回则进桥(`[bridge-prepare] retry#N` 日志),救不回才 MAJ-07
  回落 solo cast。
- **⚠️ 实测双刃剑**:HiVi 实测 blind TEARDOWN(无 session)**回 200 = 真杀当前
  会话**——这就是它清僵死会话的原理,也意味着绝不能碰有合法会话的设备(S3 防误杀)。

### 3. S2:优雅退出验证 + stop_grace_period(运维侧,已落地 240)

- 240 host 预挂 tcpdump 实抓容器重启:`TEARDOWN rtsp://192.168.10.30:4515/6277954418`
  **带 session id** —— v4.10.0 gracefulShutdown 的 TEARDOWN 链路确认工作。
- compose 显式 `stop_grace_period: 30s`(默认 10s 可能掐断逐会话 TEARDOWN;
  容器 StopTimeout=30 已确认)。

### 4. S3:boot clear-probe(代码已实施)

- `index.ts` isAirPlayEnabled 块内 `scheduleBootClearProbes()`:**12s 首轮 +
  45s 兜底轮**。
- 提前依据:`loadPersistedAirPlayDevices()` 启动即恢复持久化清单,不等 mDNS;
  子进程 fork ~3s。实测 boot 后 15s 完成全部探测。
- **防误杀三原则**(45s 兜底可能清掉用户刚建立的合法会话——用户拍板前指出):
  ① 首轮探测过的设备记入 `bootProbedDevices`,兜底轮(`onlyUnprobed=true`)只补
  集合外的 mDNS 迟到设备;② 每台探测前查 `isBridgeOwned`(import control.js,
  无环:control 不引 raopProbe),活跃桥会话两轮都跳过并记入已确认;
  ③ 清单为空(发现未完成)整轮跳过。
- 首跑实录(2026-10-30):HiVi .30:4515 TEARDOWN=200(真清掉会话)、MUZO
  .230:5000 TEARDOWN=451(无会话无害)、3 台持久化无效地址(host=:0)正确跳过。

### 5. 部署铁律(本次新增)

**compose recreate 会重置容器文件系统**(非挂载的 /app/backend 回到镜像内容)
⇒ 热补丁顺序必须是 **recreate → tar 注入(`cat tgz | docker exec -i musicflow
tar xzf - -C /app/backend`)→ restart**;先注入后 recreate 补丁会丢。

---


## 曲中偶发失声：取证与修复（修正版）★★★ 2026-10-31

> **⚠ 更正声明**：本章节 v1（2026-10-31 上午）结论「设备侧 WiFi 空口丢包 + 重传缓冲太小」
> **已被证伪**——v4.10.6 把重传缓冲抬到 2048 后，02:29 又爆发一次 657 条重传请求的真机失声，
> 随后 02:31 / 02:32 / 02:34 连续四次。完整误判-纠正链（五个假说 A~E 的生灭）见
> 《[曲中失声-抓包取证方法论与复盘-2026-10-31.md](./曲中失声-抓包取证方法论与复盘-2026-10-31.md)》。
> 下方为修正版。

### 0. 结论先行（修正版）

| 项 | 内容 |
|---|---|
| 现象 | 同一首歌播放途中失声 2~10 秒（近期最长更长）后自愈 |
| 真根因 | **投递侧速率被精确钳在 1x**：250ms `bridgePushTick` × `[now+2.5s+ahead, now+4.0s+ahead]` 窗口（2026-11-02 由 1.5s/2.5s 后移 1s，宽度仍 1.5s），每 tick 只放 ~1.5s 新料 |
| 传导链 | airplay 子进程 `outBuf` 恒 0~8ms（供=耗=1x，缓冲攒不起来）⇒ `late` 以 ~22/秒（18%）单调累积 ⇒ 发送节拍抖动 ⇒ 设备 1.05s 播放缓冲被抽干 ⇒ 设备进追赶模式 |
| 决定性证据 | 657 条重传请求中 **656/657 要的是"未来包"**（seq 超前当前播放位置，服务端尚未生成 ⇒ 物理补不回） |
| 修复 | **投递侧 bulk backfill**：换代后 tick 内等新料 ≥6s，分片（每 ≥250ms 一片 + `setImmediate` 让出）一次性灌入桥会话，让 outBuf 攒起 ~6s 余量；消费端首填预算独立 300ms（`BRIDGE_PREFILL_WAIT_MS`）+ `hasInFlight` 门控 |
| v4.10.6 定位 | 重传缓冲 128→2048 对**真实小丢包**（一次几条）仍有效，**保留无害**；但对"未来包"大爆发**无效**（缓冲多大都补不回还没生成的包） |
| 置信度 | **确证**（抓包秒级对账 + 桥 tick 指纹 + 源码读证，三位一体） |

### 1. 关键数字（修正版）

```
投递窗口     = 250ms bridgePushTick × [now+2.5s+ahead, now+4.0s+ahead]  ← 每 tick 只放 ~1.5s，速率恒 1x
outBuf 现状  = 0~8ms（tick 里 queueMs）  ← 供=耗，缓冲永远攒不起来
late 累积    ≈ 22/秒（约占发包 18%）    ← producer 阻塞（欠料）期间越过 sendAt 的包数
设备播放缓冲 = leadUs=1050000 ≈ 1.05s   ← 被抽干即进追赶模式
一次爆发     = 657 条重传请求 / 2 秒内  ← 其中 656 条是未来包（future% = 99.8%）
```

### 2. 三位一体证据链（修正版）

**E1（决定性）重传请求秒级对账** —— 把一次爆发按间隔 >2s 分组后，对每组算
`delta0 = min(req)−sent@start`、`delta1 = max(req)−sent@end`、`future% = req>sent@end 占比`：

```
02:29 爆发：657/657 条请求全部落在本分钟 RTP 发送区间内（排除"seq 错位/孤儿会话"假说）
            656/657 条 seq > sent@end（未来包）⇒ 不是空口丢包，是设备缓冲耗尽后在"预借"
```

提取与对账方法（环形 pcap + 链路类型自适应解析 + 两级对账）见
《曲中失声-抓包取证方法论与复盘-2026-10-31.md》§2。

**E2 桥 tick 指纹** —— 同期桥 tick：`late` 单调累积 ~22/s（18%）、`queueMs`（outBuf 剩余）
恒 0~8ms、`silenceChunks=0`（waitDataMs=1000 内等到料就不计，**≠ 没欠料**）。
注意 `timing reply` 日志无 deviceId/端口，多设备混流，**不能**用它量心跳（见方法论 §3）。

**E3 服务端出口 125~126 包/秒** —— 保留原观察，但重新解读：它只证明「服务端在按 1x 速率
发」，**与根因不矛盾**——1x 恰恰就是问题本身。pcap 只证"发了"，不证"发得够超前"。

**E4 源码坐实**
- `server.ts` `deliverBridgeWindow`：投递窗口 `[now+2.5s+ahead, now+4.0s+ahead]`（2026-11-02 起），每 250ms
  tick 只放 ~1.5s 料 ⇒ 投递速率结构性钳 1x；
- `raop.ts` `pullChunk`：无 jitter buffer，outBuf 即全部余量；
- `raop.ts:1260` `late` 语义注释：producer 阻塞期间越过 sendAt 的包数——正是欠料指纹。

**E5 修复无效验证（最硬证据）** —— v4.10.6（重传缓冲 2048）热补丁后真机 02:29 再爆失声。
**修复无效 = 假说错误的最硬证据**，直接推翻空口丢包假说。

### 3. 已排除（别再查）

| 怀疑 | 结论 |
|---|---|
| **设备侧 WiFi 空口丢包**（v1 结论，已证伪） | 否：656/657 条重传请求是**未来包**，空口丢包只能要"过去包"；且 2048 缓冲修复后仍爆发 |
| 服务端在曲中垫静音 | 否：`silenceChunks` 增量只在换歌点出现 |
| seq 空间错位 / 孤儿会话 | 否：分钟级对账证明请求 seq 落在本会话本分钟区间内 |
| 桥状态曲中降级 | 否：非 live 的 tick 全在换歌后 2~5s |
| RTP 曲中断流 | 否：48 分钟内无 >0.3s 曲中断口 |
| 泵/源故障 | 否：7 种故障分支每种都会留 WARN/ERROR，全量 0 条 |
| 对齐器插/丢帧 | 否：`inserted/dropped/skipped/realigned` 全 0 |
| 服务端节拍被拖垮 | 否：真被拖垮 RTP 会从 125 掉到 ~1 包/秒，实测始终 125 |

### 4. ⚠ 伪证陷阱（排障必读）

三个高频陷阱：ICMP 恒零、pcap 只证"服务端发了"、"没看到 ≠ 不存在"。
**完整 9 条**（含 pcap 文件边界盲区、UTC/CST 混用、观测代码自身 bug、`pipefail` 等）见
《曲中失声-抓包取证方法论与复盘-2026-10-31.md》§3 与《AirPlay排障总手册》§3。

本轮额外教训两条：
- **观测代码自己有 bug**（`lossWinMiss` 从未累加 ⇒ 日志恒显 `miss=0` 假象）——指标恒零也要先怀疑观测层；
- **对账必须同一时间窗**（拿抓包时刻 seq 比 5 分钟前的请求，得出"seq 错位"假结论）。

### 5. 修复内容（投递侧 bulk backfill，v4.10.7 起（当前 4.14.33 在册））

1. **`sendspin/server.ts` bulk 投递**：换代（`notifyBridgeGeneration`）清水位后，在桥设备挂
   `bridgeBulkPending`；`bridgePushTick` 内发现「本代新料尾部 − lo ≥ 6s」才触发
   `bulkBackfillBridge`：lo = now + FLOOR + ahead − shift，hi = lo + 6s；逐帧 epoch/活性校验、
   严格 ts 升序、每 ≥250ms 分片 `await setImmediate` 让出、bulk 期间该桥跳过常规窗口投递
   （in-flight 门控防乱序双写）、结束置水位 + `bridge-bulk` 日志。
   **触发点必须在 tick 内等料 ≥6s 而非换代就地投**——换代瞬间新代 ring 必空，就地投只能投到 0 帧。
   存量料 1.5~6s 之间不硬投，pending 保留走原有逐窗投递（降级语义）。
   断连红线：批量灌入 ≤6s 分片（Tx 侧 `BRIDGE_QUEUE_HARD_CAP_MS=16000`、Rx 侧
   `BRIDGE_RECEIVE_OVERFLOW_MS=16s`；2026-11-02 由 8s 抬高，曲末排空上限仍独立固定 8s），严格 ts 升序。
2. **`airplay/bridgeSession.ts` 消费端改形**：首填预算从 `waitDataMs=1000` 拆出独立
   `BRIDGE_PREFILL_WAIT_MS=300`；**`hasInFlight` 门控**——首填等待只在已有在途数据时生效，
   空载会话落回原欠料逻辑（修空载首块被 300ms 拖慢 → pacing 迟到级联的真回归）。
   tick JSON 新增 `inQueueMs`（inQueue 积压毫秒），分辨「上游没给（bulk 未生效，≈6000）」vs
   「resample 没转（≈0）」。
3. **`raop.ts` 诊断增强**：`[raop-loss]` 日志补 `head=/tail=/cur=/future=`；修
   `lossWinMiss` 从未累加的观测 bug；`lossFuturePackets` 用 RFC 1982 序列号算术判定未来包。
4. **v4.10.6 重传缓冲 2048 保留**（`AUDIO_BACKLOG_MAX_PACKETS`、
   `MF_BRIDGE_RAOP_BACKLOG_PACKETS` 档位照旧）——对真实小丢包仍有效。

### 6. 验收判据（修正版）

| 指标 | 修复前 | 修复后应达 |
|---|---|---|
| 桥 tick `inQueueMs` | ≈0 | **≈6000**（bulk 生效的直接指纹） |
| 桥 tick `late` 增速 | ~22/秒 单调累积 | **≈0** |
| `queueMs`（outBuf） | 恒 0~8ms | 稳定数千 ms |
| 重传请求 future% | ≈100%（656/657） | 真实小丢包 4~8 条、future≈0（**请求仍会存在，判据不是"消失"**） |
| 听感 | 曲中失声 2~10 秒 | **不失声**（最终判据以听感为准） |

> **[2026-11-24 口径纠正]** 本表 `inQueueMs` 的用法**只在本节的历史语境里成立**（当时用它区分
> 「bulk 未生效（≈6000）」与「resample 没转（≈0）」）。`inQueueMs` **不是**缓冲深度：
> 其中含对齐器补入的静音（同一段 `insertedFrames=117866` ≈2.67s），且 forceNow 语义下设备
> 「到包即播」、lead 拉长不转化为缓冲。**任何以 `inQueueMs` 为调参目标的表述一律作废**，
> 真实出音提前量看 `deltaUs`（详见文末增补 §A-8）。

### 7. 若仍有问题

按《AirPlay排障总手册-监控与取证-2026-10-31.md》§1 六步流程走：先分层定位（服务端投递 /
桥子进程 / 空口 / 设备侧），挂监控读指纹，必要时深度取证（环形 pcap + 秒级对账）。
若 `inQueueMs≈6000` 且 `late≈0` 仍失声 ⇒ 问题在空口或设备侧，转设备侧录音取证；
若 `inQueueMs≈0` ⇒ bulk 未生效，回查换代/水位逻辑。

---

## v4.11.2 切歌等待自适应（2026-11-02 真机实测）

> 本节为**最新口径**，与前文任何「混合组 5000ms / 1.75s / 手动切歌等待」表述冲突时以本节为准。

### 结论

1. **手动入口已移除**：组级 `mixed_anchor_lead_ms`（前端「切歌等待」弹窗、`PUT /delays` 的
   `mixedAnchorLeadMs`、`delayCalib` 读写口）全部停用。DB 历史列保留（禁迁移代码）；
   CI 守卫 G19 钉死「后端读写口 / API / 前端 / 旧全局常量」四类残留。
2. **起播 lead 由后端自动决定**：沿用分档 `暖 2.5s / 冷 4.5s`（`BRIDGE_LEAD_TIERED`），
   纯桥组与混合组同一口径；冷/暖由桥会话是否热复用判定，不再依赖组级用户值。

**2026-11-30 现状更正**：S1「下一首预取」已整体删除（`a9ed7c76` `remove next-track prefetch`；另见文末
「v4.15.11 增补：下一首预解码整体删除」），`maybeStartNextPrefetch` / `keepQueueForPrefetch` 在代码中已不存在。
曲末只剩**接续（continuity）**与**排空（drain）**两条路，不再有 `handoff=预取起点` 分支。以下第 3/5 条的
「预取交接 / handoff」与验收表中「S1 开」行均为当时历史记录，不代表现状。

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

## v4.11.6–v4.11.8 增补(方案1 回退 + 重传答复 + 零心跳重建,2026-11-03)

> 本节为**最新口径**。与 v4.11.2 及更早关于「重连 carry/reseat」「无 timing 设备豁免」「运行中改补偿要重建」的表述冲突时,一律以本节为准。

### 1. 方案1:回退 P2 的 carry+reseat,补偿改原地 retime(v4.11.6)

- **删除跨会话内容游标续接**:`carryContent` / `planContentOffsetFrames` / `contentAnchorUs` /
  `reSeated` / `idx0` / `catchUpUs` 与 `reconnect-carry`、`reconnect-reseat` 日志全部移除;
  `RaopBridgeAnchor.catchUpUs` 删除,`BridgeTimelineAligner` 恢复 `pos = 0`。
- **重连恢复 4.11.5 语义(全新时间线)**:`reconnectRaop` 无条件清队列 / 新 aligner / 新 anchor,
  RTP 时间戳不跳变;`BRIDGE_RESUME_REBASE_US` 判据恢复原位。
- **运行中改补偿只原地 retime**:`rebuildForShift` 只 `applyAnchorShift`,不再 TEARDOWN+RECORD;
  日志 `set-delay-inplace applied:true`。`groups.ts` / `childMain.ts` 注释同步更正。
- **真机验收(240)**:delay 10→40ms 只出现 `set-delay` + `set-delay-inplace`,
  **无 TEARDOWN/RECORD**;HiVi `timingAgeMs` 持续复位(在消费)。

### 2. 重传答复格式错误(4.11.7,设备停止消费的真根因)

- **故障现场(2026-11-03 09:55–10:14,240 HiVi)**:播放十余分钟后 `timingAgeMs` 从 2828
  单调涨到 242850(+1000ms/s,停止消费);日志 `[raop-loss] req=1 seq0=59642 seq1=59642`
  同一 seq 被反复重请求,`miss=0` 却始终补不上;同时看门狗打「OPTIONS 应答 200 ⇒ 会话健康,
  不 TEARDOWN」把会话永久钉死。
- **根因**:`onLoss` 用 `Buffer.from(pkt)` 复制后改写前 4 字节,**长度不变** ⇒ 原始 RTP 头
  (12 字节)被写坏;设备拿到不可解析的包,反复重请求 ⇒ 接收缓冲抽干 ⇒ 停播。
- **修复**:答复 = **4 字节前缀 `80 D6 00 01` + 完整原始包(含 12 字节 RTP 头)**,
  总长 = 原包 + 4(`Buffer.alloc(pkt.length + 4)` + `pkt.copy(resend, 4)`);
  `lossMissPackets` 改用「重发前后差值」累计,杜绝观测层恒零假象。
- **配套(v4.11.7)**:看门狗僵尸硬上限 —— 静默 ≥ `max(2×阈值, 60s)` 时即使 OPTIONS 仍答 200
  也强制 TEARDOWN + 重握手(OPTIONS 200 不再永久否决重建)。
- **真机验收(240)**:
  - 25% 音频丢包注入 30s:设备 12 次 0x55 请求全部 `miss=0/future=0/totalMiss=0`,
    **无同一 seq 重请求**;`timingAgeMs` 3002→1973→997 持续复位;
  - 僵尸路径(封旧 timing 端口 ~100s):83.9s 触发「僵尸判定…强制重建」+ TEARDOWN+RECORD,
    新会话端口 59500、设备恢复消费;
  - 9 分钟被动观察:270 ticks、173 次 timing reply、仅 2 次 `raop-loss`,`timingAgeMs` 持续复位。

### 3. 零心跳设备强制重建(4.11.8,MUZO 永久静音的根因)

- **故障现场(2026-11-03 10:29–11:28,240 MUZO `00226C073ECC`,192.168.10.102:4515)**:
  RTP 以 122 包/秒持续发到 `39798`(tcpdump 12s 计 2941 行,双向去重后 ~1470),
  RTSP RECORD/OPTIONS 全 200、组播放位置正常推进 —— 但设备侧
  **58 分钟零 timing、零 0x55 重传请求、零出声**;DLNA 侧 `TransportState=STOPPED`、
  `Volume=54`、`Mute=0`(排除静音/零音量)。
- **根因(程序缺陷)**:`livenessWatchdogShouldFire` 要求 `timingCount > 0`;旧实现把
  「本会话从未收到 timing」整段判为「判据不适用」直接豁免 ⇒ 设备挂在死会话上时
  看门狗永不触发,**永久静音且无任何自愈**。
- **修复**:起流(aligner 建立)≥ **45s** 仍 0 次 timing ⇒ 判「设备接收端未接管本会话」,
  先 TEARDOWN 旧会话再完整重握手;复用同一熔断记账(连续 3 次重连仍零心跳 ⇒ 停用 30min
  并 WARN「设备接收端已不可救,需人工断电重启」)。健康 MUZO/HiVi 固件实测恒 20 次/分钟,
  45s 窗口不会误杀(R7「MUZO 正常播放会停发 timing」旧结论据此正式作废)。
- **真机验收(240,4.11.8 部署后)**:
  - 两台设备 timing 20–22 次/分钟,`timingAgeMs` 在 0–3s 周期内持续复位;
  - MUZO 前 12 分钟 29 次 0x55 全部 `miss=0/future=0/totalMiss=0` 补齐,后 6 分钟 0 次;
  - `silenceChunks` 全程 0、无 TEARDOWN/重连、组位置正常推进。
- **运维事实**:容器重建会在设备侧残留半开 RAOP 会话;boot clear-probe(TEARDOWN=200)能清,
  但「设备接收端是否切到新会话」**只能靠 timing 心跳判定 —— 零心跳即判死**,不能再豁免。

### 4. 判据更新(覆盖前文)

| 判据 | 阈值 | 动作 |
| --- | --- | --- |
| timing 静默(曾有过心跳) | ≥30s | 只读 OPTIONS 探测;仍 200 且 ≥60s ⇒ 僵尸强制重建 |
| timing 从未出现 | 起流 ≥45s | 零心跳强制重建(v4.11.8 新增,不再豁免) |
| 同一 seq 被反复 0x55 | 任意 | 先查重传答复格式是否为 `80 D6 00 01` + 完整原包 |
| 收包正常但无出声 | — | 服务端指标不能证明出声,以设备 timing 心跳/听感为准 |

---

## v4.11.16 增补(容器重建后首次 resume 12s→2.4s + 首换歌一次性垫音,2026-11-04)

### 1. 补建桥路由:逐台串行 → 逐设备并发,首档退避 5s→1.5s

- **现场(240,20:04)**:容器重建后首次 resume,两台桥各命中 `read ECONNRESET`;
  S1 探测确认可达(`options=200/teardown=200`)后按梯退避 5s、重试成功。
  旧 `prepareBridgeRoute` 逐台 `for-await` 串行 ⇒ 两台退避叠加:补建路由 11939ms、
  `POST /play` 11993ms、请求到出声约 17s。
- **改法**:逐设备 `Promise.all`(总耗时 sum→max);S1 首档退避 1.5s(第二档仍 5s);
  负缓存、单设备硬顶、`soloFallback` 收集、MAJ-07 回落语义不变。
- **实测**:重启后首次 resume `POST /play` **11993ms → 2441ms**(-79.6%),
  单台 `ECONNRESET` 由 `retry#1` 自愈,不拖累另一台。

### 2. 已知边界:重启/暖复用 poisoned 后首次换歌一次 ~1.5–2.2s 垫音

- **现象**:每代次**第一次**换歌出现 `newgen-skip 96323 frames(2184.2ms)` →
  `re-anchor/pad-insert`;其后多次换歌零复现(4.11.14/4.11.15/4.11.16 巡检均同型)。
- **根因**:`bridgeSession.ts:2344 resetTimeline()` 复位内容轴(首帧/对齐器/锚点)
  并 `player.flush()`,但 `raop.ts:584 lastSentTs` 与 `flush()`(`raop.ts:1795`)均
  不复位它;下一曲规划锚点时命中 `raop.ts:1595-1603` 分支 —— 新起点早于旧
  `lastSentTs`,按 `minNext = lastSentTs + CHUNK_LEN` **强制前跳**并补差值静音。
- **修复方向(未在 4.11.16 落地)**:①`resetTimeline` 同步清 `lastSentTs`(最小改动);
  ②或让代次首曲锚点走「等待/裁头」而非硬垫(需验证不吞曲头)。
- **判据**:仅代次首曲出现、1.5–2.2s、`hard-timeout=0`、其后 `gap-fill filledMs=0`
  ⇒ 边界一次性,不必按 P1 处理。

**2026-11-19 更新（4.14.14）：`newgen-skip` 与曲中跳段分账**

- 背景:B(resetTimeline 清 `lastResampledGen`,让复位首帧走 `newgen-skip` 而非补静音)
  上线后,每次换代都留下 `skippedFrames > 0` ⇒ `isContentAxisPoisoned()` 恒真 ⇒
  **每次换歌都 `warm-reuse-poisoned` 再 reset** ⇒ 曲头反复重建 ⇒ 曲中 insert 变密
  (240 实测 50min 7 次 / 合计 2.25s;4.14.10 时代约每 25 分钟一次)。与本文档"仅代次
  首曲一次、其后零复现"的既有结论直接冲突 —— 说明判据把「换代正常跳段」误当污染。
- 修法:`BridgeAlignAction` 增加 `newgenSkip` 标记;`stats` 拆成
  `newgenSkipFrames`(换代,诊断用)与 `skippedFrames`(曲中 seek/长断料)。
  `isContentAxisPoisoned()` 实现**一字不动**(守卫 `check-airplay-bridge.mjs` 按字面量
  钉 `return this.stats.skippedFrames > 0`),语义因此自动退回「只认曲中跳段」。
- 验证(240,17:53~18:00):切歌 `timeline-reset` 由「每次」降为 **0 次**;
  tick `skippedFrames=0` / `newgenSkipFrames=94715` 分账清晰;曲头 insert 由每次降为
  3 次切歌里 1 次(473ms)。**残留**:曲头换代接续空档本身仍在(数百 ms 量级),与
  `lastSentTs` 强制前跳同源,属本文档上一条的既有边界,未在本版处理。

---

## v4.14.30 增补（混合组 / 桥的显示与推送口径，2026-11-21）

> 本节只补充「显示/推送」这一层。桥的锚点、投递窗口、延迟补偿、warm-reuse 等既有结论
> （§10.4 / §10.5、v4.9.x 系列增补、文末「最新口径」）**全部不变**，冲突时以各自章节为准。

**为什么桥组也要单独写一节**：桥只是 PCM 旁路，选歌/时间线/显示**全部由 `streamEngine`
的组泵统一决定**。所以 4.14.30 的「出声事件 + 显示口径」对纯 sendspin 组和混合组是同一套
代码路径，唯一差异是 **lead**：

| 组形态 | `displayLeadMs` | 说明 |
|---|---|---|
| 纯桥组 / 混合组（`hasBridges()` 为真） | `AUDIBLE_DEVICE_LEAD_MS` = **2.05s** | MUZO/Linkplay 系收到即播、不等 RTP ts；不加 lead 进度会落后真实出声 2 秒 |
| 纯 sendspin 组 | 0 | 设备按 RTP ts 缓存播放，可听位置已是「此刻在响」的位置 |
| 曲末桥会话收尾 | **保持在 2.05s 不回落** | `hasBridges()` 在收尾瞬间翻 false，跟着翻 0 会让显示位置当场掉 2.05s；故 lead 按曲粘住（只升不降） |

**出声事件对桥组的意义**：桥组切歌的静默窗口更长（混合组锚点 lead 5s + 预填充 ≈8.5s ⇒
从设 hold 到真正出声实测 ~17s）。旧实现只靠 400ms 观察器去问设备位置，而这个询问要经
子进程 RPC 往返（1~2s），于是封面在新曲出声后还要再等 1~2 秒才切。现在泵在首越下界
那一帧上报 `audibleStarted`，主进程立刻放开 `displayHold` 并广播 `position=floorMs`：

- 混合组：`floorMs` = 锚点后的 0（新曲），显示从 `00:00` 起；
- 桥组 seek：`floorMs` = seek 目标，显示直接落在目标值。

**实测（240，v4.14.30/32，混合组 3 成员）**：放开显示 8 次全部为 `audible-started`，
`hard-timeout` / 「设备已进入新曲」兜底各 0 次；切歌瞬间 ws 推送即 `pos=0`；
5 首连播 0.5s 采样回退 0、冻结 0、速率 0.997~0.998。

**hold 期间的对外状态必须同源（v4.15.10，2026-11-27）**：桥组曲末交接时泵已换代，
`/v1/peers/:id/status` 与 ws 推送里的 `state` 会是 `IDLE`/`STOPPED`，而 `displayHold`
正把进度按住旧曲（旧曲 tail 仍在响）。只覆盖 position/duration 不覆盖 state，客户端会
显示「暂停 + 旧曲进度」并冻结进度条，hold 结束后一次跳几秒（240 实测《淘汰》4:16 → 4:22）。
故所有 hold 覆盖点必须同时给 `state = "PLAYING"`；守卫见
`backend/tests/player/displayHoldStateConsistency.test.ts`。

**判据边界（仍是旧结论）**：桥的 `[airplay-bridge] tick` 依旧是内容同步的权威判据；
本节新增的只是「什么时候把封面/进度切过去」，不参与任何同步决策。

---

## 未发布增补（桥侧：曲末接续「一次定死」后的口径 + 投递视界/缓冲深度纠正，2026-11-24）

> 上游事故：240 自动换歌后**两台桥同时断粮约 3 分钟**（2026-11-24 17:26）。修复提交 `caed89ad`
> 只改「谁来判接续、判几次」，**桥侧协议、锚点数学、投递窗口**
> （§10.4 / §10.5 / §10.6 / §11 与 v4.9.x 系列增补）**全部不变**，冲突时以本节为准。

### A-1 结论先行

1. 接续判定**只有一个产地**：泵在曲末那一拍用 `cursorUs` 一次定死（granted / denied），
   起播侧与泵侧都只读；桥侧收到的 `bridge-generation … continuity=1` 就是这一结论的下游投影。
2. `interrupted` 判据改为 `pump.active && !pump.naturalEnded` —— 自然播完与 auto-advance 之间有 ~350ms 窗口。
3. 非接续分支会清 ring，必须**同时撤回**泵侧的接续承诺；否则泵仍锚 `contig`（一条已不存在的时间线）
   ⇒ 投递窗口内零帧 ⇒ **桥断粮**（新增 `bridge-window-dead` 日志专治「认不出来」）。
4. 接续上限 35s → **45s**，与「泵背压 30s + 投递视界 ≈5.5s」同源。
5. warm 起播锚点 lead 保底 2.5s（**已实证**：18:51 部署后 `dev=warm finalLeadMs=2500` 命中 2 次，见 §A-4）。
6. `inQueueMs` **不是**缓冲深度；真实出音提前量是 `deltaUs`。

### A-2 桥侧要读的接续三态（源码坐标）

| 字段 | 语义 | 写入 | 读点 |
|---|---|---|---|
| `continuityCommitted` | 曲末已按接续跳过排空的**承诺**（不可撤回） | `sendspin/streamEngine.ts:2025` | `continuityReady()` `:1135` |
| `continuityDenied` | 曲末判过但**被时间窗否决** | `streamEngine.ts:2028` | `:1138` |
| `continuityNext` / `continuityNextDenied` | `play()` 起手快照（消费即清） | `streamEngine.ts:760-764` | 泵锚点 `:1487`、`:1494` |

泵侧锚点表达式（`streamEngine.ts:1483-1495`）：

```text
!continuityNextDenied
&& (continuityNext || continuityGates(hasBridges, isPureBridge))
&& continuityAgeOk(continuityFromUs)
```

- granted ⇒ **不再过结构门**（桥集合在 prepare/reconnect 瞬间会短暂翻 false，不能让它否决已落地的承诺）；
- 未承诺（无槽位/预取路径）⇒ 回落结构门（这条路上 ring 未必被清，接续依然成立）；
- denied ⇒ 短路 false；
- `continuityAgeOk()`（`streamEngine.ts:1108-1111`）只判「接续点是否**已过旧**」
  （age ≤ `BRIDGE_CONTINUITY_STALE_US` 15s，`constants.ts:151`），**不判「太远」** ——
  太远是曲末那一刻的事实，换时刻再算会临界翻转（实测 35317ms vs 旧阈值 35000ms）。

**桥侧为什么关心**：`continuity=1` 时桥**一个字都不发**（不换代 / 不清队列 / 不发 BOUNDARY，
`sendspin/server.ts:1008-1012`）；上游一旦判 false，桥就按常规换代 → `BOUNDARY{track}` → 重锚，
旧曲尾与新曲首帧不再连续。因此「上游同链日志对不上」在桥侧的可见形态就是**断粮 + 换代**。

### A-3 `interrupted` 与承诺撤回（桥侧血案的两根导火索）

- `services/sendspin/playerCore.ts:482`：`interrupted = pump.active && !pump.naturalEnded`（旧：`pump.active`）。
  `naturalEnded` getter 见 `streamEngine.ts:720-722`，读 `endedNaturally`（`:2186` 置位 `= contentEnded && !truncated`）。
- 非接续分支（`playerCore.ts:500-512`）会 `close({keepBridgeDelivery:false})` + `clearPlayback()` 把 ring 清空
  ⇒ 必须调 `pump.dropContinuityHandover()`（`streamEngine.ts:1153-1168`）：撤回四个承诺字段
  **并清 `continuityFromUs` / `lastContentEndUs`**（否则泵仍锚 contig），幂等。
- **现场（240，17:26:07）**：泵记 `曲末排空跳过 continuity=1` → 390ms 后起播侧记 `continuity=false`
  → 清 ring → `sendspin timeline anchored base=254545581990 contig=254545581990`（now+33.3s）
  → `bridge-servo cand=0 firstCandVsNow=33740 deliveredMs=0` → 两台桥断粮、泵被 30s 背压钉死。

### A-4 warm 锚点 lead 保底 2.5s（**已实证**，2026-11-24 18:51 起在 240 命中）

`planBridgeAnchor` 的 forceNow 分支（`bridgeSession.ts:667` 起）新增**三重门**（`:713-716`）：

```ts
// warmUs = BRIDGE_WARM_START_LEAD_US = 2.5s（airplay/rates.ts:42）
// 三重门：①显式 warm ②用户未上调 env offset ③确实低于保底值
if (opts.coldPreheat === false && wantLeadUs <= floorLeadUs && leadUs < warmUs) leadUs = warmUs;
```

- 旧行为：forceNow 分支只取 `max(offset 400ms, L + safety ≈ 2.05s)` ⇒ tick 实测真实出音提前量
  `deltaUs` 恒 2.06s、设备 `inQueueMs` 仅 1.1s（用户诉求是 2.5s 量级）。
- cold 已由 `COLD_PREHEAT_US`（3.0s，`bridgeSession.ts:695`）覆盖，故**只抬 warm**；
  代价是切歌首帧多约 450ms 静默。
- ⚠️ **命中条件（代码事实）**：`coldPreheat: !this.anchoredOnce`（`bridgeSession.ts:1875`），
  锚点算完后 `anchoredOnce = true`（`:1878`，注释「后续 reseed/切歌按 warm 档」）。
  也就是说 warm 保底**只在「同一会话内的切歌 / reseed」**上生效；该次起播若新建了会话
  （`anchoredOnce=false`）就走 cold 3s，这一行不参与。
- ✅ **已实证（2026-11-24 18:51:49 部署后，240 现场）**：`anchor-content` 全量分布
  `cold lead=3000 ×13 / cold lead=2199 ×1 / warm lead=2050 ×8（补丁前）/ warm lead=2500 ×2（补丁后）`；
  原始日志两条：`[INFO] [AirPlay] [anchor-content] dev=warm contentVsNowMs=4742 minSafeMs=2050 finalLeadMs=2500 picked=shared`
  （另一条 `contentVsNowMs=4741` 同类）。补丁前同形态为 `finalLeadMs=2050` ⇒ 保底确实抬高 450ms。
- ⚠️ 口径精确化：**不是「每次起播必 cold」** —— **新建桥会话**的起播走 cold 3s；**同一会话的
  reseed/切歌**走 warm 并已吃到 2.5s 保底。实测 cold:warm = 14:10。
- ⚠️ **生效条件（三重门，`bridgeSession.ts:716`）**：warm 保底仅在 ①`coldPreheat === false`
  （**显式** warm；未传参 `undefined` 不保底 —— 保底是「同会话 reseed」语义，不是「任何未声明调用」的
  缺省）②用户**未上调** `MF_BRIDGE_RAOP_NOW_ANCHOR_OFFSET_MS`（`wantLeadUs <= floorLeadUs`，即 offset
  没越过 `L+SAFETY` 下限）③`leadUs < 2.5s` 三条同时成立时才生效。
  **env 上调优先，不会被保底覆盖**（offset=3000 ⇒ lead 仍 3.0s）；env 显式 `0/800` 仍被
  `L+SAFETY`(≈1.05s) 下限钳住，而 `1500` 已越过下限 ⇒ **原样生效**（此时
  `wantLeadUs > floorLeadUs`，三重门第②条不成立，故不被 2.5s 保底覆盖）。
- 单测：`tests/airplay/bridgeSessionForceNow.test.ts` 新增 2 例钉住 ——「显式 warm ⇒ 2.5s(±50ms)」与
  「env=3000 ⇒ 3.0s 不被覆盖」；既有 6 例（不传 `coldPreheat`）保持旧契约不变。
- ⚠️ **`coldPreheat` 缺省（`undefined`）的口径**：日志仍按 `dev=warm` 打（`:746`/`:755` 的三元只判
  `=== true`），但**不触发** 2.5s 保底（三重门第①条要求 `=== false`）。⇒ 下游新增调用方必须
  **显式传 `true`** 才走 cold 3s、**显式传 `false`** 才吃 warm 2.5s；不传 = 两层预热都不给，
  只吃 `max(env offset, L+SAFETY)`。
- ⚠️ 该保底只抬 lead（首帧多等约 450ms），**不改变** `deltaUs` 的真实缓冲语义 ——
  forceNow 下设备到包即播，别把它当作「缓冲已到 2.5s」的依据。
- 同批还有 `LEAD_CAP_US = 3.8s` 上限（`bridgeSession.ts:705-706`）：lead 一旦越过首帧时刻，
  锚点落到内容之后 ⇒ D5 丢开头内容（吞开头）。

### A-5 投递视界：8s 已两次证伪，当前 **5s**

父侧 `bridgeServoTick` 的投递视界 = `BRIDGE_FEED_CAP_US`（`sendspin/server.ts:1493`，**5s**）
+ `ahead`（`commonSendAheadUs()`，`:1504`）⇒ 实测 `horizonMs ≈ 5.5s`。

- **8s 视界不可行（已两次证伪）**：视界 8s 时游标贴到 8.5s，推给设备的内容超出其队列容量
  （两台设备实测 `maxQueueMs=4163ms`）⇒ 设备直接丢弃 ⇒ `inQMs=0`、`late` 暴涨
  （真机 iEAST `cursorVsNow=8494 / horizonMs=8500 / inQMs=0 / late=17006`，`server.ts:1484-1493`）。
- **也不能无限收**：取 5s 的依据是「视界必须 > 设备目标缓冲 3.5s + ring 存货 1.5s」，
  否则游标一贴视界，投递速率恒等于消费速率（1.0x），设备缓冲永远停在首灌水平
  （真机 `inQMs` 卡 1575 不涨、`ring` 空、`budgetMs` 想补但无货，`server.ts:1492-1493`）。
- 视界与「泵背压上限」共同决定接续上限，见 A-6。

### A-6 接续上限 35s → 45s（与结构深度同源）

`BRIDGE_CONTINUITY_MAX_WAIT_US` 缺省 **45000**（`sendspin/constants.ts:148`）。
依据 = 泵背压上限 `PUMP_LOOKAHEAD_DEFAULT_US` 30s（`sendspin/contentDemand.ts:95`）
+ 投递视界 ≈5.5s ≈ 35.5s：曲末游标**天然**领先墙钟这么多，阈值取 35s 就等于「每次换歌都被否」。
240 实测曲末 `差=35317ms` vs 旧值 35000ms ⇒ 每首重建时间线、水位做薄到 1.1s
（接续正常时段实测 2.6s）。取 45s 留约 10s 余量。
**纪律：改 `PUMP_LOOKAHEAD_DEFAULT_US` 或投递视界，必须同步复核此值。**

### A-7 新增诊断日志（桥侧）

| 日志 | 出处 | 读法 |
|---|---|---|
| `bridge-window-dead dev=… reason=content-beyond-horizon\|no-frame-in-window cursorVsNowMs=… tailVsNowMs=… horizonMs=… firstCandVsNowMs=… oldEp=… ringFrames=… group=…` | `sendspin/server.ts:1620-1626` | 环里有本代内容、这一拍**零帧**投出 = **桥断粮在父侧的唯一直接证据**。`content-beyond-horizon` = 内容尾跑到视界之外（时间线被锚到墙钟之后）；`no-frame-in-window` = 内容在窗口下沿之前（游标/水位推过了内容）。只读诊断，不改投递行为，节流与 `bridge-servo` 共用（≤1 行/2s/设备） |
| `[anchor-content] dev=cold\|warm contentVsNowMs=… minSafeMs=… finalLeadMs=… picked=shared\|now+lead` | `bridgeSession.ts:746-752` | 起播锚点实际取值；`picked=shared` = 吃了组锚点登记册 |
| `[anchor-content] dev=… no-first-frame -> fallback now+preheatMs=…` | `bridgeSession.ts:755-758` | 未收到首帧时的预热回退 |
| `[ring-diag] dev=… pull#N n=… buffered=…（帧） bufferedMs=… inQMs=… budgetMs=… prefilled=… pushed=… dropOld=…` | `bridgeSession.ts:1564` | 子进程水位伺服；`bufferedMs=0` 且 `budgetMs≈1950` = 供需 1.0x、无货可追 |
| `sendspin 接续承诺撤回(ring 将被清空,放弃 contig 锚点) committed=… next=…` | `streamEngine.ts:1155-1160` | 本曲 ring 即将被清，泵放弃 contig |
| `sendspin 接续承诺被时间窗否决: 尾=… now=… 差=…ms song=…` | `streamEngine.ts:2033-2038` | 曲末跳过排空但窗口不过（`差` = waitUs） |
| `sendspin 曲末排空跳过:接续下一首 continuity=1 next=… endUs=…` | `streamEngine.ts:2044` | 承诺 granted 的第一手证据 |
| `[Sendspin][continuity] group=… song=… interrupted=… continuity=… keepPrefetch=…` | `playerCore.ts:514-517` | 起播侧最终结论（`interrupted` 已含 `!naturalEnded`） |
| `sendspin timeline anchored: base=… contig=… continuity=… lastEnd=…` | `streamEngine.ts:1638-1642` | `contig` 有值 = 接续落地 |
| `bridge-generation group=… gen=… reason=track continuity=1 keep=queue,epoch,watermarks` | `server.ts:1011` | 桥侧按接续换代（不发任何边界消息） |

**同链四级一致判据（旧称「三级」，实际四处落点，缺一不成立）**：
`曲末排空跳过 continuity=1` → `[Sendspin][continuity] continuity=true` →
`bridge-generation … continuity=1 keep=queue,epoch,watermarks` → `timeline anchored contig=<end> continuity=true`。
任何一级出现 `continuity=false` / `contig=null` ⇒ 这次换歌没接续，按 A-3 的断粮链排查。

### A-8 口径纠正：`inQueueMs` **不是**缓冲深度

| 曾经的用法 | 错在哪 | 正确口径 |
|---|---|---|
| 把 tick `inQueueMs` 当缓冲深度目标调参 | 里面含**对齐器补入的静音**在设备队列里排队：历史「缓冲 2.6s」中 `insertedFrames=117866`（≈2.67s）就是这部分 | 真实出音提前量看 **`deltaUs`**（历史 2.06s / 当前 1.56s）；`driftUs=0` 表示时间线对齐 |
| 「forceNow 下抬 lead 能换缓冲」 | 设备「到包即播」，lead 拉长**不转化为缓冲**（cold lead 3s 时 `deltaUs` 仍 1.56s） | lead 只买「内容完整、不吞开头」，不买深度 |
| 「`bufferedMs=0` 说明父侧投得不公平」 | 父侧投递实测就是 **1.0x**：15s 窗口 `pushed` 增量 600 块 × 25ms = 15s，供需平衡 ⇒ drain 无货可追（`budgetMs≈1950`） | 先看 `pushed` 增量与 `inQMs`，再谈补偿 |
| 把 `queueMs` / `maxQueueMs` 当设备队列 | 那是**桥内待发队列**；设备侧 RAOP 发送队列是 `inQueueMs`（`inBytes`） | §10.6 表的口径不变，两把尺子别混 |

### A-9 铁律（不可协商，违反即复发）

1. **同组不同成员的投递视界必须完全一致**，禁止按成员补偿分叉。`c4190985` 曾给负补偿设备
   （iEAST −500ms）按 `|shift|` 加视界，随即被 `53f7c8c2` revert：现场 `newgenSkip` 7~9 万帧、
   `cursor-jump` 31 次。
2. **投递窗口 `lo` 不可放宽**（`server.ts:1179` 计算、`:1189` 跳过）：允许更旧内容继续投
   ⇒ 设备判 late 更多，方向相反。
3. **`bridgeDeliveryShiftUs` 在 sync 组时间线开启时恒 0**（`server.ts:1798-1802`），
   成员补偿只落在桥会话锚点（`airplay/control.ts:406` 的 `bridgePrepare.anchorShiftUs`）。
   旧行为「把 shift 同时塞进窗口与戳」会让同内容帧到不同成员的墙钟整体平移 ⇒ 抓包判据不成立。
4. **父侧不做水位伺服**（`server.ts:1551-1556`）：父侧只把 ring 填到投递上沿；水位由子进程
   `startRingDrain`（`bridgeSession.ts:1495`）按**设备侧 inQ** 伺服。旧「父侧按 backlog 伺服」
   会与子进程打架：父侧灌 2s → 子进程只喂 105ms → 父侧 `due=0` → 子进程排空 → 父侧又灌 2s，
   真机 `inQueue` **875↔5650** 振荡 ⇒ 可闻卡顿。

### A-10 数据基线（判「是否需要优化」用）

- 有效基线时段：**15:41~17:18**（未改动版本），iEAST `late` **0.33/min**、HiVi **0.71/min**。
- **17:18~18:10 是已知断粮故障期**（`late` ≈20/min、`silenceChunks=2140`），
  **不可作为基线**，也不可拿来和基线时段做「优化前后」对比。
- 对账前先对齐时段与代次（`gen`），否则比出来的是两套不同故障的差值。


## 2026-11-25 未发布增补(自愈三级分级 + 防御自愈对齐 MA + 传输守卫)

> 修复链 13 commit(fix/start-seek-cursor-seed 分支,fe07ad43…0cefbbeb,已随 v4.15.2 发版;本段增补内容随 v4.15.3 补齐)。
> 背景:死锁兜底重锚(6e47da5c)真机暴露三处次生缺陷 —— 非接续换代裁头(缺陷 B)、
> splice 残留口径低估致 MUZO 族时戳域整体错位、起播空窗 late 暴涨无自愈。
> 全部对齐 MA music-assistant airplay provider(sendspin_bridge.py)实现,**凡对齐处
> 代码必带出处注释**(铁律)。

### B-1 三级自愈分级(本守卫,MA 无对应机制 —— 补充层)

守卫:设备「积压 0 + 父侧仍在投 + 内容充足(组在播)」连续 40 tick(≈10s) ⇒ 按档位动作:

| 级 | 动作 | 执行体 | 触发条件 |
|---|---|---|---|
| 一级 | retime:平移 RTP↔NTP 映射(`rebuildForShift`,reason=`late-selfheal-retime`) | 桥子进程 | shift ≤ 10s 门;shift=0 = 桥自估裁决 |
| 二级 | lightRestart:清锚点/对齐器/首帧时戳 + `player.flush()` 重锚,**绝不 reconnectRaop**(MA `:640-693` _restart_transport 形态,socket 仍 warm) | 桥子进程 | 一级未奏效 / shift 超 10s 门 |
| 三级 | `bridge-late-selfheal-exhausted` error 留痕,交上层摘桥 | 无(只留痕) | 二级后仍 starving |

- shift 估计:sendspin 侧 armed 时刻记 `bridgeLateAtArmed` 基线,触发时
  `lateDelta × BRIDGE_RAOP_FRAME_US(7980µs)`;**桥侧自估二次核对**
  (`lastRetimeLateTotal` 基线防重放),两侧任一侧无证据即 skip(禁止猜测当实测)。
- 量级门 `BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US = 10_000_000`(与桥侧自估钳同值):
  retime 只救轻错位;超门直接二级(240 真机 01:05 实证 29s 错位 retime 救不动)。
- 冷却 `BRIDGE_TRANSPORT_RECOVERY_GUARD_MS = 30s`(对齐 MA :1481-1490 防抖语义);
  设备恢复健康且距上次动作 >30s ⇒ 档位复位(下次事故从头一级试起)。
- 真机闭环(02:17 R2 轮):armed → 一级(桥自估 10.2s 超门 skip)→ armed 再到 →
  二级 light-restart → **inQ 0/late 4030 ⇒ 4950/late=2**,全链秒级拉回。

### B-2 死锁兜底量级门(`BRIDGE_REBASE_SHIFT_MAX_US = 16_000_000`)

`recoverStartSeekDeadlock` 按量级分派:
- shift ≤ 16s ⇒ 整环前移(原方案;《燃》15s 场景真机+测试已验证有效,14:45 shift=6.5s 同路径成功);
- shift > 16s ⇒ `mode=light-restart`:旧代内容作废 + 泵打戳偏移接回投递下沿 +
  `stream/clear`→重宣告 + BOUNDARY{seek}(01:05 事故实证 shift=29s 整环前移会环空
  `no-frame-in-window` + offset 累计 -31.8s;02:16 真机 shift=34.9s 走本路径**无 offset 失控**)。
- 注意:01:05 崩坏另有游标覆盖 bug(2624cc30 已修)叠加,门值真机复采后可再校准。

### B-3 传输守卫(验收10,MA :1481-1490 + :1196-1219)

- `BRIDGE_REJOIN_ATTEMPT_MAX = 2`:尝试用尽 ⇒ 放弃(`raop rejoin attempts exhausted`)。
- 30s 恢复守卫:上次恢复后 30s 内再死 ⇒ 放弃(`died again within 30s`)。
- 统一闸 `transportGiveUp` 挂 `scheduleRaopReconnect` 与 `reconnectRaop`(看门狗直调
  同闸);放弃态 = 停止调度 + error 留痕 + 现场保留;复位 = 新 BridgeSession 或编排侧重建。
- `lastRecoveryAtMs` 单写点:`reconnectRaop` 成功路径(看门狗 TEARDOWN+重锚最终也走
  它,两路天然汇于一点 —— 实现关键边界,漏掉则真实断网场景守卫永不触发)。
- 退避间距 5s/30s ±20%(`computeBridgeBackoffMs`)与 MA `BRIDGE_REJOIN_ATTEMPT_DELAYS=(5,30)` 一致。

### B-4 splice 口径修正(2026-11-24 22:45 iEAST 错位 2.7s 的直接根因)

`planBridgeAnchor` 抬 lead 的残留口径从「RAOP 发送队列 inBytes」扩为
**inBytes + 已编码待发 outBuf**(MA 的 flushed_head/`audio_pending_ms` 同义):
残留被低估 ⇒ 指令落点落在设备尚未排完的音频之前 ⇒ splice 型固件(2017 MUZO 族)
忽略换锚 ⇒ 时戳域整体错位(真机首拍即偏 +264ms,非慢漂移)。余量常量化
`BRIDGE_SPLICE_LEAD_MARGIN_US`(对齐 MA `AIRPLAY_SPLICE_LEAD_MARGIN_MS`),并入
单一 floor/ceiling 夹紧;诊断 `ev:"anchor-splice"`(residualUsMs/spliceFloorMs/finalLeadMs/shared)。

### B-5 组级锚点同源(MA "the Sendspin timeline is the group's, never the bridge's to set")

`BridgeGroupAnchorRegistry` 携带组级 lead(`publish(gen, anchorUs, commandedLeadUs)` /
`peek → {anchorUs, leadUs}`,首规划者获胜);后到者做
`max(shared, now + max(minSafe, keepQueueTail))` 夹紧 —— 组锚不击穿本设备 splice 下限,
也绝不吞新头。档位诊断 `ev:"group-anchor-floormiss"`(sharedAnchorUs/finalAnchorUs/
raisedUs/sharedLeadUs)。真机:换代后两台 publish 锚点差 <1ms(修复前 250ms 分裂);
`bridge-start-seek` 种子两台 `cursorSeedVsNowMs` 恒等。

### B-6 其它防御对齐(全部带 MA 出处注释)

- **STALLED 姿态**(MA :903-911):设备 timing 未就绪 ⇒ warning `clock-stalled` +
  anchoring anyway,不阻断锚定;逐锚定周期重臂。**N-A 根因锚点**:真机每轮起播
  命中(双台 timingCount=0)= 起播空窗根因=设备时钟域未同步;深层修复方向 =
  锚定前等 timing 就绪或抬高锚点(对齐 MA `AIRPLAY_CLOCK_READY_LEAD_MS`,待办)。
- **hold 上限不叠 MA 层**:MA `_held_chunks` 45s/4000(锚点永不落定防积压)被本仓
  `onReceiveOverflow` 2s 裁旧保新结构性排除,双层丢帧策略会打架 —— 只注释出处+断言。
- **静音垫共享块**(MA SILENCE_BLOCK :118-124):大洞补静音按 1s immutable 块切片,
  峰值分配从「洞大小」降为 1s。
- **warm grace**(`BRIDGE_WARM_GRACE_SECONDS=4` 仅作语义锚点):本仓生命周期
  「保活直到显式 stop」严格长于 MA 4s,不引入 4s 定时拆除(会拆掉可复用会话)。
- **传输死亡判定纪律**(MA `_transport_lost` :1448-1472):clean end(自然曲末/
  手动停止)不判死 —— 自愈守卫加「组在播」判据同源,守卫绝不误伤正常收尾。
- **诊断**:换代重启分支补 `ev:"boundary-reanchor"`(与 track-reanchor 同字段) ——
  两条等价重锚路径一条 grep 覆盖;`anchor-splice.finalLeadMs` 单位修正(此前 µs 值进 Ms 名)。

### B-7 诊断日志速查(自愈/分级相关,复采 grep 用)

| ev/日志 | 含义 |
|---|---|
| `bridge-late-selfheal-armed` | 守卫到阈值,一级即将触发(带 ticks/backlogMs/deliveredMs/tailVsNowMs) |
| `bridge-late-selfheal-retime` | 一级 retime 请求(shiftUs/lateDelta;shiftUs=0=桥自估) |
| `late-selfheal-retime-skip` | 桥自估无证据/超 10s 门,不平移(让位二级) |
| `bridge-late-selfheal-light-restart` | 二级 lightRestart 请求 |
| `late-selfheal-light-restart` | 桥执行清管线+flush 重锚 |
| `bridge-late-selfheal-exhausted` | 三级放弃留痕(交上层) |
| `clock-stalled` | 设备 timing 未就绪仍锚定(STALLED 姿态) |
| `mode=light-restart`(deadlock) | 死锁兜底超大 shift 走轻重启 |
| `group-anchor-floormiss` | 组级 lead 被本设备 splice 下限抬高 |

| `bridge-gap-fill-autostart` | 投递侧断粮自动启动续静音(治本;上游 endedNaturally 未覆盖的切歌路径) |
| `bridge-gap-fill-stop reason=content` | 真内容到达后自动收工(不持续灌静音) |
| `timelineOffsetUs` 单向累加 | 时间线偏移无界累加(治标钳位经自审回退;靠 v3 填洞 + v4 continuity 洁净门 + v5/v7 LR 换代与泵累计重置断根,见 sendspin F-4/F-5) |


## v4.15.3 桥时间线收尾(v5/v6/v7 + 显示进度,2026-11-25)

承接 B-7 自愈三级分级,本版把「换代 / 轻重启 / 锚点 / 显示」四处时间线错乱一并收口,
全部随 **v4.15.3** 发版;凡对齐 MA 的参数与逻辑处代码均带 MA 出处注释(用户铁律)。

- **v5 LR 后强制换代**:`light-restart` 分支末尾 `bridgeContentEpoch++`,旧帧被
  epoch 过滤、偏移下一拍归零。真机 06:01 实证原地平移丢 6.6s 内容
  (`droppedFrames` +291723、`late` +110,《燃》进度继续走却已切歌)。
- **v6 锚点向首帧靠拢**:`planBridgeAnchor` 从「只降不升」改为向首帧靠拢,
  `>=1.5s` 空洞才抬,上限 `BRIDGE_START_WAIT_MAX_US=30s`(实际受投递视界 5.5s
  限制,永不触顶)。组锚 floor 用抬升前值 `useLeadPreLift`,防止组锚被顶到
  now+4s 失去同源。对齐 MA `sendspin_bridge.py` START 锚定语义(差异:本仓
  以投递视界而非固定等待封顶)。
- **v7 LR 后重置泵累计**:LR 分支置 `deliveredPeak` = now 等价样本数并清
  `deliveredByGroup`(不是清零;清零会让 ts 从 1970 起全过期)。根因:泵累计
  唯一重置点 `resetPushMeter()` 只在新起播路径,LR 从不调 ⇒ 偏移清零后泵仍
  按旧累计(可达 35s)打戳,新帧落未来 ⇒ 再次死锁(06:04 shift 33910→9623)。
- **显示进度视觉停顿(桥路两侧现象)**:音频完全正常,仅进度条在换代/重锚时
  快速停顿又继续。根因在 sendspin 侧 `displayDepthMs = cursor - now` 的突变
  (见 sendspin F-5);桥侧不改协议,只依赖 `displayDepthMs` 限速跟随消除视觉停顿。

**`droppedFrames` 语义(勿再误判)**:统计 ts 早于内容锚点的帧被裁/跳 = **旧曲尾
未播完部分**,不是新曲开头丢帧。判据是 `contentVsNowMs > finalLeadMs` 且
`newgen-skip` 两台一致;锚点越靠首帧 dropped 反而越大(旧曲尾落入锚点前更多)。
## v4.15.6 增补(倍速热切换时桥侧零改动的原因,2026-11-25)

服务端改倍速已改为**泵内热换解码窗口**，不再整泵重建（机制见 [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) 的 v4.15.6 增补）。**桥侧一行代码都没改**，理由如下：

- **时间基不变**：`bridgeSession.ts` 的 `targetFrames = round((tsUs − A) × rate / 1e6)` 里 `rate` 是**采样率**（48k 常量），不是倍速。`atempo` 不改变输出采样率 ⇒ 这条线性映射在变速前后**完全不变**。桥是「按 tsUs 到点投递 + 漂移对齐」，不是「收即发」。
- **样本流连续**：换源只换「解码哪个窗口、按什么速度解」，对桥来说 PCM 样本仍是一条连续序列。
- **不得下发新 `bridgeSpec`**：换速**绝不**重新 `syncGroupBridges` / 重算锚点 / 重新 hold chunk，否则桥重锚即为断点。
- **不得让 `notifyBridgeGeneration` 被调用**：靠泵内独立的 `rateSeq`（与 `epoch` / `timelineReseed` 严格分离）保证。一旦 `epoch` 或 `timelineReseed` 变动，桥会收到 `reason=track` / `rehost` ⇒ BOUNDARY ⇒ 断点。
- **不得发 `stream/start|clear|end`**：撤回已投给桥的旧速率 PCM 只有 `stream/clear`，而「发 clear」正是断点的定义。

**成员延迟补偿仍然正确**：`pushAudio(e.data, e.tsUs - ahead + shift)` 中的 `ahead` 是**时间量（µs）**、**每帧独立施加**。变速不改变采样率 ⇒ 补偿量语义不变；换源后新帧走同一 ts 接续源 ⇒ 不二次补偿、也不漏补。

**语义边界**：无缝 ≠ 立即。已投给桥的旧速率 PCM 不可撤回，真正变速时刻 = 推送前沿那个 `tsUs`，听感延迟 ≈ 该成员推送提前量（`send_ahead` 800ms 起 / 桥按成员延迟表）。组内所有成员在**同一 ts** 变速，不是依次变速。

**真机验收**（240「全屋」= 纯 AirPlay 双桥组，iEAST_7334 + HiVi H5MKII，1x→1.5x 与 1.5x→1x 双向）：

| 指标 | 改速前后 | 旧路径对照 |
|---|---|---|
| `inQueueMs` | 2650~2675 → 2675~2725 | 2725 → **1200**（塌一半） |
| `realigned` | 19 → **19**（不变） | 80 → **180**（+100 次强制重对齐） |
| `droppedFrames` | 220388 → **220388**（不变） | +30 万 |
| `skipFrames` / `insertFrames` / `late-drop` | 全 0 或不变 | — |

无 `bridge-start-seek`、无 `newgen-skip`、无 `reason=track`；`ffmpeg` 侧只剩一条解码进程且 `atempo` 正确。HiVi（2017 MUZO 老固件）**未出现自行重同步**。

⚠️ 前提：若将来引入**非 48k 输出或按倍速改采样率**的方案（"省带宽"思路），上述线性映射与时间量语义会同时失效，本节结论随之作废。

## v4.15.8 增补(混合组也能裁环了:桥侧仍然零改动,2026-11-25)

v4.15.6 增补的前提是「混合组不裁环」，所以桥那 30s 前瞻与直连成员一致。v4.15.8 引入逐成员投递闸后，
混合组**也会**裁环，但桥的语义没有变：

- 裁上界取 `min(桥投递游标 B, 最落后直连成员实收前沿 D)`；`B` 仍是「已经变成 `pushAudio`、发往设备的最远位置」。
  桥没取走的内容（`[B, tail]`）桥从未见过 ⇒ 丢弃对桥无损。
- `trimRingAfter` 同时把各设备 `bcCursor` 钳到 ≤ cutUs（**只钳不删**）：桥下一次从这个点继续取，
  既不重复也不跳。
- 桥的内容代次 `gen` 不变：换源仍**不**调 `notifyBridgeGeneration`（v4.15.6 约束保持不变）。
- 收益：混合组改速从「等 30s」降到「约 5s」（5s 档实测 4.9s）。240 实测桥侧 `realigned` 85→104
  （两次改速累计 +19，属裁环后的正常重新对齐）、`silenceChunks=0`、`loss*` 全 0、`inQueueMs=2575ms` 稳。

⚠️ 前提不变：`targetFrames = round((tsUs − A) × rate)` 里的 `rate` 是**采样率**，不是倍速。
若将来引入按倍速改采样率或非 48k 输出，本文两节结论同时作废。


## v4.15.9 增补(曲中静音根治:泵侧零阻塞 I/O + 断帧两级,2026-11-26)

### 症状与定性

真机(240 + HiVi H5MKII)`airplay 播放过程中` **每首歌都出现一次可闻静音**(2~5s),
位置在曲中偏后 / 切歌交界。此前 D1(曲末续静音)已由方案 A 修复,本节是**另一个独立缺陷**。

### 根因链(四段,缺一不成灾)

| # | 环节 | 证据 |
|---|---|---|
| ① | 曲末 `next-prefetch` 调 `resolvePlayableRow(next)` → `resolvePreferredSong` → 逐候选 `probeLocalSourceOk` | 日志 `[resolve] ... (local-probe-ok) ms=636 / 1343 / 2164 / 3510` |
| ② | 该链路里 `existsSync` 是**同步** stat。15 万首跨挂载点冷 stat 0.6~3.5s(最坏 14.4s) | `[loop-lag] lagMs=3510` 与 ② 的 `ms=` 一一对应;CPU 采样 utime <0.15s ⇒ 是 I/O 阻塞不是死循环 |
| ③ | sendspin 泵是**单线程**:同步 stat 期间 250ms 投递定时器与 `bridge-servo` 的 2s tick **一起饿死** | `bridge-servo` 心跳断档 5.3s(本应每 2s 无条件一条) |
| ④ | 桥侧 `checkStalls` 2s 无帧 ⇒ `onLinkStall()` ⇒ `flush()` + 清 `aligner/anchors` ⇒ `pull()` 返回 null ⇒ producer 结束 ⇒ `scheduleRaopReconnect("stream ended")` | `[bridge-server] stall: no frame for 2000ms` → `[airplay-bridge] link stall` → `RAOP FLUSH ... endedBy=stopped` |

**致命放大器**:HiVi(2017 MUZO 固件)收到即播,不吃 RTP 时间戳 ⇒ `queueMs` 稳态只有
**193~201ms**(上限 1475)。即设备侧只有 0.2s 抗抖动能力,而阈值是 2s —— 结构性必然误杀。

### MA 对照(为什么我们这么严重)

- MA `SendspinBridge._on_audio_chunk` 是**纯回调**,不做任何解析/探测;PCM 走独立 CLI 进程 stdin。
- MA 只有 **CLI 进程真的退出**才判 `transport_lost`;短暂无数据时设备继续播自己的缓冲
  (`MAX_DEVICE_BUFFER_SECONDS = 8.0`)。
- 我们把「2 秒没帧」当成「传输死亡」,把上游 0.2s 抖动放大成整条 RAOP 会话重建(2~5s 真空)。

### 修法(两条,分别对应 ①② 与 ④)

**① 泵内零阻塞 I/O** —— 音频泵进程只喂 PCM,决策链不得出现同步 I/O:

| 位置 | 改动 |
|---|---|
| `utils/localSourceProbe.ts` 本地 `l:` 分支 | `fs.existsSync` → `await fsp.stat`(libuv 线程池;await 期间泵循环照常跑) |
| `services/source/resolveAudio.ts` ★0 硬短路 | 同上,`existsSync` → `await statAsync`;语义不变(stat 通过即硬事实可播,不查缓存) |

负缓存精度同时修正:只有 `ENOENT/ENOTDIR` 才写 5 分钟负记忆,挂载瞬时抖动(`EIO/ESTALE`/超时)
不再把就在盘上的歌判死。

**② 断帧两级** —— 断帧 ≠ 传输死亡:

| 级别 | 常量 | 行为 |
|---|---|---|
| 一级(告警) | `BRIDGE_STALL_NO_FRAME_MS = 2_000` | 只 warn + `onStall({fatal:false})`;**不断流、不 flush、不清锚点**,数据回来按原 `tsUs` 无缝续上 |
| 二级(判死) | `BRIDGE_STALL_FATAL_MS = 15_000`(新) | `onStall({fatal:true})` ⇒ 原路径:`flush()` + 清锚点,等 `BOUNDARY{rehost}` 重锚 |

取值依据:已观测最长泵内空档 5.3s,留 3 倍余量。`handleFrame` 收帧即复位两级标志,
所以「抖动→恢复→再抖」每次重新计时;`stallFatal` 保证致命只上报一次。

⚠️ `stallAfterMs` 单独降到 2s 以下不会再造成断流(只是告警更密),但**不要**把它当判死阈值用。

### 真机验收(240,同设备同曲目)

| 指标 | 修复前 | 修复后 |
|---|---|---|
| `[bridge-server] stall` | 每首 ≥1 次,紧随 `RAOP FLUSH` + 重连 | **0 次**(420s 窗口内) |
| `bridge-servo` 心跳间隔 | 断档 5.3s | **max 2.25s**(2.0s 周期 + 250ms 投递定时器相位) |
| `[resolve] ms=` | 636 / 2164 / 3510(且各自对应一段静音) | 3 / 1343(慢仍然慢,但**不再冻结泵**) |
| `queueMs` | 194~217(被抽干) | 193~201(稳态,HiVi 收到即播特性) |
| `bridge-drain-fill-skip` | — | `reason=covered holdMs=4784 remainMs=30049`(方案 A 仍生效) |

⚠️ 本节只解决「上游停顿」。HiVi 的 `queueMs≈200ms` 是设备固件特性(收到即播),
**不是**可调参数;若将来换吃缓冲的设备,该值会自然抬到秒级,抗抖动能力随之提升。

## v4.15.10 增补(曲末接续精度:跳过排空必须验证「预取真的接住曲末」,2026-11-26)

### 症状

用户报「O' Holiday 曲末出现空洞」。库内确认 `68e89e48-e4c9-4fbf-b2f7-6b7f09acc97d`
= O' Holiday / Ellem / 185s / `type=web`(天翼网盘 WebDAV 源)。

### ms 级时间线(CST)

| 时刻 | 事件 | 间隔 |
|---|---|---|
| 22:27:22.462 | `曲末排空跳过:下一首预取已就绪` ← **泵立刻收工** | — |
| 22:27:26.488 | `auto-advance` | +4.026s |
| 22:27:28.992 | `[cast] 起点 idx=3186` | +2.504s |
| 22:27:29.014 | `起播 protocol=raop warm=true`(cast 21ms) | +0.022s |
| 22:27:30.149 | `ev:"stale" reason=seek staleFrames=153777`(≈3.49s 音频) | +1.135s |
| 22:27:30.151 | `RAOP FLUSH` | |
| 22:27:32.99 起 20ms 内 | `realigned` ×118,`drift` 从 −2936.3ms 追到 0 | |

**净空档 22:27:22.462 → 22:27:29.014 = 6.552s**。当时设备侧 hold ≈4.7s ⇒ 可闻空洞 ≈1.8s;
FLUSH 又把已排队内容清掉,实际扩展到 ~3s。

### 根因

「预取已就绪 ⇒ 跳过曲末排空」这条捷径的成立前提是**预取帧真的接住曲末**。实测:

```
预取帧 startTsUs = 474125916164
曲末游标         = 474098241164
差               = 27,675,000us = 27.675s      ← 接不住
```

同时判据写成 `!this.prefetch` 才置 `continuity=false`,于是起播走了完整 cast 路径
⇒ 6.5s 真空 + FLUSH + 118 次 realign。

### 修法

```ts
// streamEngine.ts
export const BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US = 1_500_000;   // 1.5s
const canSkipDrain = this.prefetch != null
  && Math.abs(prefetchBoundaryGapUs) <= BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US;
// 不满足 ⇒ 落回已验证的 covered 排空路径,并告警:
// sendspin 曲末预取未接住曲末:gap=27675ms 容差=1500ms ⇒ 不跳过排空
```

取值依据:正常接续时预取帧与曲末游标的差在 100ms 量级;1.5s 留 15 倍余量,
又远小于一次真实切歌的空档(6.5s)。

### 对照:健康路径长什么样(22:38,修复后)

| 时刻 | 事件 |
|---|---|
| 22:38:31.364 | `曲末排空:纯桥组,排空量按桥投递上界钳制 34827ms → 8000ms` |
| 22:38:39.372 | `bridge-drain-fill-skip reason=covered holdMs=4786 remainMs=30041` |
| 22:38:44.132 | `auto-advance`(设备正好播完缓冲,+4.76s ≈ holdMs) |
| 22:38:44.157 | `起播 protocol=raop warm=true`,`cast 完成 22ms` |

无 stale、无 FLUSH、无 realign 风暴——设备一直在播,听感连续。

### 观测口径(本节新增硬约束)

- `docker logs -t` 打印 **UTC**;本文与用户听感一律 **CST = UTC+8**。
- `docker logs --since <裸时间>` 按**容器本地时区(CST)**解释,`--since <时间>Z` 才是 UTC。
  实测:`--since 2026-11-26T14:34:35` 取到的是 06:34:35Z 起的日志(差 8 小时)。
  **分段统计一律带 `Z`**,否则会把修复前后混算。

### 完整判定流程

五条独立缺陷(D1 曲末灌静音 / D2 泵内同步 I/O / D3 断帧即判死 / D4 负缓存 / D5 曲末接续不校验)
的取证、误判清单与可复现命令,见
[曲中静音与曲末空洞-判定全流程-20261126.md](./曲中静音与曲末空洞-判定全流程-20261126.md)。

---

## v4.15.11 增补:下一首预解码整体删除(2026-11-26,方案 B)

### 为什么删

曲末原本有三条路径,真机(240)全天统计给出决定性对照:

| 路径 | 次数 | 6s 内触发 `bridge-start-seek new-session-first-delivery` |
|---|---|---|
| 预取接住曲末 ⇒ 跳过排空 | 40 | **35(87.5%)** |
| 接续跳过排空(continuity) | 272 | **0** |
| covered 排空(桥存量盖住) | 8 | **0** |

预取路径「省 8s 等待」的代价是:泵在设备播完前 1.9s 收工 ⇒ 上游 `auto-advance` 还没 cast
⇒ 新会话首投 seek 丢掉 ~15 万帧(≈3.5s)+ RAOP FLUSH 把设备里 4.7s 存量清掉 + 百余次
realign 追相位。净亏,且是「每首一次」的普适缺陷。

v4.15.10 加的 1500ms 边界容差只挡住了「接不住还硬跳」那 13%,**87% 的正路仍每次付一次 FLUSH**。

### 删了什么

| 层 | 删除项 |
|---|---|
| 泵 | `maybeStartNextPrefetch()` 整个态机、`prefetch`/`prefetchInFlight`/`handoffTsUs`/`keepNextOnRebuild` 字段、曲末容差判定(`prefetchHandlesBoundary`/`BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US`)、`nextTrackPrefetchEnabled()` 与 `MF_BRIDGE_NEXT_TRACK_PREFETCH` |
| 组 | `pushBridgePrefetch()`、`dropBridgePrefetchFrames()`、`lastPrefetchFrames`、`keepTail`(保住上一代曲尾)、`notifyBridgeGeneration` 的 `prefetched` 参数 |
| 接口 | `GET/PUT /v1/sendspin/bridge-prefetch`、`bridgePrefetchConfig.ts` |
| 前端 | 音频页「下一首预解码」开关卡片 + 双语文案 |
| CI | `sendspin-guard.yml` 的 P6 由「守护开关在位」改为「守护不得复活」 |

### 删后的曲末路径(只剩两条,且都实测干净)

1. **接续(continuity)**:自然换歌,新曲首锚在上一曲时间线尾,不换代/不清队列/不发 BOUNDARY。
2. **covered 排空**:等设备播完存量;桥已有足够投递水位时零灌静音
   (`bridge-drain-fill-skip reason=covered holdMs=…`)。

换代侧相应简化:不再有「保住旧曲尾」的 `keepTail` 分支,非接续边缘**恒走**
「清水位 + bulk 回填」(无预取时保队尾会在旧尾耗尽后直接断粮);
切歌垫片回到暖/冷动态挡(不再有 `padUs=0 reason=prefetched`)。

### 影响面

- **纯桥组(单机桥 + 群组桥)**:预取同时覆盖两者(判据是「纯桥组」,不分单机/群组),
  删除后一起消失。
- **混合组(桥 + 直连成员)**:本来就不预取(ring 未来帧会被直连成员实时消费 ⇒ 内容重复),
  **行为零变化**,仍是 covered 排空 + 水位精算。
- **代价**:每曲多等 ~8s,但设备一直在播(covered 已能零灌静音),听感连续。

### 真机验收(240,重启 23:06:36 CST 起)

| 判据 | 结果 |
|---|---|
| `next-prefetch` / `bridge-prefetch` / `bridge-track-keep` 日志 | **0 / 0 / 0** |
| `[bridge-server] stall` / `link stall` | 0 / 0 |
| 真实灌静音(非 covered) | 0 |
| 两个曲末边界(23:10:41、23:12:34) | covered 零灌静音 / continuity 接续,**均 0 FLUSH、0 seek** |
| `servo` 最大间隔 | 2251ms(周期 2.0s + 相位 0.25s) |
| 仅有的 2 次 FLUSH | 23:06:50~53 冷启动首播(`warm=false`,建会话必需) |


## 2026-12-10 L3-b-2 增补:native AirPlay 传输与桥包装整块删除（control.ts 2326→663 行）

**结论**:本进程不再承担任何 AirPlay 播放传输。RAOP/RTSP 握手、加密 RTP 推流、ffmpeg 解码编排、DACP 音量回写、桥接 prepare/stop、owner 登记、会话表与 fork 子进程，**全部删除**。实际播放由 MA 的 airplay provider（`cliairplay`）承担：它直接拉本进程的 `/rest/airplay/stream` 与 `/rest/membuf`，MF 只「管源」。

### 1. 删除的源文件（6 个，1103 行）

| 文件 | 行数 | 原职责 |
|---|---:|---|
| `services/airplay/supervisor.ts` | 303 | fork 子进程句柄 + `airplaySupervisor.rpc` 主进程镜像 |
| `services/airplay/memberSkew.ts` | 354 | 跨成员出声偏移测量与自动重锚（P1-04） |
| `services/airplay/raopProbe.ts` | 313 | OPTIONS/TEARDOWN 探活 + prepare 重试梯的退避 |
| `services/airplay/bridgeRecovery.ts` | 151 | 桥自愈动作派发 |
| `services/airplay/dataPlaneLiveness.ts` | 146 | 数据面存活/重握手判定 |
| `services/airplay/selfhealExec.ts` | 36 | sendspin 自愈 → control RPC 的转接 |

（L3-b-2 第一步另删 `services/airplay/shutdownTeardown.ts`，111 行。）

### 2. `control.ts` 删除的导出（函数级）

`AirPlayCastOptions`、`ActiveSession`、`sessions`、`sessionSpeedMeta`、`lastCast`、
`noteLocalVolumeCommand`、`toLoopbackAirPlayStreamUrl`、`withPlaybackOffset`、
`hasActiveSession`、`isAirplayBridgeEnabled`、`registerBridgeOwner`、`bridgeOwnerGroupOf`、
`clearBridgeOwner`、`isBridgeOwned`、`bridgeOwners`、`bridgePrepareDevice`、
`bridgeSetDelayDevice`、`bridgeCalibCumulativeUs`、`bridgeNudgeDelayDevice`、
`bridgeSetMemberSkewCorrection`、`bridgeRebuildDelayDevice`、`bridgeReanchorDevice`、
`bridgeStopDevice`、`bridgeDebugReconnect`、`bridgeDebugMarkRecovery`、`bridgeLightRestart`、
`bridgeManualDevice`、`stopSession`、`hasActiveAirPlaySessionForHost`、
`stopAirPlaySessionsForHost`、`stopAirPlaySession`、`yieldSiblingDlnaForAirPlay`、
`startSession`、`runStream`、`buildAp2BridgePayload`、`castViaChild`、`castUnlocked`、
`castToAirPlayDevice`、`getAirPlayMediaUri`、`handleAirplaySessionEnded`、
`ensureAirplayHost`、`pauseAirPlay`、`resumeAirPlay`、`stopAirPlay`、`seekAirPlay`、
`seekUnlocked`、`dlnaPeerOfAirPlay`、`setAirPlayVolume`、`setAirPlayMuted`、
`isAppleAirPlayDevice`、`adoptAirPlayVolumeFromDevice`、`applyVolumeDb`、
`SessionView`、`sessionView`、`sessionViewRaw`、`raopEtForDevice`。

### 3. 保留的读面与准入（本文件现在的全部职责）

- 设备列表与能力：`listAirPlayDevices` / `hasAirPlayDevice` / `isAirPlayEnabled`
  —— 选择器与群组候选的唯一数据源；
- 状态回显：`getAirPlayStatus` / `getAirPlayPeerStatus` —— **纯读面**：
  `playbackState` 恒 `IDLE`、`position`/`duration` 恒 0，音量与静音取持久库值
  （`volumeStateOf`）；播放态由 MA 读面（`services/ma/airplayPeerStatus.ts`）优先提供。
  `trackUri` 恒 `""`。
- AP2 配对：`pairAirPlayDevice` / `getAirPlayControllerId` / `selectAirPlayBridgeProtocol` /
  `isAirPlayHiresEligible` / `isAirPlayMemberSelectable` / `getAirPlayCastGateError`；
- 服务启停：`startAirPlayService`（= 置位 + `startAirPlayDiscovery()`，不再订阅 alive/byebye）
  / `stopAirPlayService`（清内存态 → 移除 peer → 注销 player → 停发现 → 逐个移除设备）；
- `makeProducer` / `killDecoder` 仍从本模块转出（本地播放链路 `services/audio/flow.ts` 在用）。

### 4. 两处语义变更（真机实测驱动，不得回退）

- **DACP 音量回写** → 改为「只确认收到」：native 的
  `adoptAirPlayVolumeFromDevice → 会话 SET_PARAMETER 回声去重 → 写 deviceState` 链路随
  会话删除。MA-Only 下设备音量由 MA 的 airplay provider 自己维护，MF 侧仍必须
  回 200（否则设备会持续重试 DACP）。`dacp.ts` 现只 `log.info(...已确认（MA 侧维护音量）)`。
- **`setAirPlayMuted` 删除** → 它只改本进程的音量态，设备根本不静音（2026-12-10 240
  实测）。`routes/api/peers.ts` 的单机与组内 airplay 静音分支均改为：
  `isMaBackend()` 为 false 时**明确失败**（rejected promise → allSettled 汇总成 502 /
  部分成功），不再假装成功。MA 是唯一真源（`players/cmd/volume_mute`、
  `players/cmd/group_volume_mute`）。

### 5. 设备台账接线（重要回归点）

整文件重建时曾漏掉 `setAirPlayDeviceAccess(...)` / `setAirPlayRuntimeCleanup(...)`
注入块 —— 后果是 `deviceRegistry/airplayRecords.ts` 的 `requireAccess()` 直接抛
「AirPlay 设备台账未接线」，`deleteAirPlayDeviceRecord` / `setAirPlayAlias` /
`setAirPlayDisabled` 全部不可用（由 `tests/airplay/ap2HapCredentials.qa.test.ts` 抓住）。
现已在 `volumeStateOf` 之后恢复该块，且一律用 thunk 包裹（partial mock 不在 import 期炸）。

⚠️ **本文档正文所有指向 `control.ts:296/319/326/356/373/404/826/922/936/1021/1033/1058/1072/1177/1205/1278/1321/1351` 的行号，
以及 §11.1 索引表、D9/B-1/A-3/F-1~F-3/E-3 等缺陷行里的 `bridgePrepareDevice` /
`castToAirPlayDevice` / `setAirPlayMuted` / `airplaySupervisor.rpc` 描述，均已失效**，
仅作历史根因记录保留。桥接 A/V 标定（按成员）在 MF 侧已无实现：`bridgeAnchorShiftUs`
的消费点（`sendspin/server.ts` 投递窗口/时戳位移）仍在，但桥会话本身由 MA 建立，
MF 不再有 `bridgePrepareDevice→anchorShiftUs` 这条注入路径。
