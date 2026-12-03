# Music Assistant AirPlay 1 / AirPlay 2 全链路实现调研

> 调研对象：`music-assistant/server`（dev 分支）
> 源码版本：`b453d4e90c86a236b9d9e5bb3d0620fcba99b3d6`（2026-12-03T04:02:16+01:00）
> 外部程序（传输层）：`airplay-cli` / `cliairplay`（发布 tag `v0.5.20`，2026-11-30；源码默认 `VERSION "0.5.2"`，构建时由 git tag 覆盖）+ 静态链接的 `philippe44/libraop`；`ffmpeg`（版本不固定）。
> 外部 Python 依赖：`pyatv==0.18.0`、`srptools==1.0.1`（AirPlay provider）；`aiosendspin[server]==12.1.0`、`av==19.0.2`、`soxr==1.1.0`（Sendspin provider）。
> 范围：外部程序/库的内部实现不在本文范围，只记录 MA 调用了什么、调用契约与版本（§16）。其余章节只讲 MA 自身 Python 实现。
> 说明：仓库中另有一个已归档的 `music-assistant/cliairplay`（`81a4413`，2026-07-29，README 明确 “replaced by airplay-cli”）。MA dev 分支当前实际依赖的是 **airplay-cli**。
> 行号引用格式：`文件:行号`（Python 指 `music_assistant/providers/...`；外部程序仅在 §16 引用入口文件行号）。
> 本文所有结论均来自源码注释与实现；对尚未在源码中确认的行为，统一标注“（未确认）”。

---

## 0. 结论速览（先读这一节）

1. **协议选择完全由二进制决定**。MA 只传 `--protocol auto` + 完整 `_airplay._tcp` TXT（`--txt`），由 airplay-cli 依据 feature bits 解析：RAOP / AirPlay 2、native / RAOP-compat、transient pairing / 存储凭据 pair-verify、PTP / NTP。MA 侧的 `supports_airplay2()` 只是“规划启发式”（决定配对方式、端口、24bit 路由），并不替代二进制的路由。
2. **一个播放器 = 一个常驻 cliairplay 进程**，stdin 是“整条生命周期的单条 PCM 流”，命令走命名管道（`ACTION=START/FLUSH/PLAY/PAUSE`、`VOLUME`、`TITLE`、`ARTWORK`、`ANNOUNCE`…）。跨曲不重连：seek/next 用 `FLUSH` + 原地重填 + 共享 `START`。
3. **锚点语义唯一**：`START_UNIX_MS` = “stdin 中第一个待播样本将恰好在这个 unix 毫秒时刻可听”。RAOP、AP2-RAOP-compat、native AP2 全部同一语义；MA 不处理 NTP 定点数。
4. **启动就绪是事件驱动**：必须等到每个成员的二进制报 `[STATUS] audio`（首次收到 stdin 字节）后才发 `START`；组启动 lead：单机 400ms、热组 500ms、冷组 2500ms；全 buffered 的冷组先发 9000ms 的“占位锚”，全部接受后再命令真正时刻。
5. **组零点共享**：一个 `AirPlayStreamSession` 给所有成员发同一个 `START_UNIX_MS`；每成员只做自己的 ffmpeg 重采样/声道转换；`sync_adjust` 折算成 `sync_offset_ms`（正值=更早播放=负偏移）。
6. **PTP 是 provider 级单例守护进程**：`cliairplay --ptp-daemon --dacp <id> [--if] [--clock-offset-ns --clock-rate-ppb]`，全生命周期一个；非启动期崩溃最多重启一次（运行 <5s 立即退出不重启），native AP2 流用 `--ptp-shared` 挂共享内存时钟；组内“一次决议、全组一致”；Sendspin 桥成员优先继承组内已运行成员的时钟选择。
7. **Home Theater Set 与 Stereo Pair 是“多设备当一台播放器”**：Apple TV 携带 set，HomePod 是 `AirPlaySpeaker`（永不单独注册）；Apple TV 作为 silent member 迟到加入、只显示不发声；音量走 HomePod 的 MRP 隧道。
8. **Sendspin 桥接**：AirPlay 播放器作为 Sendspin 外部客户端注册（client_id=MAC），Sendspin 协议“骑”在 AirPlay 协议上；桥用 `BridgePlayerRole` 收 PushStream 的音频块，再经每个 transport（播放器本身/每个 speaker/Apple TV）的 `AirPlayStream` 写入。组内时间线由 Sendspin 决定，AirPlay 只负责把块按锚点写出去。
9. **纯 AirPlay 组 vs AP+Sendspin 混合组的根本差异**：纯 AirPlay 组的同步由 `AirPlayStreamSession` 的共享 `START` 完成；混合组里 AirPlay 成员没有原生 session，时间线来自 Sendspin 的组时钟，桥逐成员 `START` 并对齐到 Sendspin 组零点；桥成员的失联/重入由 bridge 自己的 rejoin 阶梯处理，不走 `stream.py` 的原生组 rejoin。
10. **流恢复**：源断流时各成员二进制自行 `REANCHOR`；session 在最后一次 REANCHOR 后 4s 比较各成员 shift，超过 30ms 就按当前位置重启（指数退避 60s→900s）。

---

## 1. 组件与文件地图

### 1.1 Python 层（MA AirPlay provider）
| 文件 | 行数 | 职责 |
|---|---:|---|
| `providers/airplay/provider.py` | 1763 | provider 生命周期、mDNS 发现、DACP 服务、共享 PTP 守护、Home Theater/Stereo Pair 编组、bridge 挂接 |
| `providers/airplay/player.py` | 2161 | `AirPlayPlayer` 基类 + `GenericAirPlayPlayer`；协议能力/配对需求/流格式/组命令/重连/音量 |
| `providers/airplay/control_player.py` | 1598 | `AirPlayControlPlayer`：Apple TV/HomePod 的 Companion/MRP 控制面、电源、外部播放监控 |
| `providers/airplay/stream_session.py` | 1938 | `AirPlayStreamSession`：多成员会话、启动门、共享锚点、late join、standby、silent member、stall 恢复 |
| `providers/airplay/stream.py` | 2502 | `AirPlayStream`：单设备 cliairplay 进程、ffmpeg 喂流、命令管道、stderr/stdout 状态机、metadata/artwork/announce |
| `providers/airplay/sendspin_bridge.py` | 2267 | `SendspinBridgeManager` / `SendspinAirPlayBridge` / `_BridgeTransport`：Sendspin↔AirPlay 桥 |
| `providers/airplay/announce.py` | 574 | 原生 announcement 混音（duck + 音量包络） |
| `providers/airplay/pairing.py` | 548 | HAP（委托二进制）与 RAOP（Python 原生 SRP）配对 |
| `providers/airplay/constants.py` | 466 | 全部常量 |
| `providers/airplay/helpers.py` | 587 | feature bit、型号识别、set 解析、DACP ID、TXT 序列化、/info 探测 |
| `providers/airplay/speaker.py` | 136 | `AirPlaySpeaker`：set 的从属扬声器 |
| `providers/airplay/dashboard.py` | 231 | Apple TV tvOS dashboard 端点 |
| `providers/airplay/strings.json` | 137 | i18n |
| `providers/airplay/manifest.json` | 23 | provider 清单 |

> 非 Python 资产：`README.md`（provider 说明）、`icon.svg` / `icon_monochrome.svg`（图标）、`bin/README.md`（二进制分发与 SHA256 校验说明）。完整符号级索引见附录 D。

### 1.2 Python 层（Sendspin provider，桥相关）
| 文件 | 行数 | 职责 |
|---|---:|---|
| `providers/sendspin/bridge_manager.py` | 1019 | 桥的注册/端点更新/组挂接/音量同步/停止 |
| `providers/sendspin/bridge_role.py` | 514 | `BridgePlayerRole`：Sendspin 角色，收 PushStream 音频 |
| `providers/sendspin/playback.py` | 3037 | Sendspin 播放状态机、组时间线、PushStream |
| `providers/sendspin/player.py` | 3863 | Sendspin 播放器与组同步 |
| `providers/sendspin/provider.py` | 2705 | Sendspin provider/服务端/客户端管理 |
| `providers/sendspin/sources.py` | 885 | Sendspin 音频源 |
| `providers/sendspin/multi_channel.py` | 1002 | 多声道 Sendspin |
| `providers/sendspin/synchronizer_role.py` | 180 | 同步器角色 |
| `providers/sendspin/announce.py` / `announce_overlay.py` | 505 / 292 | Sendspin 公告 |
| `providers/sendspin/calibration*.py` | 587/961/65 | 校准（与主链路关联弱） |

### 1.3 外部程序与外部依赖（不在本调研范围）
| 外部组件 | 形态 | MA 调用方 | 版本 |
|---|---|---|---|
| `cliairplay`（airplay-cli） | 可执行文件，每个播放器一个常驻进程 | `providers/airplay/stream.py`、`stream_session.py`、`provider.py`（PTP daemon） | 发布 `v0.5.20`（源码默认 0.5.2）；MA 构建下载 pinned release（§16.1） |
| `libraop` | 静态编译进 `cliairplay` | 不单独调用 | 随 airplay-cli 树 |
| `ffmpeg` | 可执行文件，每成员/每 seek 一个 | `music_assistant.helpers.ffmpeg.FFMpeg`（`stream_session.py:1915`） | ≥8（MA helper 下限；未额外 pin） |
| `aiosendspin[server]` | Python 库 | Sendspin provider / AirPlay 桥导入 | `==12.1.0` |
| `av` / `soxr` | Python 库 | aiosendspin 依赖 | `==19.0.2` / `==1.1.0` |
| `pyatv` | Python 库 | `control_player.py`、`pairing.py` | `==0.18.0` |
| `srptools` | Python 库 | `pairing.py`（RAOP SRP） | `==1.0.1` |

> 只记录调用方式与版本；协议报文、编码、PTP、配对等内部实现不在本文展开。逐项契约见 §16。

---

## 2. 发现、注册与设备建模（provider.py）

### 2.1 provider 生命周期 `handle_async_init()` (provider.py:353-402)
顺序固定：
1. `_set_pyatv_log_level()`：pyatv 日志默认压到 `logger.level+10`，除非 `MASS_PYATV_DEBUG` (provider.py:573-583)。
2. `_drop_unverified_password_markers()` (1701-1728)：一次性清理旧版本写入的 `password_invalid` 标记（旧版无法区分“密码质询”和“握手/配对被拒”）。
3. `_reset_auto_pinned_compat_modes()` (1730-1762)：一次性把旧版机器写入的 `ap2_compat` 重置为 `auto`。
4. 建立内部表：`_companion_info_by_address`、`_mrp_info_by_address`、`_speakers`（set 的扬声器，永不注册）、`_set_carriers`、`_pair_records`、`_pair_carriers`、`_announce_plans`。
5. `self._bridge_manager = SendspinBridgeManager(self)` (378)。
6. `self.dashboards = AirPlayDashboards(self)` (381)。
7. **DACP 服务**：`select_free_port(39831, 49831)`；`dacp_id = server_id[:16].upper()`（持久、跨重启一致，HAP pair-verify 依赖）；`asyncio.start_server(self._handle_dacp_request, port=...)`；注册 `_dacp._tcp`（`_create_dacp_service_info` 1242-1264，`server=ma-dacp-<id>.local.`）；`_register_dacp_service()` 处理 `NonUniqueNameException`（先 goodbye 再 1s 后重注册，1266-1288）。
8. **共享 PTP 守护**：`_start_ptp_daemon()` (1290-1343)。
9. 订阅 timeline rate 变化，`pinned=self._has_running_streams`（400-402）：有流运行时不允许改速率，等无流再重启 PTP daemon。

### 2.2 mDNS 回调 `on_mdns_service_state_change()` (412-482)
分派顺序：
1. `_companion-link._tcp` → `_handle_companion_service_state_change`（Removed 直接 return，保留 endpoint 以便唤醒；1090-1108）。
2. `_mediaremotetv._tcp` → `_handle_mrp_service_state_change`（1110-1122）。
3. 非 AirPlay/RAOP 记录不做处理；`Removed` 且名称含 `@` → 用名称拆 `raw_id`/`display_name` 标记不可用（425-427）；`Removed` 无 info → `_handle_airplay_goodbye(name)`（934-952）。
4. 解析 `raw_id`：优先 `deviceid`，否则服务名 `xxx@Name`（434-440）；`protocol_id = "ap"+device_id去除冒号小写`（helpers.py:445-452）。
5. `_note_pair_record()`：记录立体声对，决定 carrier（870-920）。
6. 若记录是 set carrier（`position==0`）：记 `_set_carriers`；若用户禁用了 set 播放器 → `release_set_speakers()`（317-339，把扬声器交还发现流程单独成播放器）。
7. 若是已知 speaker → `_update_speaker()`（792-826）。
8. `Removed`：先 `bridge_manager.remove_bridge()`，再 `players.unregister()`，最后 dashboard unregister（454-462）。
9. 已有协议：若是 speaker 记录 → 移除 bridge、注销旧播放器、重新 `_setup_player`（466-472）；否则更新 discovery info、dashboard reconcile、`bridge_manager.update_endpoints()`、`report_speakers()`（474-481）。
10. 否则 `_setup_player()`（585-775）。

### 2.3 `_setup_player()` 的关键判定 (585-775)
- 用户禁用/该输出关闭 → 忽略（除非它是 set 的 speaker）。
- 过滤本机 AirPlay Receiver（shairport-sync）：`_is_own_airplay_receiver`（1011-1068），先按名字匹配，再按端口 + model==ShairportSync 匹配，且必须 `_is_advertised_by_this_host`（1070-1088，比较全部 advertised IP 与本机 IP，loopback 也算本机）。
- RAOP 记录 → 再查 AirPlay 记录（10s）；名字可能被 mDNS 重命名，因此再用 `is_airplay_record_of` 在缓存里按 deviceid 找（606-620）。
- AirPlay 记录 → 再查 RAOP 记录（625-627）。
- `get_model_info()`：优先 TXT `manufacturer`+`model`，其次 `am`；内置 Apple 型号映射（helpers.py:94-158）。
- 本地 shairport：`model == "ShairportSync"` 且本机广告 → 自动 `ap2_compat`（见 streaming_mode）。
- 地址：`get_primary_ip_address_from_zeroconf`，IPv6 偏好由 publish_ip 是否含 `:` 决定（654-657）。
- speaker 记录 → 创建 `AirPlaySpeaker` 放入 `_speakers`（662-675），不注册。
- 读取 `stored_volume`，默认 20（677-680）。
- 竞态二次检查 `get_protocol(protocol_id)`（684-688）。
- **模型选择**：`is_apple_device()`（HomePod/HomeView/Apple TV）→ `AirPlayControlPlayer`；否则 `GenericAirPlayPlayer`（709-755）。模型只由设备身份决定，绝不随 Companion/MRP 记录到达时序变化。
- `mass.players.register(player)`；若注册后没有被 attach（用户禁用）则返回（756-759）。
- 异步探测 `/info` 音频格式（765-768，`_learn_audio_formats` 1006-1009）。
- `bridge_manager.evaluate_bridge(player)`（771）。
- Apple TV → `dashboards.setup_player()`（774-775）。

### 2.4 Home Theater Set（Apple TV + HomePod(s)）
- 识别：`parse_set_membership()`（helpers.py:306-334）：`psgid` 存在且 `psgtp=="1"`；`pgmid` 为位置（0=carrier，>0=speaker）；`psgsz` 数量；`gpn` 房间名。键的稳定性来自注释：`gid/pgid/igl` 每次会话都会变，只有 `psgid/psgtp/pgmid` 不变。
- carrier 记录是 Apple TV 的 `_airplay` 记录；扬声器是 `AirPlaySpeaker`，永不注册，`role=AUDIO`（speaker.py:27）。
- 播放器名字取房间名（player.py:199-204）；>1 个扬声器或立体声对 → `PlayerType.MULTI_CHANNEL` + `ChannelLayout.STEREO`（186-197, 2097-2103）。
- `endpoints`：home theater 只返回 `speakers`（Apple TV 不被听到）；普通设备返回 `[self, *speakers]`（549-554）。`session_endpoints` 是 `endpoints + self`（去重），用于“能承载播放的成员”（568-571）。
- `silent_member`：home theater 且非 `homepods_only` 时返回自身（Apple TV），否则 None（556-566）。
- `renders_audio`：home theater 的 Apple TV 为 False（574-577）。
- 音量：set 的音量来自 HomePod；`AirPlaySpeaker` 所有音量/配置/密码/输出设置都代理给 owner（speaker.py:29-131）。
- “Play on HomePods only” 选项：`CONF_HOMEPODS_ONLY`，set 有 `OPTIONS` feature（410-429）；切换时 session 增删 silent member（927-949）。
- 扬声器启动 session，Apple TV 最后作为 late joiner 加入；Apple TV 的 SETUP 若先于 HomePod 会重置 session（README 的实测结论）。Apple TV 每次 seek/resume 错过会重试，暂停后恢复会重新加入；它从不停止或使扬声器失败。

### 2.5 Stereo Pair（无 Apple TV 的两个 HomePod）
- `_parse_stereo_pair()`（helpers.py:562-587）：`tsid` 为 pair id；空闲时 `gid = <pair_id>+<digit>+<id>`，两个 HomePod 读到相同的 gid，记录不告诉角色；`position` 仅在空闲形式下给出数字。
- carrier 决定一次并只存内存（`_pair_carriers`，provider.py:290-301, 870-920）：优先“已存储播放器是多声道房间”的那台；否则两台记录都在时，唯一有存储播放器的那台；否则 protocol id 最小者。两边记录都到齐才决定。
- 只有两条当前记录都处于“空闲 pair 形式”时才移除第二台的旧播放器；绝不因“记住的”记录或“多声道房间”而移除（README）。
- HomePod 同时在 Apple TV 的 set 里时，归属 Apple TV 的 set。

### 2.6 协议 ID 与播放器 ID
- 协议 id：`ap<mac>`（helpers.py:445-452）。
- 播放器 id 由 players controller 铸造；只有“已存储配置中保留原 id”的播放器才可能用协议 id 当播放器 id（README）。
- `player_id_to_mac_address()` 反向转换（466-470）。
- `generate_active_remote_id()`：MAC 转 uint64 截断 uint32 的十进制字符串，用于 DACP 匹配（473-489）。

---

## 3. 配对（pairing.py + player.py 设置流）

### 3.1 两种配对
1. **HAP（AirPlay 2，Apple TV/HomePod/Mac）**：完全委托 `cliairplay --pair-setup --port <port> --dacp <id> <ip>`（pairing.py:208-232）。二进制 POST `/pair-pin-start`（设备显示 PIN），从 stdin 读 PIN，完成 SRP/HomeKit 交换，stdout 打印 `CREDENTIALS: <192 hex>`（240-280）。用二进制的意义：配对身份与流时 pair-verify 字节级一致。
2. **RAOP（AirPlay 1）原生 Python**：三步 SRP（447-547）：
   - 生成 32 字节 `auth_secret`，用其作为 Ed25519 seed 得到公钥；
   - `/pair-setup-pin` step1：`{method:"pin", user:<client_id hex upper>}`；
   - 计算 SRP：2048-bit prime（55-67）、`x=H(s|H(I:P))`、`k=H(N|PAD(g))`、`u=H(PAD(A)|PAD(B))`、`v=g^x mod N`、`S=(B-kv)^(a+ux) mod N`（326-378）；
   - `K = SHA1(S|00000000) || SHA1(S|00000001)`（40B，380-393）；
   - `M1 = H(H(N) XOR H(g) | H(I) | s | PAD(A) | PAD(B) | K)`（395-431）；
   - step2 提交 `{pk, proof}`；校验服务器 `proof`；
   - step3：`AES-Key = SHA512("Pair-Setup-AES-Key"+K)[:16]`，`AES-IV = SHA512("Pair-Setup-AES-IV"+K)[:16]` 末字节 +1；AES-GCM 加密 Ed25519 公钥，提交 `{epk, authTag}`；
   - 返回 `client_id_hex:auth_secret_hex`（547），流时通过 `--secret` 交给二进制。
- PIN 请求头（pairing.py:40-45）：`User-Agent: AirPlay/670.6.2`、`X-Apple-HKP: 3`、`X-Apple-Client-Name: Music Assistant`；OS 27 接收器没有这些头不显示 PIN。
- HAP 错误映射：stderr `error tag: 2` → 错误 PIN；`3/5` → 退避/次数上限（292-302）。

