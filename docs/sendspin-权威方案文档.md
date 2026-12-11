# Sendspin 权威方案文档

> ⚠️ **native 已退役（2026-12-10 v5.1.0，v5.1.1 清尾）**：本文描述的 MusicFlow 侧 native 播放实现（`backend/src/services/{airplay,dlna,sendspin}` 三棵子树：RAOP 子进程 / Sendspin 组泵与 pacing / DLNA SOAP 传输 / AirPlay↔Sendspin 桥接环）已于 v5.1.0 整树删除，渲染与组同步现全部由 Music Assistant 承担。**本文仅保留协议语义与历史设计价值，不得据本文排查现行故障**；现行链路口径见 `docs/renderer-plugin-migration-plan.md`、`docs/native删除-阶段二A-引用边与替代方案-20261210.md` 与 `backend/src/services/ma/**`。

## 文档关系（先读这一块）

> **本文件的角色**：**历史协议参考（native 已退役，见顶部横幅）**。Sendspin 协议与组泵（`SendspinGroup`）的**设计依据** —— 连接/编码协商、预填充水位、pacing、音量通道、`pcm:100` 编码分组与晚加入回填全在这里。

**5 份相关文档（都在 `docs/`，链接可直接点开）**

| 文档 | 角色 | 一句话用途 |
|---|---|---|
| [airplay-权威方案文档.md](./airplay-权威方案文档.md) | 历史参考 | AirPlay/RAOP 协议正确做法、airplay 子进程、桥接环（帧格式/锚点/stats）与 AirPlay 侧守卫 |
| [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) | 历史参考 | Sendspin 协议链路、FLAC 链路、ESPHome 设备端配置、多房间组与组泵 |
| [group-权威方案文档.md](./group-权威方案文档.md) | 历史参考 | 群组数据模型与生命周期、选歌硬约束、出流双路、组成员、延迟补偿 |
| [AirPlay1-2与Sendspin桥接-最终实施方案.md](./AirPlay1-2与Sendspin桥接-最终实施方案.md) | **历史方案（Phase 计划）** | 桥接的开发执行版：Phase 0~8 分阶段实施、接口、守卫矩阵、逐轮审计修正索引 |
| [AirPlay1-2与Sendspin桥接落地方案.md](./AirPlay1-2与Sendspin桥接落地方案.md) | **历史方案** | 桥接的调研与落地方案：MA 精要、MusicFlow 现状盘点、Phase 拆解、230 模拟验收 |

> **全链路总入口**：[播放链路与队列流转权威文档-20261114.md](./播放链路与队列流转权威文档-20261114.md) —— 三条时间轴、队列权威与数据模型、各链路起播/切歌/seek、流转矩阵、失败自愈、接口与观测、已知约束。本文的协议细节仍以本文件为准，统辖口径以该文为总索引。

**硬口径**：**历史方案文档不再作为事实来源；任何冲突以三份权威文档为准。** 历史方案文档只保留「为什么这样设计」与「当时踩了什么坑 / 推翻了什么」两类价值 —— 其中的 Phase 条目、行号、字段名一律可能过期。

**三份权威文档的分工边界（排障时先按这张表定位文档）**

| 问题域 | 归属文档 |
|---|---|
| 协议（RTSP / RAOP / AP2 报文、Sendspin 帧与握手配对）、airplay 子进程模型、桥接环（28B 帧 / 锚点公式 / `stats` 判据） | [airplay-权威方案文档.md](./airplay-权威方案文档.md) |
| 设备协议（Sendspin 连接 / 编码协商 / 预填充水位 / pacing / 音量）与组泵（`SendspinGroup.pushFrame`、`pcm:100` 编码组、晚加入回填） | [sendspin-权威方案文档.md](./sendspin-权威方案文档.md) |
| 组成员与命名空间、生命周期状态机、选歌推进硬约束、出流双路（组泵 / AirPlay 桥）、延迟补偿、组验收判据与失败速查 | [group-权威方案文档.md](./group-权威方案文档.md) |

---