### 3.2 设置流（player.py:715-1814）
- `needs_setup` = 需要密码设置 或（需要 PIN 配对且没有任何 AirPlay/RAOP 凭据）（311-331）。
- `password_required` 三种来源：set 内任一 speaker 要求、`sf/flags & 0x80`、RAOP `pw=="true"`（340-359）。
- `_requires_pin_pairing()`：`_get_flags() & (0x200 | 0x8)`；flags 合并 RAOP 与 AirPlay 两个记录的 `sf`/`flags`（1498-1521）。
- Apple 设备配对总在 AirPlay 端口 7000，即使流走 RAOP 5000；HAP 配对要求 IPv4，IPv6 地址会尝试回退到记录的 IPv4（1776-1814）。
- 配对成功后按协议存入 `airplay_credentials` / `raop_credentials`；密码设备同时存密码（1586-1679）。
- 已配对设备可跳过重配；未要求配对但存在遗留凭据时清空，避免强制 pair-verify 导致“能连不出声”（1590-1623）。

---

## 4. 播放器模型与配置（player.py）

### 4.1 协议与流模式
- `protocol`：设备支持 AP2 且未被强制 RAOP → `AIRPLAY2`，否则 `RAOP`（212-219）。
- `streaming_mode`：用户项 `streaming_mode` 必须在“设备实际提供”的选项内，否则回落 `auto`；本地 shairport 在 `auto` 下强制 `ap2_compat`（221-242）。
- 选项按能力生成（244-268）：
  - `auto`（始终）；
  - 非 AP2 → 只有 auto；
  - feature bit 41 → `ap2_ptp`；
  - 始终 `ap2_ntp`、`ap2_compat`；
  - 有 `_raop` 记录 → `raop`。
- `protocol_override`：只有 `raop` 模式强制协议；AP2 各模式仍走 AP2 协议，只通过 `--protocol/--timing` 钉住路由（270-284）。
- 24bit：
  - `_hires_route` = AP2 且非 compat（2118-2127）；
  - `_hires_default_enabled` = 广告格式含 24bit 位 且 `default_hires_enabled()`（HomePod 默认关，因 WiFi MTU 下 24bit 包易超 MTU 导致爆音）（2129-2134, helpers.py:225-235）；
  - `get_stream_pcm_format()`：不 renders_audio 或未开 hires → 16bit/44.1k；否则 s32le/24bit，采样率取广告的 44.1/48k（未列出则用两者，手工开启时）（1206-1234）。
- `supported_sample_rates`：hires 时返回两种 24bit 采样率（300-309）。

### 4.2 特性与音量
- `BASE_PLAYER_FEATURES`：PLAY_MEDIA、PLAY_ANNOUNCEMENT、SET_MEMBERS、MULTI_DEVICE_DSP、VOLUME_SET、VOLUME_MUTE（constants.py:437-444）。
- 永远广告 `PAUSE`，即使组内：保证 pause 命令落到 AirPlay 协议，由它决定“单机 pause / 组 park”（393-412）。
- 只有 `has_live_audio` 时才广告 `PLAY_ANNOUNCEMENT`（408-409）；home theater 加 `OPTIONS`。
- `owns_volume`：只有该输出“解析到的音量控制”路由回自己（或骑在自己上的 bridge，如 Sendspin-over-AirPlay）时才拥有音量（1236-1248, 1483-1492）。
- `native_start_volume`：仅当 native 协议拥有音量、未静音、provider 属于 `{wiim, bose_soundtouch}` 时，会话启动用 native 电平（1250-1269）。
- `volume_set`：先写 `_attr_volume_level`（避免 connect 时推旧值）、发 `VOLUME=<n>`、更新状态、同步 bridge、持久化 `stored_volume`（906-915）。
- `volume_mute`：对每个 endpoint 的流发 `VOLUME=0/<level>`（917-925）。
- **忽略音量回报**：`ignore_volume_reports` = echo 窗口内 或 用户 `ignore_volume` 或 manufacturer==apple（1079-1086）。Apple 设备 DACP 音量回报一律忽略（HomePod 会为找不到 DACP 的发送者延迟 5s，旧值可能晚到）；HomePod 音量改走 MRP。
- `update_volume_from_device`：写回条件 = 电平变化 或 距上次命令 >3s；总是持久化、更新状态、同步 bridge；必要时 `_adopt_device_volume()` 原样（`VOLUME_DB`）发回（1104-1123, 1451-1469）。
- `suppress_volume_reports()` 只延长窗口（1093-1102）。
- 音量标度：AirPlay 参数是线性 dB，0..100 ↔ -30..0 dB，每点 0.3dB（constants.py:361-367）。

### 4.3 组与成员（player.py:460-572, 951-1077）
- `can_group_with`：本 provider 内所有已 attach 且可用的 AirPlay 协议。
- `native_grouping_requires_own_stream=True`：成员挂到 leader 自己的 stream session。
- `live_session_members`：session 中实际有 running stream 的成员 owner 去重。
- `set_members()`：
  - removals 先处理；移除 leader 且仍有成员 → 只移除 leader 的 endpoint，session 继续；整组移除 → `session.stop()`。
  - additions：先停掉 child 的旧 paused stream / 旧 session；加入 `group_members`；若已有 session → 对 child 的每个 `endpoints` 调 `add_client()`；若 leader 正渲染在别的输出协议上 → 警告“无 session 可加入，保持静音”。
  - leader 自动把自己插入 `group_members` 首位。
- `pause()`：组/被同步/携带 set → `session.standby()`；失败则 `stop()`。单机 → `ACTION=PAUSE`。
- `play()`：组/parked → 无可用队列则报错，否则 `player_queues.resume()`（走 flush+re-anchor）；单机 → `ACTION=PLAY` 并清 reanchor shift。
- `stop()`：优先 session.stop；否则 bridge.stop_streaming；否则 `stream.stop(force=True)`；清 current_media、更新状态。
- `hold()`：parked 源（如 Spotify Connect 暂停）保持连接，`standby()` 失败才 stop。
- `play_media()`：
  - 取消待重连、加锁、清 synced 检查；
  - 计算 session PCM 格式（`select_flow_pcm_format`，考虑 crossfade/overlay，player.py:1816-1844）；
  - 置 `_transitioning=True`（忽略旧 CLI 的 DACP 消息），finally 清除；
  - **热路径**：`session.can_replace(sync_clients, fmt)` → `session.replace(audio_source, media)`，成功后 1s 后对每个成员触发 `on_player_media_updated`（seek 不换 media 身份，需主动刷新 Now Playing）；
  - **冷路径**：停旧 session、取 stream、新建 `AirPlayStreamSession` 并 `start()`。
  - `AudioSourceRefusedError` 由 streams controller 处理。

### 4.4 重连（原生组）(player.py:1375-2082)
- `schedule_group_rejoin(candidate_ids, group_id, after)`：取消旧任务；电源控制离线则直接返回；后台跑 `_group_rejoin_attempts`。
- 延迟阶梯 `(5,15,30,60,120)` 秒；超过后若属于组播放器，则每个 120s 后等待 `_announced`（设备重新在 mDNS 出现）。
- 每次尝试前重新校验：组仍存在/仍包含本机、本机未被重组/重用途、可用、未关机；解析“仍在播放的原组候选”（PLAYING 且有 session 且未 synced 到别处）。
- 若组成员关系还在（静态组）→ 只对 session 逐个 `add_client()` 修复；否则 `target.set_members(add)`。
- 成功后必须验证 session 真的包含本机 endpoint，否则撤销成员关系再重试。
- 用户任何操作/其他方式入组 → `cancel_group_rejoin()`；重连任务永不自我取消。

### 4.5 流状态回写与元数据
- `set_state_from_stream(state, elapsed, stream)`：忽略旧 stream；set 的 Apple TV 不回写播放状态（状态以扬声器为准）；清掉外部源快照，流是唯一权威（1169-1204）。
- `on_player_media_updated()`：传播给 speakers；用 `current_media.corrected_elapsed_time` 发 metadata（1437-1449）。

### 4.6 配置项一览（player.py:607-698）
| key | 默认 | 说明 |
|---|---|---|
| `streaming_mode` | auto | 仅当设备 >1 个车道时显示；advanced |
| `enable_hires` | 设备默认 | 路由不支持或 set 时隐藏 |
| `sync_adjust` | 0 | 非 advanced（AirPlay 专用文案） |
| `encryption` | True | 仅 RAOP 可见；advanced |
| `password` | None | 隐藏存储位；真正输入在 setup flow |
| `ignore_volume` | False | advanced |
| `buffer_depth` | 家族默认/0 | 0/500/750/1000/1500/1750/2000/2500/3000；advanced；需重载 |

Troubleshooter：`sync_adjust` 始终提供；AP2 路由额外提供“静音但有声”的下一个更深 buffer_depth（700-713）。

---

## 5. 常量语义表（constants.py）

> 只列会影响链路行为的常量；数值与注释含义均来自源码。

| 常量 | 值 | 作用 |
|---|---:|---|
| `AIRPLAY_LATE_JOIN_MIN_HEADROOM_MS` | 2500 | late joiner 锚点下限；无 projection 时也靠它覆盖命令传输+二进制 250ms 地板+接收端落座 |
| `AIRPLAY_CLOCK_READY_TIMEOUT_MS` | 2500 | 等二进制首个 `clock_ready` 投影的上限 |
| `AIRPLAY_CLOCK_READY_LEAD_MS` | 500 | 在投影时刻上再加的 lead（覆盖二进制 250ms 地板+250ms 传输） |
| `AIRPLAY_START_ACK_TIMEOUT_MS` | 7000 | 普通 START 等 `started` ack；覆盖二进制 12 次×500ms 重试 |
| `AIRPLAY_JOIN_START_ACK_TIMEOUT_MS` | 7000 | join 的 ack 上限（含时钟验证） |
| `AIRPLAY_STOP_ACK_TIMEOUT` | 2.0s | 等 `stopped`，超时杀进程 |
| `AIRPLAY_STANDBY_TIMEOUT_MARGIN` | 90s | park 超时 = pause timeout + 90s，避免二进制 120s idle 先杀 |
| `AIRPLAY_CONTENT_CUT_TOLERANCE_MS` | 20 | 校正锚点实际裁切与请求裁切的最大偏差 |
| `AIRPLAY_START_LEAD_MS` | 400 | 单机 START lead |
| `AIRPLAY_GROUP_START_LEAD_MS` | 500 | 热组 START lead |
| `AIRPLAY_COLD_GROUP_START_LEAD_MS` | 2500 | 冷组 START lead（PTP slave 锁定需 1.7-2.3s） |
| `AIRPLAY_ANCHOR_SEAT_LEAD_MS` | 9000 | 全 buffered 冷组先占位锚，等全部接受 |
| `AIRPLAY_FEED_START_TIMEOUT` | SEEK_WAIT_THRESHOLD+5 | 等源首字节；防止生产者卡死持锁 |
| `AIRPLAY_REPLACEMENT_EOF_TIMEOUT` | 35s | 被替换流暂缓 EOF 的硬上限 |
| `AIRPLAY_REPLACEMENT_POLL_INTERVAL` | 1s | 轮询队列是否仍在加载替换流 |
| `AIRPLAY_SPLICE_LEAD_MARGIN_MS` | 150 | 热重启在暖 lead 上再加的余量 |
| `AIRPLAY_STALL_SETTLE_SECONDS` | 4s | 最后一次 REANCHOR 后等 4s 再比较 shift |
| `AIRPLAY_STALL_SHIFT_TOLERANCE_MS` | 30 | 成员 shift 差 >30ms 视为失步 |
| `AIRPLAY_STALL_RESYNC_HOLDOFF` / MAX | 60s / 900s | 失步重启退避，逐次翻倍 |
| `AIRPLAY_LATE_JOIN_RING_MIN_SECONDS` | 12s | late-join PCM 环下限（≈写头领先可听位置的实测总和 11.7s） |
| `AIRPLAY_LATE_JOIN_RING_MARGIN_SECONDS` | 2s | 在实测最大 lead 上再加 |
| `AIRPLAY_LATE_JOIN_RING_MAX_BYTES` | 6MiB | 环硬上限（按字节，因低码率时秒数需求最大） |
| `AIRPLAY_REJOIN_ATTEMPT_DELAYS` | (5,15,30,60,120) | 原生组自动重连阶梯 |
| `AIRPLAY_SILENT_MEMBER_REJOIN_DELAY` | 5s | set 的 Apple TV 重新加入延迟（实测 5s 后开会话稳定） |
| `AIRPLAY_SILENT_MEMBER_RESET_WINDOW` | 10s | speaker SETUP 后 10s 内的“另一个发送者”报告视为重置 |
| `AIRPLAY_SILENT_MEMBER_JOIN_TIMEOUT` / POLL | 10s / 0.25s | Apple TV 等扬声器先播的上限与轮询 |
| `AIRPLAY_SILENT_MEMBER_TIMEOUT` | 5s | session 等 Apple TV 的单次上限 |
| `AIRPLAY_ANNOUNCE_AT_MARGIN_MS` | 300 | 公告共享时刻余量 |
| `AIRPLAY_ANNOUNCE_FALLBACK_SPAN_MS` | 2000 | 无 lead 报告时的假定跨度 |
| `AIRPLAY_ANNOUNCE_STARTED_TIMEOUT_MS` / DONE | 3000 / 5000 | 公告 ack/done 上限 |
| `AIRPLAY_ARTWORK_SIZE` / TIMEOUT | 512 / 1.5s | 封面渲染尺寸与预算 |
| `AIRPLAY_VOLUME_ECHO_GRACE_S` | 2s | 自己发音量后忽略回报的窗口 |
| `FALLBACK_VOLUME` | 20 | 初始音量 |
| `AIRPLAY_VOLUME_MUTE` | -144.0 dB | 视为静音 |
| `AIRPLAY_PCM_FORMAT` | PCM s16le 44.1k/16 | 默认 stdin 格式 |
| `AIRPLAY_HIRES_FORMATS` | `{1<<19:44100, 1<<21:48000}` | 24bit 位 → 采样率 |
| `PIN_REQUIRED` / `PASSWORD_BIT` / `LEGACY_PAIRING_BIT` | 0x8 / 0x80 / 0x200 | flags 判定 |
| `AIRPLAY_BUFFER_DEPTHS_MS` | (500,750,1000,1500,1750,2000,2500,3000) | buffer_depth 选项 |
| `AIRPLAY_AUTOMATIC_BUFFER_DEPTH_MS` | 600 | Automatic 时二进制排队深度 |

---

## 6. 会话层：AirPlayStreamSession（stream_session.py）全流程

### 6.1 对象职责
`AirPlayStreamSession` 是“一次播放/一条队列流”的同步单元，持有：
- `sync_clients`（成员，含 Apple TV 静默成员）、`media`、`pcm_format`；
- `_pcm_buffer`（late-join 原始 PCM 环）、`_pcm_total_fed`（绝对写头坐标）、`_client_skip_bytes`（迟到成员跳过量）；
- `start_unix_ms` / `start_time`（组零点）、`seconds_streamed`（写头位置）；
- `_member_shift_base` + 每成员 `cumulative_shift_seconds`（starvation 后漂移）；
- `use_shared_ptp`（会话级一次决议）；
- silent member 的加入计数/任务/时间戳。

关键性质（源码注释明确）：
- 环大小按“实测写头领先可听位置的最大值”增长（`_observe_write_head_lead`，927-950），下限 12s、上限 6MiB，按帧对齐；只增不减。
- 24bit 走 `PCM_S32LE` 载体（每帧 8 字节），所有切片/计时必须按内容类型算字节，不能按 bit_depth（135-142）。
- `effective_start_time = start_time + 参考成员(第一个可听成员)的累计 shift`（178-195）。

### 6.2 冷启动 `start(audio_source)`（197-276）
固定顺序：
1. 统计 native AP2 成员数；>0 时先 `_resolve_shared_ptp()`（等待 PTP daemon ready，最多 `PTP_DAEMON_READY_TIMEOUT`；不 ready 则整组降级 NTP），记录 `_shared_ptp_resolved`（208-213）。
2. `TaskGroup` 并发对每个成员 `_start_client()`：停旧 stream（无条件）→ 计算成员 PCM 格式 → `AirPlayStream` 挂到 `player.stream` 与 `session` → `stream.connect(use_shared_ptp)` → 启动成员 ffmpeg 接同一 stdin fd（216-222, 1319-1352）。
3. `gather` 等所有成员 `wait_for_connection()`（连接 + 命令管道读者就绪 + 预推 metadata/volume）。
4. 启动 `_audio_streamer(audio_source)`，立刻开始向所有成员写 PCM。
5. `_wait_members_audio_present()`：先等源首字节（`_feed_settled`，超时 `SEEK_WAIT_THRESHOLD+5`），再逐个等 `[STATUS] audio`；任一未确认 → 整组失败（1415-1442）。
6. `_wait_members_clock_ready()`：等每个可听成员的 `clock_ready` 投影（上限 2.5s），取最大 `ready_at`；无投影成员按 lead 兜底（1465-1509）。
7. `_anchor_start_unix_ms(ready_at)`：单机 400ms、热组 500ms、冷组 2500ms；有投影则 `anchor >= ready_at+500ms`（1354-1381）。
8. `_seat_member_anchors()`：仅当“成员≥2 且全部 buffered 路由”时，先以 now+9000ms 给每个成员发一次 START 占位，等全部接受并重新读 clock readiness，再返回真实锚点（1511-1538）。目的：buffered 成员一旦发过音频就不能撤回，先让最慢成员锁定时钟。
9. `_start_members(position_ms, anchor)`：见 6.3。
10. `_join_silent_members()`：可听成员就绪后异步加入 Apple TV（1698-1720）。

失败处理：任何异常 → `stop()` 全组清理；若是 `AudioSourceRefusedError` 原样抛出；其他异常从 TaskGroup 中提取 `MusicAssistantError` 原样抛，否则 `PlayerCommandFailed("Playback failed to start")`（252-276）。

### 6.3 组锚点收敛 `_start_members()`（1540-1616）
- 最多 4 轮，每轮给所有可听成员并发 `stream.start(target+sync_offset, position_ms)`；
- 每轮取 `corrected = max(ack_actual - sync_offset)`；
- `corrected <= target+2ms` → 收敛；
- 单成员：直接采纳 corrected，不重发（重发会丢 correction 且可能超时）；
- 多成员且被纠正：告警并对全组以 `corrected + 150ms` 重发；
- 4 轮不收敛：记录最后实际时刻为组零点并 error；
- 最终 `start_unix_ms/start_time` 只在这里写入；`parked=False`；随后 `_start_silent_members()` 用同一时刻启动 Apple TV（1824-1857），失败则移除并安排重试。

### 6.4 热替换 `replace()`（298-378）
用于 seek / next / 队列内换曲：
1. 取消 stall 检查定时器；
2. 取消音频源任务并 await；清 `_started_silent_members`；
3. kill 所有成员 ffmpeg（**不关 stdin**，二进制 stdin reader 存活）；
4. 对所有成员并发 `_flush_member()`：静默成员 5s 超时；任一可听成员 flush 未 ack → 抛错走冷启动；
5. 未 ack 的静默成员移除并安排重加；
6. 为每个成员重建 ffmpeg（同一 stdin）；
7. 重置 `seconds_streamed/_pcm_total_fed/_feed_settled/_source_refusal/_pcm_buffer/_client_skip_bytes/_member_shift_base`；
8. 新音频源任务 → 等 `[STATUS] audio` → `_start_members(position, _anchor_start_unix_ms(warm=True))` → 加入静默成员。
- 预热锚点额外约束（1354-1413）：每个成员 `warm_lead_ms`（splice 时间线排队音频）与 `flushed_head_unix_ms`（冻结投递头），取 `max(anchor, now+warm_lead - min(0,adjust) + 150ms, flushed_head - adjust + 150ms)`。负 sync 偏移会提前 commanded 时刻，必须补回。
- `can_replace()`（278-296）：成员集合（仅可听）一致、PCM 格式完全一致（含编码）、每个可听成员 stream 仍在 running/accepts_audio/connected。

### 6.5 停放 `standby()`（380-441）
- 所有可听成员必须 `accepts_audio && connected`，否则返回 False 让上层 stop；
- 取消源、kill ffmpeg；
- 发送 `STANDBY_TIMEOUT_MS=<(queue.pause_timeout+90)*1000>\nACTION=STANDBY`（必须超过队列 pause 超时，避免二进制 120s idle 先杀）；
- 静默成员命令失败 → 移除并重加；
- 清空所有时间线状态，`parked=True`；恢复走 `play_media` 的热替换。

### 6.6 迟到加入 `add_client()`（570-894）
这是全链路最复杂的一段，顺序严格：
1. `_resolve_late_joiner_ptp()`（首次 AP2 迟到成员时决议 PTP，避免混用）。
2. 锁内确认 `_session_is_live()`：有可听成员、参考 stream 仍 `accepts_audio`、参考成员 `PLAYING`（停放中不可加入）。
3. 锁外 `_start_client()`（会停掉该成员旧 stream）、`wait_for_connection()`、`wait_clock_ready(2.5s)`。
4. 计算锚点：
   - 下限 `now + AIRPLAY_LATE_JOIN_MIN_HEADROOM_MS(2500ms)`；
   - 有投影则 `max(下限, ready_at+500ms)`；
   - `map_to(anchor, committed=False)` 得到 due 位置、prime 切片、skip；
5. **先 START 再喂 prime**（782-791）：START 前二进制只往有界环里缓冲，prime 过长会卡死写入并因会话锁拖垮全组；START 不改变组时间线；
6. `stream.start(start_unix_ms+adjust, position_ms, join=True)`，ack 可能在时钟验证时被挂起，**不持会话锁等待**；
7. 锁内用 ack 的真实时刻重新 `map_to(acked, committed=True)`：
   - due ≤ 写头：从环尾取 `keep_bytes`，按绝对坐标帧对齐；环不够时：未 commit 则把锚点后移（从环最老样本开始），已 commit 则用静音补齐（上限一个环），残余则告警“仍领先组”；
   - due > 写头：`skip = (due - 写头)` 字节，并按绝对坐标对齐到帧边界；
8. 记录 `_client_skip_bytes`、`_member_shift_base = effective_start_time - start_time`；若 ack 位置与命令位置不同 → `stream.rebase_position(acked_position_ms)`；
9. 写入 prime（在锁内），加入 `sync_clients`；若会话实际未用共享 PTP 且成员为 AP2 → 告警降级；
10. 可听成员加入成功后，触发其 set 的静默成员加入。
- 失败一律只移除该成员，不影响组；`returning=True` 表示 set 的扬声器回到“它的 set 已在播的会话”，失败时只把它自己排除。

### 6.7 写音频与成员淘汰（1112-1177）
- 锁内更新 `seconds_streamed`、`_pcm_total_fed`、`_feed_settled`、环、写头 lead；
- 并发写所有 running 成员；写超时（可听 35s，静默 5s）或异常 → 立即从 `sync_clients` 移除，再异步清理；
- 静默成员失败 → 安排重加；可听成员失败 → `_lose_set_speaker(rejoin=True)`（set 整体掉组/重连）。

### 6.8 源结束与 EOF 语义（1050-1112, 1202-1289）
- 源结束时先判断 `_replacement_expected()`：队列正在过渡且 session_id 已换 → 新流即将接管，**不关 stdin**（关了无法重开，替换流只能冷启动）；
- 非替换：`ffmpeg.write_eof()` + 等 30s + `stream.write_audio_eof()`，二进制播完报 eof 退出；
- 替换：kill ffmpeg，丢弃其缓冲；若 35s 内没有替换流认领（`_replacement_expected` 变 False），强制 kill 所有 ffmpeg 并写 EOF，避免永远 PLAYING；
- 队列轮转后失败但未发 play_media 的情形由该轮询兜底。

### 6.9 失步恢复（896-910, 1630-1691）
- 成员 `[STATUS] REANCHOR` → `on_member_reanchored()` → 4s 后比较；
- 可听成员≥2、会话 live、无替换预期；
- 各成员 shift 极差 >30ms → 以指数退避（60s 起，×2，上限 900s）调用 `cmd_resume`（走热替换重锚）；退避期内只重排检查；
- 参考成员 shift 也用于 late-join 的 `effective_start_time`。

### 6.10 静默成员（Apple TV of a set）
- 只由可听成员所在 owner 的 `silent_member` 派生；加入前必须等“它跟随的所有 endpoint 都已在 sync_clients 且会话 live”，最多 10s、250ms 轮询（1794-1822）；
- 启动时用与组相同的锚点、`sync_offset`，5s 超时；失败移除并最多重试 2 次；
- Apple TV 流结束：若 `receiver_closed`（被别的发送者接管）则不重加；若刚在 10s 内由扬声器 SETUP 引起，则视为该 SETUP 导致的重置，仍重加（553-568）；
- 喂养时静默成员被喂 `volume=0` 的 filter（`_start_player_ffmpeg` 1897-1908），且写超时 5s，避免拖住全组锁。

---

## 7. 单设备传输层：AirPlayStream（stream.py）

### 7.1 进程与通道模型
- 一个 `AirPlayStream` = 一个常驻 `cliairplay` 进程（`AsyncProcess(stdin/stdout/stderr)`）。
- **音频**：PCM 从进程 stdin 持续写入；整个进程生命周期一条流，seek 时原地 flush+refill，**从不重连**（1349-1352 注释）。
- **命令**：命名管道 `AsyncNamedPipeWriter(<runtime>/<protocol>-<protocol_id>-<active_remote_id>-<stream_uuid>-cmd)`，通过 `--cmdpipe` 传给二进制（147-150, 1209-1210）。连接成功后必须等管道读者打开（2s），否则 START 无法送达（401-406）。
- **状态**：stderr 走 `_stderr_reader`，标准化 `[STATUS]` 行；stdout 走 `_stdout_reader`，解析 `route/latency/capabilities/mrp` 与 `[EVENT] remote command=`。
- `active_remote_id` = MAC 的 uint64 低 32 位十进制（`generate_active_remote_id`），同时作为 `--activeremote` 与 DACP 路由键。
- `running` = 未停止/未在停/进程存在；`accepts_audio` 额外要求 stdin 未关闭（EOF 后仍 running 但不能再喂）；`connected` = 收到 `[STATUS] connected`。

### 7.2 `connect()`（337-376）
1. `_check_password_preflight()`：native AP2 + 设备要求密码 + 无密码且无任何凭据 → 直接抛 `password_required`，不启动进程；
2. `reset_reanchor_shift()`；`start_pending=True`（用于识别设备对 START 的回显）；读取 `native_start_volume`；
3. `_build_cli_args()`（见 7.3）；创建命令管道；启动进程；挂 stderr/stdout reader；失败则 `_cleanup_failed_start()`。

### 7.3 命令行参数 `_build_cli_args()`（1168-1353）
按顺序：
| 参数 | 条件/来源 | 含义 |
|---|---|---|
| `--protocol raop` | `protocol_override==RAOP` | 强制 RAOP |
| `--protocol airplay2-compat` | streaming_mode=ap2_compat | AP2 的 RAOP 兼容流 |
| `--protocol airplay2` + `--timing ptp/ntp` | ap2_ptp/ap2_ntp | native AP2 定时源 |
| `--protocol airplay2` | 设备是 AP2 且无 RAOP 记录 | 强制 native（无 TXT 特征位的 AP2-only 设备） |
| `--protocol auto` | 其他 | 由二进制按 TXT 选择 |
| `--dacp <id>` / `--activeremote` / `--cmdpipe` / `--samplerate` / `--bitdepth` | 总是 | 身份、控制、PCM 格式 |
| `--port/--name/--hostname` | 目标协议为 AP2 且有 `_airplay` 记录 | 连接端点与 SNI/主机名 |
| `--port` | 否则有 `_raop` | RAOP 端口 |
| `--udn/--et/--am/--pk/--pw/--cn` | RAOP 记录的对应 TXT | RAOP 握手/加密所需 |
| `--md [caps]` | RAOP 记录有 `md` 或目标 RAOP | 元数据能力；无 `md` 的旧 RAOP 显式传 `--md ""`，避免二进制默认推送导致 500 断连 |
| `--encrypt` | RAOP 且用户开启 encryption（默认 True） | AES 加密 |
| `--txt <all>` | 有 `_airplay` 记录 | 完整 TXT，供二进制自动路由；若 `_airplay` 无 features/ft 而 `_raop` 有 ft，则补 `ft=` |
| `--auth <192hex>` | 有 HAP 凭据且长度 192 | 触发 native AP2 pair-verify |
| `--secret <hex>` | 有 RAOP 凭据 `client_id:secret` | RAOP 配对密钥，只传 secret |
| `--password` | `device_password` | 设备密码 |
| `--latency <ms>` | 目标 AP2；用户 buffer_depth 或设备家族默认 | 接收端排队深度 |
| `--ptp-shared` | 目标 AP2 且会话决议共享 PTP | 挂共享内存 PTP 时钟 |
| `--if <ip>` | `streams.get_source_ip(target)` | 绑定源接口 |
| `--publish-ip <ip>` | 用户配置且与 if 不同 | 时序包宣称地址（容器场景） |
| `--debug 5/10` | provider DEBUG/VERBOSE | 日志 |
| `--clock-offset-ns/--clock-rate-ppb` | `cli_clock_args(timeline_clock)` | 时间线校准参数（最后读取） |
| 位置参数 `<player.address>` | 总是 | 设备地址 |

注意：native AP2 的 `--timing` 若用户没选，则不传，由二进制 auto；但 `--ptp-shared` 只看 `use_shared_ptp`。`--latency` 的 Automatic(0) 用 `default_buffer_depth(manufacturer, model, fv)` 解析，不会把设备降级。

### 7.4 连接后的预动作 `wait_for_connection()`（378-445）
1. 等 `connected`（10s），期间进程死立即失败，并按 `_connect_error` 映射具体错误：403→connection_refused；pairing_refused→“稍后重试”；auth_required→password_required；auth_failed→“密码被拒”；
2. 等命令管道读者（2s）；
3. 清空 metadata 校验和并 generation+1，确保重新推送；
4. **START 前推 metadata**（`_send_current_metadata(defer_artwork_followup=True)`）：Sonos 等设备没有 metadata 不出声；封面与文本同一 `SENDMETA` bundle，避免 Apple TV Now Playing 连续两次重写；错过预算的封面后台补发；
5. 音量：若 `renders_audio` 且（`owns_volume` 或已静音）→ 发 `VOLUME` 并在 2s 后重发（部分设备忽略第一条）；否则若设备有 `native_start_volume` → 发该原生电平，2s 后条件重发；
6. `player.on_player_media_updated()`（位置/封面补推）。

### 7.5 `start()`（695-813）——锚点契约
- `START_UNIX_MS=<ms>\nACTION=START`；join 时多一行 `START_JOIN=1`。
- 发送前：`_start_position=position_ms/1000`、清 `_pending_content_cut_ms`、立刻把玩家 elapsed 设为该基值（避免用旧锚点插值）、`_arm_start_answer()`、置 `_start_was_join`。
- 拿 `_metadata_lock`（`_start_waiting` 事件让封面渲染提前让路）。
- 命令送达后 generation+1，后台 `_send_current_metadata_without_progress()`（START 后只补身份，不做进度纠正；进度纠正留给 +1s 的 media-updated，避免 Apple TV 两次刷新）。
- 等 `_started`：普通 7s、join 7s；超时 → `PlayerCommandFailed`；`_start_error` → 立即失败。
- 返回 `_start_ack[1]`（二进制实际排定的可听时刻；畸形 ack 回落到 commanded）。
- RAOP 路由下额外安排“可听时刻后 0.1s 发 `PROGRESS`”的锚点补发（1887-1913），因为部分 RAOP 接收端重启后没有 PROGRESS 就不出声。

### 7.6 `flush()`（521-582）——原地清空
- 要求 running + connected；
- 把 MA 侧 stdin 写缓冲“静默”（`cli_proc.stdin_quiesced(2s)`），确保 FLUSH 之前写入的字节全部到达并被二进制 drain 掉，且 drain 期间没有任何新字节落入；
- `_arm_flush_answer()`、清 `_audio_present`、`audio_pending_ms=0`；
- 发 `ACTION=FLUSH`，等 `[STATUS] flushed`（2s）；解析 `head_unix_ms=`（splice 时间线的冻结投递头）；
- `_flush_error` 或超时 → False（调用方冷启动）。
- 语义：splice 时间线上接收端不丢弃已排队音频，它先播完，下一 START 接在同一时间线上；所以热锚点必须越过 `warm_lead_ms` 和 `flushed_head_unix_ms`。

### 7.7 停止 `stop()`（447-491）
- `_progress_anchor_generation++`；`_stopping=True`；`_teardown_started` 让封面渲染让路；
- 发 `ACTION=STOP`；`force=True` 时等 `[STATUS] stopped`（2s）；
- 移除命令管道；先取消 stdout reader；force 则 kill，否则 stdin EOF + close；
- 最终把玩家置 IDLE；`_cleanup_complete` 幂等。

### 7.8 命令协议全集（MA → 二进制）
| 命令 | 参数 | 用途 |
|---|---|---|
| `ACTION=START` | `START_UNIX_MS`，可选 `START_JOIN=1` | 锚定首样本可听时刻；join 表示落在已运行组时间线 |
| `ACTION=FLUSH` | — | 原地清空输入环+stdin，保持连接 |
| `ACTION=STOP` | — | 释放接收端会话 |
| `ACTION=PAUSE` / `ACTION=PLAY` | — | 单机暂停/继续（组用 STANDBY/热替换） |
| `ACTION=STANDBY` | `STANDBY_TIMEOUT_MS` | 停放，保活到超时 |
| `VOLUME=<0-100>` / `VOLUME_DB=<dB>` | — | 线性 dB 标度（0..100 ↔ -30..0dB） |
| `TITLE/ARTIST/ALBUM/DURATION/ITEMID/ARTWORKFILE` + `ACTION=SENDMETA` | 每行一个字段 | 元数据 bundle |
| `ARTWORK=<path>` | — | 单独补发封面（本地 JPEG） |
| `PROGRESS=<sec>` | 可带 `DURATION=` | 进度锚点；RAOP 静音恢复关键 |
| `ANNOUNCE_FILE` + `ANNOUNCE_AT_UNIX_MS` + `ANNOUNCE_DUCK_DB` + `ACTION=ANNOUNCE` | — | 原生公告混音（不 flush 不重锚） |

### 7.9 状态协议（二进制 → MA）
stderr：
- `[STATUS] connected`
- `[STATUS] audio buffered_ms=<n>`（每个 start 周期首次收到 stdin 字节；flush 后重新武装）
- `[STATUS] playing elapsed_ms=<n>`（相对当前 START，驱动 PLAYING 状态）
- `[STATUS] paused`
- `[STATUS] started requested_unix_ms=<n> at_unix_ms=<n>`（真实排定时刻；偏差 >2ms 记 info）
- `[STATUS] anchor_corrected requested_unix_ms/from_unix_ms/at_unix_ms/content_cut_ms`
- `[STATUS] content_cut requested_ms/cut_ms/cut_bytes/drain_ms`
- `[STATUS] clock_ready mode=ptp|ntp state=probing|cold|locked|stalled exchanges=… ready_in_ms=… ready_at_unix_ms=…`
- `[STATUS] clock_verified margin_ms=<n>`
- `[STATUS] flushed [head_unix_ms=<n>]`
- `[STATUS] announce_started at_unix_ms/duration_ms`、`announce_done [cancelled=1]`
- `[STATUS] eof`、`[STATUS] stopped`、`[STATUS] receiver_closed`、`[STATUS] idle_timeout`
- `[STATUS] REANCHOR shifted_frames/total_shifted_frames/sample_rate`
- `[STATUS] error code=<slug> http=<n> detail="…"`
- `[ERROR] …`；`[ERROR] AirPlay 2 control channel failed`
stdout：
- `[STATUS] route protocol=<raop|airplay2> flow=<…> timing=<ntp|ptp> buffered=<0|1>`
- `[STATUS] latency lead_ms/warm_lead_ms/device_min_frames/device_max_frames`
- `[STATUS] capabilities requested/realtime_formats/realtime_known/buffered_formats/buffered_known`
- `[STATUS] mrp path=<command|channel> status=<http>`、`[STATUS] mrp artwork=<posted|rejected> …`
- `[EVENT] remote command=play|pause|play_pause|next|previous|skip interval_ms=…`

错误 slug 路由（2131-2182）：`start_failed` 只回答 START；`flush_failed` 只回答 FLUSH；`announce_failed` 同时回答两个 announce 等待；其余视为连接级错误。`auth_failed/auth_required` 且非 403 时持久化 `password_invalid`；403 视为“握手被拒”不算密码错误。

### 7.10 元数据与封面（834-1166）
- 身份键 `text_checksum = queue_item_id|title|artist|album`；`item_identity = queue_item_id or text`；`artwork_checksum` 用 imageproxy 的图片 id（跨 URL 形式稳定）。
- 只有“文本变化或需要新封面”才整包 `SENDMETA`；同一 item 的标签精修原地更新（ITEMID 稳定）。
- 封面预算 `AIRPLAY_ARTWORK_RENDER_TIMEOUT`；渲染在锁内启动但可被 teardown/START 提前打断，未完成转后台 `ARTWORK=` 补发。
- 每次身份推送后 `_last_progress_sent=None`，即使位置 0 也随后的 PROGRESS 重发（WiiM 等设备 flush+restart 后没有 PROGRESS 会静音）。
- `_full_media_duration()`：seek 时队列把 duration 改成剩余时间，AirPlay 报告绝对位置，所以从 `streamdetails.duration`/`queue_item.duration` 取全长，上限 3600s（1062-1086）。

### 7.11 远端控制与风暴保护（1355-1450, 212-255）
- `[EVENT] remote command=` 归一化：next/previous 2s 窗口、其余 0.5s 窗口；超频命令计数并限频告警（tvOS 10Hz 连发会把服务器拖垮）。
- skip 带 `interval_ms`（有符号），转成 `cmd_skip(秒)`。
- `handle_remote_command()`：set 的扬声器命令上抛给 owner；若 Sendspin 桥拥有该 AirPlay 流，则目标改为 Sendspin 同步 leader 的播放器；对 PLAY/PLAY_PAUSE 过滤“START 过程中的回显”。

---

## 8. AirPlay 1（RAOP）链路

### 8.1 MA 侧的选择与参数
- `player.protocol` 默认：设备支持 AP2 且无 `protocol_override` → AIRPLAY2，否则 RAOP（player.py:212-219）。
- streaming_mode=`raop` → `--protocol raop`；`--encrypt` 由 `encryption` 设置（默认开）；`--secret` 来自 RAOP 配对；`--md` 来自 TXT；`--udn/et/am/pk/pw/cn` 来自 RAOP TXT。
- 端口用 `_raop._tcp` 的 SRV；地址用 mDNS 主地址。
- RAOP 启动 lead：单机 400ms、热组 500ms、冷组 2500ms；仍以 `[STATUS] audio` + `clock_ready` 为就绪门。
- RAOP 的 `[STATUS] route protocol=raop`；`buffered_route=False`；`warm_lead_ms` 一般为 0（非 splice），但 flush 仍可能报告 head。

### 8.2 外部实现边界
- RAOP 的 RTSP 报文、SDP、RSA-AES、ALAC、RTP/SYNC/NTP、重传与缓冲全部由 `cliairplay`（含静态链接的 `libraop`）内部实现。
- MA 只负责选择参数（§8.1、§7.3）并依赖 §7.9 的 `[STATUS]` 契约；RAOP 侧的回传差异见 §16.1。
- 需要协议级细节时以 `airplay-cli` 源码为准，不在本文范围。

### 8.3 RAOP 在 MA 中的特殊处理
- `--md` 缺省差异：没有 `md` 键的旧 RAOP 仍显式传 `--md ""`（不省略），否则二进制默认“支持完整元数据”并向设备推送，部分旧设备会回 500 并断连；AP2 流保持省略以保留二进制的默认行为（stream.py:1239-1245）。
- `--encrypt` 只对目标 RAOP 且用户开启时传；AP2-compat 不走该参数（由 TXT/auto 决定）。
- `native_start_volume`：只有 native 协议且音量归本输出所有、未静音时，连接后发设备原生电平（player.py:1250-1269）。
- `PROGRESS` 补发只对 `active_route == "RAOP"`（stream.py:807-812）。

---

## 9. AirPlay 2 链路

### 9.1 三种 AP2 路由
| streaming_mode | CLI 参数 | 行为 |
|---|---|---|
| `auto` | `--protocol auto` + `--txt` | 二进制按 feature bits 选 native/compat/RAOP |
| `ap2_compat` | `--protocol airplay2-compat` | AP2 的 RAOP 兼容流（RAOP 传输、AP2 会话/加密/配对） |
| `ap2_ptp` | `--protocol airplay2 --timing ptp` | native AP2，PTP 定时 |
| `ap2_ntp` | `--protocol airplay2 --timing ntp` | native AP2，NTP 定时 |
| `raop` | `--protocol raop` | 强制 AirPlay 1 |

- AP2-only 设备（无 `_raop` 记录）在 auto 下强制 `airplay2`，因为无特征位的设备无法被二进制 TXT 测试识别（stream.py:1194-1197）。
- 本地 shairport-sync 在 auto 下强制 `ap2_compat`（player.py:221-242）。
- `_hires_route = AP2 且非 compat`；24bit 用 `PCM_S32LE` 载体，二进制内部按 24bit ALAC 编码（player.py:2118-2134, session 135-142）。