> **基线**：文档撰写时 MusicFlow **v4.0.19**（当前发布 **v4.17.0**，2026-11-30；版本号以 git tag 为准，`backend/package.json` 仍为 4.14.33）· 设备侧实测最后验证 **2026-11-30** · ESPHome **2026.9.0** · ESP32-S3-DevKitC-1（Octal PSRAM 80MHz）· 对标 Music Assistant（`aiosendspin==9.1.1`）+ [Sendspin 官方协议规范](https://github.com/Sendspin/spec)
> **文档来历**：合并了仓库里此前 10 份分散的 Sendspin 文档（协议设计 / 实施计划 / 任务交接 / 真机排障 / 踩坑录 / FLAC 专项 / MA 对齐审计 / 多房流式方案 / 联调手册 / 模拟器说明），并以 v4.0.17 → v4.0.18 → v4.0.**19** 三轮真机实测的最新结论为准重写。原文档已归档到 [`docs/archive/sendspin/`](./archive/sendspin/)。
> **怎么读**：**第一～五部分是正确做法，照做即可**；**第六部分是踩过的坑（含被推翻的旧结论），务必别重蹈**；其后是验证方法、MA 对齐、环境与附录。
> **本文是唯一权威**。与归档文档冲突时，以本文为准。

## ⚠️ 2026-10-24 增补：ESPHome 2026.10.x 已切到 Sendspin 1.0.0-rc1（多处结论反转）

固件 2026.9.1 → 2026.10.1（sendspin 组件升 **sendspin-cpp 0.9.3**，实现 **Sendspin 1.0.0-rc1**）后，本文基线（2026.9.0 / 9B 帧）的若干结论**方向反转**。冲突处以本节为准（MusicFlow 服务端已按 rc1 对齐并经真机验证）：

| 项 | 2026.9.0（旧基线） | 2026.10.x（rc1，现行） |
|---|---|---|
| 音频帧头 | **9B**（1B type + 8B ts） | **13B**（1B type + 8B ts + 4B `send_ahead` 大端 μs；`send_ahead` = 加密发送时刻 − 期望播放时刻，打戳须在加密发送前一刻） |
| §坑 A1 | 「13B 会整链无声」 | **方向反转**：新固件里 `send_ahead` 是规范字段；9B 服务端对 2026.10 固件才会每包 `Error decoding FLAC frame: -2` 整链无声。判据不是「谁多谁少」，而是**两端剥掉的字节数必须一致** |
| 配对 PAKE sid | `label‖h‖pairing_index`（aiosendspin 9.x） | `label‖h‖pairing_index‖round`（均大端 uint32；label = `sendspin-pair-pake-v1`）。服务端少 round ⇒ CPace 必 `pairing_code_mismatch` |
| `supported_commands` | hello 的 `player@v1_support` | **挪到 client/state 的 player 对象**（hello 只剩 `supported_formats`/`buffer_capacity`）。服务端须在收到 client/state 时合并，否则音量/静音命令恒不下发（API 仍成功，表象=前端拖了没反应） |
| `client_id` | 取网卡 MAC | **静态 Curve25519 公钥**（43B base64url），跨重连持久；重烧/擦 NVS 才会换 ⇒ 服务端以 **hostname+PSK** 兜底识别同一台设备 |
| 传输加密 | 可选 | **每连接强制 Noise KKpsk2**；未配对访问默认开（`unpaired_access: true` 可直接播放） |
| 音量语义 | — | spec：server MUST NOT 假设重连后音量不变 ⇒ **重连后必须重新下发**（MusicFlow 在 client/state 学到 volume 能力后立即补发权威音量） |
| 服务端版本 | aiosendspin 9.x 对标 | 需 Sendspin 1.0.0-rc1 服务端（MA 2.10.7+ / 2.11.0b4+） |

**配对窗语义（static code）**：`on_open_pairing_window` 在「服务端发起尝试、等设备确认」时触发——在此自动执行 `sendspin.confirm_pairing_window` 即实现零按钮配对；**boot 预开的窗会因服务器断连立刻关闭**，不能只靠 on_boot。窗在配对成功、5 次错码、服务器断连、取消或 5 分钟超时时关闭。配对码每台设备必须唯一（CSPRNG 随机 8 位）。

### ESPHome 2026.10.x 设备配置示例（最新版，已去隐私）

> esp32-player2 / esp32-player-meet 实产配置的合并去隐私版；S3 + Octal PSRAM 8MB + ESP-IDF 5.5.4。引脚按硬件改。

```yaml
esphome:
  name: esp32-player            # ← 按设备改名
  friendly_name: esp32-player
  on_boot:
    priority: -100
    then:
      - media_player.volume_set:      # 可选：空窗期兜底音量（服务端连上后被 syncVolume 覆盖）
          id: speaker_media_player_id
          volume: 20%
      - sendspin.confirm_pairing_window:   # 开机自动开 5 分钟配对窗（与下面自动确认双保险）

esp32:
  board: esp32-s3-devkitc-1
  flash_size: 16MB
  framework:
    type: esp-idf
    version: 5.5.4

logger:
  level: INFO                # DEBUG 级高频日志是实时音频链路的抖动源

web_server:
  port: 80

button:
  - platform: restart
    name: "esp32-player Restart"
    id: player_restart
    icon: mdi:restart
  - platform: template                            # 手动确认配对按钮（设备网页上点，备用）
    name: "esp32-player Confirm Pairing"
    id: confirm_pairing_btn
    icon: mdi:link-variant
    on_press:
      - sendspin.confirm_pairing_window:

api:
  encryption:
    key: "＜你的 ESPHome API 加密 Key＞"
  reboot_timeout: 600s

ota:
  - platform: esphome
    password: !secret ota_password

network:
  enable_ipv6: true
  enable_high_performance: true     # 持续 25ms 一帧的音频流更稳

wifi:
  networks:
    - ssid: "＜你的SSID＞"
      password: "＜你的WiFi密码＞"
  manual_ip:
    static_ip: 192.168.10.xxx
    gateway: 192.168.10.1
    subnet: 255.255.255.0
  power_save_mode: none
  output_power: 20.5                # 别用最低档 8.5：信号弱 ⇒ 设备长时间不读 socket ⇒ 停摆重投
  ap:
    ssid: "Entrance-Media-Player"
    password: "＜AP密码＞"

captive_portal:

psram:
  mode: octal
  speed: 80MHz

sendspin:
  id: sendspin_hub
  task_stack_in_psram: true
  manufacturer: "DIY"
  model: "esp32-s3-player"
  firmware_version: "1.0.0"
  static_pairing_code: "＜每台设备唯一的 8 位数字码，必须带引号＞"
  unpaired_access: true             # 配对稳定后改 false：只允许已配对服务器播放
  on_pairing_succeeded:
    - logger.log:
        format: "Sendspin server paired OK (server_id=%s)"
        args: ["server_id.c_str()"]
  on_pairing_failed:
    - logger.log:
        format: "Sendspin pairing FAILED (server_id=%s, reason=%s)"
        args: ["server_id.c_str()", "reason.c_str()"]
  on_open_pairing_window:
    - sendspin.confirm_pairing_window:   # 服务端一发起配对就自动开窗（零按钮的核心）

i2s_audio:
  - id: i2s_output
    i2s_lrclk_pin: GPIO7
    i2s_bclk_pin: GPIO6              # ← 按硬件改

speaker:
  - platform: i2s_audio
    id: speaker_id
    dac_type: external
    i2s_dout_pin: GPIO5
    i2s_audio_id: i2s_output
    sample_rate: 48000
    bits_per_sample: 16bit
    channel: stereo
  - platform: mixer
    id: mixer_speaker_id
    output_speaker: speaker_id
    source_speakers:
      - id: announcement_spk_mixer_input
      - id: media_spk_mixer_input
  - platform: resampler
    id: media_spk_resampling_input
    output_speaker: media_spk_mixer_input
  - platform: resampler
    id: announcement_spk_resampling_input
    output_speaker: announcement_spk_mixer_input

media_source:
  - platform: audio_http             # 平台名是 audio_http，不是 http_request（§3.4）
    id: http_source_media
  - platform: audio_http
    id: http_source_announcement
  - platform: sendspin
    id: sendspin_source
    buffer_size: 6000000             # §3.2 选型（8MB PSRAM 推荐 6MB）
    decode_memory: psram
    task_stack_in_psram: true

media_player:
  - platform: sendspin
    id: sendspin_group_media_player
  - platform: speaker_source
    name: "Speaker Media Player"
    id: speaker_media_player_id
    volume_initial: 20%              # 空窗期兜底；服务端连上后被 syncVolume 覆盖
    media_pipeline:
      speaker: media_spk_resampling_input
      num_channels: 2
      sources:
        - sendspin_source
        - http_source_media
    announcement_pipeline:
      speaker: announcement_spk_resampling_input
      num_channels: 1
      sources:
        - http_source_announcement
```

---



## 0. 一分钟总纲

把「**服务端推流**」和「**设备缓冲**」当成两个独立系统，它们之间唯一的对接契约是设备在握手时宣告的 `buffer_capacity`（**字节**）。服务端据此算出「最多能提前灌多少秒」：

```
实际预填充水位(ms) = min( 档位, 30 秒(时长上限), 0.6 × buffer_capacity ÷ 实测压缩码率 )
```

- **超出即自动钳制**：档位比设备装得下的更大时，服务端把水位压到装得下的值并打日志说明，**不报错、不拒收**——被压的是「预填充水位」，不是功能失效。
- **想要更深的水位，唯一的正道是调大设备端 `buffer_size`**（容量变大，同一比例对应秒数更多），而不是指望把比例调高。
- 设备**不宣告** `buffer_capacity` 时退回 30 秒上限，行为与旧版本完全一致（向后兼容旧固件）。

六条最容易翻车的铁律（详见第二部分）：

| 铁律 | 一句话 |
|---|---|
| 音频帧头 **9 字节** | `[0x04][i64 大端 μs][data]`，**没有 `send_ahead`**。多一个字节就整条链路无声 |
| FLAC `codec_header` 的 **last 位必须为 1** | 头是单独发的；last=0 会让解码器撞帧同步码，**服务端全绿、设备零报错、就是没声** |
| 时间线**按实际产出**推进 + **绝对时刻调度** | 固定 sleep 会累积漂移；设备 hard-sync 阈值只有 **5ms** |
| 编码**按 `(codec, gain)` 分组**、时间线取 **max-of-累计** | 每成员各建编码器时块相位会错开，「每批取 max」把**并集**当推进量 → 整组卡顿（§2.6） |
| 播中加入成员**必须回填**「还没播到」的音频 | 组游标领先墙钟一整个水位，只发未来帧 → 新成员空等一个水位才出声（§5.3） |
| 编解码**默认 FLAC** | ESPHome 默认偏好就是 `[flac, opus, pcm]`；PCM 是 2× 空口占用 |

---

# 第一部分：架构与职责边界

## 1.1 服务端权威模型

核心模型：**服务端权威播放**。`UniversalPlayer / QueueController / PlaybackTracker` 管理队列、播放状态、自动下一曲、换源/回退/跳过；renderer 插件只做**协议专属操作**。

```
QueueController ── registerSendspinDevice(clientId)
      │  ProtocolPlayer(play/pause/resume/seek/setVolume/pollState)
      ▼
sendspin/protocolPlayer.ts   ── 组/客户端协议操作
      ▼
sendspin/server.ts           ── WebSocket 服务端 + 握手 + 组模型
      ▼
sendspin/streamEngine.ts     ── 解码 → PCM → 按真实时间推帧（驱动 auto-advance）
      ▼
Sendspin 接收端（ESP32 sendspin-cpp / aiosendspin SDK / 硬件音箱）
```

**关键挂接点**：`backend/src/services/sendspin/index.ts#registerServerPlayer`（把就绪连接注册为 QueueController 的服务器权威播放器）。对照基准：`services/player/` 的 `QueueController`、`PlayerController`、`UniversalPlayer`，以及 `registerDlnaDevice` / `createDlnaProtocolPlayer` 的同款用法。

**形态**：仿 **AirPlay** 的「平行子系统 + 薄 renderer 适配器」——`services/sendspin/` 自含服务端（协议 + 流引擎 + 组/时钟 + 配对），`services/plugin/renderers/sendspin.ts` 只是把它暴露成 `renderer` 能力的薄壳。
**理由**：AirPlay 已是「服务端推送」模型并跑自有服务器；Sendspin 同构，对齐最省且已被验证。**外置沙箱插件不可行**——沙箱插件无 Node 能力，不能绑 TCP/WS 监听、不能用 Node crypto、不能跑流引擎；故 renderer 必须是内置插件（同 DLNA/AirPlay）。

## 1.2 模块职责（`backend/src/services/sendspin/`）

| 文件 | 职责 |
|---|---|
| `index.ts` | 装配 / 生命周期：启动 WS + mDNS + 配对存储；stop 关闭全部；fork-aware helper（`sendspinGroupPlay/Stop/Join/Leave`） |
| `server.ts` | `SendspinServer`：bind 38927、连接生命周期、明文期流程、`client/hello` 解析（含 `buffer_capacity`）、`SendspinGroup`（容量钳制、推流计量） |
| `identity.ts` | 静态身份密钥（X25519）生成 / 持久化 / 加载（数据目录 0600） |
| `handshake.ts` | Noise_KKpsk2 initiator，双 suite；Sentinel 回退；配对后 re-handshake |
| `framing.ts` | 加密后帧封装：JSON（type 0）、分片（2/3）、音频块（**9B 头**） |
| `messages.ts` | type0 JSON 收发 + 全角色事件派发 |
| `roles/` | `registry.ts`（`<role>@v1` 注册表、bin id 区间映射）、`player.ts`、`controller.ts`、`metadata.ts`、`artwork.ts`、`source.ts`、`visualizer.ts`、`color.ts` |
| `clock.ts` | `server/time` 应答；`nowUs()`（单调 μs）+ 测试接缝 `setNowUsOverride` |
| `group.ts` / `playerCore.ts` | 组模型、成员、公共 send-ahead、组音量/mute 算法、组播放/加入/退出核心 |
| `stream.ts` / `streamEngine.ts` / `streamSource.ts` | 推流引擎：ffmpeg 解码 → PCM → 逐客户端编码 → 按组公共时钟分块推；`PcmWindow` 流式窗口 |
| `encoding.ts` | opus / flac / pcm 编码器包装（libflacjs asm.js；ffmpeg） |
| `pairing.ts` / `pairingStore.ts` / `pairServer.ts` | 三配对法（码生成 + `StaticCodeGate`）/ PSK store（`pskIdForHex`）/ `SP:` token 编解码 |
| `protocolPlayer.ts` | `createSendspinProtocolPlayer(clientId\|groupId)`：实现 `ProtocolPlayer` 契约 |
| `discovery/mdns.ts` | 通报 `_sendspin-server._tcp`(38927)；监听 `_sendspin._tcp`(8928) |
| `childMain.ts` / supervisor | 常驻子进程 + IPC + 心跳看门狗 + 退避重启（v3.0.34 起；v3.0.39 起改用通用宿主 `services/rendererHost/`） |

## 1.3 端口与角色分工（先把这事钉死）

| 端口 | 归属 | 作用 |
|---|---|---|
| **38927** | **MusicFlow 的 Sendspin server** | 控制 + 音频**共用一条 WebSocket**（刻意避开 MA 的 8927） |
| 8927 | Music Assistant 的 Sendspin server | 同上（MA 用） |
| 8928 | Sendspin client（每台设备自监听） | 服务端主动拨设备时连这里 |
| **6053** | ESPHome **Native API** | 控制面（实体/状态/服务）。**只有 HA、ESPHome Dashboard 连它**；音乐流完全不走这里 |
| 8095 / 8097 | MA Web API / MA Stream Server | 与 Sendspin 无关 |

**38927 与 6053 是互不相干的两套协议。** 别指望 6053 能管音频，也别指望 sendspin 能读设备实体。

## 1.4 三方职责边界（谁管什么）

| 层 | 负责 | 不负责 |
|---|---|---|
| **Sendspin 协议规范** | 定义 `buffer_capacity`（硬字节上限）、`min_buffer_ms`/`required_lead_time_ms`/`static_delay_ms`（对 player 是 REQUIRED）、`available` 门控、服务端可去抖 timing 更新 | 不规定具体秒数；秒数是**服务端算出来的** |
| **MusicFlow 服务端** | 读 `client/hello` 的容量 → 换算安全水位 → 按时间线把压缩帧推出去；保证不越容量；让出事件循环；曲末排空 | 不负责设备的物理缓冲大小（那是设备 `buffer_size` 的事） |
| **ESPHome 设备端** | 宣告 `buffer_capacity`（= 自己的 `buffer_size`）；按时间戳播放；吸收抖动 | 旧固件**不报**三个时序参数（报 0 = 表达缺失，不是真实诉求） |

> 一句话：**协议定契约，设备报容量，服务端算水位。** 三层里任何一层想越界替另一层做主，都会出问题（见第六部分）。

---

# 第二部分：协议链路（正确做法）

## 2.1 连接与握手

```
WS text 明文期:
  C→S client/init {client_id, version:1, suite}
  S→C server/init {server_id, version:1}
  S→C noise/handshake {data: b64url(msg1)}        # Server 恒为 initiator
  C→S noise/handshake {data: b64url(msg2)}
   → prologue = client/init 原文字节 ‖ server/init 原文字节（UTF-8 无分隔拼接，不含 WS 帧头）
切换到 Noise transport；WS binary 帧 = Noise AEAD 密文
  S→C server/hello {server_id, name, version, active_roles, connection_reason}
  C→S client/hello {name, device_info?, supported_roles, player@v1_support, pair_methods, unpaired_access}
  S→C server/activate {activities:[playback|pairing], active_roles?, pairing?}
  → 此后发业务数据
```

握手要点：

- **suite**：`25519_ChaChaPoly_SHA256` / `25519_AESGCM_SHA256`；用**标准 Noise KKpsk2**，不自制标签。
- KKpsk2 pattern：消息1 `[e, es, ss]`；消息2 `[e, ee, se, psk]`。PSK 模式「e 令牌」额外 `MixKey(e.pub)`；`psk` 令牌 `MixKeyAndHash(psk)`。
- 前消息（pre-messages）哈希顺序固定为 **initiator static 先、responder static 后**（与角色无关）。
- msg1 明文 = `{"psk_id","psk_category"}`，msg2 明文 = 字节 `{}`。
- 密钥轮换的 nonce 非随机化：8 字节计数器写在 12 字节 nonce 的**偏移 4**。
- `SENTINEL_PSK = sha256("sendspin-sentinel-psk-v1")`；`psk_id = b64url(sha256("sendspin-psk-id-v1" ‖ psk))`。PskCategory：`lt` / `pr` / `sn`。
- 身份：X25519，43 字符 base64url（无 padding）。`server_id = b64url(server_pub)`，私钥持久化到数据目录，0600。
- **TS 握手已与真实 Python `noise` 库逐字节互操作通过**（`handshake_hash` 完全一致）——核心协议风险已化解。

**三条硬约束**：

1. **`server/hello` 五字段必须齐**：`server_id`/`name`/`version`/`active_roles`/`connection_reason`；`connection_reason` 只能是 `discovery` 或 `playback`，其他值 → **整条 hello 作废**。不要加 spec 之外的字段。
2. **不要等设备回 `server/activate`** —— 真机明确 `Unhandled server message type: server/activate`，永不回；等它 = 15s activation timeout 自杀连接（表现为「每 5~6 分钟重拨一次」的假重连循环）。
3. **30 秒红线**：连接进 nursery 后，握手 30 秒内完不成（卡在 `HELLO_SENT`）即被 drop：`Nursery connection stalled at HELLO_SENT (>30 s), dropping`。此前每次「准时 30 秒离开」都是这个原因，不是对端有另一个 server。

## 2.2 字节级既定事实（勿改）

1. **音频块** = `[0x04][i64 大端 μs][data]`（**9 字节头，无 `send_ahead`**）。
2. **分片类型**：解密后 `plaintext[0]`：`0`=JSON、`2`=MORE、`3`=END（**不是 1**）。首帧 `[2, orig_type, ...payload]`，续帧 `[2|3, ...payload]`。单帧明文上限 `65519`（65535−16 AEAD tag）；首帧净荷 `65517`、续帧 `65518`；重组上限 64 MiB。
3. **bin id 分区**：`0`=JSON、`2/3`=分片、`4`=player 音频、`8-11`=artwork、`12`=source 音频、`16-21`=visualizer。
4. **`server/time`**：`client_transmitted`（回显）、`server_received`（接收时 `now_us()`）、`server_transmitted`（发送时**重新盖章**）。时钟 = `CLOCK_MONOTONIC_RAW` μs。`stream/start|clear|end` 的 `server_transmitted` 亦发送时盖章。
5. **`stream/start.player`**：`{codec: opus|flac|pcm, sample_rate, channels, bit_depth, codec_header?}`。FLAC 的 `codec_header` = `base64("fLaC"\x80 + 3B len + STREAMINFO extradata)`。opus = `codec_header None`，每块一个 RFC6716 包，帧长 20ms（`OPUS_FRAME_MS`）。
6. **seek / 跳曲的流生命周期**：seek 与跳曲**只发 `stream/clear`**（清缓冲继续来块），**绝不**发 `stream/end`；track 切换只 `stream/start` 更新（gapless）；**真正结束才发 `stream/end`**。

## 2.3 编解码协商：默认 FLAC，不要默认 PCM

ESPHome 的默认 codec 偏好就是 `[flac, opus, pcm]`（FLAC 优先），Sendspin / ESPHome 团队认为 FLAC 是这类设备的最佳选择。

| | PCM | FLAC |
|---|---|---|
| 码率 | 48k/立体声/16bit = **192,000 B/s = 1.536 Mbps** | ≈ 0.7～0.9 Mbps（约一半，随曲目浮动） |
| 帧间隔 | 25ms（40 包/秒） | ≈85ms（约 12 包/秒，libFLAC 块编码） |
| 设备 CPU | `memcpy`（极低） | FLAC 解码（S3 轻松） |
| 服务端 CPU | 极低 | 每客户端独立编码（见第七部分对齐项） |

- **正确配置**：服务端插件页 `preferred_codec: flac`；设备端 `codecs: [flac, opus, pcm]`（2026.10.x 真机 hello 实测；服务端 `encoding.ts::OpusEncoder` 已具备 opus 编码能力）。
- **协商顺序**：flac 优先 → pcm 次选。`negotiateCodec` **硬编码跳过 opus**（只从 PCM/FLAC 里选；裸 opus 常被这类客户端拒收，9.x 明确 "only PCM and FLAC are supported"），**永远不要协商到 opus**。
- 键名兼容 `player@v1_support`（9.x 别名）与 `player_support`（老版）。代码见 `server.ts` `negotiateCodec(payload, preferred)`。

## 2.4 `codec_header` 的 last-metadata-block 位**必须为 1**

FLAC 头是**单独**发给设备初始化解码器的，之后设备直接收裸音频帧。若照抄真实流（真实流里 STREAMINFO 后面还有 VORBIS_COMMENT / PADDING，故 last 位 = 0），解码器读完 STREAMINFO 会继续按「元数据块」解析下一段，撞上 FLAC 帧同步码 `0xFF`（块类型 = 127，非法）→ 解码状态机失败。

- **正解**：从实流提取的 header，把块头 last 位**强制置 1**（`out[4] = (out[4] | 0x80) & 0xff`），其余 41 字节仍逐字节取自实流（保留「真实头不会与实流漂移」的优点）。
- **迷惑性极强**：服务端日志全绿、进度照走、设备零报错，但**完全无声**。
- **实证**（同一台设备，两组值仅第 5 字节不同，其余 41B 完全一致，48k/2ch/16bit/block 4096）：

  | 版本 | header 头部 | 第 5 字节 | 结果 |
  |---|---|---|---|
  | v4.0.17 | `ZkxhQ4AAACIQ…` | `0x80`（last=1） | 有声 |
  | v4.0.18 | `ZkxhQwAAACIQ…` | `0x00`（last=0） | **无声** |

  v4.0.17 之所以「有声」纯属**偶然**：它的 `pushFrame` 在 `encode()` 之前就兑现宣告，编码器还没产出东西 → 回落**合成头**（自带 last=1）。详见第六部分坑 B4。

## 2.5 预填充水位 × 设备容量「匹配好」（核心）

档位是**期望水位**，实际水位必须匹配设备宣告的容量：

```ts
// backend/src/services/sendspin/server.ts
export const DEVICE_BUFFER_HEADROOM_RATIO = 0.6;

capacityLimitedPrefillMs(): number {
  const cap = this.deviceCapacityBytes();              // 设备 client/hello 宣告的字节数
  if (cap <= 0) return PREFILL_BUFFER_MAX_MS;          // 未宣告容量 → 退回 30s（兼容旧固件）
  const byBytes = (0.6 * cap / Math.max(1, this.encodedBytesPerSec())) * 1000;
  return Math.max(PREFILL_BUFFER_MIN_MS, Math.min(PREFILL_BUFFER_MAX_MS, Math.floor(byBytes)));
}
```

```
实际水位 = min( 档位, 30s, 0.6 × buffer_capacity ÷ 实测压缩码率 )
```

| 参数 | 来源 |
|---|---|
| `buffer_capacity` | 设备 `client/hello` → `player@v1_support.buffer_capacity`，**单位字节**；= ESPHome 的 `buffer_size` |
| 30 秒 | aiosendspin `PlayerPersistentState.max_duration_us` 默认 `30_000_000`（两道尺独立生效） |
| 实测压缩码率 | 推流中累计「压缩字节 ÷ 音频秒数」，**每首清零**（上一首的码率对新歌无参考价值） |
| `0.6` 余量 | 本仓按**时长**记账（非按真实字节），叠加协议头开销与一帧过冲，按 100% 必踩线，故留 0.6 |

**为什么是 0.6 而不是 100%**（真机 A/B 实证，容量 1.6MB、FLAC 实测 105052 B/s）：

| 占用率 | 钳制后目标 | 设备侧结果（100 秒窗口） |
|---|---|---|
| 100% | 15230 ms | PLAYING 后 **15.30 秒**起连续 `sendspin.player: Failed to send audio chunk`（缓冲满、逐帧拒收）＋ `Lost sync (85352us off)` 风暴 |
| 60% | 9138 ms | `Failed to send audio chunk` = **0**、`Lost sync` = **0** |

`15.30s` 与 `1600000 ÷ 105052 = 15.23s` 吻合。三首不同曲目的钳制结果在**字节口径上恒为容量的 60%**，换算链路自洽。

**档位全集**：`0.8 / 1.5 / 3 / 5 / 10 / 15 / 20 / 25 / 30` 秒（插件页「设备缓冲深度（抗卡顿）」，Web 改完 5s 内生效）。常量：`PREFILL_BUFFER_MIN_MS=100` / `MAX_MS=30000` / `DEFAULT_MS=3000`（`constants.ts`）。

> **⚠️ 档位名存实亡的陷阱**：如果你的 `buffer_size` 装不下想用的档位，档位会被**永远钳到更低值**。要真用上 20/25/30s，必须按 §3.2 调大设备 `buffer_size`。


> **[2026-11-30 实测补充] 混合组的时长钳制口径**：`capacityLimitedPrefillMs()` 取 `max(实测码率, PCM 192000B/s)` 估算。240 真机日志实测「档位 15000ms → 实际 10611ms」（= 3,395,648 × 0.6 ÷ 192000）。字节闸仍用真实压缩字节（2,037,388B）封顶，**不会越容量**，但 FLAC 的时长档位会被低估约 1.8 倍（按 ~107KB/s 应约 19s）。纯 sendspin 组不受此放大影响。判读时不要把 10.6s 当成设备容量不足。

## 2.6 时间线模型：按**实际产出**推进，且聚合口径必须免疫编码器相位

三层，缺一层就会出坑（B15 就是第三层没做对）：

**① 单编码组内**：`ts = 锚点 + 累计实际产出样本 / SR`（**样本精确**，绝不按调度粒度）。
→ 为什么不能按喂入量：编码器攒样期（libFLAC 要攒满 4096 样本 ≈85ms 才吐帧）若把「喂进去但没吐出来」的量算成已播出，时间线会超前约 75ms → 设备报 `Lost sync (75006us off)` → 往音乐里**插静音**补空 → 听感卡顿。

**② 跨编码组聚合**：推进量 = `max(各组**累计**交付样本)` 的**增量**（不是「每批取 max」）。
→ 「每批取 max」在块编码器下会把**并集**当成本批推进（B15）：相位错开时两批共记 8192 而真正上网只有 4096。

**③ 结构上消除相位**：按 `(codec, gain)` **分组编码** —— 同组只编一次、字节与时间戳分发给全组。
→ 同一 `(codec, gain)` 的设备**共用同一个编码器实例**，相位由构造决定一致 ⇒ ②的口径不再有可被相位干扰的余地。`(codec, gain)` 不同（如 FLAC 与 PCM 混编、各设备音量不同）才分属不同组，成本随**组数**而非成员数增长。

> ⚠️ **`gain` 这一维在收窄**（本次修复，§2.15）：设备一旦在 `client/hello` 宣告 `volume`+`mute`
> 命令，它的编码增益**恒为 100（unity）** —— 音量改由 `server/command` 下发到设备输出级。
> 于是这类设备只剩 `codec` 一维，「各设备音量不同 ⇒ 分属不同编码组」不再成立
> （全组共用一份 unity 音频，编码组数 = codec 数）。未宣告能力的老设备维持原样。

- 锚点 = `nowUs() + SendspinGroup.commonSendAheadUs()`。
- `produced > 0 ? 按产出推进 : 不推进`；零产出超过 `STALL_GRACE_US`（500ms）才降级为按喂入量推进，避免编码器真坏时时间线冻结。
- **`commonSendAheadUs()` 是唯一出口**：锚点必须用它（帧头 9B 里**没有** send_ahead，设备用自己那个，未协商默认 800ms）。
- 新编码组以**当前峰值**为基线登记 ⇒ 播中加入的成员（新 codec/gain 组合）不会让 `max` 被拉低（时间线不倒退、不停滞）。

**设备上报三个时序参数为 0 时**（`output_delay` / `required_lead` / `min_buffer`）必须视为「未提供」，回落缺省 **800ms**（ESPHome 实测恒报 0，是表达能力缺失，不是真的不需要 buffer）。

> 曾有版本误把 MA 的 `DEFAULT_INITIAL_DELAY_US=250ms` 当独立常量 → 锚点 250ms vs `send_ahead` 800ms → `delta` 恒 −550ms → 设备收首块即判「已过期」→ 立即吐字节 → underrun → **日志全绿但无声**。

**测试锁**：`pushFrameGroupEncode.test.ts`（10 例，含「两组相位错开 4 批共吐 2 帧 ⇒ 推进 8192」）。

### 2.6.1 组级持久时间线（R1–R5，2026-11-29）

上面的 ①②③ 只解决「同一泵代次内」的时间线；**跨泵代次**（子进程重启 / 泵重建 / 组迁移）
还必须满足「只向前」：设备已经收过的内容前沿若被新泵的 `now + lead` 覆盖，会直接报负向 Lost sync。

| 编号 | 规则 | 实现（唯一出处） | 破坏后的现象 |
|---|---|---|---|
| R1 | 组级持久尾：`timelineTailUs` 每批推进，新泵锚点不得低于 `max(旧尾, 直连成员前沿)` | `streamEngine.ts` 锚点块；`server.ts` 的 `timelineBaseUs/timelineTailUs`、`maxDirectMemberFrontUs()` | 泵重建后时间戳比旧队列更早 → 负向 `Lost sync` |
| R2 | 小回退（≤ `ANCHOR_REBASE_SIGNIFICANT_US=500ms`）抬到旧尾保持单调；回退 > `ANCHOR_REBASE_CLEAR_US=1.5s` 且非接续 ⇒ `resetTimelineForRebase("pump-reanchor")`（`stream/clear` + 重宣告 + 作废旧记账） | 同上；常量在 `constants.ts` | 深预填充下换曲变几十秒静默，或时间轴回绕 |
| R3 | `send_ahead = max(min_buffer, required_lead, MIN_LEAD_FLOOR=50ms) + output_delay`，组内取 max，曲内冻结 | `group.ts::computeCommonSendAhead`、`SendspinGroup.commonSendAheadUs`（`frozenSendAheadUs`） | 锚点与帧头 send_ahead 不同源 ⇒ delta≠0 ⇒ 首块即判过期 → underrun |
| R4 | 发送前丢弃「可听时刻已过」的帧（宽限 `LATE_FRAME_DROP_GRACE_US=250ms`），计数 `lateDropped` | `server.ts` 入队前判定；`stats.lateDropped` | 迟到帧占容量/前沿，真迟到被埋；设备收到也只会判 late |
| R5 | 晚加入回填目标 = `now + max(send_ahead, LATE_JOINER_MIN_LEAD=100ms) + 传输余量`，并按容量/字节双闸裁剪 | `server.ts::seedLateJoin` | 新成员回填到已播区间 ⇒ 一进来就跳段/失步 |

**验收**（详见 §7.9）：
- `sendspin pushLoop 退出` 里 `dbgTimelineMs == dbgProducedMs`（`|dbgDeltaMs| ≤ 1ms`）；
- 连续 ≥3 次换曲，设备端换曲点 `Lost sync` = 0（重启/重新握手那一次除外）；
- 接续路径 `timeline anchored ... continuity=true lastEnd=` 必须等于上一曲 `tail-flush` 的 `cursor`（±10ms）。

## 2.7 pacing 必须**绝对时刻调度**（固定 sleep 会累积漂移）

```
dueMs = paceWallMs0 + (i * FRAME_MS) / speed;
await sleep(dueMs - Date.now());   // 自校正，±0.5ms 振荡
```

`await sleep(25)` 之外还有 encode/send 开销，实际周期约 26ms 而时间戳只推 25ms → 每包落后 1~1.8ms 并**单向累积**（实测跑到 −611ms）。设备 hard sync 阈值只有 **5ms**（`sync_task.cpp:36 HARD_SYNC_THRESHOLD_US = 5000`），越界就插静音 → 「一卡一卡」。

## 2.8 进度上报 = **可听位置**，不是已推送位置

预填充会把「已推送」和「已听到」拉开整整一个缓冲深度。若上报已推送位置，10 秒档下所有歌一开播进度条/歌词就直接显示 `00:10`（偏移量 = 档位值）。

- **正解**：上报**可听位置** = 已推送位置 − 当前缓冲深度
  ```ts
  audiblePositionMs = 已推送ms - (cursorUs - nowUs()) / 1000
  ```
  （`cursorUs` 与 `nowUs()` 同为 host monotonic 时钟，可直接相减）。取帧仍用 `playCursorMs`，只有对外上报换口径。
- **保住 seek 语义**：可听位置带**下界** `reportedFloorMs`（本轮起播位置 / seek 目标）。正常起播下界为 0 → 开播即 `00:00`；拖到 40s 时下界为 40s → UI 立刻显示目标值，不会被「缓冲还没建立」拉低（对齐 MA `controller.py` 的 `elapsed_time` 防回跳）。
- **可听前报 BUFFERING（v4.8.1）**：静默预填充 / seek 重建期间（位置钳在下界）`pollCore` 返回 `buffering:true`（`SendspinGroup.audibleStarted`：play/seek/rehost/起播复位，pushLoop 与曲末排空首次越过下界置位），四处映射成 `BUFFERING` 瞬态——三端（HA 卡片 / Web 前端 / 客户端）据非 PLAYING **停止本地插值**，修复「切歌进度前进 ~2s 又跳回 0」循环（详见 [group-权威方案文档.md](./group-权威方案文档.md) §4.5）。
- **（v4.14.30 补充，原文保留）置位点是三处**：pushLoop、曲末排空、**暂停恢复重锚**（重锚**不**复位、但要置位，理由见 group 文档 §4.6）。
- **（v4.14.30）出声即事件**：首越下界那一帧把 `audibleStarted` 经 IPC `audibleStarted` 事件上报主进程；主进程立刻 `releaseDisplayHold("audible-started")` 并按 `floorMs` 广播状态 —— 封面/进度不再等 400ms 观察器 + fork RPC（旧路径实测迟 1~2s，且第一眼是「02 秒」）。
- **（v4.14.30/31）显示口径单独派生**：`displayPositionMs = min(dur, framePos − depth + displayLeadMs)` 再过物理上界「内容起点 + 已流逝墙钟 × 倍速」；`displayLeadMs` 按曲粘住（桥组 2.05s）。**判定仍只看 `positionMs`** —— 两者混用会同时制造「曲末提前切歌」和「新曲 02 秒」。

**hold 期间 state 必须同源（v4.15.10，2026-11-27）**：`/v1/peers/:id/status` 的 sendspin
出口按 `holding ? "PLAYING" : <泵状态>` 取值。曲末交接时泵已切到新曲，`playbackState` 是
`IDLE`/`BUFFERING`，而 hold 显示的是旧曲进度 —— 照搬泵状态会让客户端「显示暂停 + 进度
冻结」，等 hold 结束一次跳几秒（240 实测《淘汰》4:16 冻住 → 4:22）。hold
的前提是旧曲还在响（传输操作会清 hold），此时报 PLAYING 才与听感一致。
- **（v4.14.30）状态推送**：本进程的组此前不发 `state_changed`，现在由主进程 `QueueController.broadcastState` 在每轮 `pollAllDevices`（5s）采样后转发，出声瞬间另推一次；ws 消费方（App / HA）据此不必再纯靠轮询。

## 2.9 推流循环落后时**必须让出宏任务**

```
if (delayMs > 0) await sleep(delayMs);   // ❌ 落后时完全没有让出点
```

一旦落后，整条循环退化成**微任务自旋**，`client/time` 的 I/O 回调排不上队 → 设备报 `Time message N/8 timed out` → 重同步 → 卡顿。

- **正解**：落后分支加 `await new Promise((r) => setImmediate(r))`（对齐 MA 每轮迭代的宏任务让出）。

## 2.10 曲末排空

`stream/end` 要等设备把缓冲播完再发，否则会砍掉尾部音频。排空期间**分段等待并持续刷新上报位置**，让进度平滑走到曲末（一次睡到底会让进度停在 `durationMs` 之前，拖后自动切歌判定）。

另：`stream/end` / `stream/clear` 之后到达的过期音频在入队前即丢弃（`frameAlreadyLate` + `LATE_FRAME_DROP_GRACE_US=250ms`，计数 `stats.lateDropped`；边界另调 `resetIssuedTimeline()` 作废旧记账），对齐 MA `_stream_started` 守卫，见 §2.6.1 R4 / §7.9。

> **[2026-11-24 增补] 排空还有一个反面：「该跳过」**。队列里确有下一首、且下一轮起播会走接续时，
> 曲末排空让位于接续 —— `continuityDrainSkip = contentEnded && continuitySlotAvailable()`
> （`streamEngine.ts` `pushLoop`；下一首预取已于 v4.15.11 删除，判据不再有 `!prefetch`）。跳过排空后旧曲尾仍留在 ring 里按 250ms 补投窗口继续投给桥，
> 新曲首帧接在同一条时间线上；**这个决定不可逆**（旧曲尾没被排空成静音、新曲时间线已押在
> 「接上这条连续轴」上），所以曲末那一拍就用 `cursorUs` 一次性定死 granted / denied，
> 起播侧与泵侧**只读**结论，不再各判一次（见文末增补 §E-1~§E-6）。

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

### 2.10.1 曲末 FLAC 末块交付（v3，2026-11-30）

块编码器（libFLAC，4096 样本/块）在曲末会把**不足一块的最后一批样本**留在编码器内部。
旧实现只按「已吐出的整块」推进时间线、曲末直接丢弃残块 —— 在**有桥**的组里时间线由
`pcm:100` 虚拟组（桥，逐批 1:1 交付）驱动到 fed 值，而 FLAC 组少这一块 ⇒
换曲交接点设备固定落后「残块样本数」的时长（240 实测 21–85ms，与 `fed % 4096` 逐一吻合）。

**正确做法（对齐 MA `flush()`）**：

1. `SendspinGroup.flushTail(tsUs)`：对每组编码器调用 `flush()`。libFLAC `finish` 会把尾样本
   按**真实样本数**写成合法短帧（以 `frameSamples` 为准，**不补零** —— 补零等于在换曲点白插 ≤85ms 静音）。
2. 尾帧必须走与 `pushFrame` **完全相同**的 per-group 记账（组时间戳基线 / `deliveredByGroup` /
   `deliveredPeak` / ring / 桥投递 / 成员 `sendAudio`），**不能**在 pump 里直接 `sendAudio`。
3. `pushLoop` 自然收尾（`contentEnded && endReason !== "encoder-dead"`）调用 `flushTail(cursorUs)`，
   按返回的上包络增量推进 `cursorUs`；`contentTailUs` 与下一曲接续锚点因此落在尾块**结束**处。

**两次失败尝试（勿重试）**：

- 在 pump 里对 `pushFrame` 喂零：零被 libFLAC 攒进**下一块**，末块仍未交付 ⇒ 退化成固定 85.2ms（整块）。
- 收尾直接 `c.sendAudio(...)`：绕过组内 per-group 基线 ⇒ 时间线被顶前，实测 199.9ms + 56ms 双跳。

**可观测**：`sendspin tail-flush song=… tailSamples=… tailMs=… fed=… endReason=… cursor=…`。
有桥时 `tailSamples=0` 属**正常**（pcm 虚拟组已把上包络推到 fed，尾帧仍按 FLAC 组累计打戳下发）；
无桥时 `tailSamples` = 残块样本数。

## 2.11 `client/state` 解析：**根层优先**

真机实发 payload：

```json
{"state":"synchronized","player":{"volume":53,"muted":false,"static_delay_ms":0}}
```

- `state` 在**根层**，不在 `player` 里；`output_delay_ms` / `required_lead_time_ms` / `min_buffer_ms` / `available` / `buffer_capacity` 该固件**一个都不发**。
- **正解**：`state` / `available` / `buffer_capacity` 根层优先、`player` 层回落，两处都读；额外解析 `player.static_delay_ms`。
- **顺带收益**：设备只在状态**翻转**时才发 `client/state`，故新增 `SYNC LOST (state=error)` / `synchronized` 变化日志——排查偶发卡顿以前只能靠设备侧串口，现在服务端可自证。
- **`stream/start` 门控**：spec 要求 `server MUST NOT send stream/start unless the latest client/state reports available:true`。按「设备**明确上报过** `available:false` 才拦 + 3 秒超时兜底」实现：未上报该字段的固件行为**零变化**。

## 2.12 发现（mDNS）与拨号方向

| 主体 | 服务类型 | 端口 | 说明 |
|---|---|---|---|
| 设备（播放器） | `_sendspin._tcp` | 8928（txt `path=/sendspin`） | 服务端发现设备 → 主动拨号 |
| 服务端 | `_sendspin-server._tcp` | 38927（txt `path=/sendspin`） | 设备发现服务端 → 自己拨号 |

**正确方向是「设备经 mDNS 发现服务端后自己拨入 38927」（Client-Initiated）。**

- **服务端不要拨设备自身端口（8928）** —— 会被判为「竞争第二个 server」，回 `goodbye: another_server` 并触发 `noAutoRedial` **永久抑制重拨**。
- **不存在的 dial 目标要删干净**：`MUSICFLOW_DATA_DIR/sendspin/dial_targets.json` 里若留着设备自身端口（如 `192.168.10.245:8928`），服务端每 60s 拨过去就会被踢回并抑制。
- **并发拨号必死**：同一目标单飞（`pendingDials`），否则设备仲裁踢掉一个。
- `another_server` **不自动重拨**（spec），手动 dial 可清除抑制；`restart` 才可重拨。
- **先有音频再谈记住**：设备 `Persisted last played server` 只认真正播过的 server；靠「连上」混不成记住，不配对就用播放把它拿下。
- **冷起播必须走 `playMedia`，不能只 `pump.resume()`**：`POST /peers/:id/play` → `QueueController.transport(play)` → `player.resume()`。sendspin 的 `resume()` 若只调 `pumpFor(...).resume()`，在「队列 `isActive=true` 但从未起播」时是**空操作**（`resumePlayback()` 见 `q.isActive` 直接早退）→ 无 `playMedia` / 无 `stream/start` / 无 pump = 静默。对照 DLNA：它的 `resume() = playDevice()`（重发 `SetAVTransportURI`）= 真起播，所以 DLNA 不暴露此缺口。
  修法：`protocolPlayer.resume()` 判 `pump.active` —— 在跑就原地 resume，没跑就走 `playMedia` 冷起播（需 `QueueController.resolveItem` 公开，补全 songId-only 的 item 元数据）。


> **[2026-11-30 设备侧实测修正 —— 2.12 的「不要拨 8928」已过期]**
> 当前固件（`esp32-player2`，uptime > 6 天）以 `ws_server` 监听 **8928** + Noise KKpsk2，**服务端主动拨 8928 是生产在用路径**（240→246:8928 实测累计 2.25GB）。设备侧 `admission arbitration` 会**保留已准入连接、拒绝重复连接**（新连接完成 Noise 握手后被 close），**不再回 `goodbye: another_server`，也不会永久抑制**。
> - **第二实例重复拨号（实测坑）**：同一设备被两个 MusicFlow 实例同时发现时，第二个实例每 60s 拨一次（230 开发实例实测 **3,087 次/25h，约 2–3 次/分钟**；设备 65min 内 148 次新连接、145 次被拒）。每次都在 ESP32 上跑完整 Noise 握手，占用 CPU/空口。
> - **影响实测**：churn 存在时 ping 最大 **579ms**、TCP 重传约 0.96MB/30min；清除后最大 **170ms**、0.34MB/30min，设备新连接降为 **0/min**。
> - **判定**：① `tcpdump -ni any 'tcp port 8928 and tcp[tcpflags] & tcp-syn != 0'` 看 SYN 源 IP 是否为唯一预期服务端；② 设备 `GET http://<ip>/events`（SSE）统计 `New client connection` / `Admission arbitration: reject incoming`；③ `dial-flapped` 抑制在本固件上可能**永不触发**（成功 8s 复查时句柄短暂存在），不能依赖它自愈。
> - **处置**：一个设备只允许一个服务实例自动拨号；第二实例必须停掉或关闭其发现/自动拨号。

## 2.13 配对（三法全量）

1. **Pairing PSK**：token `SP:0` + base32(client_key(32B) ‖ pairing_psk(32B)，`2`↔`9` 转写)，直配无 PAKE。
2. **Dynamic Code**：Sentinel 连 + CPACE-X25519-SHA512 PAKE；6 位数字 / QR（QR = 前 24B digest）；PSK 以 `wrapped_psk` 在 CPace 输出下 seal；20 轮后 hold。
3. **Static Code**：固定 8 位码 + PAKE；配对窗口（手势打开，建议 5min，5 次失败关闭）。

配对后带内 re-handshake 升长期 PSK；`unpaired_access` 需操作员按 `client_id` 显式批准（复刻 MA `set_trusted_unpaired` 同意流）。服务端静态身份持久化于数据目录（0600）。

> **实现落点**（避免照抄旧设计稿）：码生成与窗口门在 `pairing.ts`（`StaticCodeGate`）；**PSK store 在 `pairingStore.ts`**（`pskIdForHex`）；**`SP:` token 编解码在 `pairServer.ts`**。PAKE 实现见 `cpace.ts`（CPACE-X25519-SHA512）。

## 2.14 时钟同步

- 周期 `client/time` → `server/time{client_transmitted, server_received, server_transmitted}`。
- 2D Kalman（offset + drift）在**客户端**计算；服务端只提供时间戳并测到达/发送时刻。
- 收敛前客户端不报 `available:true`。稳态 ±0.5~±1ms；漂移修正节制（dead band ~100µs，整帧删/插）。
- **服务端可 rate-limit / debounce / coalesce** 客户端的 timing 更新（spec 允许）。

## 2.15 音量/静音走 `server/command`，**绝不烘进 PCM**

**症状**：用户拖群组音量后要等设备缓冲（档位 30s 时最明显）里那段**旧增益的音频播完**才生效。

**根因**：我们把音量乘进了编码增益 —— `SendspinGroup.appliedGain(c) = conn.volume × 组音量 / 100`，
再经 `scalePcm` **烘进编码后的采样**。音频是一次性推给设备的长流，改增益只对**之后编出来的块**有效，
设备已经把前面几十秒的字节吞进自己的缓冲了 ⇒ 延迟 = 设备缓冲深度。

**MA 的标准答案**（`music_assistant/providers/sendspin`）把两件事分得很开：

| 量 | MA 的施加位置 | 说明 |
|---|---|---|
| **响度归一化增益**（-14 LUFS / EBU-R128，默认开） | **烘进 PCM** | `controllers/player_queues/config.py:462` "(re)baked gain filter"，**只在新建流时算一次** |
| **用户音量 / 组音量 / 静音** | **`server/command` 下发** | `player/v1.py:600-616` 发 `player.command="volume"`，设备在**自己的输出级**实时施加，与缓冲深度无关 |

MA 的 player audio transformer **只再导出编码器**（`FlacEncoder` / `OpusEncoder` / `PcmPassthrough`），
里面**没有任何 gain** —— 这是「MA 改音量立即生效」的全部原因。

**本仓实现**（`sendspin/server.ts` + `sendspin/playerCore.ts`）：

1. **能力门禁**：`parseHelloSupportedCommands(payload)` 读 `client/hello` 的
   `player@v1_support.supported_commands`（兼容 `player_support` / 顶层键名），只认 spec 允许的
   `volume` / `mute` 两值。**必须两者都宣告**才启用 —— 只宣告 `volume` 时静音无法可靠表达
   （要么恒发 `volume=0` 把设备自己那把旋钮拧掉，要么静音无效），那正是要避开的一类「看着生效、实际打架」。
   → `SendspinGroup.offloadsVolume(c)` / `SendspinConnection.supportsCommand()`。
2. **增益分派**：`appliedGain(c)` → 能做设备命令的成员**恒返回 100（unity）**；否则回退旧的乘积。
   未宣告能力的老固件/legacy 客户端**行为逐字节不变**（这也是回归安全网）。
3. **下发**：`syncVolumeTo(c)` 先 `{command:"volume",volume}` 再 `{command:"mute",mute}`
   （顺序即语义：取消静音那一拍，设备解静音时音量已是新值，不会闪一下旧音量）；
   静音**独立于音量**，不改音量值 —— 与 MA 的 `set_group_volume` / `set_mute` 两把旋钮一致。
4. **对齐时机**（凡「设备需要知道当前音量」的时刻，全部收敛到一处 `SendspinServer.syncVolume(g)`）：

   | 时机 | 落点 |
   |---|---|
   | 用户改音量 / 静音 | `playerCore.setVolumeCore` / `setMutedCore`（播控唯一咽喉，in-proc 与 fork 子进程都走这里） |
   | 成员**入组** | `SendspinGroup.add()` —— 否则「老成员停在旧值、新成员停在设备默认 100」，同一份 PCM 下听感明显不一致 |
   | 设备**上线/重连** | `SendspinServer.onConnectionActivated()`（此时 hello 已解析完，能力已知） |
   | 重启后**持久恢复** | `applyPersistedDeviceVolume` → `setVolumeCore`（同一咽喉） |
   | **TTS 播报结束**还原音量 | `announceCore` 的还原分支（那是直接赋值、绕过 setVolumeCore，必须显式补发） |

   `syncVolume` 的听众 = 组内成员 **＋ 该组命名对应的裸设备连接**（设备还没起播时 `conn.group` 仍为空，
   靠「组名 = 裸 clientId」的既有约定把命令送到）。

**前端配套**：群组成员行的「成员迷你音量条」**已移除** —— 它打的是 `/v1/peers/sendspin:<id>/volume`（该设备**单设备组**的音量），
群组推流按 `ug:<gid>` 组对象的 volume 走，所以它是「看着能动、实际没作用」的死控件；成员静音同样交回群组级入口（避免「组里两台设备各有一把旋钮」的错误心智模型）。三个配套 i18n key 一并删除。

**测试锁**：`backend/tests/services/sendspinVolumeCommand.test.ts`（9 例：hello 解析键名兼容/非法值过滤、
unity 增益分派、未宣告命令**一条都不发**、只宣告 volume 也回退、入组即对齐、静音的独立旋钮语义、
以及**真机链路** —— 真实 legacy WS 连接上确实收到 `server/command`）。

> ⚠️ 写该测试的两个坑：① `vitest.config.ts` 开了 `sequence.shuffle`，**用例必须自建基线**，
> 不能依赖上一个用例留下的组音量/静音；② 观测窗口的顺序必须是「先清空帧 → 再造基线 → 等基线到齐 →
> 再清空」，先清再等会漏掉**在途帧**（它们在清空之后才落地，污染下一次观测）。两条都是实测翻车过的。
> ⚠️ 还要 `auto_discover:false`（往 `plugins` 表写一行 config）：否则单测会经 mDNS 真的去
> **拨局域网里的音箱**。

## 2.16 ③ 段音色 DSP 已接入 sendspin 流

六段流水线（真相源 `docs/audio-pipeline-progress.md`）的 ③ 段之前只接在 HTTP/DLNA
（`routes/rest/index.ts::resolveRequestAf` / `resolveFlowAf` 调 `playerDspFilters`），
sendspin 的 `-af` 链只算了 ②响度 + ⑤限制器 —— **是漏接，不是被成组规则挡住**。

接线方式：

- `WindowSource` 增 `dspFilters?: string[]`（**纯音源层不碰 peerId→配置映射**：那要读 DB + 组管理器）；
- `resolveSendspinAf` 把片段交给 `resolveLoudnessAf({ extraFilters })` —— 顺序 **②→③→⑤** 由那**一个函数**单点保证（DSP 必须作用在「已经一样响」的信号上，反过来响度归一化会把调好的音色重新抹平），本函数只负责传，不自行拼接；
- `GroupPump.groupDspFilters()` 在 `play()` 起播时算一次（改配置**下一首生效**，与产品语义一致），peerId 由 `dspPeerIdForGroup(groupName)` 翻译：用户组 `ug:<gid>` → `group:<gid>`（与前端「音色」下拉的群组条目同形），单设备组（组名 = 裸 clientId）→ `sendspin:<clientId>`；
- **成组时成员自身的音色自动停用**仍由 `playerDspFilters` 内部的 `isPeerGrouped` 判据负责（整体返回空链）—— 判定只留那一个入口，这里不重复实现；
- 三处取舍：① 动态 `import("../playerDsp.js")`（静态依赖组管理器会绑死模块加载期）；② 注入音源（测试）直接返回 `[]`；③ 读失败一律回退 `[]` ——「音色是可选装饰，绝不能因为它让整组放不出声」。

> ⚠️ **逃生舱语义**：`enabled:false` 与 `SENDSPIN_LOUDNESS=0` 会让 `resolveLoudnessAf` **整条返回空**，
> 此时 ③ 段 DSP 一并丢弃（见该函数 `extraFilters` 字段注释，与 D9/D5「关闭开关 = 滤镜链为空」一致）。
> 用户可见的「音量归一化」开关走的是 `normalization` 字段，**只摘 ② 段、保留 ③⑤** —— 两者别混用。
> 另注：`WindowSource.loudness` 在**生产代码里没有任何赋值点**（只有单测用它做逃生舱），
> 所以生产路径恒读全局设置，不会误伤音色。

---

# 第三部分：设备端（ESPHome 2026.9.0）

## 3.1 三个必须项

| 项 | 值 | 为什么 |
|---|---|---|
| `network:` 块 | `enable_high_performance: false`（+ `enable_ipv6: true`） | 未配 `network:` 块时，该网络优化被 sendspin 组件**自动打开**；社区（2026-09-18，6 台 louder-esp32 实测）确认这是「每隔几分钟掉一次」的直接原因 |
| `buffer_size` | 按 §3.2 选型，**≥ 你想用的最深档位所需** | 这是设备唯一能报给服务端的容量，决定水位上限。合法范围 ≥ 25000，默认 1000000 |
| `decode_memory` | `psram`（默认） | 官方明写 internal「**Has minimal benefit on the ESP32-S3**」；S3 + Octal 80MHz 上 internal 无收益还白吃内部 RAM |

> **2026.9.0 备选**：若 `enable_high_performance: false` 有副作用，可改用更细粒度的 `network: tcp_send_buffer:`（暴露 lwIP 每 socket 发送缓冲，@bdraco #18610，"without paying the RAM cost of enable_high_performance"）。

## 3.2 容量选型对照表（档位 ↔ `buffer_size`）

`buffer_size` 要满足 `buffer_size ≥ 档位 × 实测码率 ÷ 0.6`。按两种码率算：

| 目标档位 | FLAC 所需（≈105 KB/s） | PCM 所需（192 KB/s） |
|---|---|---|
| 20s | 3.5 MB | 6.4 MB |
| 25s | 4.4 MB | 8.0 MB |
| 30s | **5.3 MB** | **9.6 MB（超 8MB PSRAM，物理不可达）** |

**推荐**：`buffer_size: 6000000`（6MB，板子 8MB PSRAM 下）。

- **FLAC 下 20/25/30 全解锁**（FLAC 是 v4.0.19 实测走的链路）。
- 若某天被协商成 PCM，30s 仍会被钳到 ~18.75s —— 这是 **8MB PSRAM 的物理上限**，不是配置问题，解决法是确保走 FLAC。
- **前提**：PSRAM = 8MB（Octal/80MHz 典型值）。若实际只有 2MB，必须下调 `buffer_size`，否则编译/运行失败。

> 其它**保持原样**：`power_save_mode: none`、`psram: octal 80MHz`、esp-idf 5.5.4、`output_power: 8.5`（双刃剑，见 §3.3）。


> **[2026-11-30 现网实测]** `esp32-player2` 实际宣告 `buffer_capacity=3,395,648B`（约 3.24MB，低于本表推荐的 6MB）。FLAC 下可用在途约 **8.2s**，换曲停发 ~0.4s 能盖住；6MB 是 20–30s 深档位的需求，**不是 8s 在途的必要条件**。要更长在途再按上表扩容。

## 3.3 `output_power` 需要实测

`8.5` 是 ESPHome 允许的**最小值**（默认 20.5dB）。降功率能减少自干扰，但**如果设备离 AP 不近，8.5dB 会导致大量重传** → 抖动。

判断阈值：RSSI > −60dBm 可保持 8.5；**RSSI < −70dBm 建议回到 17～20.5dB**。临时加 `wifi_signal` 传感器看信号质量。

## 3.4 `media_source` 的平台名：`audio_http`，**不是** `http_request`

```yaml
media_source:
  - platform: audio_http      # ✅ 正确
    id: http_source_media
  # - platform: http_request  # ❌ Platform not found: 'media_source.http_request'
```

- `http_request` 是**顶层组件**（HTTP 客户端，用于自动化里发请求 / 给自签证书关 TLS 校验），**不是** `media_source` 的平台。
- **源码实证**（tag `2026.9.0`）：`esphome/components/audio_http/media_source.py` **存在**；`esphome/components/http_request/` 目录下**没有任何 media-source 平台文件**（只有 http_request.cpp/.h、ota/、update/）。
- 若要用自签证书，加的是**顶层** `http_request: { verify_ssl: false }`（会全局关掉构建里所有 TLS 校验），别写进 `media_source`。

## 3.5 `reboot_timeout` 的语义陷阱

设备周期性重启（曾每 15 分钟 `No clients; rebooting`）的真凶：`api.reboot_timeout` 默认 15min，**只认 6053 上的连接**。

- 修法：固件 `api: reboot_timeout: 0s`（**`0s` = 关闭**），或由 HA 的 ESPHome 集成常驻。
- **`60s` 是反方向**——会变成每分钟重启一次，比 15min 糟得多。官方原文：`Can be disabled by setting this to 0s. Defaults to 15min.`，**必须读原文**，不能凭字面推。
- ⚠️ **调这部分时注意**：调试脚本自己连着 6053 时就是一个 client，会掩盖这个问题（观察者效应）。

---


## 3.6 真机设备侧判定（ESP32 / v4.17.0，2026-11-30 实测）

> 此前本节只有配置项，没有**在线判定基线**；2026-11-30 对 `esp32-player2`（192.168.10.246）连续 6 小时以上实测补齐。**设备侧判定必须做，否则会把「服务端全绿」误当成「设备没问题」**。

### 3.6.1 设备宣告（client/hello 实测）

| 项 | 实测值 |
|---|---|
| name / roles | `esp32-player2` / `player@v1` + `controller@v1` |
| sample_rate | 48000 |
| codecs | flac, opus, pcm |
| buffer_capacity | **3,395,648 B**（3.24MiB，按 ~107KB/s 约 31.6s） |
| min_buffer / required_lead | 500ms / 150ms |
| available | true |

### 3.6.2 生产链路与采样口径

- 方向：服务端主动拨 `ws://192.168.10.246:8928/sendspin`（Noise KKpsk2），该 TCP 流累计 2.25GB。
- 生效编码：**FLAC / 48kHz / 2ch / 16bit / 4096 样本块**（85.33ms，11.72 帧/s），实测 **~94–109 KB/s**。
- 服务端队列 **351–352 帧（29.9–30.0s）**，已发超前 **8.16–8.25s**；队列字节 2.24–3.27MB（占容量 66%–96%）。
- 发送节奏：每 10s **117–118 帧**；`maxSendGap` 中位 **315ms**、p95 **319ms**。

### 3.6.3 设备侧可观测性（关键盲区）

- `client/state` 能收到（6h 内 207 条），但 `clientSyncState=null`、`inQueueKnown=false`、`inQueueMs=null`、`deviceState=null` ⇒ **服务端看不到设备待播队列/播放器状态**；`state=live` 只是链路态，**不等于出声健康**。
- 设备 `GET http://<ip>/events`（ESPHome SSE）可实时看固件日志（`sendspin.ws_server` / `conn_mgr` / `handshake`），**无历史回放**；排查必须在窗口内在线抓。
- 该固件**不打印 underrun/丢帧**，不能用「设备日志无报错」证明无空窗。

### 3.6.4 在线判定基线（v4.17.0，重复拨号清零后 30min）

| 指标 | 实测 |
|---|---|
| 服务端 maxSendGap | 中位 315 / p95 319 / max 425ms（≥400 仅 1 窗） |
| 应用层 `sendspin-audio-gap` | 0 |
| 设备新连接 | **0/min**（修复前 1–9/min） |
| WiFi ping（0.5s 采样） | 0 丢包；中位 4.7 / p95 34 / max 170ms（修复前 max 579ms） |
| TCP 重传 | ~12 段/min（churn 清除前约 24 段/min） |
| 队列 / 超前 | 351–352 帧（29.9–30.0s）/ 8.2s |

### 3.6.5 曲中空窗判定顺序（服务端 → 设备 → 链路）

1. **先看服务端** `sendspin-gate-stat`：`sentFrames` 与 `maxSendGap` 正常（117–118 帧/10s、≈315ms）⇒ 服务端没有断供，**不要**再去改泵/预填充。
2. **再看设备** `/events`：`New client connection` / `reject incoming` / `Nursery connection lost` 正常应为 **0**；出现即为重复拨号或链路重建。
3. **再看链路**：0.5s ping 的 p95/max、`ss -ti` 的 `retrans`/`cwnd`；LAN 内 p95 应 <40ms、0 丢包。
4. 以上全正常仍可闻空窗 ⇒ 设备解码/I2S/DAC 或固件内部缓冲，**必须让固件补 underrun 计数与 RSSI 实体**才能闭环。

> 2026-11-30 10:30 曲中空窗即此型：服务端 117–118 帧/10s、`maxSendGap` 314–320ms、超前 8.2s，设备侧无历史日志可回放，未能归因到服务端；后续按上述 1→4 顺序在线取证。


### 3.6.6 待观察项（2026-11-30，两项，暂不足以判故障）

1. **换曲边界偶发 ~0.4s 发送空档**：12:23–13:29 共 16 次换曲，2 次出现 ≥400ms 的 `maxSendGap`（425ms / 439ms），均与 `bridge-gap-fill-stop` 的 `heldMs` 406ms / 586ms 对齐；`filledMs=0`、无 `sendspin-audio-gap`、用户未报告可闻空窗。另有一次 3.09s 桥侧 hold（13:07）与 987ms（13:26）**没有**在直连侧形成 ≥400ms 空档，说明桥侧 hold 与直连出流不一一对应，直连缓冲可吸收。
   - **判读**：这是**交接停顿**，不是曲中空窗；只有持续 >0.5s 且用户可闻，或 `sendspin-audio-gap` 触发时才升级排查。
2. **TCP 重传阶段性偏高**：近 10 分钟 +375 段 / 0.48MB（约 37 段/分钟，占流量 0.75%），同期 ping 0 丢包、中位 4.8ms、p95 37.4ms、max 78.5ms；66 分钟均值约 9–12 段/分钟。
   - **判读**：0.75% 重传且无丢包/无 RTT 尖峰，暂按 WiFi 空口波动处理；若同时出现 ping 丢包、p95 >60ms 或 `droppedFrames>0`，再按 §3.6.5 第 3 步深挖。

# 第四部分：FLAC 链路专项

> 状态：**已完成**。2026-09-18 真机基线验证一次达标 —— 切 `preferred_codec=flac` 并断电重启音箱（旧连接沿用已协商 codec，必须重启才吃到新偏好）后，连续播放**零 `Lost sync`、零 `BAD_BLOCK_SIZE`、零 `Serious error decoding`、零 underrun**，出声三件套齐全，听感与 PCM 无差异。

## 4.1 核心矛盾：喂料粒度 vs FLAC 块大小

PCM 是「喂多少吐多少」（零攒样）；libFLAC 是「**攒满一个 block 才吐一帧**」：

```
喂料节奏：每 25ms 喂 1200 样本（FRAME_MS / FRAME_SAMPLES）
FLAC 块：  4096 样本 ≈ 85.3ms ≈ 3.41 次喂料
实际产出：喂 4 次（100ms）后吐 1 帧 4096 样本 ⇒ 产出是「每 85~100ms 一大块」
```

时间线已改为按实际产出推进 ⇒ 时间轴不会漂；但设备端 ring buffer 的进料是**脉冲式的**（85ms 一大块，块间零进料）。设备 hard-sync 阈值仅 5ms，超阈值会插静音——这曾是 FLAC「一卡一卡」的形态学解释。

## 4.2 三处通用修复已把 FLAC 治好

**实测结论**：9B 帧头 + 时间线按实产推进 + 绝对时刻调度，这三处修复之后，FLAC 在「25ms 喂料攒到块大小统一吐帧」的模式下**没有**出现担心的「85ms 脉冲插静音」——设备端 ring buffer 容纳住了块间零进料的间隙。`Lost sync` / 解码报错 / underrun 计数全零。

因此**无需**降 compression level 或改喂料单位（那两个备选方案保留在 §4.5）。

## 4.3 ffmpeg 链路的既定事实

- 容器内 ffmpeg = `/app/backend/node_modules/ffmpeg-static/ffmpeg`（**无系统 ffmpeg**，7.0.2-static）。
- flac 编码器 sample_fmt 支持 `s16 s32`；必须带 `-sample_fmt s16`（否则 f32le 默认编 s32 → 24bit）。
- 常驻 ffmpeg 输出带容器头：`fLaC` + STREAMINFO(4+34) + VORBIS_COMMENT + 8KB PADDING = **8288B**，首帧 sync 在偏移 8288，**必须剥掉**。
- 首帧前有 **~1.1s lookahead 零输出**，`-flush_packets 1` 无效 → 短音频（≤1.1s）必须 `flush()` 逼尾帧。
- STREAMINFO 应**从真实流提取**，不要硬编码。
- ffmpeg 48kHz 自选 block size = **4608**；libFLAC 默认 = 4096（compression ≥ 1）。两者**不同源，别混为一谈**。

**FLAC 编码器实现**：libflacjs **asm.js 变体**（`factory("release")`，WASM 在 Node 下崩）。block size 传 0 = **编码器自选**（libFLAC compression ≥ 1 → 4096；compression 0 → 1152）。`codec_header` 从编码器**真实元数据流提取**（`fLaC`+STREAMINFO 42B → base64），不硬编码。

## 4.4 约束与边界（改代码前自查）

- **micro-flac `BAD_BLOCK_SIZE`**：实际帧块大小**不得大于** STREAMINFO 声明的 `max_block`（设备按它分配解码缓冲），校验在 `frame_header.cpp:88`。任何「合成 header」路径都要保证两者一致。
- **`-frame_size` 不是 flac 的正式 AVOption**（是编码器通用参数，实际生效但会改 STREAMINFO 声明）。它**不能**约束消费者的行为，**不是**对齐 MA 的手段（见第六部分坑 A3）。
- **短音频尾帧**：libFLAC 常驻编码器是同步回调，无 ffmpeg 那种 ~1.1s lookahead；但 `stream/end` 时要 `finish()` / `flush()` 逼尾帧，否则最后一截（不足一块）丢失。
- **不改设备固件、不做 opus**（裸 opus 被客户端拒收，9.x 明确 only PCM and FLAC）。
- 设备端：micro-flac 0.2.0；sendspin-cpp 0.7.2。

## 4.5 备选方案（仅当 FLAC 回归出问题时）

按**代价从小到大**依次试，每步真机回归：

- **方案 A（首选，零风险）：`FLAC_COMPRESSION_LEVEL` 降为 0**。libFLAC compression 0 自选块 **1152** = 24ms < 25ms 喂料 ⇒ **每次喂料必吐一帧**，产出节奏与 PCM 同构，脉冲消失。代价：码率升高，但仍远低于 PCM 的 1.536 Mbps。
- **方案 B：喂料单位改为块大小整数分块**。把 25ms 粒度改为按 4096 样本整块喂。注意这会改变 `pushFrame` 的调度粒度，与绝对时刻调度强耦合，改动面大，仅当 A 不达标再做。
- **方案 C（不建议）**：保持 4096 + 提高设备端缓冲容忍 —— 需要改设备固件，超出本仓边界。

## 4.6 收益定位

| | PCM | FLAC |
|---|---|---|
| 空口占用 | 1.536 Mbps | ≈ 0.7～0.9 Mbps |
| 适用场景 | 局域网、设备解码弱 | 跨网段 / 带宽敏感 |

**推荐语**：局域网优先 PCM（零解码）；跨网段/带宽敏感用 FLAC。但**默认偏好取 FLAC**（ESPHome 默认也是 FLAC 优先）。

---

# 第五部分：多房间组 + 流式解码

> 状态：**A（流式解码）+ B（组管理）全部完工**，已随 **v3.0.36** 发版。本部分保留为现行设计说明。

## 5.1 流式解码（`PcmWindow`）

**动因**：原 `defaultSource` 把整曲一次解成内存 F32 —— 320 秒歌曲 ≈ **122MB PCM**，切歌时新旧缓冲重叠 → ~570MB 尖峰；超长单曲会把子进程内存顶到很高（fork 未设显式堆上限，由 Node 默认 old-space 上限兜底）。

**做法**（`streamSource.ts`；流式解码**恒开**——旧 `SENDSPIN_STREAM_SOURCE` 开关已于 2026-10-08 移除，保留多少未消费 PCM 改由插件页「解码窗口上限」配置，30s~10min 可配、缺省 30 秒）：

- **生产者**：每首歌一个长命 ffmpeg（`ffmpeg -ss <offset> -i <url> -ar 48000 -ac 2 -f f32le pipe:1`），后台 reader 持续排入窗口。水位由插件页「解码窗口上限」定（缺省 30s，档位可调至 10 分钟；低水位 = 高水位 − 10s 滞回）；满则停读（ffmpeg 被管道憋住，**天然背压**，无需额外协议）。
- **`pushLoop` 取数**从 `pcm.subarray(lo,hi)` 改成 `window.slice(absLo,absHi)`：命中窗口 → 直接喂编码器（热路径逐字节一致）；未命中但未 EOF → 等（带超时，走现有 `STALL_GRACE` 降级）；EOF 且窗口耗尽 → 结束。
- **seek**：目标在窗口内（±10 秒占绝大多数）→ 只改 `positionMs`，零成本；窗口外 → 杀 ffmpeg 按 `-ss` 重起，空窗 ~1 秒。
- **stop**：杀 ffmpeg + 清窗口（`reclaim.test.ts` 的「停后释放」语义保留）。
- **接口兼容**：保留 `PumpSource` / `GroupAudio` 整包接口，`GroupAudio` 加可选 `stream?: PcmWindow`；有 `stream` 走窗口路径，否则走老路径。现有注入测试（`overridePumpSource`、`pumpEnd`、`reclaim`、`pumpFallback`）**零改动**。
- announce 的 TTS 短包（0.5 秒级）保持整包 `decodeToF32`，不动。

**窗口上限可配**（插件页「解码窗口上限」，30s~10min，缺省 30 秒=最省内存档；2026-10-08 起由「固定 30 秒」改为可配，且**歌长 ≤ 上限时整曲保留**：不淘汰、不背压，前后 seek 全程命中窗口）。

## 5.2 组管理 API：壳复用、核分流

**不另起 `/v1/sendspin/groups`** —— 平行系统必腐化（权限 / WS / 前端 / QC 全 duplicate），且用户要理解两套「群组」是实现泄漏。复用既有 `/v1/groups` + `group:<id>` peer。

**成员 id 命名空间化**：`dlna:<id>` / `sendspin:<clientId>`，裸 id 继续沿用 DLNA（存量组零迁移）。

**增量成员口**：

```
POST /v1/groups/:id/members
Body: { add?: string[], remove?: string[] }
→ 一次调用可同时加减，原子执行，返回更新后 group（含成员详情，免二次 GET）
```

- 为手机场景而设：单成员幂等（add 已存在 = no-op），无 read-modify-write，两台手机同时加不同设备不丢成员；弱网重试安全。权限/owner 校验复用 PUT 同一套；WS 照常广播 `group_updated`。
- **PUT 保留 `setMembers`（精确顺序，leader = 首个在线成员）**，POST 增量口走 `applyMemberDelta`；「新增 → 加入对齐」钩子只存在一份（`alignGroupMembers`：dlna 走 `rejoinMembers` cast + seek，sendspin 走 `sendspinGroupJoin` 直播沿，摘除走 `sendspinGroupLeave`）。

**`group:<id>` 扇出按 kind 分流**：transport 类经 QC 零改动；mute 逐成员按 kind 分发（dlna 走 RenderingControl，sendspin 走组/连接双置位）；watchdog 探活/对齐仅 dlna 成员，悬挂判定含 sendspin 在线。

**Flutter 流程**：`GET /v1/peers` 选设备 → `POST members {add:[...]}` → 收 WS `group_updated` 刷新。播放/音量/静音走 `group:<id>` peer 口。

## 5.3 直播沿加入 + **late-join 回填**（对齐 aiosendspin `on_role_join`）

sendspin 版「rejoin」：`stream/start`（codec_header + 格式）→ `members.add` → 收帧；摘除：`members.delete` + `stream/end`。编码器按 `(codec, gain)` 分组共享（§2.6），**PCM + FLAC 混编可并存**。

> ⚠️ 本节曾被写成「**不抄 MA 式回填**」，那是错的 —— 见坑 B14。当时理由是「时间戳绝对 + 按 ts 排播天然对齐 ⇒ 新成员无需历史」。这只证明了**对齐**不需要历史，**没有**回答**出声延迟**。

### 为什么必须回填

预填充会把组游标推到**领先墙钟一整个水位**，新成员只从游标之后收帧 ⇒ 首帧时间戳落在 ≈29s 之后 ⇒ 设备老实等到那一刻才播。
MA 的回填**不是为了对齐**（MA 同样用绝对时间戳），而是为了让新成员拿到它**本该已经收到**的音频、立刻出声。
详见坑 B14（「对齐不需要历史」≠「出声不需要历史」）。

### 本仓实现要点（`SendspinGroup.seedLateJoin`）

1. **目标时刻 = `now + send_ahead + 100ms`**。设备**按 `ts − send_ahead` 决定何时播**这一块（帧头只有 9B：type + 8B 微秒 ts，**不含** send_ahead；设备用自己那个，未协商时默认 800ms），所以「没落在过去」的充要条件是 `ts ≥ now + send_ahead`。
   ⚠️ 这点与**起播锚点不同**：起播时没有别人在对齐，锚点可以自选提前量（`min(send_ahead, 800ms)`）；late-join 必须**贴住既有时间轴**，否则新成员一进来就 underrun。
2. **跳过起点早于目标时刻的 chunk**（MA：「straddling 的整块跳过」）。
3. **回填量受设备容量钳制**（`capacityLimitedPrefillMs`，§2.5）—— 否则一进来就把设备灌满 → 逐帧拒收。
4. **先 `stream/start`、后音频**（复用 `pendingAnnounces` + `flushAnnounceFor`，§2.4 同款约束）；设备报 `available:false` 时不回填。
5. 缓存**按曲清零**（`resetPushMeter`）—— 上一首的字节对新流毫无用处，留着只会把新成员灌进已播完的音频。

**效果**：新成员约 **0.1s 出声**，且与老成员播的是**同一份时间戳**（天然对齐），不再等一个水位。

**240 真机实测**（2026-09-24，es主卧 `3C:0F:02:F9:69:E4`，FLAC，容量 4.8MB → 钳到 29995ms/60%）：

```
服务端: sendspin late-join 回填: client=3C:0F:02:F9:69:E4 codec=flac
              chunks=341 span=29099ms target=879930us(ahead of now)
        SYNC LOST=0  Lost sync=0  零产出=0  Failed to send=0  frozen=0
        tracker pos: 2→7→12→…→42   (每 5s 涨 5s，1:1)

设备侧(ESPHome 2026.9.0，join 后 ~1.6s 内):
        sendspin.client: Stream Started                        ← 33.919
        sendspin.sync_task: Processed new codec header: flac, 48000 Hz, 2 ch, 16-bit
        speaker_source_media_player: State changed to PLAYING  ← 33.961
        i2s_audio.speaker: Starting                            ← 34.046 = 真正出声
        计数: Stream Started=2  State changed to PLAYING=3
              Failed to send audio chunk=0  Lost sync=0  Regained sync=0  underrun=0
```

=> 新成员在**加入的同一毫秒**拿到 29.1 秒音频（覆盖它本该收到的那一整段），约 **0.13 秒后 i2s 起播**，整组全程零失步、零拒收。

**测试锁**：`lateJoinBackfill.test.ts`（8 例）—— 首帧不在过去、≈100ms 出声、截止于组游标、只剩过期缓存时不回填、`available:false` 不回填、容量钳制、按编码组取字节、成员数不影响推进量。

## 5.4 内存对照

| | MA 上游 | 我们（流式开关开时） |
|---|---|---|
| 有界量 | 队列 6.4 秒 + 背压 30 秒 + 历史 1 秒 ≈ 37 秒 | 窗口 30 秒 + 历史 5 秒 ≈ 35 秒 |
| F32 缓冲 | ≈ **14MB** | ≈ **13MB**（+ ffmpeg 常驻 ~15MB，两边都有） |
| 与曲长关系 | 无关（O(1)） | 无关（O(1)） |

- 整曲缓冲（122MB/320 秒歌、长单曲 OOM）这个主要矛盾**两侧都已消除**。
- **成员越多我们相对越省**：MA 每成员一条 DSP ffmpeg 链（各带内部缓冲），我们是单 pump + 每成员一个 libFLAC 编码器（块缓冲 4096 样本 ≈ 0.7MB/成员）。
- 240 实测（3.0.35 整曲缓冲期）：主进程 ~220MB 平稳；子进程 ~300MB 基线、切歌尖峰 ~570MB，锯齿回落无单调泄漏。回收点：播完/切歌/停止即 `pcm = null`，断连/空组走 `stopGroupPump` + `reclaimSendspinOrphans`。

---

## 5.5 成员级 A/V 延迟补偿（v4.8.0，按成员一格）

组里每个成员独立一格：`player_groups.member_delays_json`（成员 id `sendspin:<clientId>` / `airplay:<deviceId>` → ms，±30000 / 步进 10）。**正数 = 该设备更晚出声**；旧按协议三格（airplay/airplay2/sendspin_delay_ms）已删除，**旧值不迁移**（v4.8.0，升级后归零重调）。

- **sendspin 侧生效（帧级、真·实时）**：`sendspinDelayUsOfClient(groupName, clientId)` 动态读缓存 → 逐帧下发 `c.sendAudio(ts + sendspinDelayUsOf(clientId), data)`（`server.ts` `SendspinGroup.deliverChunks`）+ 迟到回填逐客户端同偏移（`server.ts` `seedLateJoin`，`const dspDelayUs = sendspinDelayUsOf(c.clientId ?? "")`）；下一次 `pushFrame`（约 0.5~1s，取决于设备 `send_ahead`）即按新值打戳，无会话重建。
  - `SendspinServer.groupDelayUs(groupName, clientId)` 只是 `sendspinDelayUsOfClient` 的转发口（`server.ts` `SendspinServer.groupDelayUs`）；单测桩 server 没有该方法时 `sendspinDelayUsOf` 兜底 `0n`（`server.ts` `SendspinGroup.sendspinDelayUsOf`）——这条兜底是「单测全绿、真机不生效」的经典静默失效点，已由 sendspin guard P5 钉死。
- **airplay 侧生效（桥会话锚点，v4.11.0）**：成员补偿**只**进桥锚点 —— `control.ts` 的 `bridgePrepareDevice` 传 `anchorShiftUs = getMemberDelayMs(groupId, "airplay:<deviceId>") * 1000`（组时间线模式且带 groupId 时）；桥内 `planBridgeAnchor` 得到 `mapAnchorUs = sync ? anchorUs + shiftUs : anchorUs`，而送包节拍 `beatAnchorUs` 只含组延迟补偿（`groupDelayUs(rate)`，全组同一值）。
  - **投递戳/窗口不再带补偿**：`bridgeDeliveryShiftUs` 在 `bridgeSyncGroupTimelineEnabled()` 下恒 `0n`（`server.ts` `SendspinGroup.bridgeDeliveryShiftUs`）。旧行为（补偿进投递戳）实测会造成「同刻不同内容」：+2000ms 成员 skip 4.75s / 两次 pacing rebase、-650ms 成员 `droppedFrames` 12s。
  - 锚点在**建会话时算死** ⇒ 改值必须重建该成员桥：`PUT /v1/groups/:id/delays` 的 D9 三段兜底（`bridgeRebuildDelayDevice` → 子进程 `rebuildForShift` → `reconnectRaop`；失败再 `rebuildBridgeRoutes`，最后逐成员 `bridgeJoinMember`），代价 1~2s 静音。
  - 回退开关 `MF_BRIDGE_SYNC_GROUP_TIMELINE=0` ⇒ 恢复旧口径（补偿进投递戳、锚点不含补偿）。
- **铁律**：`ring` 的 `tsUs` 一律不打偏移（时间线唯一基准，§2.6）；同组同 gen 由 `BridgeGroupAnchorRegistry` 共享同一个 `anchorUs`，各成员只是各自锚点再平移自己的 shift ⇒ 送包节拍全组对齐、只有可听时刻按成员错开。
- **late-join 回填必须逐客户端带各自偏移**，否则新成员「一进场就错位、后进门」。
- 接口 `GET/PUT /v1/groups/:id/delays`（PUT 收 `{memberId, ms}`，越组 400）；细节唯一出处 [group-权威方案文档.md](./group-权威方案文档.md) §6。
- **混合组锚点 lead 组级可配（v4.9.0）**：`player_groups.mixed_anchor_lead_ms`（0/NULL = 自动 = 常量 `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US` 默认 5000ms；>0 = 用户值，0~30000 / 步进 100）。streamEngine 重锚混合组分支组值优先（`mixedAnchorLeadUsOf` 回退常量）；**读值绕 delayCalib cache 直查 db**——子进程 fork 后 cache「写时更新、无失效广播」结构性陈旧，读频率 = 每次重锚一次，WAL 直查一致性足够；PUT 后**下一首切歌生效**，无重建。纯桥组深锚 `bridgeStartLeadUs` 与非桥分支零改动。

## 5.6 下一首预取（已删除，2026-11-26）

S1 下一首预取已随 commit `a9ed7c76`（v4.15.11）整条删除：`next_track_prefetch` 配置键、`maybeStartNextPrefetch` 态机、`bridgePrefetchConfig.ts` 与 P6 守卫均不再存在。曲末只剩「接续跳过」与「等设备播完存量」两条路，详见文末 v4.15.11 增补。

# 第六部分：踩坑记录（**特色错误必须记住**）

> 这些是**真的踩过**的坑，不是假设。每条：现象 → 当时的错误判断 → 真相 → 正解。
> 分两组：**A 组**是早期真机排障期（2026-09-17~18）的「看着像对的」错误；**B 组**是 v4.0.17→v4.0.18→v4.0.19 三轮迭代踩的坑。

## 6.1 A 组：早期真机排障（11 条）

### 坑 A1 —— 给音频帧头加了 4 字节 `send_ahead`（最严重，完全无声）

- **真相**：`send_ahead` **根本不是 wire 字段**。设备 `sendspin-cpp` 的处理是 `client.cpp` 只剥 1B type → `player_role.cpp` 常量 `BINARY_TIMESTAMP_SIZE = 8` → **8B 之后一律当作编码音频**。多出的 4B 落在 payload 头部，首字节 `0x00` 而非 FLAC 同步字 `0xFF` → 每包 `Serious error decoding FLAC file`。
- **教训**：**wire 格式的对错只有接收方能定义。** 任何「对齐某个参考实现」的推断，都必须回到接收端源码逐字节验证（`grep -rn "send_ahead" sendspin-cpp/` → **零命中**，一句话就证伪了）。
- **⚠️ 2026-10-24 方向反转**：本坑仅适用于 2026.9.x 固件（`BINARY_TIMESTAMP_SIZE=8`）。2026.10.x 固件（sendspin-cpp 0.9.3）已按 rc1 规范把音频帧头升为 **13B（含 4B `send_ahead`）**——同样的 4 字节错位换了方向：9B 服务端对 2026.10 固件整链无声。教训升级版：**帧头口径跟着接收端固件版本走，换固件版本必须重新逐字节核验帧格式**（见文首增补节）。

### 坑 A2 —— 把 STREAMINFO block size 当成「决定性根因」

- **真相**：block size 必须正确（它是**必要条件**），但真正的决定性根因是坑 A1 的帧头错位。改 block size 时设备仍然静音，只是日志里少了一类报错，于是被误读成「接近解决了」。
- **教训**：**相关不等于因果**，尤其在错误分布在多个层面时。「改完日志变好」和「症状消失」是两件事 —— 判断标准要定死在**最终症状**（出声/流畅），不能中途换成「报错变少」。

### 坑 A3 —— 用 `-frame_size 4096` 去「对齐 Music Assistant」

- **真相**：`-frame_size` **不是 flac encoder 的正式 AVOption**（`ffmpeg -h encoder=flac` 不列出），但作为通用编码器参数**实际生效**，而且会改变 STREAMINFO（`4096` → 声明 `1000 1000`）。ffmpeg 48kHz **自选 4608**。`-frame_size` 只影响编码器声明，**不能**约束消费者行为。
- **教训**：把一个「看起来生效的参数」当成「这就是 MA 的秘密」，是典型的**把巧合当规律**。正确做法：让 ffmpeg 自选，然后**用编码器自选的块大小作为喂料单位**，并**从真实流里提取 STREAMINFO**，而不是两边各写一个魔数。

### 坑 A4 —— 固定 `sleep(25)` 做 pacing（一卡一卡的真凶）

- **真相**：encode + send 本身有开销，实际周期约 26ms，而时间戳只推 25ms。每包落后 1~1.8ms 并**单向累积**，实测漂到 **−611ms**。设备 hard sync 阈值只有 **5ms**，越界就往音乐里**插静音**补空 → 听感「一卡一卡」。
- **教训**：任何「循环 + 固定 sleep」的节流都会累积漂移。必须**绝对时刻调度**，让误差正负自校正。另外：设备侧的同步阈值是**毫秒级**的（5ms！），不要假定「几十毫秒无所谓」。

### 坑 A5 —— 相信「服务端日志全绿 = 成功了」

- **真相**：这些只是**协议层**的证据。上述日志全部出现、而实际上**完全无声**的情况，至少发生过两次 —— 协议层通了不等于耳朵旁边有声音。
- **教训**：必须有一套**独立于己方的外部判据**。现在有了：6053 读回 `media_player state=2 (PLAYING)` —— 那是设备自己承认在播。在此之前只能靠用户耳朵，这是不可接受的验证链。

### 坑 A6 —— 设备日志抓晚了一拍 → 反过来改正确代码

- **真相**：`speaker_mixer Starting` **只在首次打印**；`Processed new codec header` 也只在流建立瞬间打印一次。如果在**播放之后**才启动日志订阅，必然漏掉 → 「日志里没有」被误判成「没发生」。
- **教训**：**先起订阅 → 确认连上 → 再触发动作 → 全程同一订阅内观察。** 采样时序错误会被读成事实。

### 坑 A7 —— 以为 `reboot_timeout: 60s` 是「延长」重启间隔

- **真相**：官方原文 `Can be disabled by setting this to 0s. Defaults to 15min.` → **`0s` 才是关闭**，`60s` 会变成**每分钟重启一次**，比 15min 糟得多。
- **教训**：涉及「0 表示什么」这类反直觉语义，**必须读官方文档原文**，不能凭字面推。

### 坑 A8 —— 以为 HA 连着 6053 就是「像 Music Assistant 那样解决问题」

- **真相**：**MA 从不连 6053**（它只做 8927/8928）。MA 那会儿不重启，是因为当时有别的东西连着 6053 —— 多半是开着 ESPHome Dashboard 看日志。我们持久化连一条 6053 是**复刻一个巧合**，不是修根因。
- **教训**：当 A、B 两种情形结果不同时，要先证明**那个变量真的不同**，不然只是在做模仿。

### 坑 A9 —— 调试脚本自己掩盖了正在排查的 bug

- **现象**：调 watchdog 期间一切正常，脚本撤走后立刻开始每 15 分钟重启。
- **真相**：`aioesphomeapi` 订阅日志本身就是**一个 6053 client**，不断把 `reboot_timeout` 计时清零。
- **教训**：**观测手段本身会改变被测系统**（观察者效应）。收尾时一定要撤掉观测再复现一遍。这条最隐蔽 —— 排查工具和问题是同源的。

### 坑 A10 —— 想当然地认为「6053 能控制播放」

- **真相**：连上去 dump 后发现，**只有 1 个实体暴露**（没有 `name` 的实体 ESPHome 不暴露到 API），而且其 `featureFlags = 0x12520d` 里**没有 `SEEK` / `NEXT_TRACK` / `PREVIOUS_TRACK` / `PLAY`** —— 只能停不能起，也不能切歌、不能 seek。因为该实体背后是 speaker pipeline，面前只有一条 PCM 流，**压根没有曲目和队列的概念**。
- **教训**：**能力要向设备询问，不要凭 yaml 里的组件名推断。** 成本极低（一次 connect + dump），比写完代码才发现不支持便宜太多。

### 坑 A11 —— `esphome-client` 的 PSK 字段名写错

- **真相**：这个库叫 **`psk`**（client 标识也是 `clientId` 而非 `clientInfo`）。写错后**静默走明文握手**，设备回一个 `0x01` noise 指示字节 → `EncryptionRequiredError`。另外它也**没有 `error` 事件**，失败原因是挂在 `lifecycle` 的 `disconnect.cause` 上。
- **教训**：跨库 API 不要靠包名迁移经验。**让类型系统先拦一遍**——这两个错误都是 `tsc` 报出来的。

## 6.2 B 组：v4.0.17 → v4.0.18 → v4.0.19 → v4.0.20 四轮迭代（15 条）

### 坑 B1 —— 把「服务端只推 800ms」当成根因

- **现象**：解码日志 `lead=800000us`，只有 0.8 秒在途，设备抗抖动窗口极小。
- **错误判断**：认定「根因 = 服务端预推太浅」，打算直接把 `send_ahead` 硬编码抬到 2～3s 了事。
- **真相**：800ms 是**设备从未上报三个时序参数**时的保守回落缺省；而真正缺的是「**服务端完全没读 `buffer_capacity`**」——它根本不知道设备能吃多少，自然也就算不出该推多深。
- **正解**：做成**可配档位 + 按设备容量自动钳制**（§2.5）。硬编码一个更大的常数只是换了个拍脑袋的数。

### 坑 B2 —— 把 `buffer_capacity` 当成「时长」

- **错误判断**：看到 `buffer_capacity: 1600000` 以为是 1600000 微秒/毫秒级别的时长。
- **真相**：单位是**字节**。ESPHome 源码实锤：`components/sendspin/__init__.py` 把 `CONF_BUFFER_SIZE`（`media_source` 里 `cv.int_range(min=25000)`）塞进 `audio_buffer_capacity`；aiosendspin 同名字段作 `BufferTracker(capacity_bytes=...)` 消费。真机 `1600000` = 1.6MB = ESPHome 的 `buffer_size`。
- **正解**：按字节换算，除以**实测码率**（字节/秒）才得到秒数。

### 坑 B3 —— `client/state` 的 `state` 解析错位

- **错误判断**：以为 `state` 在 `player` 对象里，且以为日志里的 `output_delay=0ms required_lead=0ms min_buffer=0ms` 是**设备真实上报**。
- **真相**：真机实发 `state` 在**根层**；三个时序参数与 `available`/`buffer_capacity` 该固件**一个都不发**，日志里的 0 一直是**缺省值回显**。
- **正解**：根层优先、`player` 层回落；未上报就当「无约束」，绝不因新增门控砸掉旧设备（§2.11）。

### 坑 B4 —— FLAC 完全无声（最迷惑的一个）

- **现象**：FLAC 链路**完全没有声音**，PCM 正常；服务端日志全绿、进度照走、设备零报错。
- **错误判断**：先怀疑是「设备不认 FLAC」/「协商出错」/「设备丢流」，去查 `stream/start` 时机、查设备 codec 支持。
- **真相**：`codec_header` 的 **last-metadata-block 位错了**（v4.0.18 送 `0x00`）。而且 v4.0.17 之所以「有声」，是因为它**根本没送真实头** —— 它在 `encode()` 之前就兑现宣告，编码器还没产出，于是回落**合成头**（自带 last=1），**纯属偶然正确**。v4.0.18 把宣告延后到「首块音频就绪」后，第一次真正送出真实 STREAMINFO，才暴露了这个字节位。
- **正解**：强制 last 位 = 1（§2.4）。
- **教训**：**「能响」不等于「对」**。一个偶然奏效的回落路径会掩盖真正的 bug，直到你把正确的数据第一次真正送出去。

### 坑 B5 —— 预填充按 100% 容量算 → 逐帧拒收风暴

- **错误判断**：既然协议说 `buffer_capacity` 是硬上限，那把水位正好填到 100% 就是最优。
- **真相**：本仓按**时长**记账（`depth = cursor − now` 再乘平均码率），叠加每 chunk 协议头开销与最多一帧（25ms）水位过冲，**按 100% 算必然踩线** → 灌满后每一帧都被设备拒收（`Failed to send audio chunk` 风暴 + `Lost sync`）。
- **正解**：留 **0.6** 余量（§2.5）。100% → 15.30s 起风暴；60% → 0 拒收。

### 坑 B6 —— 把 ESPHome「三个时序参数报 0」当成设备诉求

- **错误判断**：以为设备报 `min_buffer=0` 就是「设备不需要缓冲」。
- **真相**：这三个参数在 spec 里对 player 是 **REQUIRED**，ESPHome 全报 0 是**客户端侧表达能力缺失**，不是真实诉求。服务端必须自己兜缺省（MusicFlow 兜 800ms，MA 兜 1000ms + 容量约束）。
- **正解**：不要信 0；以 `buffer_capacity`（字节）为准。

### 坑 B7 —— 未配 `network:` 块 → 高性能网络优化被自动打开

- **现象**：设备每隔几分钟掉一次流。
- **真相**：未配 `network:` 块时，`enable_high_performance` 被 sendspin 组件**自动启用**；社区（6 台 louder-esp32 实测）确认这是掉流主因。
- **正解**：显式配 `network: { enable_ipv6: true, enable_high_performance: false }`。

### 坑 B8 —— `decode_memory: internal` 在 S3 上无收益

- **错误判断**：以为放内部 RAM 解码更快、更稳。
- **真相**：官方明写 `internal`「**Has minimal benefit on the ESP32-S3**」。S3 + Octal 80MHz（最快 PSRAM）上 internal 无收益，还白吃紧张的内部 RAM。
- **正解**：`decode_memory: psram`（默认）。

### 坑 B9 —— 以为 PCM「更简单所以更稳」

- **错误判断**：PCM 是 memcpy、零编码成本，直觉上「更不容易出问题」。
- **真相**：PCM 48k/立体声/16bit = **1.536 Mbps**，是 FLAC 的约两倍空口占用，40 包/秒，在 WiFi 上压力更大。ESPHome 默认偏好其实是 FLAC。
- **正解**：默认 FLAC（§2.3）。PCM 只作为兜底。

### 坑 B10 —— 单测全绿 ≠ 真机不炸

- **现象**：本地 `187 文件 / 1598 例`全绿，真机上设备却在逐帧拒收。
- **真相**：设备侧的拒收/失步**不进容器日志**，服务端「看起来」全绿。
- **正解**：涉及容量/时序的改动，必须走真机受控 A/B（§7.6），看设备侧计数。

### 坑 B11 —— 热替换漏了「新 import 的模块」→ 崩溃循环

- **现象**：热部署后容器 `Restarting (1)` 死循环，`SyntaxError: The requested module './constants.js' does not provide an export named 'PREFILL_BUFFER_MAX_MS'`。
- **真相**：把预填充常量从 `streamEngine.ts` 搬到 `constants.ts`（避免循环 import）后，**只替换了 `streamEngine.js`，忘了 `constants.js`**。
- **正解**：部署自检项要覆盖「**新符号出现在哪个文件**」，别只查出现次数。另：崩溃循环中 `docker cp` 会失败，必须 `docker stop → cp → docker start`。

### 坑 B12 —— 不同曲目的 FLAC 码率差异被误判为「计量错误」

- **现象**：几首歌测出的钳制秒数不一样，怀疑码率计量有 bug。
- **真相**：FLAC 瞬时码率随内容起伏（氛围曲压得狠、码率低；密集曲高）。换算链路其实自洽 —— **在字节口径上恒为容量的 60%**。
- **正解**：以「字节占用率」而非「秒数」判断是否越界。

### 坑 B13 —— 把 HTTP 音频媒体源写成 `platform: http_request`

- **现象**：ESPHome 编译报 `Platform not found: 'media_source.http_request'`。
- **错误判断**：以为 HTTP 音频源就叫 `http_request`（`http_request` 确实是个真实存在的 ESPHome 组件名，于是想当然）。
- **真相**：`http_request` 是**顶层组件**（HTTP 客户端，用于自动化里发请求 / 给自签证书关 TLS 校验），**不是** `media_source` 的平台。HTTP 音频媒体源在 2026.9.0 的正确平台名是 **`audio_http`**。
  **源码实证**（tag `2026.9.0`）：`esphome/components/audio_http/media_source.py` **存在**；而 `esphome/components/http_request/` 目录下**没有任何 media-source 平台文件**。所以 `platform: http_request` 必然「平台未找到」。
- **正解**：`media_source: - platform: audio_http`（§3.4）。

### 坑 B14 —— 用「对齐不需要历史」否掉了「出声需要回填」（**曾经写进本文档的错结论**）

- **现象**：播放中把 Sendspin 播放器加入群组，**新设备要等 ≈29 秒才出声**（30s 档）。
- **当时的错误判断**：本文档 §5.3 曾写「**不抄 MA 式回填**」，理由是「时间戳绝对，新成员首帧 ts 即『现在 + send_ahead』，按 ts 排播天然对齐，无追赶概念」。
- **真相**：那个推理证明了**对齐**不需要历史，却把「出声延迟」偷换掉了 ——
  预填充把组游标推到**领先墙钟一整个水位**（§2.5 的抗抖动余量本身），而新成员只从**游标之后**收帧 ⇒ 首帧时间戳在 29s 之后 ⇒ 设备老实等到那一刻才播。
  MA 的回填也**不是为了对齐**（MA 同样用绝对时间戳），而是为了让新成员**拿到它本该已经收到的音频**，从而立刻出声。
- **正解**：`seedLateJoin` 回填「起点 ≥ `now + send_ahead + 100ms`」的缓存 chunk（§5.3）。

### 坑 B15 —— 「每成员一个编码器 + 每批产出取 max」把**并集**当成时间线推进量

- **现象**：FLAC 链路下播中加成员 → **整组一卡一卡**；且**只有当前这首坏，切下一首就恢复**。
- **当时的错误判断**：`pushFrame` 的注释写着「各成员产出的样本总应相同，取 max 以防某成员缓冲未吐拖慢时间线」—— 这个前提在**块编码器**下不成立。
- **真相**：libFLAC 攒满 4096 样本（≈85ms）才吐一帧，而喂料粒度 25ms ⇒ 每 3.4 批只有 1 批有产出。两个编码器的**块相位由创建时刻决定**：起播时全员同时创建 ⇒ 相位恒同 ⇒ 时间线正确；**播中加入者**的编码器在流中途创建 ⇒ 相位任意错开 ⇒ 逐批取 max 变成**并集计数**：

  ```
  批 k  : A 吐 4096 / B 吐 0     → 记 4096
  批 k+1: A 吐 0    / B 吐 4096  → 再记 4096   ← 两批共记 8192,真正上网只有 4096
  ```

  游标按 ~2× 推进（真机实测净 1.44×），帧时间戳跑到墙钟前面 → 设备排程跟不上 → 反复 `SYNC LOST(state=error)` ↔ `synchronized`（240 实测峰值 556 次/分钟，两台一起）。游标全组共享 ⇒ **全员一起卡**。「切歌即恢复」的指纹也由此解释：新曲全员重新创建编码器，相位重新对齐。
- **正解**：① **按 `(codec, gain)` 分组编码**（同组只编一次、字节分发给全组 ⇒ 结构上不存在相位错开）；② 时间线推进取 `max(各组**累计**交付样本)` 的增量，而非「每批取 max」（§2.6）。

## 6.3 这些坑的共同模式（提取成规则）

| 模式 | 犯在哪 | 防呆规则 |
|---|---|---|
| **拿参考实现当协议标准** | A1、A3、B4 | wire 格式只认接收端源码；「某实现这么做」不是证据 |
| **把相关当因果** | A2 | 判断标准必须锁定最终症状，中途不得换成「报错变少」 |
| **累积漂移** | A4 | 循环节流一律用绝对时刻，不用固定 sleep |
| **只看己方日志** | A5、B10 | 必须有外部判据；服务端自证不算证据 |
| **采样时序错** | A6 | 先订阅后触发，全程同一会话 |
| **字面理解反直觉参数** | A7 | `0s`、负数、`-1` 这类特殊值必须读官方原文 |
| **和结果只相关不因果的「解法」** | A8 | 先证明变量确实不同，再宣称修复 |
| **观察者效应** | A9 | 收尾必撤观测复现 |
| **凭配置推断能力** | A10 | 向设备询问能力，一次 dump 即可 |
| **跨库 API 记忆** | A11 | 交给类型系统 + 一次真跑 |
| **偶然正确掩盖真 bug** | B4 | 「能响」不等于「对」；要问「这条路是设计走通的还是碰巧走通的」 |
| **把缺省回显当成设备诉求** | B1、B3、B6 | 日志里的 0 先问「是谁写的 0」；未上报 = 无约束，不是零诉求 |
| **拍脑袋定常量** | B1、B5 | 一切阈值都要有来源（设备宣告 / 实测 / 规范条款），并留安全余量 |
| **用一个正确结论否掉另一个问题** | B14 | 「X 不需要 A」≠「Y 不需要 A」：先锁定症状，再证明该机制与**这个**症状无关 |
| **拿「各成员应当相同」当不变量** | B15 | 有状态编解码器（块编码器）下成员间**相位可以任意错开**；聚合口径必须在结构上不可能被相位影响 |
| **同一个事实在两侧各算一次** | C1、C3 | 只能有一个「产地」；其余人读结论，不重算 |
| **把辅助指标当权威指标** | C4 | 先问「这个数里还含什么」（`inQueueMs` 含对齐静音），权威量通常只有一个（`deltaUs`） |
| **按成员分叉共享节奏** | C2 | 共享时间线上任何 per-member 分叉都会把「同一时刻同一内容」这条不变量打掉 |

---

## 6.4 C 组：曲末接续判定（2026-11-24，4 条）

### 坑 C1 —— 「两侧判据写成一样就不会冲突」

- **当时判断**：起播侧（`playerCore`）与泵侧（`pushLoop`）都用 `continuityGates + continuityWindowOk`，判据同源，重复判一次无妨。
- **真相**：判据同源 ≠ **求值时刻**同源。`waitUs = from − now` 是随墙钟变化的量：240 实测曲末
  `差=35317ms`（同一现场事件，早期记录写 35316，以 35317 为准）被旧阈值 35000ms 否决，1.5s 后起播侧再算却通过 ⇒ 起播侧 `continuity=true`、
  泵侧 `false`，两套时间轴并存（轻则多一条 BOUNDARY，重则 ring 顺序被未来帧打断）。
- **正解**：曲末那一拍用 `cursorUs` **一次定死** granted/denied（`continuityCommitted` /
  `continuityDenied`，`streamEngine.ts:2025/2028`），两侧只读（§E-2）。

### 坑 C2 —— 「自然播完 = 没打断，所以 `interrupted = pump.active` 够用」

- **当时判断**：`pump.active` 为真就说明这次起播打断了上一曲。
- **真相**：`pushLoop` 收尾后 `running` 仍是 true，而 QueueController 的 auto-advance 要等
  poll（5s 一轮）之后，两者之间有 **~350ms** 窗口。旧判据把这段窗口判成「手动打断」
  ⇒ 清 ring ⇒ 泵把新曲首帧锚在已清空的时间线之后（`base=now+33.3s`）⇒ 两台桥同时断粮。
- **正解**：`interrupted = pump.active && !pump.naturalEnded`（`playerCore.ts:482`；
  `naturalEnded` 见 `streamEngine.ts:720-722`，置位 `endedNaturally = contentEnded && !truncated` `:2186`）。

### 坑 C3 —— 「清 ring 只是清音频，不影响锚点」

- **当时判断**：非接续分支 `clearPlayback()` 清空 ring 后，泵的锚点自然会回落到「墙钟 + lead」。
- **真相**：泵仍持有 `continuityFromUs` 指向旧曲内容尾 ⇒ 锚点继续取 `contig`，而那段时间线已经不存在。
- **正解**：非接续分支必须调 `dropContinuityHandover()`（`streamEngine.ts:1153-1168`，调用点
  `playerCore.ts:512`），撤回承诺并清 `continuityFromUs`/`lastContentEndUs`（§E-5）。

### 坑 C4 —— 「设备 `inQueueMs` 就是缓冲深度」

- **当时判断**：`inQueueMs` 2.6s 说明设备有 2.6s 缓冲，可以拿它当目标调参。
- **真相**：里面含**对齐器补入的静音**在设备队列里排队（同一段 `insertedFrames=117866` ≈2.67s）；
  forceNow 语义下设备「到包即播」，lead 拉长不转化为缓冲（cold lead 3s 时 `deltaUs` 仍 1.56s）。
- **正解**：真实出音提前量看 `deltaUs`（历史 2.06s / 当前 1.56s），`driftUs=0` 表示时间线对齐；
  父侧投递实测是 1.0x（15s/600 块×25ms），`bufferedMs=0` 不等于「投得不公平」（§E-7）。

---

### 坑 C5 —— 「时间线跟 fed 一致就说明没有丢音频」（2026-11-30）

- **当时判断**：`dbgProducedMs == dbgTimelineMs`、`dbgDeltaMs=0` ⇒ 时间线正确、编码器没有积压。
- **真相**：这两项都是**上包络**口径。有桥时 `pcm:100` 虚拟组每批 1:1 交付，把 `max(累计)` 顶到 fed；
  FLAC 组仍压着一块残块（`fed % 4096`），设备在换曲交接点固定落后这段时长。
  「时间线自洽」不等于「每个编码组都交付完」。
- **正解**：曲末按组 `flush()` 并走同一记账（§2.10.1）；验收看**设备端换曲点 Lost sync=0**，
  而不是只看服务端时间线相等。

# 第七部分：验证方法

> 调试的总原则：**先问设备、再读源码、再抓字节、最后才调参**（§7.8）。
> 模拟器是 lenient 实现、真机（sendspin-cpp）是 strict 实现 —— **模拟器全通不代表真机能通**，反之亦然。

## 7.0 按症状找入口（出问题先看这张表）

| 症状 | 最可能的根因 | 直接查 |
|---|---|---|
| 完全无声，但服务端日志全绿、设备零报错 | FLAC `codec_header` last 位 = 0（坑 B4） | §2.4、§7.1 三件套 |
| 设备建了 `19200` 环形区，但 `speaker_mixer` 始终不 `Starting` | STREAMINFO 的 min/max block size ≠ 4096（§7.4 归档坑） | §7.1 基准序列逐行比对 |
| 一卡一卡 / 节奏越播越偏 | 用固定 `sleep()` 做 pacing，累积漂移（坑 A4） | §2.7 |
| 播十几秒后逐帧 `Failed to send audio chunk` | 预填充水位 > 设备容量（坑 B5） | §7.2 服务端日志 → §2.5 |
| `Lost sync (Xus off)` 风暴 | 同上，容量越界的具体表现 | §7.2 |
| 每 5~6 分钟重拨一次（假重连循环） | 在等设备回 `server/activate`（真机**永不回**）→ 15s activation timeout 自杀 | §2.1 条款 2 |
| 每次都「准时 30 秒」断开 | 握手卡在 `HELLO_SENT`，撞 30 秒红线被 drop | §2.1 条款 3、§7.4 |
| 设备回 `goodbye: another_server` 后**永不再连** | `dial_targets.json` 里留了设备自身 `:8928` → `noAutoRedial` 永久抑制 | §2.12 |
| 进度 / 歌词从缓冲深度起跳（如设 10s 就从 `00:10` 开始） | 报了「已推送」位置而非「可听位置」（v4.0.19 已修） | §2.8 |
| 选了 15/20/25/30 档却感觉没生效 | 被设备容量**正常钳制**（不是失效）→ 需调大设备 `buffer_size` | §7.2 找 `clamped prefill` 日志 → §3.2 |
| 设备日志一条都收不到 | 方法一漏了 `dump_config=True`；或错过窗口期 | §7.3 |
| 冷启播完全没反应，但暂停后恢复正常 | 只调了 `pump.resume()`，没走 `playMedia` 冷起播 | §2.13 冷起播条 |
| 模拟器能播、真机不能（或反之） | 模拟器 lenient / 真机 strict，不能互相背书 | §7.7 |

## 7.1 出声判据（设备侧）

| 层 | 判据 |
|---|---|
| 协议 | `Processed new codec header: <codec>, 48000 Hz, 2 ch, 16-bit` |
| 播放器 | `State changed to PLAYING` |
| **出声三件套** | `speaker_mixer Starting` → `i2s_audio.speaker Starting` → `96000 ring_buffer [speaker_task]` |
| **6053 只读面** | `media_player state=2 (PLAYING)` |
| **最终** | **用户耳朵验收** ← 唯一有效判据 |

**正确出声的设备侧关键行**（首次起播时的顺序基准；切歌时 `speaker_mixer`/`i2s_audio` 不再打印，属正常）：

```
Stream Started → Processed new codec header: flac, 48000 Hz, 2 ch, 16-bit → State changed to PLAYING
Created ring buffer with size 19200                  ← 解码环形区（早于三件套）
speaker_mixer:369 Starting                           ← 输出链路起来（关键标志）
i2s_audio.speaker:070 Starting                       ← I2S 输出起来（关键标志）
Created ring buffer with size 96000 [speaker_task]   ← 输出环形区（关键标志）
```

> 三件套 `speaker_mixer Starting` / `i2s_audio.speaker Starting` / `96000 ring_buffer` **只在首次出现一次**，后续切歌不再打印 —— 不代表掉链。
> 判「有没有掉」看有没有 `stopped`；切歌只有 `Stream ended → State changed to IDLE → Stream Started → PLAYING`。
> 掉链与重启的区分：出现 `Rebooting` / `Stopped` 才是异常。

## 7.2 服务端自证日志速查

| 日志字样 | 含义 |
|---|---|
| `client/hello: device buffer_capacity=<N> bytes …` | 设备宣告的容量（字节），钳制的分子来源 |
| `… clamped prefill to <ms> by device capacity …` | 档位被容量钳制（带实测码率），**不是档位失效** |
| `SYNC LOST (state=error)` / `synchronized` | 设备失步/恢复的时间线（服务端可自证，不必看设备串口） |
| `Processed new codec header: flac, 48000 Hz, 2 ch, 16-bit` + `State changed to PLAYING` | FLAC 链路真正出声的铁证 |
| `[Esphome] 6053 已连接 …` | 只读监控通道就绪 |
| `sendspin 曲末排空跳过:接续下一首 continuity=1 next=… endUs=… song=…` | 曲末接续**承诺 granted**（`streamEngine.ts` `pushLoop`） |
| `sendspin 接续承诺被时间窗否决: 尾=… now=… 差=…ms song=…` | 跳过排空但窗口不过 ⇒ 本曲**不接续**（`streamEngine.ts` `pushLoop`） |
| `sendspin 接续承诺撤回(ring 将被清空,放弃 contig 锚点) committed=… next=…` | 起播侧判不接续、ring 即将被清（`streamEngine.ts` `dropContinuityHandover`） |
| `[Sendspin][continuity] group=… song=… interrupted=… continuity=…` | 起播侧最终结论（`playerCore.ts` `[Sendspin][continuity]`） |
| `sendspin timeline anchored: base=… contig=… continuity=… lastEnd=…` | 泵侧锚点落地；`contig` 有值 = 接续（`streamEngine.ts` `pushLoop`） |
| `bridge-window-dead dev=… reason=…` | 环里有本代内容、这一拍零帧投出 = **桥断粮**（父侧唯一直接证据，`server.ts` `bridgeBroadcastTick`） |

**设备侧关键错误字样**（`logger: level: DEBUG` 时可见）：`Failed to send audio chunk`（缓冲满逐帧拒收）、`Lost sync (Xus off)`、`Time message N/8 timed out`、`underrun`。
> 注意：稳定播放时设备**零日志**，看计数不看有无。

**调试开关**：`SENDSPIN_JITTER=1`（打印 diff 序列）、`SENDSPIN_PUSH_SPEED`。

## 7.3 设备日志抓取（三法）

### 方法一：原生 API 订阅日志（推荐，可脚本化）

```bash
pip install --break-system-packages aioesphomeapi
```

```python
import asyncio, re
from aioesphomeapi import APIClient
from aioesphomeapi.model import LogLevel

ANSI = re.compile(rb'\x1b\[[0-9;]*m')

async def main():
    api = APIClient("192.168.10.245", 6053, None,
                    noise_psk="<yaml 里 api.encryption.key 的值>")
    await api.connect(login=True)
    def on_log(entry):
        msg = entry.message if isinstance(entry.message, bytes) else entry.message.encode()
        print(ANSI.sub(b'', msg).decode('utf8', 'replace'), flush=True)
    # dump_config=True 是钥匙：不带它经常一条日志都收不到；
    # log_level=DEBUG 才能看到 sendspin [D] 行；message 可能是 bytes，先脱 ANSI 色。
    api.subscribe_logs(on_log, log_level=LogLevel.LOG_LEVEL_DEBUG, dump_config=True)
    await asyncio.sleep(60)

asyncio.run(main())
```

同接口还能查实体状态（播放器是否真在播，比日志更准）：

```python
ents = await api.list_entities_services()   # 找 MediaPlayerInfo(object_id=speaker_media_player)
api.subscribe_states(lambda s: print(s.key, getattr(s, 'state', None)))
# state: 0=NONE, 1=IDLE, 2=PLAYING, 3=PAUSED
```

### 方法二：ESPHome Dashboard → 设备 → LOGS（无线）

最省事，适合人眼盯。注意窗口期：拨号后 30~50 秒、播放起止前后是关键段。

### 方法三：设备 Web 页面 `http://<ip>/events`（SSE，慎用）

实测只下发 `ping`（但 ping 里 `"log":true` 表示服务端支持），`log` 事件没下来。**该通道目前看不到日志，别在这上面烧时间**。用方法一/二。

## 7.4 抓包（服务端侧）与消息速查

```bash
tcpdump -i any -U -w esphome.pcap "host 192.168.10.245"
```

关键消息速查（全是明文 JSON，TEXT 帧；`client/hello` 先行即 legacy 明文模式）：

| 方向 | 消息 | 要看的点 |
|---|---|---|
| C→S | `client/hello` | `supported_formats` 顺序（flac/opus/pcm）、`supported_roles`、**`player@v1_support.buffer_capacity`** |
| S→C | `server/hello` | **五字段必须齐**；`connection_reason` 只能是 `discovery`/`playback` |
| S→C | `server/activate` | `{activities:["playback"], active_roles}`；真机这版直接 `Unhandled`（忽略），不指望它推进状态 |
| S→C | `group/update` | `{playback_state, group_id, group_name}`；spec 要求首次 activate 后立即发 |
| S→C | `stream/start` | `{player:{codec, sample_rate, channels, bit_depth, codec_header?}}`；**FLAC 必须带 `codec_header`，否则整条作废 + 之后每块音频全灭** |
| S→C | 音频帧 | 二进制；opus ≈20ms/包，flac 看编码器脸色 |
| S→C | `stream/end` | 曲终/停止必须发，否则设备永远卡 PLAYING |
| C→S | `client/goodbye` | `reason` 语义：`another_server` = 切到别的 server（服务端 SHOULD NOT 自动重拨）；`restart` 才可重拨 |
| C→S | `client/time` / `client/state` | 心跳与状态（`state:synchronized` + 音量/静音表示会话健康参与中） |

## 7.5 mDNS 速查

见 §2.12。node 单行浏览（仓库自带 `bonjour-service`）：

```js
import { Bonjour } from "/workspace/MusicFlow/backend/node_modules/bonjour-service/dist/index.js";
new Bonjour().find({ type: "sendspin-server" },
  (s) => console.log("FOUND:", s.name, s.host, s.port, JSON.stringify(s.txt)));
setTimeout(() => process.exit(0), 10000);
```

## 7.6 受控 A/B（唯一能证伪的方法）

同一台设备、同一首歌，只改一个变量（档位 / codec / `buffer_size`），同步抓「服务端时间线 + 设备日志」，对比 `Failed to send audio chunk` 与 `Lost sync` 的**计数**。

- 100% 占用必现拒收风暴、60% 必为 0 —— 这是容量匹配是否正确的判据。
- 涉及容量/时序的改动，**必须**走这条路（单测全绿 ≠ 真机不炸，坑 B10）。

## 7.7 模拟器联调

> ⚠️ **本节脚本已于 2026-12-11 删除（native 退役清尾）**：`backend/scripts/` 下的 `sendspin-sim-player.py` / `sendspin-sim-listener.py` / `sendspin-real-player.py` 均不复存在。它们的拨号目标是 MF 自建 Sendspin 服务端 `:38927/sendspin`，MA-Only 下该服务端不存在。**以下内容仅作协议联调的历史记录，不可照做**；现行联调直接对 MA 的 Sendspin provider 与真实设备。

历史上仓库曾自带两个基于官方 `aiosendspin 9.x` 的协议模拟器（含 Noise 加密握手，与服务端互操作已验证），脚本现已删除（见上方横幅）。

```bash
python3 -m venv /tmp/sendspin-venv
/tmp/sendspin-venv/bin/pip install "aiosendspin==9.1.1"      # 要求 Python ≥ 3.12
```

> 注意：官方 `sendspin` CLI（播放器）至今还 pin 着 `aiosendspin~=6.0.1`（前加密时代），连不上合规加密服务端，**不要用它联调**。

**模式一（拨入，模拟普通播放器上线）**：

```bash
/tmp/sendspin-venv/bin/python backend/scripts/sendspin-sim-player.py \
  ws://<服务端IP>:38927/sendspin [静态配对码]
```

- 不带配对码：以未配对访问（UNPAIRED）上线，能播（需服务端允许未配对播放）。
- 带 8 位静态码（如 `12345678`）：同时打开配对窗口，可走设置页静态码配对全流程。
- `SIM_LOG=DEBUG` 看握手/配对详细日志；收到音频会打 `[audio] chunks=... bytes=...`（只计数不放音）。

**模式二（监听，模拟可被拨号的播放器）**：

```bash
/tmp/sendspin-venv/bin/python backend/scripts/sendspin-sim-listener.py [端口] [名字]
# 缺省：端口 18931，名字 MF-Listen-Speaker
```

监听 `0.0.0.0:<端口>/sendspin`，mDNS 不广播（手动填 IP 即可）；服务端拨入后日志显示 `server attached, admitted`。

**联调对照**（两侧日志一一对应）：连上 = `new connection from` ↔ `CONNECTED+ADMITTED`/`server attached`；握手 = `handshake ok: <clientId>`（模拟器无报错即过）；注册 = `activated <clientId> name=…`/`registered Sendspin client`；推流 = 服务端无单帧日志、模拟器打 `[audio] chunks=N bytes=M fmt=…`。

**FAQ**：连上但 `chunks=0` → 看 `fmt=` 的 codec 是否在客户端声明的 `supported_formats` 里；`pairing_required` 被拒 → 未配对会话要开客户端 `unpaired_access`，或走正式配对流程；连不上 38927 → 确认插件 `sendspin-renderer` 已启用、端口（默认 38927）与防火墙，`curl` 拿到 `101` 即 WS 通路正常。

> **已失效**：模拟器脚本已删除（见本节顶部横幅）。现行 Sendspin 由 MA 提供，联调请直接对 MA 的 Sendspin provider 与真实设备验证。

### 7.7.1 真实播放器三实现（230 测试床，2026-10-21 实测）

> ⚠️ **`sendspin-real-player.py` 已于 2026-12-11 删除**：下表 SDK 两行的启动命令不可再用；C++ 宿主（`sendspin-cpp`）与实测数据仅作历史记录。

> 与 7.7 的「模拟器」互补：模拟器只统计字节，**不验证是否真出声**。下面三种实现均把音频真正落到输出端，可量测。

| 实现 | 启动方式 | 输出 | 用途 |
|---|---|---|---|
| **PCM(SDK)** | `sendspin-real-player.py ws://…/sendspin pcm <fifo> MF-230-Real-PCM` | 原始 s16le/48k → FIFO | 验证 PCM 协商 + 推流不丢帧 |
| **FLAC(SDK)** | `sendspin-real-player.py ws://…/sendspin flac <fifo> MF-230-Real-FLAC` | SDK 解码 FLAC→PCM → FIFO | 验证 FLAC 编解码与时间线 |
| **C++(sendspin-cpp)** | 见下方构建命令 | PortAudio → ALSA | 第三方独立实现互操作 |

依赖：

```bash
python3 -m venv /tmp/sendspin-venv
/tmp/sendspin-venv/bin/pip install "aiosendspin==9.1.1" av
```

C++ 宿主播放器（官方 sendspin-cpp，PortAudio 输出）：

```bash
cd /workspace/sendspin-cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j4
# 用 file 插件把输出落盘量测（也可指向 hw:Loopback,0,2）
ALSA_CONFIG_PATH=/root/asound_cpp.conf \
  ./build/examples/basic_client/basic_client -u ws://192.168.10.240:38927/sendspin -l debug "MF-230-CPP-Player"
```

三项实测结果（2026-10-21）：

- **真实出声**：PCM 均值 −20.6 dB / 峰值 −4.0 dB；FLAC 解码后 −20.4 dB / −4.0 dB；C++（音量 100）−18.5 dB / −4.9 dB。
- **流转**：三端两两组合 6/6 通过（含 PCM↔FLAC 跨编码、C++ 与 SDK 互转）。
- **拖动**：三端 × 前跳/回跳/归零 9/9 通过；`[timeline] jump` 证明客户端时间线随服务端 seek 重锚。
- **并发**：C++ 端 `transfer + seek` 并发 3/3 通过，无 `[QueueController][timeout]`。
- **注意**：C++ 示例上报 `volume=0`，需先 `POST /v1/peers/sendspin:basic-client-example/volume {"volume":100}` 再量测，否则输出近似静音（−49 dB）。
- **协议差异**：C++ 客户端握手为 legacy 明文（`legacy unencrypted client`），会出现 `Unhandled server message type: server/activate`，但注册/推流/seek 均正常；SDK 客户端走 Noise 加密。

## 7.8 最低成本的取证顺序（下次照这个走）

1. **先问设备**：连一次 6053，dump 实体与 `featureFlags` —— 先搞清楚它到底能干什么。
2. **再读接收端源码**：grep 关键字段名；**零命中就可以直接证伪一个假设**（坑 A1 就是这么解决的）。
3. **抓真实下发字节**：临时 dump 实际发出的包，和设备期望的格式逐字节对齐。
4. **再谈调参**：参数能改已经多了的现象 ≠ 解决了问题（坑 A2、A3）。
5. **收尾撤观测复现一遍**（坑 A9）。

**回归命令**：

```bash
cd backend
npx tsc --noEmit
npx vitest run tests/sendspin/ src/services/sendspin/
npx vitest run src/services/sendspin/playerGroup.test.ts
```

---

## 7.9 时间线与曲末残块验收（2026-11-30 标准）

**采集（240）**：

```bash
docker logs --since 30m musicflow 2>&1 | grep -E 'pushLoop 退出|tail-flush|timeline anchored|RE-anchored|auto-advance|stream-truncated'
grep -a 'LOSTSYNC' /tmp/esp32_6053.log | tail -30
```

**通过标准（每条独立判定，缺一不可）**：

1. 每首**自然结束**都必须有一条 `tail-flush`，且 `endReason` ∈ {`stream-eof`, `cursor-reached`, `decode-exhausted`}；
   出现 `encoder-dead` 即编码器故障，本轮判废。
2. `pushLoop 退出` 的 `dbgTimelineMs == dbgProducedMs`（允许 ±1ms 取整误差），`|dbgDeltaMs| ≤ 1ms`。
3. 连续 ≥3 次换曲，设备端 `Lost sync` 次数 = **0**；服务重启/重新握手那一次不计（属边界重建）。
   若出现，单次偏移必须 < 5ms（设备硬同步阈值）且不得落在换曲点 ±2s 内。
4. 无 `UNDERRUN` / `CHUNKFAIL` / `Failed to send audio chunk`。
5. 接续路径 `timeline anchored ... continuity=true lastEnd=X` 中的 `X` 必须等于上一曲 `tail-flush` 的 `cursor`（±10ms）。
6. 有桥时允许 `tailSamples=0`；无桥时必须 `tailSamples = fed % 4096`（取整误差 ≤ 2 样本）。

**判废与回滚**：任一换曲点出现 ≥20ms `Lost sync`，立即用 `/root/mf_pad_rollback.sh` 回滚并保留
`pushLoop 退出` / `tail-flush` / 设备 `LOSTSYNC` 三段日志作为证据。

# 第八部分：MusicFlow vs Music Assistant 对齐表

> MA 的节奏/背压逻辑在 `aiosendspin`（MA 的同步内核库），**不在 provider 里**。provider（`music_assistant/providers/sendspin/*.py`）只做 DSP、元数据、发现与桥接，同步/推流全部委托给 `aiosendspin.server`。以下为**仍在参考**的对齐清单，标注当前状态。

## 8.0 参考实现的权威出处（查证用）

**架构**：`┌ SendspinProvider ─▶ SendspinServer(port 8927) ─▶ Audio Streams ┐`，客户端直连 WebSocket（`ws://<ma>:8927/sendspin`）或 WebRTC DataChannel（局域网外）。

| 关注点 | 文件 | 关键符号 |
|---|---|---|
| 推流时间线 / 缓存 / late-join | `aiosendspin/server/push_stream.py` | `PushStream`、`commit_audio()`、`now_us()`、`_channel_timing`（+`_channel_timing_residue` 无漂移累加）、`prepare_historical_audio()`、`prepare_audio()`、`_pcm_chunk_cache`、`_role_chunk_cache`、`_prune_role_chunk_cache()`、`on_role_join()`、`_do_role_join()`、`_pending_join_roles`、`_start_catchup_encoding()`、`sleep_to_limit_buffer()`、`set_live_source()`、`_min_send_ahead_us()` |
| 组与成员增删 | `aiosendspin/server/group.py` | `SendspinGroup`、`_group_roles`、`on_client_added/removed`、`add_client()`（先 `client.ungroup()`）、`remove_client()`、`start_stream()`（换流 `keep_stream=True`）、`_play_start_time_us` |
| 角色模型 | `aiosendspin/server/roles/`、`client.py` | `Role`、`get_audio_requirements()`、`AudioRequirements`、`AudioChunk`、`supports_preconnect_audio()` |
| MA 侧播放管线 | `music_assistant/providers/sendspin/playback.py` | `SendspinPlaybackSession`、`commit_audio()`、`_history`、`_start_join_catchup()`、`_feed_join_history()`、`_promote_join_catchup_processor()`、`_pad_history_to_live_tail()`、`_wait_for_buffer_drain()` |
| MA 侧组员管理 | `music_assistant/providers/sendspin/player.py`、`provider.py` | `SendspinPlayer`、`SendspinGroup` 模型、`create_virtual_player()`（服务端常驻 anchor ⇒ **成员来去不会触发 leader 迁移**） |

**可直接引用的常量**（本仓取值都已对齐）：

| 常量 | 值 | 含义 |
|---|---|---|
| `DEFAULT_INITIAL_DELAY_US` | 250 000 | 无角色/无锚点时的兜底提前量 |
| `LATE_JOINER_MIN_LEAD_US` | 100 000 | late-join 目标时刻的最小提前量 |
| `_HISTORY_KEEP_PAST_US` | 1 000 000 | 回填缓存保留的「已播过」尾巴 |
| `ENCODER_CATCHUP_WARMUP_US` | 120 000 | 追赶编码预热 |
| `_JOIN_PROMOTE_ARM_WINDOW_US` / `_JOIN_PROMOTE_TOLERANCE_US` | 2 000 000 / 50 000 | 追赶处理器「提升为实时管线」的进入窗口与容差 |
| `_JOIN_PROMOTION_TIMEOUT_S` | 15.0 | 追赶超时放弃 |
| `_PRODUCER_BUFFER_LIMIT_US` | 30 000 000 | 背压上限（= 我们的预填充 30s 天花板） |
| `max_duration_us`（`PlayerPersistentState`） | 30 000 000 | 时长天花板 |

## 8.1 早期结构性错位（均已修复，存档备查）

2026-09-17 审计发现两处**结构性错位**（非参数微调能修）：**编码器生命周期**（曾每 0.5s 重起 ffmpeg、
每段一个完整 FLAC 文件）与**时间线/超前量**（曾按 `i * FRAME_MS * 1000` 推戳、`send_ahead` 用毫秒硬编码 800ms）。
现均为「单实例长驻编码器 + 裸 FLAC 帧 + 样本精确推进」，`stream/start` 推迟到首块音频前。

**存档教训**：MA 是**一个长生命周期编码器**，`stream/start` 已把 STREAMINFO 通过 `codec_header` 给过设备，
之后只下发**裸 FLAC 帧**。设备拿到 `codec_header` 后按「连续帧流」解析；每 0.5s 塞一个 `fLaC` magic +
STREAMINFO 进去 → 解码器在期待 frame sync 的位置遇到文件头 → **整帧作废、静默、零报错**（micro-flac 对损坏帧静默丢弃）。

## 8.2 现行对齐清单

| # | 机制 | MA / aiosendspin | MusicFlow v4.0.19 | 状态 |
|---|---|---|---|---|
| 1 | 时间同步优先级 | 独立优先级队列，writer 每轮先排空它再发音频 | 无优先级通道，靠「落后让出宏任务」（§2.9）缓解 | 部分 |
| 2 | 背压（`buffer_capacity`） | `BufferTracker` 双闸门（字节 + 时长，`max_duration_us=30s`） | **已实现容量钳制**（预填充不越容量），但非运行时逐帧背压 | 部分 |
| 3 | 迟到帧处理 | `drop_late=True` + 2s 宽限期 | **已实现（2026-11-29）**：`frameAlreadyLate` 入队前丢弃，宽限 `LATE_FRAME_DROP_GRACE_US=250ms`，计数 `lateDropped`（§2.6.1 R4） | ✅ |
| 4 | 事件循环防饿死 | 每 50 次迭代强制 `await asyncio.sleep(0)` | 落后时 `setImmediate` 让出（§2.9） | ✅ |
| 5 | 预推深度 | producer 推到领先 60s，受客户端 buffer 约束 | 可配档位 + 容量钳制（§2.5） | ✅ |
| 6 | 追赶策略 | 上游饥饿时整条时间线向前跳（rebase） | 落后多少补多少 | 未做 |
| 7 | 时钟源 | `RawMonotonicClock`（避免 NTP slew 毒化） | 配速用墙钟、时间戳用单调钟混用 | 未做 |
| 8 | 编码成本 | `TransformerPool`：按 transform key 共享编码器，同 chunk 分发给所有 role | **已实现**：按 `(codec, gain)` 分组编码，同组只编一次、字节分发给全组（§2.6 ③） | ✅ |
| 9 | 音源窗口 CPU | — | `PcmWindow` 每次 `slice` 从头线性扫描、`evict()` 做 O(n) `shift()` | 未做 |
| 10 | 慢设备处置 | 队列溢出 → 断连重连，不拖累全组 | 无检测 | 未做 |
| 11 | time 请求频率 | 客户端自适应（未同步 0.2s，稳定 3s） | 服务端被动应答 | 未做 |
| 12 | **late-join 回填** | `on_role_join` 回放**尚未播到**的缓存（`_role_chunk_cache`，`LATE_JOINER_MIN_LEAD_US=100ms`） | **已实现**：`seedLateJoin`（§5.3），新成员约 0.1s 出声 | ✅ |
| 13 | 成员换组 | `add_client` 第一步 `await client.ungroup()`（一个客户端只属于一个组） | **已实现（v4.0.21）**：`joinGroupCore` 入组前先 `old.remove(conn)` 把 conn 从旧组（另一用户组 / 自己的独立播放组）摘出，`old.empty` 时停 pump + 关编码器 + 从 registry 移除 ⇒ 绝无双成员 / 双流 | ✅ |
| 14 | 显式操控成员 | `ensure_player_ungrouped` 语义 | 已实现（`detachFromActiveGroups`） | ✅ |

## 8.3 真机验证记录（v4.0.20，2026-09-24）

受控复现脚本 `/root/lj_test.sh`（240 容器内）：① 移出 `esp32-player-meet` → ② `playnow group:ab7fca6f-…` 组起播（仅 `esp32-player2`，FLAC）→ ③ 等 45s 灌深水位 → ④ **播中加入** `esp32-player-meet` → ⑤ 观察 75s → `python3 /root/an_latejoin.py 200 <gid>`。

| 观测项 | 修复前 | 修复后（v4.0.20 实测） |
|---|---|---|
| 新成员出声延迟 | 空等**一个完整水位** ≈ 29s | **≈ 0.1s**（首帧 `delta = ts − send_ahead − now = 100ms`） |
| 群组播放速率 | **1.44×**（超速、一卡一卡） | **1.00×**（`pos` 40s/40s） |
| `SYNC LOST` / `Lost sync` | 持续风暴 | **0 / 0** |
| 编码器零产出 / `pushLoop` 退出 | 频发 | **0 / 0** |
| `timeline RE-anchored` | — | **0**（流全程未重启、时间轴未重锚） |

关键日志（原文）：

```text
05:01:38 [sendspin] 预填充水位按设备容量钳制:档位=30000ms → 实际=29995ms
                    (设备 buffer_capacity=4800000B, 实测码率=96014B/s, 目标占用≈2879926B=60%)
05:02:41 announceStream -> {"player":{"codec":"flac",…}}
05:02:41 [sendspin] sendspin late-join 回填: client=3C:0F:02:F9:69:E4 codec=flac
                    chunks=341 span=29099ms target=882706us(ahead of now)
                    group=ug:ab7fca6f-82fe-49f5-9652-32440f83a4f1
```

**读数要点**（下次照此判读）：

- `target=882706us` = `send_ahead 800000 + LATE_JOIN_MARGIN_US 100000` —— 证明回填**贴住既有时间轴**，没有自选提前量。
- `chunks=341` × 85.33ms ≈ **29099ms**，与钳制水位 `29995ms` 严丝合缝（差的就是那 900ms 的 `send_ahead+margin`）。
  341 这个数字同时反证编码器粒度：libFLAC 攒满 4096 样本（≈85.33ms）才吐一帧，**不是**每 25ms 一帧。
- 回填前 17ms 先出现 `announceStream`（两行），顺序正确 —— `seedLateJoin` 内部先兑现
  `pendingAnnounces`、再推缓存字节；反过来设备会因缺 `codec_header` 丢弃缓存帧。
- 加入后 `synchronized` 计数为 **0**（起播阶段那 2 次是设备握手，与本次无关）。

**为何不会撑爆设备缓冲**：回填 29.1s ≈ 2.79MB < `buffer_capacity` 4.8MB；此后设备「收到速率 = 播出速率」，
差值恒定为 `29995 − 900 = 29095ms`，稳态不增长。（水位钳制按目标占用 60% 算，40% 余量即为此留。）

---

# 第九部分：环境与部署

## 9.1 热部署（240 容器，无代码卷挂载）

```bash
# 本机
cd backend && npx tsc
scp -P 35320 -i "E:\SSH私钥\mykey\mykey" dist/... root@192.168.10.240:/root/
# 服务器
docker cp /root/xxx.js musicflow:/app/backend/xxx.js
docker exec musicflow chown -R musicflow:musicflow /app/backend
docker restart musicflow
```

- ⚠️ **只能用 `docker restart`** —— `docker compose up --force-recreate` 会抹掉 `docker cp` 的补丁。
- ⚠️ 崩溃循环中 `docker cp` 会失败，必须 `docker stop → cp → docker start`（坑 B11）。
- ⚠️ 替换前先确认「**新符号出现在哪个文件**」，别只查出现次数。

## 9.2 环境速查

- 宿主：`192.168.10.240`，`ssh -i "E:\SSH私钥\mykey\mykey" -p 35320 root@192.168.10.240`
- 容器：`musicflow`（镜像 `ray5378/musicflow:latest`，`entrypoint.sh → node dist/index.js`）
- 数据卷：`/vol1/1000/SSD/docker/musicflow/data`（`musicflow.db`、`sendspin/{identity.key,dial_targets.json,pairing_store.json}`）
- 设备：`esp32-player-meet`（ESP32-S3，MAC `3C:0F:02:F9:69:E4`，IP `192.168.10.245`）
- 设备 Native API PSK：设备 yaml 中 `api: encryption: key` 的值
- ESPHome：**2026.9.0**；`sendspin-cpp 0.7.2`；`micro-flac 0.2.0`

## 9.3 ESPHome 只读监控（6053）

配置：插件页 `Sendspin 播放器` → `ESPHome 只读监控(6053)` 开关 + `ESPHome API 加密密钥`。设备 IP **自动派生**（取自 Sendspin 连接的对端地址），无需填写。

实测能力边界（`featureFlags = 0x12520d`）：

| 能做 | 不能做 |
|---|---|
| 读 `state`（NONE/IDLE/PLAYING/PAUSED/…） | ❌ `SEEK` —— 设备未宣告 |
| 读 `volume`（speaker 硬件输出音量） | ❌ `NEXT_TRACK` / `PREVIOUS_TRACK` |
| PAUSE / STOP | ❌ `PLAY` —— **只能停不能起** |
| 保活（喂 `reboot_timeout` 计时） | ❌ 音量不建议在这里设（与 Sendspin group volume 相乘会打架） |

根因：6053 上能看到的实体是 `platform: speaker_source` 的 `Speaker Media Player`（yaml 里 `platform: sendspin` 那个没写 `name`，ESPHome **不会暴露无 name 的实体**），它面前只有一条 PCM 流，**没有曲目和队列的概念**。切歌与进度的权威天然在服务端。

查询出口：`GET /v1/sendspin/esphome`（**不回显 PSK**）。

---

# 第十部分：遗留与待办

## 10.1 已实现（按主题归并；逐条历史在 git 里）

- **帧格式**：音频帧头 9B / 13B **随接收端固件版本**（2026.9.x = 9B，2026.10.x(rc1) = 13B，两端剥掉的字节数必须一致），回归锁在 `framing.test.ts`。
- **时间线**：按实际产出推进（`STALL_GRACE_US` 降级）、pacing 绝对时刻调度、落后时 `setImmediate` 让出宏任务、曲末分段排空、进度上报为**可听位置** + seek 下界 + **可听前报 BUFFERING 瞬态**（`audibleStarted`，v4.8.1，三端停插值防回跳）。
- **FLAC 链路**：asm.js 编码器 + 真实元数据流提取 `codec_header`、last-metadata-block 位 = 1、预填充档位按设备容量自动钳制（0.6 余量）、流式解码 `PcmWindow` 恒开。
- **曲末末块**：`SendspinGroup.flushTail`（libFLAC `flush()`，与 `pushFrame` 同一 per-group 记账）交付残块，`pushLoop` 按返回增量推进 `cursorUs`（§2.10.1，2026-11-30）。
- **时间线持久与迟到帧**：组级持久尾 `timelineTailUs` + `resetTimelineForRebase("pump-reanchor")`（R1/R2）；发送前 `frameAlreadyLate` 丢弃迟到帧并计数 `lateDropped`（R4，2026-11-29），见 §2.6.1。
- **多房组**：命名空间 + 增量成员口 + 直播沿加入；**按 `(codec, gain)` 分组编码 + 时间线 `max-of-累计`**（修「播中加入成员 → 整组卡顿」，真机 1.44× → 1.00×）；**late-join 回填 `seedLateJoin`**（修「加入新设备很久才出声」，真机 ≈29s → ≈0.1s）；**成员级 A/V 延迟补偿**（`member_delays_json` 按成员一格，v4.8.0，见 §5.5）。
- **音量/音色**：音量/静音改走 `server/command`（编码增益对能力设备恒 unity，根治「改群组音量要等设备缓冲播完」），配套删掉前端成员迷你音量条死控件；③ 段音色 DSP 接入 sendspin 流（与 HTTP/DLNA 同序 ②→③→⑤，组染 `group:<gid>` / 单设备染 `sendspin:<id>`）。
- **运维**：ESPHome 6053 只读监控 + `GET /v1/sendspin/esphome`（不回显 PSK）。
- **其它**：codec 协商可配（`preferred_codec`）、`client/state` 根层解析 + `SYNC LOST`/`synchronized` 日志、长音源 ref 长度溢出修复。

## 10.2 未做（留待决定）

| 项 | 说明 |
|---|---|
| ✅ **成员换组（已从旧组摘出，v4.0.21 修）** | 原问题：`joinGroupCore` 直接改 `conn.group`/`g.add(conn)`、**没有** `prev.remove(conn)` → 旧组 `members` 仍持有 conn，旧组推流则设备收**双流**。修复（`playerCore.ts` `joinGroupCore`）：入组前 `old = conn.group`，若 `old && old !== g` 则先 `old.remove(conn)` + 清 `pendingAnnounces` + 空组停 pump/删组，与 MA `add_client` 第一步 `ungroup()` 对齐。⚠️ 残留待回归：`pollState` 上报语义是否仍按 epoch 路径核对。详见 §8.2 #13 / §11.3。 |
| ✅ **加入群组时中止原独立会话（v4.0.21 修）** | 设备的独立会话即其单成员组（`conn.group`），换组时从旧组摘出后 `old.empty` 为真 → 停 pump + 关编码器 + 删组，独立会话自然中止（选项 A，与上一行同一处代码）。详见 §8.2 #13。 |
| 时间线 rebase | 上游饥饿时整条时间线向前跳（R1/R2 只覆盖泵重建/重锚回退，见 §2.6.1） |
| 统一时钟源 | 避免墙钟/单调钟混用（NTP slew 毒化） |
| `PcmWindow` 环形缓冲 | 消除每次 `slice` 的线性扫描与 `evict()` 的 O(n) `shift()` |
| 慢设备断连 | 队列溢出 → 断连重连，不拖累全组 |
| `state:error` 自适应回缩水位 | 现仅记日志，未据此自动降水位 |
| 切歌 `finishPlayback` 被调用两次 | 幂等性收敛 |
| `broadcastGroupState` 死代码 | `PlayerStatePayload` 实为 client → server 方向 |
| `SendspinGroup` 重复定义 | `group.ts` 与 `server.ts` 各有一份，待合并 |
| 插件页 `preferred_codec` 帮助文案量化码率 | 任务 4 遗留，不阻塞 |

## 10.3 已知边界（不是 bug）

- **PCM 下 30s 档位物理不可达**（需 9.6MB > 8MB PSRAM）。解决法：确保走 FLAC，或换更大 PSRAM 的板子。
- **FLAC 码率随曲目起伏**（0.7～0.9 Mbps），故钳制秒数逐曲不同；按**字节占用率**判断是否越界。
- **设备只在状态翻转时发 `client/state`**，不要期待周期心跳。

---

# 第十一部分：SENDSPIN 修复经验方法总纲

> 本部分是对前 10 部分的「操作手册」提炼：**下次遇到 sendspin 同步 / 卡顿 / 延迟 / 失步类问题，照这套流程走，不要凭空推理。**
> 核心教训来自 v4.0.20 的两例修复（§5.3 / §2.6 / §8.3）以及两个惨痛坑 **B14 / B15**。本部分本身也是 v4.0.20 这轮修复的收尾产物。

## 11.0 大前提：动手前必须先读 MA，再对照我们自身代码

**任何 sendspin 同步 / 播放问题，第一步不是改代码，而是先读 Music Assistant 的参考实现（`aiosendspin`），再逐行对照我们自己的代码找分叉点。**

理由（血泪）：

- MA 的同步内核在 `aiosendspin`（节奏 / 背压 / late-join 全在那），provider（`music_assistant/providers/sendspin/*.py`）只做 DSP / 元数据 / 发现 / 桥接。我们**没有**同步内核，全是自己写的 → 出问题时「我们的代码」就是第一嫌疑人，而 MA 是「标准答案」。
- 这一轮的两个坑都源于「没把 MA 读全 / 没对照全」：
  - **坑 B15**：每成员一个编码器 + 每批产出取 max → 把两个块编码器的**并集**当成时间线推进量 → 群组播放速率 1.44×、整组卡顿。MA 用 `TransformerPool` 按 transform key 共享编码器（§8.2 #8），我们本该**按 `(codec,gain)` 分组编码、时间线取 max-of-累计**。
  - **坑 B14**：曾凭「对齐不需要历史」一个正确结论，**否掉**了「出声需要回填」这个同样正确的问题 → 文档里写过一段错的「不抄 MA 式回填」。MA 的 `on_role_join` 靠缓存回放尚未播到的 chunk（`LATE_JOINER_MIN_LEAD_US=100ms`）。
- 结论：**先读 MA 对应模块（§8.0 速查表），把它的机制与常量列成对齐表（§8.1 / §8.2），再去定位我们的分叉点**。绝不凭「感觉这个更稳」（坑 B9 选 PCM）、绝不凭「改个参数试试」（坑 A2 / A3）。

## 11.1 标准流程（8 步，照走）

1. **读参考实现，建对齐表**（大前提落地）
   - 打开 §8.0，定位问题对应的 aiosendspin 文件 / 符号（`push_stream.py` / `group.py` / `roles/` / `playback.py`）。
   - **通读该机制的完整链路**（不要只读一半），把常量、时序、分支列出来。
   - 与我们 `backend/src/services/sendspin/` 的对应代码逐条比对，标出分叉点。
2. **真机复现 + 受控 A/B**（§7.6）
   - 同一设备、同一首歌，只改一个变量（档位 / codec / 缓冲 / 组成员）。
   - 同时抓：服务端自证日志（§7.2）+ 设备 6053 日志（§7.3）。
3. **量化症状，定位根因**（用数不用感）
   - 卡顿 → 算群组播放速率（`pos` 增量 / 墙钟增量），1.44× 即「推进量被放大」。
   - 延迟 → 算新成员出声延迟（加入时刻 → 设备 `i2s_audio.speaker Starting`），29s 即「组游标领先墙钟一整个水位」。
   - 失步 → 数 `SYNC LOST` / `Lost sync` 计数，不是看有没有日志（稳定播放设备零日志，§7.2）。
4. **以 MA 为蓝本设计修复，不自创机制**
   - 每条修复都能在 §8.2 找到对应的 MA 机制与「✅ 已实现」标记。
   - 本仓三处等价实现：按 `(codec,gain)` 分组编码（§2.6③）、时间线 max-of-累计（§2.6）、`seedLateJoin` 回填 `recentByGroup`（§5.3）。
5. **单测锁死语义**（不是「跑通就行」）
   - 新增 `tests/sendspin/lateJoinBackfill.test.ts`（8 例）、`pushFrameGroupEncode.test.ts`（10 例）。
   - 覆盖：首帧不在过去、≈100ms 出声、截止于组游标、过期缓存不回填、`available:false` 不回填、容量钳制、按编码组取字节、成员数不影响推进量。
6. **真机验收（唯一有效判据 = 用户耳朵）**（§8.3）
   - 回填延迟 ≈0.1s、群组速率 1.00×、`SYNC LOST`=0、`timeline RE-anchored`=0（流全程未重启）。
   - 读关键日志：`target=882706us`（= `send_ahead 800000 + LATE_JOIN_MARGIN_US 100000`，证明贴住时间轴）、`chunks=341 span=29099ms`（= 钳制水位，反证编码器粒度 85.33ms/帧）。
7. **写进权威文档（闭环）**
   - 把「正确结论 + 被否掉的错结论 + 对齐表更新 + 真机读数」都落库（本次：§8.0 速查表、§5.3 反转、坑 B14 / B15、§8.3 验收）。
8. **发版（230 → GitHub，CI 防线）**
   - 本地提交 → `git bundle` 中转推 230 → 230 `git push origin` + 打 `vX.Y.Z` tag → CI 自动跑（contract-gate / security / Version Guard / sync-to-gitee / build-and-push）→ Release 正文自动生成 + Docker 镜像产出。
   - 注意：`github.com` 本机常不可达，**发版一律走 230 中转**，不要在本机直推（详见本仓发版约定）。

## 11.2 不要怎么做

反面清单（局部推理 / 凭感觉选方案 / 只看己方日志 / 把并集当推进量 / 改参数试运气）已按「模式 → 犯在哪 → 防呆规则」整理在 **§6.3** 的表里，不在此重复。

## 11.3 本仓仍挂账的分叉点（下一轮照 §11.1 走）

| 项 | MA 做法 | 我们的现状 | 备注 |
|---|---|---|---|
| 成员换组 | `add_client` 第一步 `await client.ungroup()` | **✅ 已修（v4.0.21）**：`joinGroupCore` 入组前先 `old.remove(conn)`，旧组空则停 pump + 关编码器 + 删 registry；见 §8.2 #13、`playerCore.ts` `joinGroupCore` | 修复 PR 见 4.0.21 |
| 加入群组中止原独立会话 | `ensure_player_ungrouped` 语义 | **✅ 随换组修复自然成立**：独立播放组的 `conn.group` 即该客户端专属组，换组时它正是被 `ungroup` 的旧组 ⇒ 独立会话被中止（停 pump + 删组），无需单独机制 | 与「成员换组」同一处代码 |
| 迟到帧 | aiosendspin `drop_late` | **✅ 已做（2026-11-29）**：`frameAlreadyLate` + `LATE_FRAME_DROP_GRACE_US`，见 §2.6.1 R4 | §8.2 #3 |
| 时间线 rebase / 统一时钟源 | aiosendspin 均有 | 组级持久时间线 R1/R2 已覆盖泵重建回退（§2.6.1）；上游饥饿专项 rebase 与统一时钟源仍未做 | §8.2 #6 / #7 |

> 下轮处理「迟到帧 / rebase / 统一时钟源」任一项，**先回到 §11.0 大前提**：读 aiosendspin 对应函数，对照我们代码，量化现网症状，再动手。
>
> **挂账项清零记录（2026-09-24）**：本轮把最后一处「MA 不对齐」——成员换组（`joinGroupCore` 未从旧组 `remove` → 双成员/双流，§8.2 #13）——补齐，并顺带让「加入群组中止原独立会话」自然成立。剩余未做项仅剩 §8.2 #1/#3/#6/#7/#9/#10/#11（迟发帧、rebase、统一时钟源等），均为性能/鲁棒性增强，非同步正确性阻塞（后续：#3 迟到帧已于 2026-11-29 落地，见 §2.6.1 R4）。

---

# 第十二部分：2026-10-21 全量验收与「暂停中 seek」缺陷

> 方法学对齐 `docs/airplay-权威方案文档.md`：**服务端状态 + 播放器侧真实输出**双端对账，
> 每个操作都要求「状态正确 + 进度真实前进/停止 +（有本地 PCM 的端）确有音频数据」。

## 12.1 测试床与用例（2026-10-21）

四端：`MF-230-Real-PCM`（aiosendspin SDK）、`MF-230-Real-FLAC`（SDK，FLAC）、`MF-230-CPP-Player`
（sendspin-cpp，ALSA file 只认状态+进度）、`es客厅`（真实设备）。PCM 端判据 = `/root/ss_*_out.pcm`
字节增量（192000 B/s）+ RMS > −60dB；状态来源 `GET /v1/peers/:id/status` 与 `/queue`。

用例：每端 11 项（起播、暂停、恢复、seek、连续快速 seek 100→40→70、**暂停中 seek → 恢复**、next、
prev、音量/静音、自然结束自动下一首、停止）+ 组播 6 项（`SS-FULLTEST`：建组/起播/组 seek/暂停恢复/音量/停止）。

## 12.2 复现的真实缺陷：暂停中拖进度 → 自动开始播放

**现象**：设备处于暂停态时拖动进度条，`state` 立刻变 `PLAYING` 并出声（四端全部复现）。

**根因（两条路叠加）**：① `GroupPump.seek()` 为了让旧循环锚定新位置，内部会 `if (paused) resume()`；
② `seekCore` 在非起播窗口走**完整重建流**（`playCore`），新建的泵默认未暂停。任一条都会把
「暂停中拖进度」变成「开始播放」，与用户语义（拖动只改位置）及 DLNA / AirPlay 行为不一致。

**修复**：`seekCore` 先快照 `const wasPaused = !!g.paused;`，在**三个返回点**补回 `pauseCore` ——
无在播曲（仅记忆位置）、起播窗口内（`busy`，只记起播位置）、重建流之后（日志追加 `(保持暂停)`）。

**回归守卫**：`sendspin-guard.yml` **P4** —— `wasPaused` 快照在位、`if (wasPaused) pauseCore(srv, clientId);`
计数 ≥3、日志标记在位；单测 `tests/sendspin/playerCoreUnits.test.ts` 新增「暂停中 seek → 重建流后仍保持暂停」。

## 12.3 结果与两个测量陷阱

- 四端 × 11 项 + 组播 6 项全部 PASS；组 seek 后各成员进度 `spread = 0`。
- **陷阱一（假阴性）**：唯一一次 `PCM seek` FAIL（`pcm=0.0s`）经 `/root/ss_seek_probe.py` 逐秒采样复测——
  seek 后首秒写入 13.80s、随后稳定 1.00s/s、`position` 1:1 前进 ⇒ **测量窗口假阴性**，非产品问题。
- **陷阱二（等不够）**：自动化下一首需等播放器 overrun 宽限（实测约 12s），验收窗口取 22s；取 5s 会误判。
- 复用脚本（230）：`/root/ss_full_test2.py`（50 例矩阵，按显示名解析 clientId）、`/root/ss_seek_probe.py`
  （seek 后逐秒采样）、`/root/ss_trace.py` / `ss_next_probe.py`（日志追踪）、`/root/restart_players.sh`（起三台模拟播放器）。


## 12.4 MA 后端的暂停语义（2026-12-10）

- MA 后端下 sendspin 成员/组都由 MA 出流，MF 是推流端：MA 的 pause 只停传输、保留队列
  （ma-ref `player_queues/controller.py:1119`），`pollState` 随即读回 `IDLE` ⇒
  `idle_early` / `stalled` 会误判「曲目结束」并重投/切歌。
- 修法：`QueueController.transport("pause")` 在 MA 后端成功后 `markPauseStopIssued`
  （`pauseStopSettle.ts`），恢复时按暂停快照 `playCurrent(startMs, "resume-pause")` 重投。
  本条与 §12.2 的「暂停中 seek」是两条独立的不变式：那条保证 **seek 不改变暂停态**，
  这条保证 **暂停不改变曲目与队列位置**。
- 240 真机（HiVi 单机，2026-12-10）：pause 后 position 冻结（20.30s 稳定 12s、38.95s 稳定 26s，
  含 >15s 的 `stalled` 窗口）、全程无 `playCurrent`；`play` 从暂停位置重投（19.88s / 37.95s）。


# 附录

## A. 设备配置

> ⚠️ **本节原载 2026.9.0 / 9B 帧头基线的完整配置，已随 2026.10.x（sendspin-cpp 0.9.3 / spec 1.0.0-rc1）反转而作废**
> —— 照它烧会得到「每包 `Error decoding FLAC frame: -2`、整链无声」（见开篇增补表与坑 A1 的反转说明）。
> **现行配置见本文开篇「ESPHome 2026.10.x 设备配置示例」**（13B 帧头 / PAKE 带 round / `supported_commands` 走 `client/state`）。
>
> 那份配置相对厂商原版的改动点只有 3 处，本节保留这三条（对新配置同样适用）：显式写 `network:` 块（否则高性能网络优化被自动打开，坑 B7）、
> 按容量档位选 `buffer_size`（§3.2）、`decode_memory: psram`（S3 上收益见坑 B8）。`api.encryption.key` / SSID / 密码一律 `XXXXX` 占位，
> 烧录前换成自己的值；`static_ip` 不得多台共用（见下「两个提醒」）。

### 排障时临时追加（验证完记得撤掉）

```yaml
# logger 已存在，把级别临时改成 DEBUG 抓设备侧证据：
#   logger:
#     level: DEBUG      # 找 Failed to send audio chunk / Lost sync / Time message N/8 timed out / underrun

# 判断 output_power 该往哪调：
# sensor:
#   - platform: wifi_signal
#     name: "ESP32 WiFi Signal"
#     update_interval: 30s
#   → RSSI > -60dBm 可保持 8.5；RSSI < -70dBm 建议回到 17~20.5dB
```

### 两个提醒

1. `ota: password:` 与 `api: encryption:` 并存时 ESPHome 校验会告警（建议改用 `ota: encryption:` 复用 API 密钥）；不影响编译。
2. 若多台设备共用同一个 `static_ip`，会互相抢地址 —— 烧录前核对 `manual_ip`。

## B. 协议规范关键条款（Sendspin spec）

> `buffer_capacity` is a **hard per-player byte limit**; servers should not send data that would cause a player's queued compressed audio to exceed this limit.
> `server MUST NOT send stream/start unless the latest client/state reports available:true`.
> Especially for live streams, servers must schedule timestamps so each player's queued audio duration stays at or above its `min_buffer_ms`.
> Servers **may rate-limit, debounce, or coalesce** a player's timing updates.

`min_buffer_ms` / `required_lead_time_ms` / `static_delay_ms` 对 player 是 **REQUIRED** 字段。

## C. 归档文档索引

被本文合并的 10 份原文档已移到 `docs/archive/sendspin/`，保留原文件名：

| 归档文件 | 原路径 | 内容 |
|---|---|---|
| `2026-09-12-sendspin-renderer-design.md` | `docs/superpowers/specs/` | Sendspin 渲染器插件设计（全角色 / 三配对法 / 多房同步 / 时钟 Kalman）；含 4 处**事实订正**（分片是 2/3 不是 1、9B 不是 13B、`registerSendspinDevice` 实名、PSK store 落点） |
| `2026-09-12-sendspin-renderer.md` | `docs/superpowers/plans/` | 实施计划（16 个 Task，含「字节级既定事实」原文）——本文 §2.2 的来源 |
| `sendspin-renderer-handoff-2026-09-13.md` | `docs/` | 任务交接日志：P0~P2 进度、握手互操作验证、架构与职责 |
| `SENDSPIN_ESPHOME_DEBUG.md` | `docs/` | 真机联调手册：抓日志三法 / 抓包速查 / mDNS 速查 / 坑位表 / 正确序列 |
| `SENDSPIN_ESPHOME_FLAC_2026-09-17.md` | `docs/` | 真机排障与修复真相版（四个根因、端口分工、6053 只读面） |
| `SENDSPIN_PITFALLS_2026-09-18.md` | `docs/` | 早期踩坑录（11 条）——本文第六部分 A 组 |
| `SENDSPIN_FLAC_ROADMAP.md` | `docs/` | FLAC 专项任务书（核心矛盾、备选方案 A/B/C、约束、验收清单）——本文第四部分 |
| `SENDSPIN_MA_ALIGNMENT_AUDIT.md` | `docs/` | MA 对齐审计（16 行对照表 + P0~P3 根因）——本文 §8.1 |
| `SENDSPIN_MULTIROOM_STREAMING_PLAN.md` | `docs/` | 多房组 + 流式解码方案与施工日志——本文第五部分 |
| `sendspin-sim-player.md` | `docs/` | 协议模拟器使用说明——本文 §7.7 |

## D. 参考来源

- Sendspin 协议规范：<https://github.com/Sendspin/spec>
- ESPHome Sendspin Media Source 文档：<https://esphome.io/components/media_source/sendspin>
- ESPHome `audio_http` media source 源码（tag `2026.9.0`）：`esphome/components/audio_http/media_source.py`
- ESPHome 2026.9.0 发布说明（新增 `network: tcp_send_buffer`，#18610）：<https://beta.esphome.io/blog/2026/09/16/esphome-2026-9/>
- 社区实证（2026-09-18，6 台 louder-esp32，`enable_high_performance: false` 消除掉流）：<https://alex.dandrea.io/2026/09/18/louder-esp32-and-sendspin>
- HA 社区 `Time message timed out` + 卡顿：<https://community.home-assistant.io/t/sendspin-time-message-timeouts-and-bad-stuttering-no-audio/1008262>
- Music Assistant：provider 在 `music_assistant/providers/sendspin/`，节奏/背压在 `aiosendspin==9.1.1`
- MusicFlow 发版报告：`CHANGELOG.md`（`[4.0.19]` 为三处修复的完整实证）


---

## v4.9.3 增补(方向 A:纯 AirPlay 桥组,2026-10-28)

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| S-1 | 组泵合法空成员化 | 用户组 playMedia 空直连成员 + 带 bridge 规格 ⇒ 放行起泵(桥是唯一消费者);无桥仍抛「无在线 sendspin 成员」 | sendspin/protocolPlayer.ts playMedia |
| S-2 | 空成员组不被空闲回收 | reclaimSendspinOrphans 跳过 hasBridges() 的组 —— 纯 AP 桥组 members=0 但桥在出声,回收即断粮静默 | sendspin/index.ts reclaimSendspinOrphans |
| S-3 | 深锚分支核实 | anchorLead 判据 = hasBridges()/hasDirectMembers() 运行时状态,与「组内是否有 sendspin 成员」无关:纯 AP 桥组自动落入纯桥深锚 bridgeStartLeadUs 分支(2026-10-26 E3 判决语义扩展到纯 AP 桥组),不落入 min(aheadUs, ANCHOR_SAFE_LEAD_US) | streamEngine.ts anchorLead;server.ts hasBridges/hasDirectMembers |
| S-4 | 桥会话初始音量 | prepareBridge 下发 initialVolume = player_groups 落库值;组 playMedia 起播前既有「灌组音量」路径(sendspinGroupTransport volume)不变,两层口径一致(都取组落库值) | group/protocolPlayer.ts prepareBridgeRoute;sendspin/protocolPlayer.ts playMedia |


---

## v4.9.4 增补(桥 prepare DLNA settle,2026-10-28)

> 已随 v4.15.3 发版(2026-11-25);曾长期仅热补丁(240)。Sendspin 侧零改码;本节记录锚点 lead 对 settle 延迟的覆盖核实。

| # | 变更 | 现状(代码为准) | 位置 |
|---|------|------------------|------|
| S-5 | 锚点 lead 覆盖 settle 延迟 | 桥 prepare 冷建最多叠加 settle ~3.3s(SOAP Stop 典型 <0.5s + 轮询 ≤2.5s + 宽限 0.3s);冷桥深锚 4.5s(BRIDGE_COLD_START_LEAD_US)/混合组 5s(mixed_anchor_lead_ms 默认,组级可配)覆盖典型路径;极端 SOAP 挂住由 DLNA_YIELD_DEADLINE_MS=6s 硬顶 + 桥投递窗口水位/hold chunk 兜底,不产生额外吞音 | airplay/rates.ts;streamEngine.ts anchorLead;airplay/control.ts 常量区 |
| S-6 | 组泵/路由零改动 | 本补丁不动 playMedia 路由、组泵、回收与状态派生(v4.9.3 方向 A 语义不变);仅 bridgePrepareDevice 编排侧在 RPC bridgePrepare 之前插入 settle 等待 | group/protocolPlayer.ts prepareBridgeRoute(仅加 settleDlna 标志) |

---

## v4.9.4-ex 增补(RAOP now 锚实验,2026-10-28)

> **实验性质**:env `MF_BRIDGE_RAOP_NOW_ANCHOR`(缺省 ON,0/false 关闭);已随 v4.15.3 发版(2026-11-25),曾仅热补丁(240)。sendspin 泵与桥投递协议**零改动**(帧/tsUs/generation/BOUNDARY 原样);变化全部在 airplay 侧 RAOP 出口:now 锚(forceNow)让 MUZO 类固件到包即播,泵 lead 段相对组时间线提前播,对齐器以首帧 tsUs 为零点持续对齐。详见 airplay 权威文档 v4.9.4-ex 节。

---

## v4.9.4-f1 增补(mDNS staleness 与群组桥在线判定,2026-10-28)

> sendspin 侧零改动。群组起播的 airplay 在线判定改走容错版(F1/F4,见 airplay 权威文档 v4.9.4-f1 节);spin 成员 ready 判定与组泵不受影响。


## v4.9.6 增补(桥换歌垫片窗静音续流,2026-10-29)

组内 AirPlay 成员(MUZO/Linkplay 类固件)在换歌垫片窗(~2.5-3s,RTP 断流)反复被饿到
接收端假死 ⇒ 该成员永久无声(组内其余成员正常)。修复 = 垫片窗内由桥会话层续发静音
(`MF_BRIDGE_RAOP_GAP_FILL`,缺省开)+ 设备主动信号停摆看门狗自动完整重握手
(`MF_BRIDGE_RAOP_LIVENESS_WATCHDOG`,缺省开,阈值 `MF_BRIDGE_RAOP_LIVENESS_MS`
缺省 120s)。垫片窗时长、0xE0 重锚、组同步语义全部不变;详见 airplay 权威文档 v4.9.6 增补。

## v4.10.2 增补:曲末预热下推到子进程(跨进程可播缓存双向打通)——2026-10-30

**问题**:换歌时泵的取源耗时 2.2~6.7s,而设备侧曲末排空窗口只有 ≈9.78s,余量仅 3.1s。

**根因**:`QueueController → drainPreheat → resolvePlayableRow` 在主进程,泵
(`streamEngine.defaultSource`)在 supervisor fork 的 sendspin 子进程。`playableCache` /
`fallbackCache` 是 module-local Map,`fork` 出的是独立 Node 进程,**不共享**;`ipcProtocol`
此前也没有预热消息 ⇒ 主进程预热 27/28 次 `cached ms=1~6`,泵侧 38 次全部 `ensure-ok`
2.9~3.9s,泵命中 `fresh-cache` 的次数为 **0**。

**修法**:`drainPreheat` 判出可播源后调 `warmHook(songId)` → `sendspinWarmPreheat` →
`supervisor.post({t:"preheat"})` → 子进程 `warmSongInChild()` 在本进程内重算并写热自己的缓存。
只做 resolve,**不建流、不取字节**(整曲字节仍由主进程 `prefetchCache` 预取,泵的 ffmpeg
经回环 `/rest/stream` 命中,实测 0.17s)。

**红线**:只 resolve 不取字节;按「泵存活计数」门控(纯 DLNA 不白探);同曲幂等;
失败一律静默退回原行为。

**真机判据**(240):`[INFO] [Sendspin-preheatChild] 子进程预热 ev=child-preheat song=… ok=1`
之后,泵起播的 `[RESOLVE-AUDIO] … (fresh-cache) ms=1`,`gap-fill` 从 2250ms 降到 ~103ms。

**已知限制(v4.10.3 已纠正)**:先前误判为「shuffle 预测偏差」——**不成立**。真机日志
`playCurrent source=auto-advance idx=0 song=0ea5a2da` 证明预测是对的,它被换掉是因为
4 秒后被 `judgePlayable` 按**负缓存**(零日志)判死跳过。v4.10.3 让预览下一首跳过
`unplayable` 的歌(与 `judgePlayable` 第一道闸同判据),预热不再打偏。

完整取证见 `docs/换歌取源跨进程预热-方案与取证.md`。

## v4.11.1 增补(CI 守卫口径回归修正,2026-11-01)

v4.11.0 的功能代码(组时间线 D4~D9 / 组「测试延迟」/ 帧级成员补偿 / 下一首预解码开关)**没有变**;
红的是**守卫断言与现状脱钩**。与 sendspin 直接相关的是 P1、P2 两条,口径已按现状重钉:

**P1(续播位置透传)**:`airplay/protocolPlayer.ts` 的 `rpc("playMedia", {` 参数块改成跨行(桥接
socket 按需追加)后,原「单行 `grep -F` 整串」断言恒不命中 ⇒ 假红。现先把源码 `tr '\n' ' '` 折成
单行再比对:**钉的仍是「`clientId, item, streamUrl, seekPositionMs: startMs` 按序在位」,排版不参与判定。**

**P2(切歌 keep_stream)**:S1 让切歌分支多了预取入口 —— `playerCore` 两处的条件从
`if (g.canKeepStream()) {` 变成 `if (g.canKeepStream() || keepQueueForPrefetch) {`,原「完整条件
字面量命中 2 次」断言归零。现改为钉**门禁语义**:`g.canKeepStream()` ≥2 **且**其分支内
`g.clearPlayback();` ≥2 —— 即「两处都过门禁、且只清缓冲不发 `stream/end`」;条件表达式允许附加旁路。

> 教训(可复用):守卫钉的是**契约**,不是**字符排版**。源码一旦换行或加并列分支,字面量断言就会
> 假红;正确写法是「归一化后匹配关键序列」或「只钉不可变的部分(门禁 + 动作)」。
> 同一批口径修正还包含 `ci` 的 AirPlay2 发现分级守卫 R4(见 airplay 权威文档 §7.6)与前端 MfIcon
> 注册表(`AudioLines`,见 group 权威文档 §6.9)。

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

## v4.11.16 增补(裁决行跨进程复用:ProtocolPlayer.resolvedRowId,2026-11-04)

- 起播链路新增**可选第 5 参** `opts.resolvedRowId`(主进程 `judgePlayable` 已裁决的可播源行):
  `QueueController.playCurrent` → `ProtocolPlayer.playMedia` → `sendspinGroupPlay(...)` →
  `GroupPump.play(songId, nextSongId, seedRowId)` → `resolvePlayableRow` 直接 `reuse-active`。
- hint 规则:按裸 songId 记录、TTL 15s、songId 必须一致;不满足即忽略并走完整解析,
  「不把不知道当成死的」判定语义不变。
- 效果(240):子进程零探测 1–3ms(原多付 3.5s),`bridge-gap-fill filledMs=0`;
  守卫 `sendspin/streamPumpRowReuse.test.ts`(跨曲复用 / 失效回退)。
- 位置:`player/QueueController.ts:214,1161,1198,1479-1488`、`player/types.ts:96-106`、
  `sendspin/protocolPlayer.ts:93-109,343`、`sendspin/streamEngine.ts:631-698`。

---

## 未发布增补（曲末接续「一次定死 + 双侧只读」，2026-11-24）

> 触发事故：240 自动换歌后**两台桥同时断粮约 3 分钟**（2026-11-24 17:26）。
> 修复提交 `caed89ad`，涉及 `sendspin/streamEngine.ts` / `playerCore.ts` / `server.ts` /
> `airplay/bridgeSession.ts` / `sendspin/constants.ts`。本节**只改**「谁来判接续、判几次、
> 按哪个时刻求值」；预取（§5.6，v4.15.11 已删除）、排空（§2.10）、锚点 lead、投递窗口等既有结论全部不变。

### E-1 一句话结论

曲末那一拍**一次性**把「能不能接续」定死（granted / denied 二选一，判据用 `cursorUs`），
起播侧（`continuityReady`）与泵侧（contig 锚点）**都只读这一个结论**；
二次复核只保留「接续点是否**已过旧**（age）」，不再重算「是否**太远**（wait）」。

为什么：旧实现两侧各判一次，两次求值时刻不同 ⇒ 临界点翻转。17:26:07 现场：泵记
`曲末排空跳过 continuity=1`，390ms 后起播侧记 `continuity=false` ⇒
`g.close({keepBridgeDelivery:false})` + `clearPlayback()` 把 ring 整段清掉，而泵仍按 contig
把新曲首帧锚在**已被清掉的内容尾**之后（`sendspin timeline anchored base=254545581990
contig=254545581990`，即 now+33.3s）⇒ 投递窗口（上沿 now+8.5s）内一帧都没有
（`bridge-servo cand=0 firstCandVsNow=33740 deliveredMs=0`），泵又被 30s 背压钉死，
只能等墙钟追上来。

### E-2 四个字段与唯一产地

| 字段 | 语义 | 写入点 | 读点 |
|---|---|---|---|
| `continuityCommitted` | 曲末已按接续跳过排空的**承诺**（不可撤回） | `streamEngine.ts:2025` | `continuityReady()` `:1135` |
| `continuityDenied` | 曲末**判过但被时间窗否决** | `streamEngine.ts:2028` | `continuityReady()` `:1138` |
| `continuityNext` | `play()` 起手把 committed 快照过来（消费即清） | `streamEngine.ts:760-761` | 泵侧锚点 `:1494` |
| `continuityNextDenied` | 同上，denied 的快照 | `streamEngine.ts:763-764` | 泵侧锚点 `:1487` |

产地（`pushLoop` 曲末排空分支）：

```ts
// streamEngine.ts:2020
const continuityDrainSkip = contentEnded && !this.prefetch && this.continuitySlotAvailable();
// streamEngine.ts:2025 / :2028  —— granted / denied 同拍定死
this.continuityCommitted = continuityDrainSkip && this.continuityWindowOk(cursorUs);
this.continuityDenied   = continuityDrainSkip && !this.continuityCommitted;
```

用 `cursorUs` 求值的原因：跳过排空后 `cursorUs` 就是 `contentTailUs`（= 下一轮
`lastContentEndUs` 的取值，`streamEngine.ts:2195`），与泵侧锚点判定**同源同值**。
`continuitySlotAvailable()`（`:1116-1120`）= 结构门 + 队列确有下一首。

### E-3 两侧读法（严格同源）

**起播侧** `continuityReady(songId, seekMs)`（`streamEngine.ts:1128-1143`）：

1. seek 非 0 ⇒ `false`（`:1129`，判据与 `armSeek` 同源；`0` 是「从头起播」，不是 seek）；
2. `continuityCommitted` ⇒ **`true`，先于结构门**（`:1135`）—— 桥集合在 prepare/reconnect 瞬间会
   短暂翻 false，不能让它否决一个已经落地的承诺；
3. `continuityDenied` ⇒ **`false`**（`:1138`）—— 不许在这里再算一次窗口把它翻回 true；
4. 只有「未承诺」路径（手动切歌 / 无下一首槽位）才回落：`continuityGates()` +
   `hasPendingPrefetch()` + `continuityAgeOk(lastContentEndUs)`（`:1139-1143`）。

**泵侧锚点三态**（`streamEngine.ts:1483-1495`）：

```text
!continuityNextDenied
&& (continuityNext || continuityGates(hasBridges, isPureBridge))
&& continuityAgeOk(continuityFromUs)
```

| 态 | 条件 | 过结构门 | 说明 |
|---|---|---|---|
| granted | `continuityNext` | **不过** | 曲末已用 cursor 定死窗口 |
| 未承诺 | 两个快照皆 false | **过** | 曲末没走到跳过排空（无槽位 / 预取路径）；这条路上 ring 未必被清，接续依然成立 |
| denied | `continuityNextDenied` | — | 上面第一项短路为 false |

`contig` 取值（`streamEngine.ts:1605-1613`）：接续点不得落进桥投递下沿以内，故取
`max(continuityFromUs, now + BRIDGE_PUSH_FLOOR_US + BRIDGE_PUSH_TICK_MS*1000)`，
再与「空窗续静音尾」（`currentBridgeGapFillTailUs`）取大者。

### E-4 `continuityAgeOk()`：二次复核只判「太旧」

`streamEngine.ts:1108-1111`：`Number(nowUs() - from) <= BRIDGE_CONTINUITY_STALE_US`
（15s，`constants.ts:151`），**不判 waitUs**。

- 太远（`waitUs = from − now`）是**曲末那一刻**的事实（旧曲尾还没播完，接续点落在未来），
  必须在那时用 cursor 一次定死；换时刻再算必然临界翻转（实测 35317ms vs 旧阈值 35000ms）。
- 太旧（`ageUs`）才是二次复核真正要防的：曲末判完到真正起播之间若隔很久（pause / 队列阻塞），
  接续点已成为过去 ⇒ 必须放弃，否则新曲首帧锚到过去 ⇒ 全量追发 / 断粮。
- `continuityWindowOk()`（`:1093-1099`，age + wait 双判）保留，但**只在曲末那一拍**用。

### E-5 `interrupted` 修正与 `dropContinuityHandover()`

- `playerCore.ts:482`：`interrupted = pump.active && !pump.naturalEnded`（旧：`pump.active`）。
  `naturalEnded` getter 见 `streamEngine.ts:720-722`，读 `endedNaturally`（`:2186` 置位
  `= contentEnded && !truncated`）。两种情形下 `active` 都是 true，但只有真正的 stop/seek
  该否定接续：`pushLoop` 收尾（`running` 仍 true）与 auto-advance 之间隔 ~350ms。
- `dropContinuityHandover()`（`streamEngine.ts:1153-1168`，调用点 `playerCore.ts:512`）：
  非接续分支会 `close({keepBridgeDelivery:false})` + `clearPlayback()` 清 ring ⇒ 旧曲尾不复存在
  ⇒ 泵必须同时放弃 contig 锚点（回落「墙钟 + lead」）。它撤回四个字段**并清
  `continuityFromUs` / `lastContentEndUs`**。幂等；`committed || next` 为真时留 WARN。

### E-6 接续上限与结构深度同源：35s → 45s

`BRIDGE_CONTINUITY_MAX_WAIT_US` 缺省 35000 → **45000**（`constants.ts:148`）。
依据 = 泵背压上限 `PUMP_LOOKAHEAD_DEFAULT_US` = 30s（`contentDemand.ts:95`）
+ 投递视界（`BRIDGE_FEED_CAP_US` 5s + `ahead`，`server.ts:1493/1504`，实测 ≈5.5s）≈ 35.5s。
曲末游标天然领先墙钟这么多 ⇒ 阈值 35s 等于「每次换歌都被否」（240 实测 `差=35317ms` vs 35000ms
⇒ 每首重建时间线、水位做薄到 1.1s，而接续正常时段实测 2.6s）。取 45s 留约 10s 余量。
**纪律：改 `PUMP_LOOKAHEAD_DEFAULT_US` 或投递视界，必须同步复核此值。**

### E-7 新增诊断日志与同链判据

| 日志 | 出处 | 判读 |
|---|---|---|
| `sendspin 曲末排空跳过:接续下一首 continuity=1 next=… endUs=…` | `streamEngine.ts` `pushLoop` | 承诺 granted |
| `sendspin 接续承诺被时间窗否决: 尾=… now=… 差=…ms song=…` | `streamEngine.ts` `pushLoop` | 跳过排空但窗口不过（`差` = waitUs） |
| `sendspin 接续承诺撤回(ring 将被清空,放弃 contig 锚点) committed=… next=…` | `streamEngine.ts` `dropContinuityHandover` | 起播侧判不接续，泵放弃 contig |
| `[Sendspin][continuity] group=… song=… interrupted=… continuity=…` | `playerCore.ts` `[Sendspin][continuity]` | 起播侧最终结论 |
| `sendspin timeline anchored: base=… contig=… continuity=… lastEnd=…` | `streamEngine.ts` `pushLoop` | `contig` 有值 = 接续落地 |
| `bridge-generation … continuity=1 keep=queue,epoch,watermarks` | `server.ts:1011` | 桥侧按接续换代（不发任何边界消息） |
| `bridge-window-dead dev=… reason=content-beyond-horizon\|no-frame-in-window …` | `server.ts` `bridgeBroadcastTick` | **桥断粮在父侧的唯一直接证据** |
| `[anchor-content] dev=cold\|warm contentVsNowMs=… minSafeMs=… finalLeadMs=… picked=…` | `bridgeSession.ts:746-752` | 起播锚点实际取值 |

**同链四级一致判据（旧称「三级」，实际四处落点，缺一不成立）**：
`曲末排空跳过 continuity=1` → `[Sendspin][continuity] continuity=true` →
`bridge-generation … continuity=1 keep=queue,epoch,watermarks` → `timeline anchored contig=<end> continuity=true`。
任何一级出现 `continuity=false` / `contig=null` ⇒ 这次换歌没接续，按 E-1 的断粮链排查。

### E-8 口径纠正：`inQueueMs` **不是**缓冲深度

1. **历史「缓冲 2.6s」的构成**：其中绝大部分是对齐器补入的**静音**在设备队列里排队
   （同一段 `insertedFrames=117866` ≈2.67s）。真实出音提前量看 `[airplay-bridge] tick` 的
   **`deltaUs`**：历史 2.06s / 当前 1.56s；`driftUs=0` 表示时间线对齐。
2. **forceNow 语义下设备「到包即播」**：lead 拉长**不转化为缓冲**（cold lead 3s 时 `deltaUs` 仍 1.56s）。
3. **父侧投递实测 1.0x**：15s 窗口 `pushed` 增量 = 600 块 × 25ms = 15s，供需平衡 ⇒ drain
   无货可追（`[ring-diag] bufferedMs=0` 而 `budgetMs≈1950`，`bridgeSession.ts:1564`）。
4. `inQueueMs` 是**设备侧 RAOP 发送队列**、`maxQueueMs` 是**桥内待发队列**，两者都不是
   「设备真实可播时长」；设备队列容量实测 4163ms（`server.ts:1486` 注释）。

### E-9 铁律（不可协商）

1. **同组不同成员的投递视界必须完全一致**，禁止按成员补偿分叉。`c4190985` 曾按 `|shift|`
   给负补偿设备加视界，随即 `53f7c8c2` revert：现场 `newgenSkip` 7~9 万帧、`cursor-jump` 31 次。
2. **投递窗口 `lo` 不可放宽**（`server.ts:1179` 计算、`:1189` 跳过）：允许更旧内容继续投
   ⇒ 设备判 late 更多，方向相反。
3. **`bridgeDeliveryShiftUs` 在 sync 组时间线开启时恒 0**（`server.ts:1798-1802`），成员补偿只落在
   桥会话锚点（`airplay/control.ts:406` 的 `bridgePrepare.anchorShiftUs`）。
4. **父侧不做水位伺服**（`server.ts:1551-1556`）：只把 ring 填到投递上沿；水位由子进程
   `startRingDrain`（`bridgeSession.ts:1495`）按设备 inQ 伺服。旧「父侧按 backlog 伺服」与子进程
   打架（真机 inQ 875↔5650 振荡 ⇒ 可闻卡顿）。
5. **任何 per-member 的时序分叉都要先回答「同一时刻各成员包里的内容是否仍然相同」**（§4.4 条 2 的延伸）。

### E-10 数据基线

- 有效基线时段：**15:41~17:18**（未改动版本），iEAST `late` **0.33/min**、HiVi **0.71/min**。
- **17:18~18:10 是已知断粮故障期**（`late` ≈20/min、`silenceChunks=2140`），**不可作为基线**。
- 判「是否需要优化」时先对齐时段与代次（`gen`），否则比的是两套故障的差值。


## 附录 F 自愈三级分级与死锁兜底量级门(2026-11-25,组A)

> 守卫在 `bridgeBroadcastTick`(SendspinGroup);动作经 selfhealBus → childMain emit →
> 主进程 dispatch → airplay/selfhealExec → control RPC 落到桥子进程执行。

### F-1 三级分级(late-selfheal,MA 无对应 —— 本仓补充层)

| 级 | 判定 | 动作 | 日志 |
|---|---|---|---|
| armed | 「backlog=0 + deliveredUs>0 + tail>now + 组在播」连续 `BRIDGE_LATE_SELFHEAL_TICKS=40` 拍(≈10s) | 记 late 基线 `bridgeLateAtArmed` | `bridge-late-selfheal-armed` |
| 一级 | armed 后触发,shift ≤ 10s 门(含 shift=0=桥自估) | `selfhealBus.request(level=1)`:桥平移 RTP↔NTP 映射(retimeByUs,MA :1411-1446 折回语义) | `bridge-late-selfheal-retime` |
| 二级 | 一级未奏效(armed 再到)或 shift 超 `BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US=10s` | `request(level=2)`:桥 lightRestart(清管线+flush 重锚,**绝不 reconnectRaop**,MA :640-693)+ BOUNDARY{seek}+游标复位 | `bridge-late-selfheal-light-restart` |
| 三级 | 二级后仍 starving | error 留痕,停止分级动作交上层摘桥 | `bridge-late-selfheal-exhausted` |

- shift 估计:`lateDelta × BRIDGE_RAOP_FRAME_US(7980µs)`;lateDelta = 触发时刻
  `server.bridgeLateTotal[dev]` − armed 基线(只对新增 late 负责)。桥侧以
  `lastRetimeLateTotal` 二次核对,任一侧无证据即 skip(禁止猜测当实测)。
- 冷却:`BRIDGE_TRANSPORT_RECOVERY_GUARD_MS=30s`(MA :1481-1490 防抖);档位复位 =
  非 starving 且距上次动作 >30s。
- N2 判定纪律(MA `_transport_lost` :1448-1472 同源):「组在播」是硬前提 ——
  自然曲末/手动停止的积压归 0 是正常形态,守卫绝不触发。
- 真机闭环(02:17):一级(桥自估 10.2s 超门 skip)→ 二级 light-restart →
  设备 inQ 0/late 4030 ⇒ 4950/late=2,秒级拉回。

### F-2 死锁兜底 shift 量级门(`BRIDGE_REBASE_SHIFT_MAX_US = 16_000_000`)

- shift ≤ 16s ⇒ 整环前移(原方案,《燃》15s 场景真机+测试已验证有效);
- shift > 16s ⇒ `mode=light-restart`:旧代作废 + 泵打戳偏移接回投递下沿 +
  stream/clear→重宣告(01:05 事故 shift=29s 整环前移实证环空+offset 累计 -31.8s;
  02:16 真机 34.9s 走本路径无失控)。

### F-3 lateTotal 上行链(自愈分级的实测输入)

桥 tick(bridgeStatsSink,2s 全量快照)`lateTotal = player.bridgeLateCount`
→ airplay childMain `bridgeStats` 事件 → 主进程 supervisor → `bridgeHealth` rpc →
sendspin childMain → `server.setBridgeLateTotal`(Map,整体替换语义同 bridgeBacklogMs)。
守卫读 `server.bridgeLateTotal` 与 `bridgeBacklogMs` 同源同拍 —— **两处缺一不可**,
测试 stub 只给其中之一时守卫按「无数据」退化(shiftUs=0,一级走桥自估裁决)。

### F-4 投递侧断粮自动补静音 + 时间线偏移钳位(2026-11-25 切歌真空事故)

**现象**(v4.15.2 真机, 03:23/03:27): 切歌后同一台 HiVi 连环 5 次
`bridge-start-seek-deadlock`,shift 每次 6.0~6.5s、`timelineOffsetUs` 从 -6.5s
线性累到 **-31.1s**;而 `bridge-gap-fill` 全程 **0 次**。设备侧 tick 仍健康
(late ≤ 28、silenceChunks=2),即错位困在环/泵内部,未传导成设备失步。

**根因链**:
1. 切歌(提前切/`continuity=1` 自然播完)时环内出现 ~6.5s 内容真空,位于
   投递视界(5s+ahead)之外 1s 处。
2. 每拍投递把游标推到 horizon 上沿(`deliv=5500`),撞真空即 `candCount=0`
   → 判死锁。
3. 死锁兜底"**整体平移**环 6s + `offset -= 6s`":平移能让当拍可投
   (真机实测 `firstCandVsNow=25ms / cand=220`),但**不改变环内相对结构**
   —— 真空跟着一起平移,1.25s 后再次 `cand=0`(真机 `firstCand=6525ms`)。
4. `bridgeTimelineOffsetUs` 仅在 `bridgeContentEpoch` 变化时清零;`continuity=1`
   换代直接 `return` 不增 epoch(见 notifyBridgeGeneration),故同代次内的
   连续平移只减不清、无 clamp ⇒ 线性累加。
5. `noteBridgeAutoTrackGap` 只在 streamEngine 的 `endedNaturally && !prefetch
   && !prefetchInFlight` 触发(streamEngine.ts:2185-2206),上述两条路径都没走到
   ⇒ 真空无人填。

**修复(治本 + 治标)**:
- **治本**: `bridgePushTick` 增加投递侧断粮自动启动 —— 判据
  `contentTailUs() < now + BRIDGE_PUSH_FLOOR_US` 且 `!paused && current != null`;
  换代后 **1.5s 静默窗口**内不启动(起播初期内容尾天然偏小,误判会把起播 lead
  推大,真机回归 bridgePumpGeneration 暖复用 lead 断言即被顶到 >3s)。有料时
  `pushFrame` 首行的 `endBridgeAutoTrackGap("content")` 每帧收工,不会持续灌静音。
  日志 `bridge-gap-fill-autostart ... reason=delivery-starved`。
  MA 出处: sendspin_bridge.py:1518-1560 `_align_chunk` 按 ts 逐块定位、
  `_queue_silence(drift_frames)` 填时间线空洞 —— MA 从**不平移整环**,本仓改为
  「按实际断粮填洞」与之同语义(差异:本仓静音只写 ring 不写成员)。
- **治本 v2(2026-11-25,连环死锁的真根因)**: 重锚落点留一个投递周期余量。
  真机实证(v4.15.2, `shiftMs=6000` 整帧对齐): 前移落点 = now ⇒ 环头精确落在
  now ⇒ 投递循环 `e.tsUs <= cursor` 把整帧对齐的首帧跳过 ⇒ 本拍仍 `cand=0`
  ⇒ 1.25s 后二次死锁 ⇒ offset 连环累到 **-31M**(实测 5 连)。
  修法: 落点 = `now + BRIDGE_PUSH_TICK_MS(250ms)`。
  **绝不能改成「投递不投满」**: 那会把投递速率压到 1.0x、设备缓冲卡在首灌水平
  涨不上去(2026-11-25 13:06 实测 inQMs 卡 1575)——余量只能加在**落点侧**。
  对 3.5s 缓冲的影响: 设备侧少收 250ms(5.25s vs 5.5s),仍 < 容量 4.16s 且受
  子进程水位伺服保护 ⇒ 既不溢出也不饿死。
  真机验证(2026-11-25 12:59 部署): 起播仅 1 次死锁(`shiftMs=6250` /
  `headVsNowMs=6500`,差额 = 余量),之后 **100s 零死锁**; late 3~12、
  inQueue 2675~2700、deltaUs +1.56/+2.06s。

- **治标(自审后整体回退,未上线)**: 曾设计 `BRIDGE_TIMELINE_OFFSET_MAX_US` 钳位 +
  把 light-restart 的 offset 改成「重置」。自审发现两处硬伤:
  ①`tailUs` 已含旧 offset,而 `pullBack` 正是基于它算出的 ⇒ 正确式是
  `offset -= pullBack`;改成 `= -pullBack` 会让新帧 ts 偏 `offset_old`
  (例:offset_old=-6.5s ⇒ 偏 +6.5s 超前 ⇒ 再次死锁)。
  ②钳位越门后走 light-restart,其 `pullBack`(≈32s) 比整环前移(6s) 更大
  ⇒ offset 反而从 -15s 恶化到 -47s。
  **故整体回退,仅保留治本**: 治本消除真空后连续死锁不再发生,offset 自然不会
  累积。守卫新增钉子「LR 必须 `-= pullBack`」防此错回潮。

**真机注入验证(2026-11-25 12:20~12:23)**: 5 种注入(连点下一首×3 / seek 近曲末
自然切歌 / stop→play×2 / 连续快切×6 / pause 7s→恢复)—— **零死锁、零 offset
累积、autostart 零误触发**;连续快切后 2s 即恢复到 inQ 2525/late 6。正面触发
autostart 受环境限制:本地库取源快、空窗 <1.5s,需冷源/网络慢场景才能复现
(与 F5/F6b 断网注入同类限制)。逻辑由单测 ⑥ 条钉死
(`tests/sendspin/startSeekDeadlock.test.ts` ⑦~⑫)。


### F-5 v3~v7 完整修复链 + 显示进度(v4.15.3, 2026-11-25)

F-4 的余量修复经真机证明**单独不足**(05:04 `shiftMs=5549` vs `headVsNowMs=5799`
差额恒 250 仍 4 连)。继续下挖出五层,全部随 **v4.15.3** 发版:

- **v3 投递洞填充**:`candCount=0` 且 cursor 到环头有 250ms~2s 真空时,分片推
  250ms 静音(**不写 ring**,保『追加顺序 = ts 递增』不变量);填洞后置
  `candCount=1`,否则死锁判据照样累 deadTicks(单测抓到的 bug)。对齐 MA
  `sendspin_bridge.py:1518-1560 _align_chunk` 按需填洞。
- **v4 continuity 洁净门**:`continuity=1 && |timelineOffsetUs| > 1s` 时降级
  REBUILD(`bridge-continuity-degraded`),断开「坏 offset → 真空 → 死锁 → 更坏
  offset」自我强化闭环。REBUILD 换代清零偏移,代价是切歌处一个极短断点。
- **v5 轻重启后强制换代**:LR 末尾 `bridgeContentEpoch++`。原地平移会让起播
  瞬间内容「既不在旧位置也不在新位置」—— 06:01 实证 `droppedFrames` 一次性
  +291723(≈6.6s)、`late` +110,时间线错乱(《燃》没播完就切、进度仍在走)。
- **v6 锚点向首帧靠拢**:原「只降不升」致锚点比首帧早 2.2s、曲首被当旧内容裁。
  改为 `>=1.5s` 空洞才抬,上限 `BRIDGE_START_WAIT_MAX_US=30s`(实际受投递视界
  5.5s 限制,永不触顶)。两处踩坑:阈值用 `>` 时 4000-2500 恰好 1500 不触发;
  抬升后的 lead 污染组锚 floor(组锚改用抬升前值 `useLeadPreLift`,单测抓出)。
- **v7 轻重启后重置泵累计(真正的根)**:LR 只做 splice 清环 + 偏移累减 + 游标
  复位,**不动泵累计 `deliveredByGroup`/`deliveredPeak`**(唯一重置它们的
  `resetPushMeter()` 只在新起播路径调用,LR 从不调)⇒ 偏移清零后泵仍按旧累计
  (可达 35s)打戳 ⇒ 新帧落未来、环头超前视界 ⇒ `cand=0` 再死锁(06:04 实证
  shift 33910→9623 连环)。修法:`deliveredPeak` 置 now 等价样本数 +
  `deliveredByGroup.clear()`——**不是清零**(清零会让 ts 从 1970 起全过期)。
- **显示进度视觉停顿**:`displayPosition = framePos - depthMs + lead`,而
  `depthMs = cursor - now`;cursor 在换代/重锚时复位到 now ⇒ depthMs 从 ~5.5s
  突变 0 ⇒ 显示前跳被 `capDisplayByElapsed` 钳住 ⇒ 进度条停顿(音频正常)。
  修法:组级 `displayDepthMs` 每拍最多变 50ms 限速跟随,换曲/seek 清 null。
  **不用硬粘/历史最大值** —— 那会让 seek 往回拖时进度卡死(2026-11-21 血律)。

**v4.15.3 验证(部署后 56min,07:22~08:19 UTC)**:死锁/LR/填洞/降级/cursor-jump
**全部 0**;17 次 `continuity=1` 自然切歌零误伤;两台 late 3→61/3→76 单调缓增
无跳变、inQ 1776~3000ms、`realigned`/`dropped` 增量两台完全对称;双机进度差
397 条 `|残差| max=8ms avg=2.8ms`、>50ms 为 0,换代 ±30s 峰值全 ≤6ms。
**诚实边界**:v3/v4/v5/v7 分支与显示纠错触发条件在本采样窗内均未自然出现,
目前为单测证据 + 稳态无回归,待自然场景触发闭环。
## v4.15.6 增补(倍速热切换:泵内换源,不断流,2026-11-25)

**背景**：改倍速原走 `QueueController.setPlaybackSpeed` → `playCurrent` → 整泵重建 ⇒ 桥判 `reason=track` 换代 ⇒ `newgen-skip` 丢 ~1.2s + 上百次 `realigned` + `droppedFrames` +30 万。真机实测断点 **1.66s**，其中桥换代占 **88%**，ffmpeg 建源只占 205ms —— 这就是"热换源"的收益空间。方案与验收：[倍速无缝切换-设计方案-20261125.md](./倍速无缝切换-设计方案-20261125.md)。

**机制**（`streamEngine.ts` 的 `GroupPump.switchRate`）：

| 步骤 | 动作 |
|---|---|
| 建窗 | `C0 = playCursorMs × r0`（内容 ms）→ `srcFn(songId, C0/r1, { speed: r1 })` 后台建新窗口（**旧窗口继续推流，不断粮**）→ `await ready()` |
| 校准 | 循环 ≤3 轮：每轮重取最新前沿 `C = max(buildContentMs, playCursorMs × r0)` → `seekTo(C/r1 + 一帧)`；命中（只改下标）即跳出；未命中（内部已杀 ffmpeg 按 `-ss` 重起）→ `await ready()` 再一轮 |
| 提交 | `pendingSwap = { seq, win, rate, prevRate, buildContentMs, seekedOutMs }` |
| 换源 | `pushLoop` 取帧**前**同一同步段（中间无 await）：`win = this.window`、`this.rate = r1`、`playCursorMs = min(seekedOutMs, alignFrameMs(playCursorMs × r0/r1))`、`durationMs / reportedFloorMs / playContentMs ×= r0/r1`、`paceAnchorMs = 新游标`、`paceAnchorWall = Date.now()`、`group.positionMs / displayPositionMs` 同比换算 |
| 收尾 | `prevWin.close()`（提交原子段之外）；`releaseAudio()` 里兜底 close 未消费的 `pendingSwap.win`（否则切歌/seek 抢先时就是一条孤儿 ffmpeg 陪跑到曲末） |

**四条硬约束**：

1. **不碰 `epoch` / `timelineReseed`**：这两者变动会让 `pushLoop` 走重锚并调 `notifyBridgeGeneration(epoch*1000003 + timelineReseed, "track"|"rehost")` ⇒ 桥换代 ⇒ 断点。故新增**独立序号** `rateSeq`（循环内用局部 `consumedRateSeq` 做消费水位），**换源不通知桥**。
2. **`this.rate` 与输出轴重锚必须同拍**：`pollCore` 出口是 `posOut = positionMs × rate`。若先改 rate、后一拍才改 positionMs，中间那一拍会跳（客户端进度条肉眼可见）。这与「一个数字不能同时当判定和显示」是同一条铁律的变体。
3. **切换点取提交时刻前沿 C1，不是建窗时刻 C0**：`ready()` 期间旧流仍在推、前沿已从 C0 走到 C1；按 C0 提交 = 把 C0~C1 这段**已推给设备**的音频再推一遍 = 听感倒退重播。
4. **`seekTo` 参数是绝对输出轴毫秒 `C1/r1`**，不是相对偏移 `(C1-C0)/r1`（写成相对会定位到曲首附近，是最容易写错的一处）。

**时间戳接续**：不新增任何字段 —— 走既有 `else { tsUs = cursorUs }` 分支。`cursorUs` 按编码器**实测样本数**推进，与 rate 无关 ⇒ 换源后天然连续。（`rateSwitchTsUs` 试过：多余，且会与 `handoffTsUs`（预取交接）互串，已删。）

**校准循环为什么必须有**：建窗 + 预缓冲实测 **2.4~3.9s**（远程源 + `loudnorm` 单遍收敛，极端一次 9.7s），一次 `seekTo` 必然超出已解前沿。首版在此判「未覆盖」回落整泵重投，断点原样复现。重起后 `baseSample` 已等于上一轮目标 ⇒ 新目标只比 base 多出「预缓冲那一小段」⇒ 第二轮必命中（命中 = 只改下标，零成本）。**教训：凡是"等一段时间再对齐"的设计，都必须假设等待时间不可控。**

**降级**：`switchRate` 返回 false 的七种情形（未运行 / 无窗口 / 起播在飞 `playInFlight` / 同速率 / 非法值 / 已在建窗 / 建窗失败 / 整包音源无 ffmpeg 链；另加建窗期间 `epoch` 已变的世代守卫），调用方回落 `playCurrent`（等价旧行为：有断点但不无声）。**同倍率在 `setPlaybackRateCore` 层翻成 true**（幂等，不换源不断流）—— 否则重启后客户端回灌当前倍速会白断一次流（实测丢 984ms 音频）。

**跨进程链路**：泵在 sendspin **子进程**，主进程 `QueueController` 够不着。`QueueController.tryHotRateSwitch` → `index.ts::sendspinGroupSetPlaybackRate`（fork 走 rpc / in-proc 直调）→ `childMain.ts` 的 `case "setRate"`（**必须返回布尔，不能并进 `transport` —— 那条统一 `return null`，并进去会静默失效**）→ `playerCore.setPlaybackRateCore`。判「有没有泵」的唯一入口是 `sendspinGroupNameForPeer`：`sendspin:<id>`→`<id>`、`group:<gid>`→`ug:<gid>`，其余（DLNA / AirPlay 直投 / 本机）→ null 回落重投。

**P0 前置修正（v4.15.5）**：新窗口的 `-ss` 必须传内容秒，不能再拿输出轴毫秒顶替（老代码在 rate≠1 时落点偏移因子恰好等于 rate）。换源一律 `seekTo(target, { spawnContentSec: streamToContentSec(target/1000, r1) })`。

**单测**（`pumpRateHotSwitch.test.ts` 5 条 + `childMain` +1 + `streamSource` +3）：不换代 / ts 逐帧 25ms 接续 / 内容不倒退 / 旧窗口已关闭 / 建窗慢于前沿仍成功 / 失败时原样继续 / 同倍率幂等 / `setRate` 回布尔而非 null / `-ss` 口径。

## v4.15.8 增补(容量投递 + 裁环:混合组改倍速 30s→约5s,2026-11-25)

**问题**：v4.15.6 的泵内热换源只解决「换源不断流」，提交点仍取**写前沿**。泵稳态贴 30s 前瞻
（`PUMP_LOOKAHEAD_DEFAULT_US`，对齐 MA `sleep_to_limit_buffer`）⇒ 新倍速内容只能追加在那 30s
旧帧之后 ⇒ 必须等它播完。240 实测 `tailVsNow=35.26s` / `cursorVsNow=5.49s`，用户听感「等约 30 秒」。

**方案**（详见 [按容量投递-设计方案-20261125.md](./按容量投递-设计方案-20261125.md)）：

| 块 | 落点 | 内容 |
|---|---|---|
| 逐成员投递闸 | `SendspinConnection.canAccept` | 三道闸：① 已发未播字节 + 本帧 ≤ `buffer_capacity`（对齐 aiosendspin `BufferTracker`）② 本帧末尾 ≤ 最落后桥投递游标 `B`（本仓新增）③ 本帧末尾 ≤ `now + prefill_buffer_ms 档位`。⇒ **`D = min(容量, 档位, B)`** |
| 记账 | `issuedFrames` / `issuedBytes` / `issuedFrontUs` + `prunePlayed` | 与 `BufferTracker.prune_consumed` 同口径（按 `endUs <= now` 剔除已播） |
| 裁环 | `SendspinGroup.trimRingAfter` | 删 `tsUs > cutUs` 的**当前代次**帧（尾部回扫，遇 `<= cutUs` 即停），并把各设备 `bcCursor` 钳到 ≤ cutUs（只钳不删） |
| 提交点 | `streamEngine.resolveTrimPoint` | `min(桥游标 B, 最落后成员前沿 D)`；无桥 / 游标全 0 ⇒ `null` 回落写前沿 |

**四条硬约束**：

1. **提交原子段内裁环 + `cursorUs` 同拍回退**（`cursorUs = trimCommit.tsUs`）。不回退则新帧 ts 从旧前沿续，
   与裁后环尾形成几十秒断层 ⇒ 桥按 hole-fill 灌静音，比不换源更糟。
2. **`pumpMemberQueue` 绝不 `await`**：`pushFrame` 单循环同步等全体成员，出队器阻塞会让泵 stall ——
   越过 `STALL_GRACE_US`(500ms) 告警，`maxSilentDegradeUs()`(5s) 直接判编码器零产出并**放弃本曲提前切歌**。
3. **投递闸只对桥组启用**（`audioGateOn = cap>0 && bridges.size>0`）：无桥组没有 30s 背压，前沿由 pacing
   决定，保持旧行为以缩小改动面 —— 这是刻意分叉，不是遗漏。
4. **队列内存上限 = `capacity × 3`**，溢出丢最旧并计数（`droppedByQueueCap`）；既不 OOM 也不静默。

**为什么混合组现在可以裁**：P1 之前对混合组一刀切 `null`，因为直连成员的内容由 `pushFrame` 无条件下发、
环里那 30 秒它们早已收到，裁了会造成组内相差一整个前瞻深度（真机 30s 档 = 24.5s 分叉）。
闸②③ 把 `D` 压到 `D ≤ B` 后该前提不成立 ⇒ 裁到 `min(B,D)` 时两方都没拿到过被裁内容。

**prefill 档位是旋钮**：闸③ 读 `group.prefillWantedMsCache`（由 `streamEngine` 每帧 pacing **单向**写入；
server 不能直接读 `prefillTargetMs()`，否则循环依赖 + 跨进程读到陈旧值）。用户把「设备缓冲深度(抗卡顿)」
改 5s ⇒ 混合组改速约 5s 生效；改 10s ⇒ 约 5.3s（此时被设备容量封顶）。

**240 实测（2026-11-25，混合组 esp32-player2 + 2×AirPlay）**：档位 10s ⇒
`[pump][trim] B=5412ms D=5336ms tail=35437ms 采用=5336ms`；档位 5s ⇒ `D=4745~4943ms`。
双向 `1x ↔ 1.25x`：提交 231 / 314ms、裁环 1211 / 1219 帧、`gen` 不变、`inQueueMs=2575ms` 稳、
`silenceChunks=0`、`loss*=0`、无 STALL、队列丢弃 0。

**守卫与单测**：`backend/scripts/check-speed-switch.mjs`（S1–S38，全部做过变异验证，CI 作业
`speed-switch-guard`）；`pumpRateTrim.test.ts` 18 例（裁环 / 三闸 / prune / 队列不丢帧 / 组内一致性）。

⚠️ 降级不变：`switchRate` 返回 false（未运行 / 起播在飞 / 同速率 / 非法值 / 已在建窗 / 建窗失败 /
整包无 ffmpeg 链 / 建窗期间换代）时调用方回落 `playCurrent` —— 有断点但不无声。


## v4.15.9 增补(泵进程内禁止阻塞 I/O,2026-11-26)

曲中静音根因落在**泵进程的事件循环被同步 I/O 冻住**,故把这条上升为硬约束:

> **`streamEngine` 及其调用链(选源/探测/裁决)里,任何 I/O 都不得同步。**
> 宁可慢(await 晚一点出结果),也不能阻塞(泵一停,所有设备同时断粮)。

已落实:

| 位置 | 之前 | 现在 |
|---|---|---|
| `utils/localSourceProbe.ts` 本地 `l:` | `fs.existsSync` | `await fsp.stat` |
| `services/source/resolveAudio.ts` ★0 | `existsSync` | `await statAsync` |

判据(可复用):泵被冻结时,`bridge-servo` 的心跳间隔会显著超过周期(实测断档 5.3s)。
恢复后应为 `周期 + 250ms`(投递定时器相位),例如 2.25s。**任何 >3s 的 servo 间隔都说明泵被阻塞过。**

`better-sqlite3` 的 `.get()` 仍是同步的,但主键查询在 μs 级,不构成风险;若将来出现
全表扫描类查询进入泵链路,必须改造为预取/缓存,不得直接调用。

配套的桥侧改动(断帧两级)见 [airplay-权威方案文档.md](./airplay-权威方案文档.md) 的 v4.15.9 增补。

## v4.15.10 增补(曲末跳过排空的充分条件,2026-11-26)

### 为什么需要一条充分条件

`曲末排空跳过` 是**负优化捷径**:省掉 8s 排空,但赌「预取帧能接住曲末」。
一旦赌输,泵在曲末提前收工,而 `playCurrent` 还要走 4s 才发下来,
中间就是一段**全空**,随后 FLUSH + realign 风暴把空洞再拉长到 ~3s。

实测赌输的那次(`O' Holiday`,185s,`type=web`):

| 量 | 值 |
|---|---|
| 预取帧 `startTsUs` | 474125916164 |
| 曲末游标 | 474098241164 |
| 差 | **27.675s**(远超一个曲末) |
| 曲末判定 → 新曲起播 | 22:27:22.462 → 22:27:29.014 = **6.552s** |

### 判据(已落地)

```ts
export const BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US = 1_500_000;   // 1.5s
const canSkipDrain = this.prefetch != null
  && Math.abs(prefetchBoundaryGapUs) <= BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US;
```

- **满足** ⇒ 跳过排空,`continuity=1`(正常路径,实测 cast 22ms、无 stale)。
- **不满足** ⇒ 落回 `covered` 排空路径(等设备播完缓冲再收流),并打
  `sendspin 曲末预取未接住曲末:gap=…ms 容差=1500ms ⇒ 不跳过排空`。

### 不要写成「永远不跳过」

健康路径下跳过是有收益的(省 4.7s 等待,且 `warm=true` 起播只要 22ms)。
问题不在「跳过」,在**跳过前没验证前提**。判据必须读**时间戳**,不能只判 `this.prefetch != null`。

### 与 D2/D3 的关系

本条是同一批缺陷里的第 5 条:

| 编号 | 缺陷 | 本仓落点 |
|---|---|---|
| D2 | 泵内同步 `stat` 冻结事件循环 | v4.15.9(已修) |
| D3 | 2s 无帧即判传输死亡 | airplay v4.15.9(已修) |
| D5 | 跳过排空不校验预取接住曲末 | **本节**(已修) |

完整取证与误判清单见
[曲中静音与曲末空洞-判定全流程-20261126.md](./曲中静音与曲末空洞-判定全流程-20261126.md)。

---

## v4.15.11 增补:泵的下一首预解码态机已删除(2026-11-26)

### 泵生命周期简化

v4.15.10 之前,泵在曲末窗口(剩余 ≤5s)会预解下一首前 3s 写进 ring 下一代次,并把
`handoffTsUs` 作为下一轮首帧锚点。真机统计证明这条捷径 87.5%(35/40)触发
`new-session-first-delivery` 丢帧 + FLUSH + realign 风暴,而同期的「接续」272 次、
「covered 排空」8 次全部零触发 ⇒ **整条删除**。

删除后泵侧不再有:

- `prefetch` / `prefetchInFlight` / `handoffTsUs` / `keepNextOnRebuild` 四个字段
- `maybeStartNextPrefetch()` / `takePrefetchFor()` / `commitPrefetch()` / `closePrefetch()` / `dropPrefetchFrames()`
- `hasPendingPrefetch()`(起播侧 `clearPlayback` vs `finishPlayback` 不再受预取影响)
- `play()` 里的「采纳预取跳过 source()」分支
- `armSeek()` 的「保留下一首提示」保号逻辑(`nextSongId` 仍由 `play()` 直接下发)
- `BRIDGE_NEXT_PREFETCH_TRIGGER_MS` / `_CONTENT_MS` / `_WAIT_MS`、`BRIDGE_PREFETCH_BOUNDARY_TOLERANCE_US`

### 曲末判定只剩两条

```
continuityDrainSkip = contentEnded && this.continuitySlotAvailable();   // 接续
if (contentEnded && !continuityDrainSkip) { …covered 排空(水位精算)… }
```

`!this.prefetch` 这个附加条件随预取一起消失 —— 这也是守卫
`check-group-invariants.mjs` 里 `skipDrain` 断言同步改的原因。

### 换歌空窗续静音(§5.7)

原判据 `!this.prefetch && !this.prefetchInFlight`(预取帧占 ts 时不介入)已删,
现在只要 `endedNaturally && nextSongId !== ""` 就介入 —— 不再有「预取帧同 ts 重叠」这个例外。


## 2026-12-10 L3-b-2 增补:自愈转接链路断开（`bridgeSelfhealAction` 变空操作）

**结论**:sendspin 泵进程发出的 `bridgeSelfhealAction` 事件，主进程侧原先经
`airplay/selfhealExec.ts` 落到 `control.ts` 的桥 RPC（`bridgeRebuildDelay` /
`bridgeReanchorDevice` / `bridgeLightRestart` 等）。标定对象（native 桥会话）已随
L3-b-2 删除，故 `services/sendspin/supervisor.ts` 的 `case "bridgeSelfhealAction"`
改为**直接 return**（不再 `import("../airplay/selfhealExec.js")`），`selfhealExec.ts`
文件本身已删除。

**影响面**:仅「桥会话自愈」这一条。泵侧的传输自愈（重传/DLNA 式判活/裁环）不经过这条
链路，未受影响。

⚠️ `src/services/sendspin/ipcProtocol.ts:117` 与 `src/services/sendspin/selfhealBus.ts:6`
的注释仍提到 `airplay/selfhealExec` 作为历史路由说明（保留原注释以便对照 MA 的对齐口径），
**该文件已不存在**，不要按注释去找实现。

**后续（L3-c 前置条件，尚未开工）**:`services/sendspin` 整棵树（约 1.8 万行）的删除需要
MA 侧先给出等价的 status / dsp 读面。在那之前泵进程继续存在，本增补只切断它的
「求主进程桥自愈」出口。