### 9.2 配对与凭据
- HAP pair-setup 由 `cliairplay --pair-setup` 完成（PIN、SRP、Ed25519），输出 192 hex 凭据；流时 `--auth <192hex>` 触发 pair-verify。
- HAP 配对总在 AP2 端口 7000；IPv6 地址会回退记录的 IPv4（player.py:1776-1814）。
- 无凭据但设备要求密码 → preflight 直接报 `password_required`；有密码则 `--password`。
- `pairing_refused`/403 不持久化“密码错误”。

### 9.3 外部实现边界
- HAP 握手、RTSP `SETUP`/`RECORD`、realtime/buffered 流、PTP/NTP 校时与 MRP 隧道均由 `cliairplay` 内部实现。
- MA 侧只负责路由/参数选择（§9.1、§9.2、§9.4–§9.7）、配对凭据与 `[STATUS]` 解析；调用契约见 §16.1。

### 9.4 时钟：PTP / NTP
- 共享 PTP 守护：provider 级单例 `cliairplay --ptp-daemon --dacp <id> [--if] [--clock-offset-ns] [--clock-rate-ppb]`，stdout/stderr 中出现 `PTP_DAEMON_READY_MARKER` 才算 ready（provider.py:1290-1378）。
- 组会话在 `start()` 前一次性决议 `use_shared_ptp`：daemon ready 才挂；不 ready 则整组降级 NTP 并告警（UDP 319/320 权限/占用）（session 968-1024）。
- native AP2 成员挂 `--ptp-shared`；RAOP 与 NTP 成员不受影响。
- Sendspin 桥：优先继承同组其他桥已在运行的 PTP 决议；没有则读 daemon 当前状态（不等待，避免把锚点推过已排期音频）（sendspin_bridge.py:1080-1120）。
- `clock_ready` 投影：`state=cold` 且非 NTP 时忽略；`stalled` 意味着接收端不应答 PTP，会静音——组启动仍继续（警告一次），迟到加入者会被移除；NTP 直接 `NOT_APPLICABLE`，buffered 路由被关闭。
- `clock_verified margin_ms` 仅调试日志。

### 9.5 buffered 路由的“占位锚”
- 仅“成员≥2 且全部 buffered”：先给每个成员 `now+9000ms` 的 START 占位，等全部接受；重新读 clock readiness 后返回 `max(原锚点, now+500ms, ready_at+500ms)`；然后再发真实 START（session 1511-1538）。
- 原因：接收端时钟未锁定时会拒绝锚点并重试数秒；一旦已发送音频无法撤回，所以先让最慢成员接受一次远期锚点。

### 9.6 热 seek 的 splice 语义
- native AP2 默认 splice 时间线：FLUSH 不要求接收端丢弃已排队音频，它先播完，新 START 接在同一时间线；
- 因此热锚点必须越过 `warm_lead_ms`（成员排队音频）与 `flushed_head_unix_ms`（冻结投递头），并加 150ms 余量；负 `sync_offset` 会提前 commanded 时刻，需补回（session 1354-1413, stream 1730-1739）。

### 9.7 路由/延迟/能力状态
- `[STATUS] route` 决定 `buffered_route`、`_compat_route`、`active_route`（如 “AirPlay 2 (buffered, PTP)” / “RAOP”）。
- `[STATUS] latency` 给出 `lead_ms`、`warm_lead_ms`、设备缓冲窗口（帧）。
- `[STATUS] capabilities` 修正 `advertised_audio_formats`（应用下一刻流）。

---

## 10. 音量、元数据、公告、DACP

### 10.1 音量标度与归属
- AirPlay 参数是线性 dB：0..100 ↔ -30..0dB，每点 0.3dB；`AIRPLAY_VOLUME_MUTE=-144dB` 视为静音（constants.py:361-367）。
- `owns_volume`：只有该输出的解析音量控制路由回自己（或骑在自己上的 Sendspin 桥）才拥有（player.py:1236-1248,1483-1492）。
- 发命令：`VOLUME=<level>`；静音发 `VOLUME=0`；`VOLUME_DB` 用于 `_adopt_device_volume` 原样回写。
- 忽略回报：echo 窗口 2s、用户 `ignore_volume`、manufacturer=apple（HomePod DACP 延迟 5s，旧值可能晚到）。
- 设备回报：DACP `dmcp.device-volume=` → `update_volume_from_device`；`dmcp.volume=`（按钮）同理；写回条件=电平变化或距上次命令>3s；总是持久化并同步 Sendspin 桥。

### 10.2 DACP 服务
- 端口 `select_free_port(39831, 49831)`；`dacp_id=server_id[:16].upper()`；注册 `_dacp._tcp`（`server=ma-dacp-<id>.local.`）。
- 请求按 `Active-Remote` 头匹配 `stream.active_remote_id`，再映射到 owner 的播放器。
- 路径：nextitem/previtem/play/playpause/stop/volumeup/volumedown/shuffle_songs/pause/discrete-pause、`dmcp.device-volume=`、`dmcp.volume=`、`device-prevent-playback=1/0`。
- `discrete-pause` 延迟 1s，若随后收到 prevent-playback=1 则取消（切源场景）。
- `prevent-playback=1`：流未建立时忽略（Denon 建链瞬态）；`renders_audio=False` 只移除静默成员；组内→`cmd_ungroup`；单机→停所有 endpoint；`=0` 5s 后复位。
- 响应固定 204 + DAAP 头。

### 10.3 公告（原生 announce，announce.py）
- 仅 `has_live_audio` 时广告 PLAY_ANNOUNCEMENT；
- 混音在二进制内完成：`ANNOUNCE_FILE`（无头 PCM，必须与流 stdin 格式一致）、`ANNOUNCE_AT_UNIX_MS`（共享时刻）、`ANNOUNCE_DUCK_DB`（≤-60 视为静音）；
- 不 flush、不重锚，组时间线不变；
- `wait_announce_started` 同时等 started/done（可能只收到 cancelled 的 done）；`wait_announce_done` 返回是否完整播完；
- MA 侧 `announce.py` 负责把公告音频转成该流格式、计算共享时刻（`AIRPLAY_ANNOUNCE_AT_MARGIN_MS=300`，无 lead 报告时假定 2000ms 跨度），并将媒体音量包络写入 duck 值。

### 10.4 播放器状态回写
- `set_state_from_stream()`：忽略旧 stream；set 的 Apple TV 不回写（状态以扬声器为准）；流是唯一权威，清外部源快照（player.py:1169-1204）。
- `start_pending`：连接/START 后置 True，收到 playing/paused 清除；用于识别设备对 START 的 PLAY 回显。
- `_transitioning`：play_media 期间忽略旧 CLI 的 DACP 消息。

---

## 11. Sendspin 桥接：总体架构

### 11.1 目标与注册
- AirPlay 播放器作为 **Sendspin 外部客户端** 注册：`client_id = bridge_client_id_from_mac(MAC)`，`name="<显示名> (AirPlay)"`，`supported_roles=[BRIDGE_ROLE_ID("player@_bridge"), "player@v1"]`，`player_support` 声明 PCM 44.1k/16bit/2ch、buffer_capacity=1000ms、支持 VOLUME/MUTE（sendspin_bridge.py:358-413）。
- 注册前先向 Sendspin provider 登记：
  - `register_bridge_identifiers(client_id, {AIRPLAY_ID: protocol_id})` —— 跨协议匹配；
  - `register_bridge_underlying_protocol(client_id, protocol_id)` —— Sendspin 协议“骑”在 AirPlay 协议上。
- `register_external_player(hello, on_stream_start=...)` 返回 `SendspinClient`；角色工厂创建 `BridgePlayerRole`，桥再 `set_callbacks(...)` 并 `setup_audio_requirements()`、`_refresh_bridge_timing()`。
- 桥的 `client_id` 也用于“同一设备多协议”去重（bridge_manager 的 carrier 机制）。

### 11.2 角色回调（BridgePlayerRole）
| 回调 | 触发 | 桥的动作 |
|---|---|---|
| `on_audio_chunk(chunk)` | PushStream 每块音频 | 分发给每个 transport |
| `on_stream_start()` | PushStream 开始 | `_restart_transport()` |
| `on_stream_end()` | PushStream 结束 | 延迟 4s 拆除（保 warmth） |
| `on_stream_clear()` | seek/换曲清空 | 丢弃 `_unplayed` |
| `on_explicit_stop()` | 用户 stop/退组 | 立即拆除，不留 warm |
| `on_volume_change(v)` | Sendspin 控音量 | `airplay_player.volume_set(v)`（不再过控制器，避免二次缩放） |
| `on_mute_change(m)` | Sendspin 静音 | `airplay_player.volume_mute(m)` |

- `get_required_lead_time_us()`：冷启动 = 2500+2000=4500ms；热复用=2500ms（`BRIDGE_COLD/WARM_START_LEAD_MS`）。
- `get_min_buffer_us()` = 1000ms（`BRIDGE_MIN_BUFFER_MS`，给 PushStream 的持续缓冲下限）。
- `supports_preconnect_audio=True`：流开始前即可收块（桥自行缓存到锚点）。

### 11.3 三类 endpoint / transport
`_sync_transports()`（963-990）为 `airplay_player.endpoints` 的每个设备建一个 `_BridgeTransport`：
1. **player 自身**（普通 AirPlay 设备）；
2. **set 的每个 HomePod 扬声器**（`owner.endpoints` 已含 speakers）；
3. **set 的 Apple TV**（`silent_member`，`renders_audio=False`，喂静音）。
- `_left_out` 中的设备不建；设备从 player 消失时对应 transport 被 release。
- 一个 transport 拥有该设备当前 `AirPlayStream`（`owns_stream`）；若设备在跑别的流（native），`streams_elsewhere`。
- 每个 transport 独立：自己的 CLI 进程、写队列、writer task、锚点、开始任务、恢复预算。

### 11.4 时间线映射
- Sendspin 时钟（`sendspin_server.clock.now_us()`）与 cliairplay unix 时间线无共同 epoch；桥只传递“相对 now 的未来偏移”：
  - `sendspin_audible_instant_to_unix_ms(audible_us, ss_now_us, unix_now)`；
  - 反向 `unix_ms_to_sendspin_audible_instant`；
  - 两者要求 `ss_now_us`/`unix_now` 紧邻采样，标准偏移抵消（171-218）。
- 每个 transport 维护：
  - `_drop_until_us`：CLI 流 byte 0 对应的 Sendspin 可听时刻（锚点）；
  - `_queued_frames`：已写入 CLI 的帧数（写游标在 Sendspin 时间线上的位置）；
  - `_start_unix_ms`：byte 0 的 unix 可听时刻（用于限速写入）；
  - `_applied_shift_seconds`：已折入锚点的二进制 re-anchor 漂移。

### 11.5 音频放置 `_align_chunk()`（2097-2147）
- `target_frames = round((chunk.timestamp_us - _drop_until_us) * 44100 / 1e6)`；
- `drift = target_frames - _queued_frames`：
  - 正：用静音块补洞（`_queue_silence`，1s 块重复，避免大分配）；
  - 负：裁掉 chunk 头部；
  - 偏差 >1ms 且非“正在吸收自身 shift” → 告警“Realigned N µs of Sendspin timeline drift”；
- 静默成员的数据整体替换为等长 0；
- 入 `_write_queue`，`_queued_frames += 帧数`。

### 11.6 写入限速 `_cli_writer()`（2162-2229）
- 等 `_airplay_stream_ready`（30s 超时）；
- 每条数据按 `device_buffer_ahead_seconds(start_unix_ms, bytes_written, byte_rate, now)` 计算设备领先实时多少秒；超过 `MAX_DEVICE_BUFFER_SECONDS=8s` 就 sleep 差值；
- 目的：Sendspin 给迟到者可能一次给几十秒 backlog，直接灌入会越过锚点乱序；
- `None` 哨兵 → `write_audio_eof()`。

### 11.7 流生命周期
- **Sendspin 流开始**（`_on_stream_start`，559-592）：重置每个 transport 的恢复预算；取消重连任务；不可用则拒绝；取消延迟拆除；清 `_left_out`；同步 transports；刷新 timing；对每个 transport `reset_for_stream()`（保留可热复用的流）；`_is_streaming=True`。
- **PushStream 开始**（`_on_bridge_stream_start`）：`_restart_transport()` → 清 `_unplayed`、取消拆除定时器、`_sync_transports()`、无 endpoint 则放弃、每个 transport `restart()`（保留热流则复用，否则新建 writer）。
- **流结束**（`_on_bridge_stream_end`，653-686）：`_is_streaming=False`、清 `_unplayed`、每个 transport `end_stream()`；若无 transport 则返回；否则 `call_later(4s, _deferred_cleanup)`。
- **显式停止**（`_on_bridge_explicit_stop`）：取消除定时器；若已有新流接管则返回；否则立即 cleanup。
- **延迟清理**（`_deferred_cleanup`）：若期间有新流则放弃，否则 cleanup。

### 11.8 首个 chunk 与冷/热启动
- `on_chunk()`（1470-1514）：
  1. 若 start task 已完成且失败 → `_on_transport_failed`；
  2. `_transport_lost()` → 若非静默且 `stream.receiver_closed` → `_yield_to_other_sender()`；否则 `_recover_transport()`；
  3. 无 start task → `_set_off_start(chunk)`；
  4. 锚点未定 → `_hold_chunk`（上限 45s/4000 块）；
  5. 锚点已定 → `_absorb_playout_shift()` → 丢弃完全早于 `_drop_until_us` 的块 → `_align_chunk`。
- `_set_off_start()`（2049-2079）：临时把 `_drop_until_us` 设为该 chunk 的 `timestamp_us`（静默成员设为 Sendspin now），创建 `_start_protocol_from_chunk` 任务（`eager_start=False`，先发布句柄再运行）。
- `_start_protocol_from_chunk()`（1566-1644）：
  1. 等前一个 cleanup 完成；
  2. 确认自己仍是当前 start task；
  3. 持 `endpoint.stream_spawn_lock`；
  4. 若 endpoint 上有“非本 transport”的流（native 会话）→ `_stop_displaced_stream`（先停进程，再 `session.remove_client`）；
  5. 若有可热复用流 → `_start_warm_stream`（flush + 重锚）；失败则停掉、转冷；
  6. 冷启动 `AirPlayStream(endpoint)` → `connect(use_shared_ptp)` → `wait_for_connection()` → 发布 → `_anchor_stream(warm=False)`。
- `_anchor_stream()`（1754-1888）：
  - 等 `clock_ready`（2.5s）；
  - `first_chunk_unix_ms = sendspin_audible_instant_to_unix_ms(_drop_until_us, …)`；
  - `anchor = max(now+2500ms, first_chunk_unix_ms, ready_at+500ms)`；热路径再叠加 `max(now + warm_lead_ms - min(0, adjust_ms) + 150ms, flushed_head_unix_ms - adjust_ms + 150ms)`；
  - `commanded = anchor + sync_offset`；若 `stream.audio_pending_ms>0` 告警“会晚这么多”；
  - **总是 `join=True`**：Sendspin 时间线是组的，桥无权设置；
  - ack 后 `acked_timeline = acked - sync_offset`，映射回 Sendspin 锚点；`skipped_us = anchor_us - _drop_until_us`；
  - 更新 `_start_unix_ms/_drop_until_us/_queued_frames=0/_applied_shift=0/_anchor_settled=True/_started=True`；
  - 重放 `_held_chunks`（丢弃已过期），打开 `_airplay_stream_ready`；
  - 若 skipped>500ms 告警“Sendspin 排期太靠前，设备无法那么早出声”。

### 11.9 热复用判定
- `_stream_is_warm_eligible()`：流仍 running + connected + `_started`（已锚定过一次）。
- `can_reuse_warm()`：还要求当前进程的 `_use_shared_ptp` 与组决议一致（regroup 到另一时钟源必须新建进程）；legacy RAOP（决策 None）总是可复用。
- 热路径 `_start_warm_stream`：`flush()` → `_anchor_stream(warm=True)`；flush 失败/未 ack → 冷启动。

### 11.10 传输丢失与恢复
- `_transport_lost()`（1989-2012）：仅当 start task 已完成、流已锚定、仍 own stream、流不在 running 且非 `ended_cleanly`。`ended_cleanly` 区分“正常 eof/idle 超时”与“真的掉了”。
- `_recover_transport()`（2014-2047）：
  - 静默成员 → 交给 `_on_transport_failed`（set 设备由桥自己重加）；
  - 距上次恢复 <30s → 判定反复掉线，交给 `_on_transport_failed`；
  - 否则记录时间、`restart_mid_stream()`（用 `_unplayed` 从冷启动 lead 处重新对齐）、`_renew_silent_retry()`。
- `_absorb_playout_shift()`（1952-1987）：二进制 starvation 后自行推迟播放 → 把 delta 加到 `_drop_until_us/_start_unix_ms`，保持内容在组时间线；delta 为负（START 归零）→ 只更新基线。

### 11.11 失败语义 `_on_transport_failed()`（992-1039）
- **可听成员**：
  - 迟到加入失败 → 告警“组继续，不带它”，`_leave_out`，若无可听成员则放弃整条流；
  - 原生成员失败 → `_abandon_streaming()`（离开 Sendspin 会话，让 PLAYING 状态传递为静音）。
- **静默成员（Apple TV）**：
  - `receiver_closed` 且不在“扬声器刚 SETUP 的 10s 窗口” → 立即 left out；
  - 已重试过一次（`retried`）→ left out；
  - 否则 `retried=True`、`restart()`、`not_before = now+5s`（等扬声器先建会话，实测 Apple TV 重置会话后要几秒才稳定）。
- set 规则：扬声器失败 = 整个 set 失败；Apple TV 失败不拖累扬声器；set 无扬声器剩 → 停止。

### 11.12 桥的 Sendspin 组退出/重入
- `_leave_sendspin_session(rejoin=True)`（787-831）：`client.quiesce_to_solo_stopped()` 拿到原 group；`rejoin=False` 直接返回；若上次重入在 30s 内 → 放弃（设备没恢复）；否则 `_rejoin_attempts`。
- `_rejoin_attempts`（833-903）：延迟 (5s, 30s)；每次检查：客户端是否已有组/活动流、是否在桥外原生推流、电源是否被关、是否 offline、原组是否还存在；成功 `group.add_client(client)` 并记录 `_last_rejoin`；两次失败 → 告警“保持 idle”。
- 接管场景 `_yield_to_other_sender()`（745-778）：离开接收端；若桥客户端有 synced_to → 用该 leader 的组锁 `_handle_set_members(remove)`；否则若 player.active_group → `cmd_ungroup`；否则离开 Sendspin 会话（不重入）。
- `_leave_group_or_session()` 与原生 session 的 `_leave_group()` 语义对齐：只移除该成员/转移 leader，不因一个死传输解散静态组。

### 11.13 与原生会话的互斥
- `endpoint.stream_spawn_lock`：native `_start_client` 与桥 `_start_protocol_from_chunk` 都持锁完成“停旧→spawn→发布”，防止同一接收端同时两个 CLI 进程（会互相重置 RTSP 通道）。
- 桥启动会 `_stop_displaced_stream()` 停掉 native 会话并把该 endpoint 从原 session 移除（仅簿记，传输已停）。
- 原生路径启动时会 `airplay_player.stream.stop()` 无条件停掉桥流（`stop()` 幂等）。
- `AirPlayStream.superseded`：桥把旧流交给 cleanup 时置位，旧 stderr reader 不再触发 ungroup/rejoin。

---

## 12. 纯 AirPlay 组（无 Sendspin）逐路径

> “纯 AirPlay 组”= `AirPlayPlayer.set_members()` 形成、由 `AirPlayStreamSession` 驱动的组；可包含 HomePod set、多房间、Apple TV 静默成员。

1. **建组**：`set_members()`（player.py:951-1077）→ 停 child 旧 paused stream/session → 加入 `group_members` → 若已有 session，对 child 的每个 endpoint `add_client()`；若无 session，下一次 `play_media` 冷启动一次性建全组。
2. **起播**：`play_media()` → `session.can_replace()` 判定热/冷 → 冷路径 `AirPlayStreamSession.start()`（§6.2）。
3. **组零点**：`_start_members` 收敛后写入；所有成员用同一 unix ms；每个成员只加自己的 `sync_offset`（`sync_adjust` 正值=更早播放）。
4. **seek/next**：`replace()`（§6.4）；失败回落冷启动；`play_media` 成功后 1s 触发 `on_player_media_updated` 刷新 Now Playing。
5. **暂停/恢复**：组 → `standby()`（§6.5）；恢复 → `play_media` 热替换；单机 → `ACTION=PAUSE/PLAY`。
6. **迟到加入**：新成员 `add_client()`（§6.6）；在播组中加设备、HomePod 从 set 拆出/加入都走这里。
7. **静默成员**：Apple TV 在扬声器全部就绪后加入；它不发声、不回写状态、不拥有音量。
8. **掉线**：成员写超时/进程死 → `_write_chunk_to_all_players` 移除 → `_lose_set_speaker(rejoin=True)` → `handle_stream_loss()` → `schedule_group_rejoin()`（5/15/30/60/120s，之后等 mDNS 再现，每 120s）→ 若静态组仍在则 `add_client()` 修复，否则 `set_members()` 重建。
9. **失步**：REANCHOR → 4s 后比较 → >30ms 极差 → `cmd_resume` 重锚（指数退避 60s→900s）。
10. **设备切源**：DACP `device-prevent-playback=1` → 组内 `cmd_ungroup`；单机停所有 endpoint。
11. **多发送者接管**：`[STATUS] receiver_closed` → `end_silent_member(taken_over=True)` 或 `handle_stream_loss(rejoin=False)`（不抢回接收端）。

---

## 13. AirPlay + Sendspin 混合组逐路径

> “混合组”= 同一 Sendspin 组里既有 AirPlay 桥成员，也有原生 Sendspin 成员（其他 provider/内置输出）。AirPlay 成员的时间线由 Sendspin 决定，`AirPlayStreamSession` 不参与。

### 13.1 组建与 carrier
- 每个 AirPlay 播放器最多一个 Sendspin 输出；`bridge_manager` 在 `squeezelite > airplay > chromecast` 顺序中选 carrier（bridge_manager.py:64-65,100-122）。
- 只有 carrier 协议创建桥；一个 AirPlay 设备的 `client_id` 被别的播放器占用时，不建桥并等待释放。
- `setup_bridge()`：`qualifies()`（有合法 MAC）+ `_lifecycle_allows_bridge()`（Sendspin server 存在、协议仍 attach、有 player、输出开关）→ `_create_bridge().start()`。
- `_reconcile_bridge()`：carrier 变化时先停旧桥再起新桥；provider 重载导致 `sendspin_server` 变化 → 重建。

### 13.2 进入混合组的起播
1. Sendspin 控制器对组发起播放 → PushStream 向每个客户端投递 chunk。
2. 桥 `_on_stream_start`：`_is_streaming=True`，每个 transport `reset_for_stream()`（若可热复用则保留流）。
3. PushStream `on_stream_start` → `_restart_transport()`：每个 transport 清状态、`restart()` 建 writer。
4. 第一个 chunk：
   - `_set_off_start`：`_drop_until_us = chunk.timestamp_us`；
   - 后台 `_start_protocol_from_chunk`：冷/热启动 CLI；
   - 同时后续 chunk 进 `_held_chunks`。
5. `_anchor_stream`：向 CLI 发 `START(join=True)`，把实际 ack 映射回 Sendspin 锚点，重放 held chunks。
6. 其他 Sendspin 成员按自己的角色输出；组同步由 Sendspin 的组时钟保证。

### 13.3 混合组中的迟到加入
- Sendspin 给迟到客户端从“组当前播放位置”开始的 backlog（最多 30s 生产者缓冲）；桥的第一个 chunk 就是追平目标。
- 若 CLI 冷启动 ≤4.5s lead：`_drop_until_us` = 第一个 chunk 的 timestamp；锚点不早于它；多余的前导由 `_align_chunk`/`_hold` 处理。
- 若本地已有可复用的热流：lead 降到 2.5s，`flush` 后接新时间线。
- 若首个 chunk 的排期早于设备可达时刻：`_anchor_stream` 会 `skip` 掉落后的内容并告警；必要时用静音补齐时间线空洞。

### 13.4 混合组中的音量
- AirPlay 设备的角色是“桥”；Sendspin 控音量经 `on_volume_change` → `airplay_player.volume_set()`（直接写设备，不再过控制器）。
- AirPlay 设备自身音量回报（DACP）→ `update_volume_from_device` → `bridge_manager.sync_volume()` → `role.update_player_state()`（不触发回调，避免反弹）。
- `owns_volume` 在桥场景返回 True（骑在 AirPlay 上的 Sendspin 桥拥有音量）。

### 13.5 混合组中的成员故障
- **桥 transport 掉线**：`_transport_lost` → `_recover_transport`（30s 内二次掉线→放弃）→ 重连续上 Sendspin 时间线（`_absorb_playout_shift` 吸收二进制自身 re-anchor）。
- **扬声器失败**：`_on_transport_failed` → set 整体失败 → `_abandon_streaming` → `_leave_sendspin_session(rejoin=True)` → 5s/30s 后 `group.add_client()` 重入；若 30s 内再次放弃 → 留组外 idle。
- **Apple TV 失败**：重试一次，`not_before=now+5s`；再失败 left out；扬声器重新 SETUP 会重置 retry。
- **被别的发送者接管**：`receiver_closed` → `_yield_to_other_sender` → 退组或离开 Sendspin 会话（不重入）。
- **设备离线/关机**：重入尝试会检查 `available`、`offline_by_power_control`、是否被桥外原生流占用。

### 13.6 混合组与原生组的边界
- 桥成员没有 `AirPlayStreamSession`；`stream.session=None`（桥的 stream 不加入原生 session）。
- 原生组启动会停掉桥流（native 优先）；桥启动会停掉 native 流（bridge 接管），两者用 `stream_spawn_lock` 串行。
- 同一 Sendspin 组内多个桥必须共用同一 PTP 决议（`group_shared_ptp`），否则 PTP/NTP 混用会可听漂移；daemon 未 ready 时整组该次会话降级 NTP。
- Sendspin 的 `min_buffer=1000ms` 是持续供给下限；`required_lead` 只影响首块排期，live 源可忽略 lead 以降延迟。

---

## 14. 配置项、状态机与可观测性

### 14.1 配置项（AirPlay player）
| key | 默认 | 出现条件 | 作用 |
|---|---|---|---|
| `streaming_mode` | auto | 设备有多个可用 lane | 钉住 AP2/RAOP/compat/PTP/NTP |
| `enable_hires` | 设备默认（HomePod 关） | 路由支持 24bit 且非 set | 24bit 输出（s32le 载体） |
| `sync_adjust` | 0 | 总是 | 正=更早播放（ms），折算 `sync_offset_ms` |
| `encryption` | True | 仅 RAOP | `--encrypt` |
| `password` | None | 隐藏 | 设备密码 |
| `ignore_volume` | False | 总是 | 忽略设备音量回报 |
| `buffer_depth` | 家族默认/0 | AP2 | `--latency`；0=Automatic(600ms) |
| `homepods_only` | False | set 有 OPTIONS | Apple TV 不加入会话 |

### 14.2 播放器状态机（MA 视角）
```
IDLE --play_media--> [冷启动: spawn/connect/feed/audio/clock/START] --> PLAYING
PLAYING --pause--> STANDBY(parked) --play_media--> [热替换] --> PLAYING
PLAYING --stop--> IDLE
PLAYING --eof/idle_timeout--> IDLE（进程可能仍存活，等待 STOP）
PLAYING --receiver_closed--> 掉组/IDLE（不重入）
PLAYING --写超时/进程死--> 掉组 + 自动重连阶梯
PLAYING --REANCHOR 失步--> cmd_resume 重锚
```
- `PLAYING` 由 `[STATUS] playing elapsed_ms` 驱动；`paused` 由 `[STATUS] paused` 或 STANDBY 驱动。
- `start_pending` 期间不接受设备 PLAY 回显。

### 14.3 关键可观测点
- `[STATUS] route`：实际协议/流/定时。
- `[STATUS] latency`：lead、warm lead、设备缓冲窗口。
- `[STATUS] clock_ready`：PTP 投影/停滞。
- `[STATUS] started` 的 requested/actual 偏差；`anchor_corrected`、`content_cut`。
- `[STATUS] REANCHOR` 的累计 shift。
- `[STATUS] mrp`：Now Playing 推送结果。
- `[EVENT] remote command`：设备遥控。
- 桥：`Bridge protocol started/resumed`、`acked ±ms`、`content shifted ±ms`、`Realigned µs drift`、`transport lost/recovered`、`re-joined group`。

---

## 15. 控制面：AirPlayControlPlayer（control_player.py）与 dashboard

> 仅 Apple 独立设备（HomePod / HomeView / Apple TV）使用本类，普通接收器用 `GenericAirPlayPlayer`。控制面与流面严格分离：音频仍由 cliairplay 推，控制面只观察设备状态并下发设备命令。

### 15.1 三条 pyatv 连接
| 字段 | 服务 | 职责 |
|---|---|---|
| `_companion_device` | `_companion-link._tcp` | 电源、遥控（play/pause/next/prev/home/stop）、应用列表/启动、音量（若可用） |
| `_mrp_device` | `_mediaremotetv._tcp` 或 AirPlay 上的 MRP tunnel | 正在播放监控（PushUpdates）、外部播放快照、原生音量、播放控制回退 |
| `_speaker_device` | HomePod `_airplay._tcp` + transient MRP tunnel | 影院套装音量/状态；每个 speaker 报/设“整套唯一音量”，连一个即可 |

- 类固定 `ProtocolRole.NATIVE`（CP:153）；`enhanced_control = is_apple_device()`（provider.py:709）。
- 构造不主动连接；由配置更新/发现更新/配对完成触发 `_schedule_connection(force=True)`（CP:155-204, 508-511）。
- 重连退避 30s→600s，可被 `_reconnect_wakeup` 打断（CP:88-89, 553-566）；`_pyatv_connect`/`_pyatv_pair` 用 `asyncio.shield`，取消时关闭迟到句柄（CP:741-757, 1168-1188）。
- 只有“稳定签名或地址变化”才强制重连：`_service_signature` 排除 13 个易变 TXT 键（flags/gid/gpn/igl/pgid/rp* 等），避免 Apple TV 每次流起停都弹配对码（CP:94-118, 472-481, 1505-1524）。

### 15.2 能力广告（动态）
`supported_features`（CP:227-252）：
- 继承基类；
- 任一设备支持 Next/Previous → 加 `NEXT_PREVIOUS`；
- `POWER` 仅当：非 `homepods_only` 且（有 Companion 凭据 或 支持 TurnOn/TurnOff）；避免 homepods-only 播放前把电视打开；
- 流未活跃、非 home theater 且无设备支持 SetVolume 时，去掉 `VOLUME_MUTE`。

### 15.3 命令路由
| 命令 | 流活跃 | 外部播放/空闲 |
|---|---|---|
| `play_media` | 先 `_wake_before_play()`（homepods_only 不唤醒）再 `super().play_media()`；**不主动停外部 app** | 同左 |
| `play` | `super().play()`（流恢复） | Play → `remote_control.play()`；否则 PlayPause |
| `pause` | `super().pause()` | Pause；否则 PlayPause |
| `stop` | `super().stop()` | Home（退后台，最接近 stop）→ Stop → Pause |
| `next/previous` | 流活跃由基类处理 | 需 Next/Previous feature，否则 `PlayerCommandFailed` |
| `volume_set` | `super().volume_set()`（流 `VOLUME=`） | `_volume_device.audio.set_volume()`；无设备回落流 |
| `volume_mute` | `super().volume_mute()` | 记录 `_volume_before_mute`，设 0；取消时恢复当前/记录/20 |
| `power` | — | `_device_for_power_feature` 选 Companion 优先；Transient MRP 的电源能力被排除 |

- 电源：`TurnOn` 后 `_wait_for_wake()` 10s 等 power-on 推送，超时只 debug；无独立 sleep，休眠=TurnOff。
- 音量确认可能永远不来（HDMI-CEC 功放），`TimeoutError` 视为成功（CP:1021-1032）。
- 命令错误统一包装为 `PlayerCommandFailed`；连接错误分类 `_CONNECTION_ERRORS`、命令错误分类 `_COMMAND_ERRORS`（CP:120-147）。

### 15.4 外部播放监控状态机
- 入口 `_handle_playing_update`（CP:1329-1395），被 `_external_state_blocked` 严格压制：
  - 流活跃 → blocked；
  - 流结束后 15s 暖回退窗口 → blocked（防止把“自己正在死掉的会话”当成外部源）。
- `_stream_active`：遍历 `session_endpoints`，任一 `stream.running` 即活跃；**包括 Sendspin 桥的流**（可能不在 session 中）（CP:847-857）。
- 状态映射：Playing/Seeking→PLAYING；Paused→PAUSED；其他→IDLE。
  - `Loading`：仅当当前已 PLAYING 才视为 PLAYING（曲间缓冲）；否则 IDLE（HomePod 可能永久 Loading 并带死会话缓存，与 HA apple_tv 一致）。
  - `IDLE` 但同一 app：保持 `PAUSED`（Netflix 等暂停上报 Idle），传输命令继续发给该 app。
  - 真正 Idle：清 `active_source`/`current_media`。
- 非 Idle：`source_id = app.identifier or "airplay_control"`，`_ensure_source()` 建 passive `PlayerSource`（can_play_pause/next 由 feature 决定），构造 `PlayerMedia`（title/artist/album/artwork/duration/position），封面走 `external_artwork/<protocol_id>/<artwork_id>` 代理。
- 连接关闭/推送失败 → `_clear_external_state()` → `mark_external_source_ended()`，否则 UI 会把传输命令继续指向已死的 app（CP:1487-1498）。

### 15.5 电源与音量的“权威”规则
- Companion 存在时，MRP 的电源/音量更新一律忽略（Companion 权威）。
- `PowerState.Off` 若 `_stream_active` 则**直接忽略**：MRP 的 `logicalDeviceCount` 不计 AirPlay audio session，Companion 也可能在流中短暂报 sleep；照做会把 player 卡成 off 并触发自动取消分组。
- `_follows_stream_volume` = （home theater 或 HomePod）且无 `volume_echo_pending` 且未设 `ignore_volume`：
  - HomePod/影院只有一个物理音量，可采纳设备回报；
  - Apple TV 独立播放时，原生音量与流音量是两套，不采纳。
- 音量为 0 只有 `source=="command"` 才 latch 静音；设备上报的 0（例如音频走电视）不能静音播放器。
- 每次音量/静音变化都 `_sync_bridge_volume()` → Sendspin role 更新（见 §13.4）。

### 15.6 HomePod / 影院套装路由
- 影院：`endpoints` 只含 speakers，Apple TV `renders_audio=False` 且是 `silent_member`；`session_endpoints = endpoints + self`。
- 影院音量永远走 speaker（transient MRP）而不是 Apple TV 的原生音量；流活跃时走流 `VOLUME=`。
- HomePod（非影院）没有 Companion，`_device_for_feature(SetVolume)` 落到 MRP；连接后用 `GET_VOLUME_MESSAGE` 主动读一次（pyatv 只在变化时推送，初始报 0）。
- `homepods_only`：不广告 POWER、不提供控制配对、不唤醒、session 移除 silent member。

### 15.7 dashboard（dashboard.py）
- 仅 Apple TV + Companion 在线 + 已安装 `io.music-assistant.tvos` 才注册端点（DP:114-132）。
- `setup_player` 挂 Companion 状态回调；Companion 连接边沿触发 reconcile；`_installed_apps` 缓存只在连接边沿失效（期间安装/卸载不会刷新）。
- show：`resolve_dashboard_url(prefer_local=True)` → 构造 `musicassistant://dashboard/show?v=1&type=…&target=…&dashboard_id=…` → `wake()` → Companion `LaunchApp`；失败抛 `PlayerUnavailableError`。
- hide：完全 no-op，依赖 tvOS app 自己检测 session 消失。
- 日志只记 origin（URL 可能含一次性 viewer code）。

### 15.8 被接管/抢占的三条通道（与 §12 呼应）
1. **DACP `device-prevent-playback=1`**（provider.py:1629-1684）：
   - `_transitioning` 或无 stream → 忽略；
   - 重复 1 → 忽略；
   - 未 connected → 忽略（Denon 建链瞬态 1/0）；
   - silent member → 只移除该成员，speakers 继续；
   - 组 → `cmd_ungroup`；单机 → 停所有 endpoint stream；
   - `=0` 5s debounce 复位。
2. **cliairplay `[STATUS] receiver_closed`**：不重连（不抢回），silent member 走 `end_silent_member(taken_over=…)`，其余 `handle_stream_loss()`。
3. **Sendspin 桥**：transport 检测 `receiver_closed` → `_yield_to_other_sender()` → 退组或离开 Sendspin 会话（不重入）。

---

## 16. 外部程序与依赖清单（调用契约与版本）

> 本节只回答：调用了哪些外部程序、怎么调用、版本要求是什么。外部程序的内部实现（协议报文、编码、PTP 算法、配对细节）不在本文范围。

### 16.1 cliairplay（airplay-cli）

**版本**

| 项 | 值 | 证据 |
|---|---|---|
| 源码树版本 | 源码默认 `VERSION "0.5.2"` | `cliairplay.c:48`；构建时由 `CLIAIRPLAY_VERSION`（git tag）覆盖（`:45-50`） |
| 上游发布版本 | `v0.5.20`（2026-11-30） | GitHub release / tag `v0.5.20`；资产名与下方解析规则一致 |
| MA 实际使用版本 | 由官方构建 / `scripts/setup.sh` 从 airplay-cli releases 下载 pinned asset；具体 pin 在构建脚本，本稀疏检出未包含 | `providers/airplay/bin/README.md` |
| 兼容性注意 | 0.5.2 源树只有 `--clock-offset-ns`；`v0.5.20` 已包含 `--clock-rate-ppb`（`MAX_CLOCK_RATE_PPB`，cliairplay.c:51-53），与 MA dev 传参一致（helpers.py:54-69） | §7.3、§16.6 |

**二进制解析**
- `get_cli_binary()` 按平台找 `providers/airplay/bin/cliairplay-<os>-<arch>`（helpers.py:410-442）。
- 资产名：linux/macos × x86_64/arm64（Linux arm64 写作 `aarch64`）（helpers.py:546-559）。
- 启动前校验：`cliairplay --check`，15s 超时，输出必须同时包含 `cliairplay` 与 `check`。

**进程模型**
- 每个播放器一个常驻进程：`AsyncProcess(..., name="cliairplay")`（stream.py:365）；组内每个成员各一个，互不共享进程。
- 进程生命周期内 stdin 只有一条连续 PCM 流；跨曲/seek 不重连。
- 命令走命名管道（`AsyncNamedPipeWriter`，stream.py:147），与 stdin 分离。

**I/O 契约**

| 通道 | 内容 |
|---|---|
| stdin | PCM：默认 `s16le / 44.1kHz / 16bit / 2ch`（`AIRPLAY_PCM_FORMAT`）；24bit 路由用 `s32le` 载体（每帧 8 字节），由二进制截断为 packed s24 |
| 命令管道 | `ACTION=START/FLUSH/PLAY/PAUSE/STOP/STANDBY/ANNOUNCE/SENDMETA`、`START_UNIX_MS=`、`START_JOIN=`、`STANDBY_TIMEOUT_MS=`、`VOLUME=`、`VOLUME_DB=`、`TITLE/ARTIST/ALBUM/DURATION/ITEMID/ARTWORKFILE`、`ARTWORK=`、`PROGRESS=`、`ANNOUNCE_FILE/ANNOUNCE_AT_UNIX_MS/ANNOUNCE_DUCK_DB`（全集 §7.8） |
| stderr | 生命周期、错误、`[STATUS]`（`connected`/`audio`/`flushed`/`started`/`playing`/`paused`/`stopped`/`eof`/`error`/`receiver_closed`/`REANCHOR`/`clock_ready`/`clock_verified`/`announce_started`/`announce_done`） |
| stdout | `[STATUS] route/latency/capabilities/mrp`、`[EVENT] remote command=` |

**参数构造（`_build_cli_args()`，stream.py:1168-1353）**
按以下顺序生成 `list[str]`，由 `AsyncProcess(args, ...)` 直接 exec（不经 shell，无引号/转义问题）：

| # | 参数 | 值/条件 |
|---:|---|---|
| 1 | `<cli_binary>` | `get_cli_binary()` 解析出的绝对路径 |
| 2 | `--protocol <mode>` | `raop`（`protocol_override=RAOP`）/ `airplay2-compat`（`streaming_mode=ap2_compat`）/ `airplay2`（ap2_ptp、ap2_ntp，或 AP2-only 且无 RAOP 记录）/ `auto`（其余） |
| 3 | `--dacp <id>` | `server_id[:16].upper()`（跨重启持久） |
| 4 | `--activeremote <id>` | MAC 转 uint64 后取低 32 位的十进制 |
| 5 | `--cmdpipe <path>` | 本次会话命名管道路径；进程启动前先 `commands_pipe.create()` |
| 6 | `--samplerate <n>` / `--bitdepth <n>` | 来自该成员 `pcm_format`（默认 44100/16；24bit 路由为 44100 或 48000 / 24） |
| 7 | `--timing ptp / ntp` | 仅 ap2_ptp / ap2_ntp 显式传；其余不传，由二进制 auto |
| 8 | `--port <n>` | AP2 且存在 `_airplay` → `airplay_info.port or 7000`；否则 RAOP → `raop_info.port or 5000` |
| 9 | `--name <s>` / `--hostname <s>` | 仅 AP2 且有 `_airplay`：显示名与 `airplay_info.server` |
| 10 | `--udn <s>` | 有 RAOP 记录时取其服务名 |
| 11 | `--et/--am/--pk/--pw/--cn <v>` | 有 RAOP 记录且该 TXT 键存在时逐个传 |
| 12 | `--md [caps]` | `md` 存在时传其值；目标为 RAOP 但 `md` 缺失时传空字符串（`--md ""`），避免旧设备 500 断连 |
| 13 | `--encrypt` | 目标为 RAOP 且 `encryption=True`（默认） |
| 14 | `--txt <records>` | 有 `_airplay` 时传 `serialize_txt_records()` 的空格分隔 `k=v`；若 `_airplay` 无 `features`/`ft` 而 `_raop` 有 `ft`，追加 `ft=<...>` |
| 15 | `--auth <192hex>` | HAP 凭据长度恰为 192 时传；长度不符只告警并跳过（该成员退回非 pair-verify 路径） |
| 16 | `--secret <hex>` | RAOP 凭据 `client_id:auth_secret` 中只取冒号后的 secret |
| 17 | `--password <s>` | `device_password` 非空时 |
| 18 | `--latency <ms>` | 仅 AP2：`CONF_BUFFER_DEPTH` 优先；0/Automatic 时用 `default_buffer_depth(manufacturer, model, fv)`；解析为 0 则不传 |
| 19 | `--ptp-shared` | 仅 AP2：会话级 `use_shared_ptp` 决定；为 `None` 时用 `ptp_daemon_ready` |
| 20 | `--if <ip>` | `streams.get_source_ip(target_ip)` 返回值非空时 |
| 21 | `--publish-ip <ip>` | `get_publish_ip(target_ip)` 非空且与 `--if` 不同时 |
| 22 | `--debug 10 / 5` | VERBOSE → 10；DEBUG → 5 |
| 23 | `--clock-offset-ns <ns>` | `timeline_clock.offset_ns + unix_offset_ns`（最后一批读取，锚定进程启动时的时钟） |
| 24 | `--clock-rate-ppb <ppb>` | `timeline_clock.rate_ppb` |
| 25 | `<player.address>` | 位置参数，固定最后 |

参数传递要点：
- 全部以 argv 列表传递，值原样送达；`--name` 含空格不会被拆分；但 `--txt` 的键/值若含空白会被 `serialize_txt_records()` 直接跳过（二进制按空格切分）。
- `--md ""` 是有效值（二进制消费下一个 argv），不是“省略”。
- `--ptp-shared` / `--encrypt` 是布尔旗标，无值。
- `--clock-*` 每次 spawn 都重新读取，进程启动后固定该速率；PTP daemon 与流进程使用同一组值。
- 参数在最后一个 `await` 之后才读取时钟，避免等待期间速率变化导致进程带着旧时钟启动。

**命令管道写入格式**（`_write_cli_command()`，stream.py:2011-2023）
- 写入 UTF-8 文本；末尾无 `\n` 自动补一个；整块一次写，二进制按行 `KEY=VALUE` 解析。
- START：`START_UNIX_MS=<ms>\nACTION=START`；迟到加入在 ACTION 前多一行 `START_JOIN=1`。
- FLUSH/PLAY/PAUSE/STOP：单行 `ACTION=FLUSH|PLAY|PAUSE|STOP`。
- 停放：`STANDBY_TIMEOUT_MS=<ms>\nACTION=STANDBY`（超时=`pause_timeout + 90s`，由 session.standby 发送）。
- 音量：`VOLUME=<0..100>`；原样回写设备电平用 `VOLUME_DB=<dB>`（设备原始 dB，`-144` 表示静音）。写入后立即抑制设备回声，避免与 DACP 回读打架。
- 元数据：`TITLE=<s>\nARTIST=<s>\nALBUM=<s>\nDURATION=<sec>\nITEMID=<id>\n[ARTWORKFILE=<path>\n]ACTION=SENDMETA`。
- 进度：`[DURATION=<sec>\n]PROGRESS=<sec>`（秒；仅当与上次已发进度相差 ≥2s 才发）。
- 封面：`ARTWORK=<path>`（仅本地 JPEG 路径；二进制不抓 URL）。
- 公告：`ANNOUNCE_FILE=<path>\nANNOUNCE_AT_UNIX_MS=<ms>\nANNOUNCE_DUCK_DB=<db>\nACTION=ANNOUNCE`；`ANNOUNCE_DUCK_DB ≤ -60` 视为静音。

**锚点契约**
- `START_UNIX_MS=T`：stdin 中第一个待播样本恰好于 unix 毫秒 `T` 可听；RAOP、AP2-RAOP-compat、native AP2 同义。
- 二进制回传的 START ack 是“实际排定的可听时刻”；组内所有成员共享同一 `T`。
- 就绪门：必须收到该成员的 `[STATUS] audio`（首次消费 stdin 字节）后才发 START。

**PTP 共享守护**
- provider 级单例，argv 顺序：`[cli_binary, "--ptp-daemon", "--dacp", dacp_id]`；`get_source_ip()` 非空时追加 `["--if", ip]`；再追加 `cli_clock_args()`（`--clock-offset-ns <offset_ns+unix_offset_ns>`、`--clock-rate-ppb <rate_ppb>`）；仅 VERBOSE 且开启 `CONF_VERBOSE_PTP_LOGGING` 时追加 `["--debug", "10"]`（provider.py:1290-1324）。
- 就绪：stdout/stderr 任一行包含 `[PTP] daemon up`（`PTP_DAEMON_READY_MARKER`）即置 ready，等待上限 3s（provider.py:92-101、1360-1378）。
- 崩溃处理：运行 <5s 立即退出（UDP 319/320 被占用或缺权限）视为启动失败，不重启；运行 ≥5s 的异常退出最多重启一次（provider.py:1437-1472）。
- native AP2 流成员加布尔旗标 `--ptp-shared` 挂共享内存时钟；daemon 不可用时整组降级 NTP。

**工具模式参数**

| 模式 | argv | 说明 |
|---|---|---|
| 二进制校验 | `[binary, "--check"]` | `get_cli_binary()` 启动前执行，15s 超时；输出需包含 `cliairplay`/`check`（helpers.py:410-442） |
| HAP 配对 | `[binary, "--pair-setup", "--port", <port>, "--dacp", <device_id>, <address>]` | `AsyncProcess(..., stdin/stdout/stderr=True, name="cliairplay-pair-setup")`；stdout 读到 `CREDENTIALS: <192hex>`（pairing.py:208-229） |
| PTP 守护 | 见上方“PTP 共享守护” | `name="cliairplay-ptp-daemon"` |
| 流播放 | 见“参数构造” | `name="cliairplay"`；每个播放器一个 |

**配对**
- HAP：`cliairplay --pair-setup`（PIN/SRP/Ed25519），输出 192 hex 凭据；流时 `--auth`。
- RAOP 密码：Python 侧 SRP（`srptools`），流时只传 `--secret`。

**RAOP 与 AP2 的回传差异**（MA 需要知道的边界）

| `[STATUS]` | RAOP 路由 | AP2 路由 |
|---|---|---|
| `latency` | 不提供（仅 AP2 `/info` 后） | 提供 |
| `receiver_closed` | 不提供（只有 socket POLLHUP） | 提供 |
| `REANCHOR` | 不提供（靠 SYNC/NTP 自校正） | 提供 |
| `clock_ready/clock_verified` | 不适用 | 提供 |

### 16.2 ffmpeg
- 调用点：`stream_session.py:15` 导入 `music_assistant.helpers.ffmpeg.FFMpeg`；`_start_player_ffmpeg()` 创建（stream_session.py:1896-1922）。
- 参数传递：`FFMpeg(audio_input="-", input_format=self.pcm_format, output_format=handoff_format, filter_params=<output plan>, audio_output=<cli stdin fd>)`。
  - `input_format`：会话 PCM（源解码后的格式）。
  - `output_format`：`handoff_format = stream.pcm_format`，即该成员要喂给 cliairplay 的 PCM（默认 s16le/44.1k/16；24bit 路由为 s32le/24）。
  - `filter_params`：`mass.streams.audio.get_player_output_plan(...)` 生成的音量/声道/DSP 过滤链；静默成员固定 `volume=0`。
  - `audio_output`：直接传 cliairplay stdin 管道的 fd（`stdin_transport.get_extra_info("pipe").fileno()`），ffmpeg 直接写入，不经过 Python 转发。
- 版本：MA helper 定义 `MINIMAL_FFMPEG_VERSION = 8`（`music_assistant/helpers/ffmpeg.py`），即 MA 要求的最低 ffmpeg 主版本；AirPlay provider 本身不额外 pin。
- 进程数：每个可听成员一个；每次 seek/换曲重建（旧的 kill，新的接同一 cli stdin fd；stream_session.py:328-329、1894-1895）。

### 16.3 aiosendspin（外部 Python 库）
- 版本：`aiosendspin[server]==12.1.0`（`providers/sendspin/manifest.json`）。
- 形态：不是独立进程，是被 MA 进程导入的 Python 库；桥通过 `aiosendspin.models.*`、`aiosendspin.server.*` 的公开符号对接。
- 注册参数（`SendspinAirPlayBridge.start()`，sendspin_bridge.py:358-432）：
  - `ClientHelloPayload.client_id` = `bridge_client_id_from_mac(MAC)`（`spb_<mac>`）；`name` = `"<显示名> (AirPlay)"`；`version=1`。
  - `supported_roles=[BRIDGE_ROLE_ID("player@_bridge"), "player@v1"]`；`player@v1` 仅用于让 aiosendspin 解析 `player@v1_support`。
  - `device_info` = 设备 model/manufacturer。
  - `player_support`：PCM 44100/16/2ch（bridge_role.py:39-42）、`buffer_capacity=1000`（ms）、`supported_commands=[VOLUME, MUTE]`。
  - 调用 `sendspin_server.register_external_player(hello, on_stream_start=...)` 返回 `SendspinClient`。
  - 取 `roles_by_family("player")` 得到 `BridgePlayerRole`，`set_callbacks(on_audio_chunk, on_volume_change, on_mute_change, on_stream_start, on_stream_end, on_stream_clear, on_explicit_stop, initial_volume=<level or 25>, initial_muted=...)`。
  - `setup_audio_requirements()` 后 `set_timing(required_lead_time_ms=<2500 warm | 4500 cold>, min_buffer_ms=1000)`（sendspin_bridge.py:511-529）。
- MA 只用其公开 API：`SendspinServer`、`SendspinClient`、`Role`/`register_role`、`PushStream`、`VolumeChangedEvent`、`ServerStateMessage` 等（bridge_role.py:21-36；sendspin_bridge.py:27-68）。
- 内部语义（PushStream 调度、late-join 缓存、`clear_from`、`commit_audio` 返回基准）不在本文范围；MA 侧对这些语义的依赖点见 §17，版本与调用点见本节。

### 16.4 其他 Python 依赖
- `pyatv==0.18.0`：Companion/MRP 控制面（`control_player.py`）与配对辅助。
- `srptools==1.0.1`：RAOP 密码设备的 SRP（`pairing.py`）。
- 两者由 `providers/airplay/manifest.json` 的 `requirements` 固定。

### 16.5 libraop 的边界
- libraop 不是 MA 调用的独立程序；它被静态编译进 `cliairplay`，只在 RAOP 路由生效。
- 因此不存在“MA → libraop”的调用契约，只有“MA → cliairplay”。

### 16.6 部署时版本核对清单
| 组件 | 期望 | 核对方式 |
|---|---|---|
| cliairplay | 与 MA 构建脚本 pin 一致的 release asset（上游最新 `v0.5.20`） | `cliairplay --check`；`cliairplay --help` 确认含 `--clock-rate-ppb` |
| ffmpeg | ≥8（MA helper 下限） | `ffmpeg -version` |
| aiosendspin | 12.1.0 | `pip show aiosendspin` |
| pyatv | 0.18.0 | `pip show pyatv` |
| srptools | 1.0.1 | `pip show srptools` |

---

## 17. Sendspin 组时间线与桥接细节（补充 §11–§13）

> 时钟均为服务器 `mass.timeline_clock`。记 `T0` = 会话音频 offset 0 的可听时刻，`L` = 组内最大角色 lead（`required_lead`/`min_buffer`/`output_delay`）。

### 17.1 冷启动/首块
1. `SendspinPlayer.play_media` → `playback_session.cancel("new media requested", keep_stream=True)` → `start(media)`（player.py:1790-1793）。
2. `_run_playback` 建 PushStream、`set_live_source`、清会话状态（playback.py:1125-1135）。
3. 缓冲源等到 `_START_QUEUE_US=500ms` 再走首块；实时源立即放行；首块可把累计队列拼成一块（playback.py:1613,1591,1165-1166,1628-1629）。
4. 首块 `commit_audio()` 返回 `commit_start_us`；`T0 = commit_start_us - _produced_audio_us`（首批 commit 发生在“位置 0 播放”之前 L）（playback.py:1475-1480,1681-1688）。
5. PushStream 给每个角色投 `AudioChunk`：`timestamp_us`=块首采样可听时刻，`duration_us`=块时长；`on_stream_start` 先于音频（bridge_role.py:237-240,258-262）。
6. 桥把 `timestamp_us` 换成 unix ms 作为 START 锚点；ack 前 `_hold_chunk`，ack 后设 `_drop_until_us`（sendspin_bridge.py:1500-1514,171-243）。
7. MA 可见位置：`now < T0` 时发布负位置，并安排 `-position` 秒后 `_report_when_heard()`；到点 `on_first_audio_heard()` 修正队列位置（playback.py:1474-1525；player.py:2088-2100）。

### 17.2 迟到加入
- `set_members(add)` → `group.add_client` → `GroupMemberAddedEvent` → `sync_members` → `add_member`（player.py:422-440,1017-1025,2531-2560；playback.py:787-797）。
- 无 DSP 成员：`_start_join_catchup` 直接返回，**从下一次 commit 开始收**；桥用 `_unplayed` 接上“组已排但未播”的块；设备重启则 `update_endpoints` 标 `joining_late` 并 `restart_mid_stream()`（playback.py:849-851；sendspin_bridge.py:294-303,497-509）。
- 有 DSP 成员：历史回填 → 追到历史尾部 2s 内 arm → 提升，并以 `prepare_historical_audio(start_time_us=…)` 注入 `[first_history_start, live_tail]`；15s 未成则放弃（playback.py:1840-1936,1892-1902）。
- 因此混合组里 AirPlay 迟到者的“组位置”由 Sendspin 历史/下一次 commit 决定，桥只负责把它映射到 CLI 锚点。

### 17.3 seek / 换曲
- **新 `play_media`**：`cancel(keep_stream=True)` → `ps.clear()` + `ps.stop(keep_stream=True)` → 客户端收 `stream/clear`；桥清 `_unplayed`，新流 `on_stream_start` 重启或热复用 transport；新 `_run_playback` 重锚（playback.py:666-694,2785-2787；sendspin_bridge.py:649-651,594-635）。
- **`replace_next_media`**：`_cut_items_from` 从队尾丢到 `offset_us`，重置 `produced_us`，必要时 `push_stream.clear_from(cut_us)`；成员 DSP 重启（1s 预热丢弃）；`done` future 在 cut 后 resolve（playback.py:1399-1450,2572-2624,529-560）。
- 桥没有 timed clear 能力，因此公告/替换不能走“定时清空”，只能等下一次 `stream/clear`。

### 17.4 自然结束
1. producer 结束 → `_audio_ended`；finally 写 DSP EOF、投 `None` 哨兵（重试 1s）（playback.py:1254-1277,1773-1794）。
2. `push_stream.flush_audio()` → `_wait_for_buffer_drain()`（`sleep_to_limit_buffer(0)`，最长 30s）（playback.py:1801-1809,2740-2766）。
3. `_stop_push_stream(snapshot_progress=True)`：先冻结进度再停流；客户端收 `stream/end`；桥延迟 4s 拆（playback.py:2768-2787；sendspin_bridge.py:653-686）。
4. `group.stop` → 组 STOPPED → 各玩家 IDLE + `_on_group_stopped()`（playback.py:1833-1836；player.py:412-421,2459-2479）。

### 17.5 显式停止 / 移出组
- `SendspinPlayer.stop()`：`group.stop(keep_progress=True)` → `_notify_bridges_explicit_stop(组内所有客户端)` → `cancel` → 再通知一次（player.py:1705-1718）。
- `set_members(remove)`：`group.remove_client` → 只通知被移除成员（player.py:2002-2008）。
- 桥 `_on_bridge_explicit_stop` 立即拆除 transport，不等 4s 暖窗口（sendspin_bridge.py:688-706）。

### 17.6 公告
- 无桥：`_place_announcement` 在 `now+L+300ms` 后找可替换块，`clear_from` 后截断历史、重发并混入；DSP 成员从 cut 前 1s 预热（playback.py:2444-2624）。
- 有桥：`supports_timestamped_clear()==False` → `offers_announcement=False`，MA 改用“播一个公告流”；这与桥不支持 timed clear 一致（announce.py:146-151；player.py:540-548）。

### 17.7 carrier 切换
- 由协议 attach/detach、player `output_protocols`、provider 变化触发（bridge_manager.py:288-291,754-768）。
- 交接在 `sendspin.bridge_lock(player_id)` 内一次完成：settle carrier → 停旧桥 → 同 client id 注册新桥（bridge_manager.py:1009-1019）。
- 新 carrier 用新 timing，**会带来一次流重启/重锚**；静态延迟按 carrier 恢复（bridge_manager.py:844-863）。

### 17.8 桥注册到出声的完整路径（17 步）
| # | 步骤 | 位置 |
|---|---|---|
| 1 | AirPlay 协议 attach → bridge_manager 评估 | bridge_manager.py:305-325,994-1019 |
| 2 | 选 carrier、算 client id（`spb_<mac>` 或存储输出 id） | bridge_manager.py:100-122,413-428,528-542；helpers.py:116-118 |
| 3 | 检查 client id 是否被别的玩家/桥（含 MAC 位翻转）占用 | bridge_manager.py:574-608；helpers.py:126-143 |
| 4 | 预注册 `AIRPLAY_ID` 与 underlying protocol | sendspin_bridge.py:399-409；provider.py:658-685 |
| 5 | `register_external_player(hello, on_stream_start)` | sendspin_bridge.py:411-413 |
| 6 | Sendspin `ClientAddedEvent` → `_handle_client_added` | provider.py:578-581,2189-2270 |
| 7 | `_create_player`：按协商角色建 `SendspinPlayer`，附标识符，`ride_on(airplay_protocol)` | provider.py:1840-1934 |
| 8 | 玩家 attach；可用性取决于 underlying | models/player_protocol.py:229-245 |
| 9 | 取 `BridgePlayerRole`，接回调，`setup_audio_requirements()`，`set_timing()` | sendspin_bridge.py:415-432；bridge_role.py:83-186 |
| 10 | 组队 → `group.add_client` → `sync_members` | player.py:1966-2063,2531-2560；playback.py:787-797 |
| 11 | leader 建 PushStream（`channel_resolver`） | playback.py:2736-2738 |
| 12 | `prepare_audio`（主通道+成员 DSP）→ `commit_audio` → 时间线锚点 | playback.py:1637-1688 |
| 13 | PushStream → `BridgePlayerRole.on_audio_chunk` → AirPlay transport | bridge_role.py:237-240；sendspin_bridge.py:918-933,1509-1514 |
| 14 | 音量：MA→角色→桥；设备反馈→`VolumeChangedEvent`→MA | player.py:1658-1672,1610-1617；bridge_role.py:196-235 |
| 15 | 显式停止：`group.stop`/移出组 → `notify_explicit_stop` | player.py:1705-1718,2003-2008,2562-2579；bridge_role.py:276-286 |
| 16 | 成员故障：`quiesce_to_solo_stopped` + (5s,30s) 回组 | sendspin_bridge.py:787-903 |
| 17 | carrier 交接：同 client id 换桥，静态延迟随 carrier | bridge_manager.py:844-920,1009-1019 |

### 17.9 边界数值（Sendspin/桥）
| 边界 | 值 |
|---|---|
| PushStream 背压上限 | 30s |
| 流结束 drain 上限 | 30s |
| 首块预排队 | 500ms |
| 回填历史保留 | 1s |
| 回填 arming 窗口/容差/超时 | 2s / 50ms / 15s |
| 公告最早切点 / 最长等待 | now+L+300ms / 3s |
| 下一项交接等待 | 播完前 5s；播完后 10s |
| 锚点显著移动阈值 | 500ms |
| 桥设备缓冲上限 | 8s |
| 桥常态 buffer | 1000ms |
| 桥 hold 上限 | 45s 或 4000 块 |
| 桥 warm grace | 4s |
| 桥二次故障窗口 | 30s |
| 桥回组尝试 | 5s、30s |
| 静态延迟范围 | 0..5000ms（只能提前） |
| 多声道音箱 | 不作独立成员、不给通道、不算速率 |

### 17.10 与外部 `aiosendspin` 的边界
`aiosendspin` 是外部 Python 库（`==12.1.0`，§16.3），其 PushStream 调度、late-join 缓存、`clear_from`、`commit_audio` 返回基准等内部语义不在本文范围。本节以上结论均来自 MA 侧调用点、参数与注释；桥只依赖其公开 API，版本与调用点见 §16.3。

---

## 附录 A：helpers.py 逐函数参考

| 函数 | 行号 | 行为 |
|---|---:|---|
| `cli_clock_time(clock)` | 45-51 | `(clock.now_ns()+unix_offset_ns)/1e9`，把 cliairplay 时间线换成 unix 秒 |
| `cli_clock_args(clock)` | 54-69 | 返回 `--clock-offset-ns <offset+unix_offset>`、`--clock-rate-ppb <rate>`；每个 cliairplay 进程都带，组内共享服务器时间线 |
| `get_sync_offset_ms(config)` | 72-82 | `-sync_adjust`；正设置=设备链路额外延迟=命令更早 |
| `convert_airplay_volume(v)` | 85-91 | -30..0dB 线性映射到 0..100 |
| `get_model_info(info)` | 94-158 | manufacturer/model 优先 TXT，其次 `am`；内置 Apple 型号表（HomePod 2/Mini、Apple TV 各代、HomeView、AirPort、Mac 系列） |
| `parse_airplay_features(v)` | 161-172 | `0xLOW,0xHIGH` → 64bit 掩码；非法返回 0 |
| `supports_airplay2(v)` | 175-187 | bit38（UnifiedMediaControl）或 bit48（CoreUtilsPairingAndEncryption）任一 → AP2；与二进制 auto 路由测试一致 |
| `is_apple_device` | 190-201 | Apple 且型号含 homepod/homeview/apple tv（不含 Mac） |
| `is_macos_device` / `is_apple_tv` / `is_homepod` | 204-222 | 型号判定 |
| `default_hires_enabled` | 225-235 | HomePod 默认关 24bit（WiFi/MTU 爆音），其他默认开 |
| `default_buffer_depth` | 238-256 | 按 `AIRPLAY_BUFFER_DEPTH_DEFAULTS` 匹配（当前表为空→总是 0=Automatic） |
| `get_decoded_property` | 259-277 | TXT 键大小写不敏感查找 |
| `parse_set_membership` | 306-334 | `psgid+psgtp=1` → Home Theater；`pgmid` 位置、`psgsz` 数量、`gpn` 房间；否则 `_parse_stereo_pair` |
| `supports_companion_pairing` | 337-350 | `rpFl` bit0x4000 且非 0x04 |
| `supports_mrp_tunnel` | 353-361 | features bit58 |
| `supports_transient_mrp` | 364-373 | MRP tunnel 且（bit43 或 bit48） |
| `supports_mrp_service` | 376-382 | 有端口；`SystemBuildVersion` 主版本 <19（新系统改用别的通道） |
| `probe_audio_formats` | 385-407 | GET `http://host:port/info`（5s），plist 解析；返回格式位掩码，失败 0 |
| `get_cli_binary` | 410-442 | 按平台找 `bin/cliairplay-<os>-<arch>`，执行 `--check`（15s）验证输出含 cliairplay/check |
| `get_protocol_id` | 445-452 | `ap` + deviceid 去冒号小写 |
| `is_airplay_record_of` | 455-463 | TXT deviceid 的协议 id 是否匹配 |
| `player_id_to_mac_address` | 466-470 | `apAABB…` → `AA:BB:…` |
| `generate_active_remote_id` | 473-489 | MAC 转 uint64 取低 32 位十进制 |
| `serialize_txt_records` | 492-511 | 全部 TXT 拼成空格分隔 `k=v`；含空白的键/值跳过（二进制按空格切） |
| `get_final_output_format` | 514-525 | 输出格式统一为 ALAC（采样率/位深/声道随输入） |
| `_parse_format_tables` | 528-543 | `/info` 的 `supportedAudioFormatsExtended`（位索引列表）或 `supportedFormats`（掩码），合并 audioStream/bufferStream |
| `_get_cli_binary_name` | 546-559 | linux/macos × x86_64/arm64(aarch64) |
| `_parse_stereo_pair` | 562-587 | `tsid` 为 pair id；`gid = <pair>+<digit>+<id>` 时 position=digit，否则 None（有人播放时）；size=2 |

---

## 附录 B：constants.py 完整清单（补充 §5）

### B.1 枚举与配置键
- `StreamingProtocol`: RAOP=1, AIRPLAY2=2（25-29）
- `AirPlayRemoteCommand`: play/pause/play_pause/next/previous/skip（32-40）
- `ClockReadiness`: PROJECTED / NOT_APPLICABLE / STALLED / UNREPORTED（43-60）
- 配置键：`CONF_PASSWORD_INVALID`、`CONF_PASSWORD_MARKERS_REVIEWED`、`CONF_IGNORE_VOLUME`、`CONF_ENCRYPTION`、`CONF_STREAMING_MODE`、`CONF_ENABLE_HIRES`、`CONF_COMPAT_PINS_REVIEWED`、`CONF_STORED_VOLUME`、`CONF_HOMEPODS_ONLY`、`CONF_COMPANION_CREDENTIALS`、`CONF_MRP_CREDENTIALS`、`CONF_NATIVE_MRP_CREDENTIALS`、`CONF_RAOP_CREDENTIALS`、`CONF_AIRPLAY_CREDENTIALS`、`CONF_BUFFER_DEPTH`、`CONF_VERBOSE_PTP_LOGGING`（66-100, 159, 382-383, 454）
- 配对输入键：`CONF_PAIRING_PIN`、`PAIRING_PIN_FORMAT="####"`、`CONF_PAIRING_PASSWORD`、`CONF_COMPANION_PAIRING_PIN`、`CONF_MRP_PAIRING_PIN`、`CONF_PAIR_NOW`（395-401）
- `TVOS_APP_BUNDLE_ID="io.music-assistant.tvos"`（104）

### B.2 服务类型与端口
`_airplay._tcp.local.`、`_companion-link._tcp.local.`、`_mediaremotetv._tcp.local.`、`_raop._tcp.local.`、`_dacp._tcp.local.`；AIRPLAY_DEFAULT_PORT=7000、RAOP_DEFAULT_PORT=5000（106-114）。

### B.3 全部时间/尺寸常量
| 常量 | 值 |
|---|---:|
| LATE_JOIN_MIN_HEADROOM_MS | 2500 |
| CLOCK_READY_TIMEOUT_MS | 2500 |
| CLOCK_READY_LEAD_MS | 500 |
| BUFFER_DEPTH_DEFAULTS | 空元组（表为空） |
| BUFFER_DEPTHS_MS | 500,750,1000,1500,1750,2000,2500,3000 |
| AUTOMATIC_BUFFER_DEPTH_MS | 600 |
| START_ACK_TIMEOUT_MS | 7000 |
| JOIN_START_ACK_TIMEOUT_MS | 7000 |
| STOP_ACK_TIMEOUT | 2.0s |
| STANDBY_TIMEOUT_MARGIN | 90s |
| CONTENT_CUT_TOLERANCE_MS | 20 |
| START_LEAD_MS | 400 |
| GROUP_START_LEAD_MS | 500 |
| COLD_GROUP_START_LEAD_MS | 2500 |
| ANCHOR_SEAT_LEAD_MS | 9000 |
| FEED_START_TIMEOUT | SEEK_WAIT_THRESHOLD+5 |
| REPLACEMENT_EOF_TIMEOUT | 35s |
| REPLACEMENT_POLL_INTERVAL | 1s |
| SPLICE_LEAD_MARGIN_MS | 150 |
| STALL_SETTLE_SECONDS | 4s |
| STALL_SHIFT_TOLERANCE_MS | 30 |
| STALL_RESYNC_HOLDOFF / MAX | 60s / 900s |
| LATE_JOIN_RING_MIN_SECONDS | 12s |
| LATE_JOIN_RING_MARGIN_SECONDS | 2s |
| LATE_JOIN_RING_MAX_BYTES | 6MiB |
| REJOIN_ATTEMPT_DELAYS | (5,15,30,60,120) |
| SILENT_MEMBER_REJOIN_DELAY | 5s |
| SILENT_MEMBER_RESET_WINDOW | 10s |
| SILENT_MEMBER_JOIN_TIMEOUT / POLL | 10s / 0.25s |
| SILENT_MEMBER_TIMEOUT | 5s |
| ANNOUNCE_AT_MARGIN_MS | 300 |
| ANNOUNCE_FALLBACK_SPAN_MS | 2000 |
| ANNOUNCE_STARTED_TIMEOUT_MS | 3000 |
| ANNOUNCE_DONE_TIMEOUT_MS | 5000 |
| ANNOUNCE_VOLUME_RESTORE_PAD_MS / BUMP_DELAY_MS | 来自 announcements 模块 |
| VOLUME_DB_PER_POINT | 0.3 |
| ARTWORK_SIZE | 512 |
| ARTWORK_RENDER_TIMEOUT | 1.5s |
| FALLBACK_VOLUME | 20 |
| VOLUME_MUTE | -144.0dB |
| VOLUME_ECHO_GRACE_S | 2.0 |
| PCM_FORMAT | PCM s16le 44.1k/16bit/2ch |
| HIRES_FORMATS | {1<<19:44100, 1<<21:48000} |
| PIN_REQUIRED / PASSWORD_BIT / LEGACY_PAIRING_BIT | 0x8 / 0x80 / 0x200 |
| PTP warn burst/window | 5 / 60s |

### B.4 其他
- `AIRPLAY_NATIVE_START_VOLUME_PROVIDERS = {"wiim","bose_soundtouch"}`（418-420）
- `BASE_PLAYER_FEATURES`（437-444）
- `CLI_PROBLEM_MARKERS = ("error","cannot","failed","unable")`（458）
- `AIRPLAY_ANNOUNCE_DUCK_DB/LEAD_S/TAIL_S` 来自 `helpers.announcements`（337-346）

---

---

---

## 附录 C：文件覆盖矩阵（审核用）

> 行数为本地镜像实测；“章节”为本文对应内容；“状态”在最终审核后更新。

### C.1 MA AirPlay provider（全部 13 个 Python 文件）
| 文件 | 行数 | 章节 | 状态 |
|---|---:|---|---|
| `provider.py` | 1763 | §2、§10.2、§15.8 | 已覆盖 |
| `player.py` | 2161 | §3.2、§4、§14 | 已覆盖 |
| `stream_session.py` | 1938 | §6 | 已覆盖 |
| `stream.py` | 2502 | §7、§8.3、§9.6 | 已覆盖 |
| `sendspin_bridge.py` | 2267 | §11、§13、§17 | 已覆盖 |
| `control_player.py` | 1598 | §15 | 已覆盖 |
| `announce.py` | 574 | §10.3 | 已覆盖 |
| `pairing.py` | 548 | §3.1 | 已覆盖 |
| `constants.py` | 466 | §5、附录 B | 已覆盖 |
| `helpers.py` | 587 | 附录 A | 已覆盖 |
| `speaker.py` | 136 | §2.4、§15.6 | 已覆盖 |
| `dashboard.py` | 231 | §15.7 | 已覆盖 |
| `__init__.py` | 29 | §1.1 | 已覆盖（无逻辑） |

### C.2 MA Sendspin provider（桥相关）
| 文件 | 行数 | 章节 | 状态 |
|---|---:|---|---|
| `bridge_manager.py` | 1019 | §11.1、§17.7 | 已覆盖 |
| `bridge_role.py` | 514 | §11.2、§17 | 已覆盖 |
| `playback.py` | 3037 | §17.1–§17.6 | 已覆盖（桥相关路径） |
| `player.py` | 3863 | §17.2/17.4/17.5 | 已覆盖（桥相关路径） |
| `provider.py` | 2705 | §17.8 | 已覆盖（注册/角色/underlying） |
| `sources.py` | 885 | §17.1（源类型/实时性） | 部分（仅与时间线相关处） |
| `multi_channel.py` | 1002 | §17.2（DSP 成员） | 部分（仅桥相关分支） |
| `synchronizer_role.py` | 180 | §17（同步角色） | 部分 |
| `announce.py` / `announce_overlay.py` | 505/292 | §17.6 | 已覆盖（结论级） |
| `calibration*.py` | 587/961/65 | — | 未覆盖（与桥主链路无关） |
| `constants.py` / `helpers.py` / `security.py` / `*_auto_pair.py` | 68/174/35/98+96+123 | §17.9 | 部分（仅用到的常量/标识） |
| `README.md` | 553 | §17 | 已覆盖（要点） |

### C.3 外部程序（仅调用契约与版本）
| 组件 | 版本 | 本文位置 | 说明 |
|---|---|---|---|
| `cliairplay`（airplay-cli，含静态链接 libraop） | 发布 `v0.5.20`（源码默认 0.5.2）；MA 构建脚本 pin | §16.1、§16.5 | 不展开内部实现 |
| `ffmpeg` | ≥8（MA helper 下限，未额外 pin） | §16.2 | 调用点 stream_session.py:1915 |
| `aiosendspin[server]` | 12.1.0 | §16.3 | 公开 API 调用 |
| `pyatv` | 0.18.0 | §16.4 | 控制面/配对 |
| `srptools` | 1.0.1 | §16.4 | RAOP SRP |

### C.4 审核结论
- **MA AirPlay provider**：13/13 文件、14,800 行，全部有对应章节；关键类/函数均有行号引用。
- **符号级完整性**：附录 D 由 AST 直接解析源码生成，覆盖 13 个文件、20 个类、503 个方法、60 个顶层函数，共 583 个符号；并逐个给出源文件起始行与正文映射。
- **MA Sendspin（桥相关）**：bridge_manager/bridge_role/playback/player/provider 5 个核心文件全覆盖；sources/multi_channel/synchronizer 覆盖与桥有关的分支；calibration 三个文件（1,613 行）与桥主链路无关，明确排除。
- **外部程序**：airplay-cli / libraop 与 aiosendspin 只记录调用契约与版本（§16），内部实现不在范围；因此不再提供其源码覆盖矩阵。
- **版本差异（已解释）**：源码默认 `VERSION "0.5.2"`，但构建时由 git tag 覆盖；上游 `v0.5.20` 已含 `--clock-rate-ppb`，与 MA dev 传参一致。MA 构建脚本 pin 的具体 release 仍需以实际下载资产核对（§16.1、§16.6）。
- **未纳入范围**：MA 播放器控制器/队列/streams controller 的通用逻辑（非 AirPlay 专属）；校准子系统；tvOS app 的 launch contract。

### C.5 一致性复核记录（2026-12-03）

本轮逐条核对文档与源码后修正（均已回写正文）：

1. **stdout/stderr 分流**：`clock_ready/clock_verified` 在 stderr（`stream.py` 的 `_handle_status_line`）；stdout 只有 `route/latency/capabilities/mrp` 与 `[EVENT]`（§16.1）。
2. **`--md` 语义**：目标 RAOP 且无 `md` 时显式传 `--md ""`，不是省略（`stream.py:1239-1245`；§7.3、§8.3、§16.1）。
3. **`DURATION`/`PROGRESS` 单位**：秒，不是毫秒（`stream.py:974`、`1062-1086`、`1911`；§16.1）。
4. **`ARTWORK` 参数**：只接受本地 JPEG 路径，二进制不抓 URL（`stream.py:1841-1860`；§16.1）。
5. **补充 `STANDBY` 命令**：`STANDBY_TIMEOUT_MS=<ms>\nACTION=STANDBY`（`stream_session.py:400-405`；§16.1）。
6. **`VOLUME_DB` 静音阈值**：`-144` 才是静音；`≤-60` 仅用于 `ANNOUNCE_DUCK_DB`（§16.1）。
7. **`--check` 校验**：输出需同时包含 `cliairplay` 与 `check`（`helpers.py:410-442`；§16.1）。
8. **PTP 重启规则**：运行 `<5s` 立即退出不重启，`≥5s` 异常退出最多重启一次（`provider.py:1437-1472`；§0、§16.1）。
9. **热锚点公式**：补全 `-min(0, adjust_ms)+150ms` 与 `flushed_head-adjust+150ms`（`sendspin_bridge.py:1788-1805`；§11.8）。
10. **常量核对**：附录 B 的 38 个时间/尺寸/音量常量与 `constants.py` 逐项一致（38/38）。


## 附录 D：MA AirPlay 源码符号索引（完整性核对）

> 由 AST 直接解析本次快照的 13 个 Python 文件生成；`Lx` 为定义起始行。
> 本索引用于证明“文件—类—方法—顶层函数”无遗漏；各符号的行为在“正文”列所指章节中按流程描述，私有辅助函数不单独展开。

### D.1 `__init__.py`（29 行）

- 类：无
- **顶层函数**（1）：`setup`(L25-L29)
- **正文**：§1.1

### D.2 `announce.py`（574 行）

- 类：无
- **顶层函数**（19）：`play_announcement`(L80-L105)、`announce_session`(L108-L115)、`_run_announcement`(L118-L140)、`_announce_over_live_session`(L143-L313)、`_live_members`(L316-L340)、`_resolve_announce_instant`(L343-L383)、`_shared_announce_instant`(L386-L398)、`_owning_group_entity`(L401-L410)、`_member_span_ms`(L413-L419)、`_volume_target`(L422-L432)、`_member_duck_db`(L435-L459)、`_volume_around_clip`(L462-L495)、`_restore_announcement_volume`(L498-L508)、`_hold_until`(L511-L518)、`_render_clip_file`(L521-L539)、`_clip_silence`(L542-L553)、`_write_clip_file`(L556-L561)、`_no_announce_ack`(L564-L566)、`_format_key`(L569-L574)
- **正文**：§10.3

### D.3 `constants.py`（466 行）

- **`StreamingProtocol`**（L25-L29）：无方法
- **`AirPlayRemoteCommand`**（L32-L40）：无方法
- **`ClockReadiness`**（L43-L60）：无方法
- 顶层函数：无
- **正文**：§5、附录 B

### D.4 `control_player.py`（1,598 行）

- **`AirPlayControlPlayer`**（L150-L1524，76 个方法）：`__init__`(L155)、`companion_pairing_supported`(L206)、`mrp_pairing_supported`(L211)、`supported_features`(L228)、`companion_connected`(L255)、`get_config_entries`(L259)、`run_setup_flow`(L265)、`power`(L296)、`play`(L309)、`pause`(L324)、`stop`(L338)、`play_media`(L359)、`volume_set`(L364)、`volume_mute`(L373)、`next_track`(L395)、`previous_track`(L402)、`wake`(L409)、`async_list_installed_app_ids`(L413)、`async_launch_app`(L431)、`async_get_external_artwork`(L443)、`set_discovery_info`(L472)、`set_companion_discovery_info`(L483)、`set_mrp_discovery_info`(L493)、`on_speakers_changed`(L503)、`on_config_updated`(L508)、`on_attach`(L513)、`on_detach`(L524)、`_schedule_connection`(L535)、`_connection_loop`(L553)、`_connect_control_services`(L568)、`_connect_companion`(L581)、`_connect_mrp`(L621)、`_connect_speaker`(L681)、`_mrp_tunnel_storage`(L730)、`_pyatv_connect`(L741)、`_disconnect_control_services`(L759)、`_disconnect_speaker`(L784)、`_build_config`(L793)、`_control_address`(L835)、`_stream_active`(L848)、`_follows_stream_volume`(L860)、`_external_state_blocked`(L872)、`_mrp_endpoint`(L888)、`_mrp_credentials_key`(L899)、`_mrp_credentials`(L907)、`_uses_transient_mrp`(L913)、`_is_apple_tv_device`(L926)、`_device_for_feature`(L934)、`_speaker_connected`(L942)、`_volume_device`(L947)、`_device_for_power_feature`(L957)、`_feature_available`(L980)、`_wake_for_playback`(L984)、`_wake_before_play`(L995)、`_wait_for_wake`(L1001)、`_run_control_command`(L1010)、`_run_volume_command`(L1019)、`_run_companion_pairing`(L1038)、`_run_mrp_pairing`(L1082)、`_begin_pyatv_pairing`(L1126)、`_pyatv_pair`(L1168)、`_finish_pyatv_pairing`(L1190)、`_apply_initial_device_state`(L1219)、`_connected_volume`(L1226)、`_handle_power_update`(L1247)、`_handle_volume_update`(L1271)、`_update_native_volume`(L1309)、`_clear_stored_credentials`(L1324)、`_handle_playing_update`(L1329)、`_ensure_source`(L1397)、`_get_external_artwork_url`(L1430)、`_handle_connection_closed`(L1440)、`_handle_push_error`(L1474)、`_clear_external_state`(L1487)、`_notify_companion_state_change`(L1500)、`_service_signature`(L1506)
- **`_AirPlayStateListener`**（L1527-L1565，7 个方法）：`__init__`(L1530)、`connection_lost`(L1536)、`connection_closed`(L1540)、`powerstate_update`(L1544)、`volume_update`(L1548)、`volume_device_update`(L1552)、`outputdevices_update`(L1560)
- **`_AirPlayPushListener`**（L1568-L1582，3 个方法）：`__init__`(L1571)、`playstatus_update`(L1576)、`playstatus_error`(L1580)
- **顶层函数**（2）：`_close_abandoned_device`(L1585-L1589)、`_close_abandoned_pairing`(L1592-L1598)
- **正文**：§15

### D.5 `dashboard.py`（231 行）

- **`AirPlayDashboards`**（L32-L231，15 个方法）：`__init__`(L35)、`setup_player`(L52)、`reconcile`(L63)、`unregister`(L77)、`unload`(L87)、`_async_reconcile`(L96)、`_is_eligible`(L114)、`_installed_app_ids`(L125)、`_register`(L134)、`_unregister_endpoint`(L153)、`_on_show`(L158)、`_on_hide`(L196)、`_build_launch_uri`(L206)、`_dashboard_id`(L221)、`_target_origin`(L226)
- 顶层函数：无
- **正文**：§15.7

### D.6 `helpers.py`（587 行）

- **`SetKind`**（L280-L286）：无方法
- **`SetMembership`**（L290-L303）：无方法
- **顶层函数**（30）：`cli_clock_time`(L45-L51)、`cli_clock_args`(L54-L69)、`get_sync_offset_ms`(L72-L82)、`convert_airplay_volume`(L85-L91)、`get_model_info`(L94-L158)、`parse_airplay_features`(L161-L172)、`supports_airplay2`(L175-L187)、`is_apple_device`(L190-L201)、`is_macos_device`(L204-L206)、`is_apple_tv`(L209-L217)、`is_homepod`(L220-L222)、`default_hires_enabled`(L225-L235)、`default_buffer_depth`(L238-L256)、`get_decoded_property`(L259-L277)、`parse_set_membership`(L306-L334)、`supports_companion_pairing`(L337-L350)、`supports_mrp_tunnel`(L353-L361)、`supports_transient_mrp`(L364-L373)、`supports_mrp_service`(L376-L382)、`probe_audio_formats`(L385-L407)、`get_cli_binary`(L410-L442)、`get_protocol_id`(L445-L452)、`is_airplay_record_of`(L455-L463)、`player_id_to_mac_address`(L466-L470)、`generate_active_remote_id`(L473-L489)、`serialize_txt_records`(L492-L511)、`get_final_output_format`(L514-L525)、`_parse_format_tables`(L528-L543)、`_get_cli_binary_name`(L546-L559)、`_parse_stereo_pair`(L562-L587)
- **正文**：附录 A

### D.7 `pairing.py`（548 行）

- **`AirPlayPairing`**（L70-L548，18 个方法）：`__init__`(L78)、`protocol_name`(L120)、`start_pairing_session`(L126)、`start_pin_pairing`(L140)、`finish_pairing`(L173)、`close`(L195)、`_start_pair_setup_process`(L208)、`_pair_setup_stderr_reader`(L234)、`_finish_cli_pair_setup`(L240)、`_read_credentials`(L270)、`_pair_setup_failure`(L282)、`_pair_setup_translation_key`(L292)、`_pair_setup_error`(L304)、`_compute_raop_premaster_secret`(L326)、`_compute_raop_session_key`(L380)、`_compute_raop_m1`(L395)、`_compute_raop_client_public`(L433)、`_finish_raop_pairing`(L447)
- 顶层函数：无
- **正文**：§3.1

### D.8 `player.py`（2,161 行）

- **`AirPlayPlayer`**（L121-L2155，106 个方法）：`__init__`(L124)、`type`(L186)、`channel_layout`(L193)、`name`(L200)、`playback_quality_codecs`(L207)、`protocol`(L213)、`streaming_mode`(L222)、`streaming_mode_options`(L245)、`protocol_override`(L271)、`hires_playback_enabled`(L287)、`supported_sample_rates`(L301)、`needs_setup`(L312)、`setup_reason`(L334)、`password_required`(L341)、`password_invalid`(L362)、`needs_password_setup`(L369)、`set_password_invalid`(L378)、`supported_features`(L394)、`options`(L415)、`has_live_audio`(L432)、`announcement_features`(L447)、`can_group_with`(L460)、`native_grouping_requires_own_stream`(L475)、`live_session_members`(L480)、`can_hand_over_session`(L498)、`session`(L503)、`owner`(L511)、`set_membership`(L516)、`carries_set`(L528)、`carries_home_theater`(L533)、`speakers`(L542)、`endpoints`(L549)、`silent_member`(L557)、`session_endpoints`(L569)、`renders_audio`(L574)、`homepods_only`(L580)、`settings`(L587)、`sync_offset_ms`(L592)、`device_password`(L597)、`output_plan_protocol_id`(L603)、`get_config_entries`(L607)、`get_troubleshoot_problems`(L700)、`run_setup_flow`(L715)、`stop`(L725)、`play`(L754)、`pause`(L782)、`hold`(L804)、`play_media`(L815)、`play_announcement`(L892)、`volume_set`(L906)、`volume_mute`(L917)、`set_option`(L927)、`set_members`(L951)、`ignore_volume_reports`(L1080)、`volume_echo_pending`(L1089)、`suppress_volume_reports`(L1093)、`update_volume_from_device`(L1104)、`set_discovery_info`(L1125)、`set_airplay_record_gone`(L1165)、`set_state_from_stream`(L1169)、`get_stream_pcm_format`(L1206)、`owns_volume`(L1237)、`native_start_volume`(L1251)、`volume_commanded_since`(L1271)、`release_foreign_mute_latch`(L1282)、`on_config_updated`(L1300)、`on_attach`(L1307)、`report_speakers`(L1317)、`on_detach`(L1351)、`on_remove`(L1369)、`rejoins_group`(L1375)、`schedule_group_rejoin`(L1387)、`cancel_group_rejoin`(L1424)、`on_player_media_updated`(L1437)、`_adopt_device_volume`(L1451)、`_send_volume_command`(L1471)、`_control_routes_to_self`(L1483)、`_sync_bridge_volume`(L1494)、`_get_flags`(L1498)、`_requires_pin_pairing`(L1515)、`_get_credentials_key`(L1523)、`_advertised_features`(L1530)、`_is_airplay2_capable`(L1544)、`_run_streaming_pairing`(L1557)、`_run_protocol_pairing`(L1590)、`_ask_device_password`(L1681)、`_offer_optional_pairing`(L1705)、`_offer_homepods_only`(L1725)、`_prepare_streaming_pairing`(L1744)、`_build_streaming_pairing`(L1776)、`_get_session_pcm_format`(L1816)、`_plays_outside_group`(L1847)、`_lost_session`(L1857)、`_get_sync_clients`(L1868)、`_group_rejoin_attempts`(L1879)、`_wait_rejoin_attempt`(L2006)、`_group_counting_in`(L2026)、`_protocols_in`(L2045)、`_resolve_rejoin_target`(L2059)、`_store_device_password`(L2084)、`_carries_speaker_pair`(L2098)、`_hires_enabled_here`(L2106)、`_hires_route`(L2119)、`_hires_default_enabled`(L2130)、`_family_buffer_depth`(L2137)、`_deeper_buffer_depth`(L2148)
- **`GenericAirPlayPlayer`**（L2158-L2161）：无方法
- 顶层函数：无
- **正文**：§3.2、§4、§14

### D.9 `provider.py`（1,763 行）

- **`AirPlayProvider`**（L110-L1763，59 个方法）：`bridge_manager`(L136)、`ptp_daemon_running`(L141)、`ptp_daemon_ready`(L158)、`wait_ptp_daemon_ready`(L172)、`handle_remote_command`(L212)、`get_set_carrier`(L257)、`get_set_speakers`(L274)、`get_pair_position`(L290)、`has_stored_room`(L303)、`release_set_speakers`(L317)、`get_config_entries`(L341)、`handle_async_init`(L353)、`update_config`(L404)、`on_mdns_service_state_change`(L412)、`unload`(L484)、`get_diagnostics`(L519)、`get_players`(L544)、`get_player`(L548)、`resolve_image`(L552)、`_set_pyatv_log_level`(L573)、`_setup_player`(L585)、`_is_speaker_record`(L777)、`_update_speaker`(L792)、`_add_speaker`(L828)、`_find_by_airplay_name`(L839)、`_membership_of`(L854)、`_note_pair_record`(L870)、`_has_stored_player`(L922)、`_handle_airplay_goodbye`(L934)、`_replay_pair_records`(L954)、`_rejoin_set_session`(L965)、`_on_set_speakers_changed`(L979)、`_leave_session`(L995)、`_learn_audio_formats`(L1006)、`_is_own_airplay_receiver`(L1011)、`_is_advertised_by_this_host`(L1070)、`_handle_companion_service_state_change`(L1090)、`_handle_mrp_service_state_change`(L1110)、`_get_related_discovery_info`(L1124)、`_find_cached_discovery_info`(L1157)、`_find_cached_service`(L1168)、`_find_airplay_player`(L1188)、`_cache_control_service`(L1211)、`_get_discovery_addresses`(L1231)、`_create_dacp_service_info`(L1242)、`_register_dacp_service`(L1266)、`_start_ptp_daemon`(L1290)、`_ptp_daemon_stderr_reader`(L1345)、`_ptp_daemon_stdout_reader`(L1350)、`_handle_ptp_daemon_line`(L1360)、`_reset_ptp_daemon_warn_budget`(L1380)、`_warn_ptp_daemon_line`(L1400)、`_ptp_daemon_monitor`(L1437)、`_on_timeline_rate_changed`(L1474)、`_restart_ptp_daemon`(L1478)、`_has_running_streams`(L1495)、`_handle_dacp_request`(L1502)、`_drop_unverified_password_markers`(L1701)、`_reset_auto_pinned_compat_modes`(L1730)
- 顶层函数：无
- **正文**：§2、§10.2、§15.8

### D.10 `sendspin_bridge.py`（2,267 行）

- **`SendspinAirPlayBridge`**（L260-L1074，42 个方法）：`__init__`(L271)、`is_registered`(L324)、`bridge_client_id`(L329)、`owns_airplay_stream`(L334)、`sendspin_group`(L339)、`active_shared_ptp`(L344)、`start`(L358)、`stop`(L440)、`sync_role_volume_state`(L457)、`stop_streaming`(L475)、`update_endpoints`(L497)、`_refresh_bridge_timing`(L511)、`_can_reuse_stream_warm`(L531)、`_resolve_shared_ptp`(L537)、`_own_shared_ptp`(L548)、`_on_stream_start`(L559)、`_on_bridge_stream_start`(L594)、`_restart_transport`(L603)、`_on_volume_change`(L629)、`_on_mute_change`(L642)、`_on_bridge_stream_clear`(L649)、`_on_bridge_stream_end`(L653)、`_on_bridge_explicit_stop`(L688)、`_transport_state_empty`(L711)、`_deferred_cleanup`(L715)、`_schedule_cleanup`(L728)、`_abandon_streaming`(L733)、`_yield_to_other_sender`(L745)、`_leave_group_or_session`(L754)、`_release_streaming`(L780)、`_leave_sendspin_session`(L787)、`_rejoin_attempts`(L833)、`_cancel_rejoin`(L905)、`_on_audio_chunk`(L918)、`_keep_unplayed`(L935)、`_unplayed_after`(L947)、`_stop_streaming`(L957)、`_sync_transports`(L963)、`_on_transport_failed`(L992)、`_leave_out`(L1041)、`_abandon_unheard`(L1051)、`_renew_silent_retry`(L1066)
- **`SendspinBridgeManager`**（L1077-L1207，10 个方法）：`resolve_shared_ptp`(L1080)、`group_shared_ptp`(L1104)、`get_transport_command_target`(L1122)、`stop_streaming`(L1145)、`sync_volume`(L1157)、`update_endpoints`(L1170)、`qualifies`(L1182)、`_own_client_id`(L1186)、`_create_bridge`(L1190)、`_on_player_state_updated`(L1200)
- **`_BridgeTransport`**（L1210-L2267，37 个方法）：`__init__`(L1218)、`silent`(L1282)、`stream`(L1287)、`use_shared_ptp`(L1292)、`owns_stream`(L1297)、`streams_elsewhere`(L1302)、`anchored`(L1307)、`starting`(L1312)、`warm_eligible`(L1317)、`is_idle`(L1322)、`can_reuse_warm`(L1330)、`reset_recovery`(L1347)、`reset_for_stream`(L1354)、`restart`(L1395)、`restart_mid_stream`(L1447)、`end_stream`(L1466)、`on_chunk`(L1470)、`schedule_cleanup`(L1516)、`release`(L1530)、`stop`(L1539)、`_stream_is_warm_eligible`(L1544)、`_resolve_shared_ptp`(L1555)、`_start_protocol_from_chunk`(L1566)、`_stop_displaced_stream`(L1646)、`_start_cold_stream`(L1680)、`_start_warm_stream`(L1725)、`_anchor_stream`(L1754)、`_cleanup_old_stream`(L1890)、`_absorb_playout_shift`(L1952)、`_transport_lost`(L1989)、`_recover_transport`(L2014)、`_set_off_start`(L2049)、`_hold_chunk`(L2081)、`_align_chunk`(L2097)、`_queue_silence`(L2149)、`_cli_writer`(L2162)、`_detach_stream_state`(L2231)
- **顶层函数**（5）：`get_bridge_client_id`(L155-L168)、`sendspin_audible_instant_to_unix_ms`(L171-L195)、`unix_ms_to_sendspin_audible_instant`(L198-L218)、`device_buffer_ahead_seconds`(L221-L243)、`_admits`(L246-L257)
- **正文**：§11、§13、§17

### D.11 `speaker.py`（136 行）

- **`AirPlaySpeaker`**（L18-L136，15 个方法）：`owner`(L30)、`settings`(L37)、`output_plan_protocol_id`(L42)、`password_invalid`(L47)、`owns_volume`(L52)、`volume_level`(L57)、`volume_muted`(L62)、`hires_playback_enabled`(L67)、`get_setup_value`(L71)、`set_available`(L75)、`set_password_invalid`(L83)、`set_state_from_stream`(L92)、`update_volume_from_device`(L118)、`release_foreign_mute_latch`(L128)、`cancel_group_rejoin`(L133)
- 顶层函数：无
- **正文**：§2.4、§15.6

### D.12 `stream.py`（2,502 行）

- **`CliError`**（L109-L114）：无方法
- **`AirPlayStream`**（L117-L2472，64 个方法）：`__init__`(L128)、`running`(L307)、`accepts_audio`(L317)、`connected`(L328)、`receiver_closed`(L333)、`connect`(L337)、`wait_for_connection`(L378)、`stop`(L447)、`write_audio`(L493)、`write_audio_eof`(L503)、`send_cli_command`(L509)、`flush`(L521)、`announce`(L584)、`wait_announce_started`(L612)、`wait_announce_done`(L639)、`wait_audio_present`(L654)、`wait_clock_ready`(L672)、`start`(L695)、`rebase_position`(L815)、`reset_reanchor_shift`(L830)、`send_metadata`(L834)、`handle_stream_loss`(L991)、`_full_media_duration`(L1062)、`_render_artwork_bounded`(L1088)、`_render_and_send_artwork`(L1131)、`_build_cli_args`(L1168)、`_stdout_reader`(L1355)、`_parse_remote_event`(L1395)、`_parse_remote_skip`(L1438)、`_parse_mrp_status`(L1452)、`_parse_capabilities_status`(L1511)、`_parse_route_status`(L1537)、`_parse_latency_status`(L1554)、`_stderr_reader`(L1575)、`_handle_status_line`(L1666)、`_update_elapsed`(L1792)、`_parse_reanchor_status`(L1803)、`_reanchor_sample_rate`(L1830)、`_prepare_artwork`(L1841)、`_current_metadata`(L1865)、`_send_start_progress_anchor`(L1887)、`_send_current_metadata`(L1915)、`_send_current_metadata_without_progress`(L1936)、`_send_current_volume`(L1949)、`_resend_native_start_volume`(L1954)、`_cleanup_failed_start`(L1967)、`_arm_start_answer`(L1988)、`_arm_flush_answer`(L1998)、`_arm_announce_answer`(L2003)、`_write_cli_command`(L2011)、`_check_password_preflight`(L2025)、`_await_stop_ack`(L2051)、`_await_connected`(L2065)、`_connect_failed_error`(L2084)、`_password_required_error`(L2114)、`_connection_refused_error`(L2122)、`_parse_error_status`(L2131)、`_describes_the_device`(L2184)、`_handle_native_control_failure`(L2200)、`_parse_anchor_corrected`(L2223)、`_parse_content_cut`(L2270)、`_parse_clock_ready`(L2351)、`_parse_clock_verified`(L2427)、`_leave_group`(L2439)
- **顶层函数**（2）：`_artwork_identity`(L2475-L2485)、`_status_int`(L2488-L2502)
- **正文**：§7

### D.13 `stream_session.py`（1,938 行）

- **`AirPlayStreamSession`**（L74-L1923，51 个方法）：`__init__`(L77)、`effective_start_time`(L179)、`start`(L197)、`can_replace`(L278)、`replace`(L298)、`standby`(L380)、`stop`(L443)、`remove_client`(L458)、`remove_stalled_joiner`(L473)、`stop_client`(L493)、`add_silent_member`(L520)、`remove_silent_member`(L529)、`end_silent_member`(L553)、`add_client`(L570)、`on_member_reanchored`(L896)、`_ring_bytes_for`(L912)、`_observe_write_head_lead`(L927)、`_session_is_live`(L952)、`_resolve_shared_ptp`(L968)、`_resolve_late_joiner_ptp`(L997)、`_warn_degraded_shared_ptp`(L1013)、`_cleanup_after_removal`(L1026)、`_audio_streamer`(L1050)、`_write_chunk_to_all_players`(L1112)、`_write_chunk_to_player`(L1179)、`_replacement_expected`(L1202)、`_retire_player_ffmpeg`(L1224)、`_end_stream_if_no_replacement_lands`(L1248)、`_member_start_step`(L1291)、`_start_client`(L1319)、`_anchor_start_unix_ms`(L1354)、`_wait_members_audio_present`(L1415)、`_wait_feed_settled`(L1444)、`_wait_members_clock_ready`(L1465)、`_seat_member_anchors`(L1511)、`_start_members`(L1540)、`_flush_member`(L1618)、`_reset_member_shifts`(L1630)、`_member_shift`(L1637)、`_check_member_shifts`(L1648)、`_audible_clients`(L1694)、`_join_silent_members`(L1698)、`_join_failed`(L1722)、`_lose_set_speaker`(L1733)、`_admit_silent_member`(L1753)、`_rejoin_silent_member`(L1768)、`_schedule_silent_member_join`(L1779)、`_join_silent_member`(L1794)、`_start_silent_members`(L1824)、`_command_silent_member`(L1859)、`_start_player_ffmpeg`(L1878)
- **顶层函数**（1）：`_first_music_assistant_error`(L1926-L1938)
- **正文**：§6

### D.14 统计

- 文件：13/13；总行数 14,800。
- 类：20 个；方法：503 个；顶层函数：60 个；合计符号 583 个。
- 所有符号均可在此索引定位到源文件与起始行；行为说明见各文件“正文”所指章节。
