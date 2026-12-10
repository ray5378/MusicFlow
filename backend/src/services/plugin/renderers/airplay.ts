// ==================== AirPlay (RAOP) renderer plugin ====================
//
// Wraps the built-in RAOP renderer (services/airplay/*) as a `renderer` plugin,
// exactly like the DLNA renderer plugin wraps services/dlna/*. The heavy lifting
// (mDNS discovery, RTSP+RSA-encrypted transport, ffmpeg>RAW-ALAC streaming, queue
// persistence, auto-advance) lives in the airplay package + the unified
// QueueController; this plugin is a thin, capability-shaped adapter limited to
// discovery / transport control. Music playback goes through the AirPlay bridge
// (airplay/protocolPlayer.ts), so the plugin has no cast() entry any more.
//
// DLNA is untouched — this is a fully parallel subsystem.

import { listAirPlayDevices, hasAirPlayDevice } from "../../../services/ma/airplayDeviceView.js";
import { mintStableMemStreamUrl } from "../../../services/source/stableStreamToken.js";
import { isMaBackend } from "../../../services/ma/config.js";
import { createMaProtocolPlayer } from "../../../services/ma/player.js";
import { canUseRenderer } from "../../../services/access.js";
import type {
  RendererPlugin,
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../../plugins/types.js";

export const AIRPLAY_RENDERER_ID = "airplay-renderer";

export const airplayRendererManifest: PluginManifest = {
  id: AIRPLAY_RENDERER_ID,
  name: "AirPlay 渲染器",
  version: "1.1.0",
  type: "renderer",
  description: "通过 AirPlay (RAOP / AirPlay 2) 协议将音乐投放到局域网内的 AirPlay 音箱、电视等设备",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["airplay"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 内置渲染器一律不可停用(2026-11-27 用户裁决):AirPlay 是内建投屏主链路之一,
  // 服务随进程启动常驻;停机函数仅由进程停机路径使用,管理页开关不再联动。
  defaultEnabled: true,
  configSchema: [],
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "AirPlay Renderer",
      description:
        "Cast music via AirPlay (RAOP / AirPlay 2) to AirPlay speakers, TVs and other devices on the LAN",
      documentation: `### Features
Casts music to AirPlay speakers, TVs and other devices on the LAN as a renderer.
- **AirPlay 1 (RAOP)**: plaintext RTSP signalling, RSA-OAEP key exchange, AES-CBC chunked audio; the server decodes any source with ffmpeg and re-encodes to raw ALAC at 44.1kHz.
- **AirPlay 2 (AP2)**: HAP pairing establishes a long-term key; encrypted RTSP signalling plus ALAC/ChaCha20 audio sent over RTP/UDP, 48kHz passthrough (no resampling).

### How it works
- \`discoverRenderers()\` discovers devices over mDNS: \`_raop._tcp\` provides the RAOP (AP1) instance; a device is only treated as AP2-capable when it also advertises \`_airplay._tcp\` and that record reports \`protovers >= 1.1\` (both services must be present plus the version gate — either check alone is fooled by older devices);
- On playback, the AirPlay bridge consumes the group pump's PCM and delivers it to each member with that member's own protocol: paired AP2-capable devices use AP2 realtime, everything else falls back to AP1. Music casting always goes through the bridge; the plugin no longer opens its own RAOP session;
- Transport control (play / pause / stop / volume / seek) is handled by the AirPlay control module and the unified queue controller;
- Queue handling is shared with DLNA through the unified \`QueueController\` (persistent queue, auto-advance, resume after restart).

### Group playback
- Mixed groups (AirPlay + Sendspin) share a single content timeline: same song, same position, advanced by the group pump;
- Sample rate follows each member's protocol: AP1 members run at 44.1kHz (resampled), AP2 members get 48kHz passthrough;
- The protocol is chosen per member, not per group — one group may contain both AP1 and AP2 members;
- The AirPlay bridge is a passive consumer of the group pump's PCM: it only encrypts and delivers what the pump produces. It never picks tracks and never advances the queue.

### Latency compensation
- Each group has two independent offsets: \`airplay_delay_ms\` and \`sendspin_delay_ms\`;
- Same semantics on both sides: a positive value means that side plays later, a negative value means it plays earlier;
- Range +-30000ms in 10ms steps;
- Changing the AirPlay side rebuilds the group bridge (the anchor is fixed when the session is created), which means about 1-2 seconds of silence for that group's AirPlay members; the Sendspin side is a per-frame timestamp offset that takes effect in about 0.5-1 second without interrupting playback.

### AirPlay 2 support
- Paired AP2-capable devices use AP2 realtime at 48kHz;
- Unpaired devices automatically fall back to AirPlay 1 at 44.1kHz and still play fine;
- Unpaired devices do not appear in the selectable player list and cannot join a group — a half-usable device would only fail at cast time, so the choice is made up front;
- Pairing is a one-time step: open the device row on the groups / players page, press Pair and type the 4-digit PIN shown on the device screen. The credential is stored in the server-side device profile, so no PIN is needed afterwards;
- AP2 buffered mode (type 103 / PTP timing) is not implemented; such devices are used over AP1.

### Notes
- **Always enabled**: built-in renderers cannot be disabled (2026-11-27). Discovery / child process / device registration stay resident with the server;
- Devices must support AirPlay 1 (RAOP, RTSP + RSA); most active speakers and soundbars do, but individual implementations differ — if something misbehaves, disable or delete the device on the groups page to isolate it;
- Tested devices are listed in the CHANGELOG; for AP2 it is worth running the latency calibration once, since decoder buffers differ between devices;
- Audio is decoded by the server's ffmpeg and re-encoded, so the device never needs to support the source format.`,
    },
  },
  documentation: `### 功能介绍
通过 AirPlay 把音乐投放到局域网内的 AirPlay 音箱、电视、回音壁等设备（renderer 能力）。
- **AirPlay 1 (RAOP)**:RTSP 明文信令 + RSA-OAEP 密钥交换 + AES-CBC 分块推送音频;由系统 ffmpeg 解码任意音源 → 实时 RAW-ALAC 编码,44.1kHz。
- **AirPlay 2 (AP2)**:HAP 配对建立长期密钥,**加密 RTSP** 信令 + ALAC/ChaCha20 加密音频经 **RTP/UDP** 直送,48kHz 直通(不重采样)。

### 处理逻辑
- \`discoverRenderers()\` 通过 mDNS 发现设备:\`_raop._tcp\` 给出 RAOP(AP1)实例;只有**同时**广播 \`_airplay._tcp\` 且该记录 \`protovers ≥ 1.1\` 才判定为 AP2 能力设备(两个服务同时在册 + 版本门槛,单看任一条都会被老设备骗过);
- 起播时由 **AirPlay 桥**消费组泵 PCM 并按**每个成员各自的协议**投递:已配对且支持 AP2 → AP2 realtime;其余一律回落 AP1。音乐投放一律走桥,插件不再自建 RAOP 会话;
- AP1:建立 RTSP 会话(RSA 密钥交换),把加密后的音频分块推给设备;AP2:用配对派生的密钥加密 RTSP 信令与音频包,经 RTP/UDP 发送;
- 播放 / 暂停 / 停止 / 音量 / 进度 等控制指令由 AirPlay 控制模块与统一队列控制器处理;
- 与 DLNA 共用统一队列控制器(\`QueueController\`),支持持久化队列、自动切歌、重启恢复。

### 群组播放
- 混合组(AirPlay + Sendspin)共用**同一条内容时间线**:同一首歌、同一个播放位置,由组泵统一推进;
- 采样率按成员协议各自适配:**AP1 成员 44.1kHz**(经重采样),**AP2 成员 48kHz 直通**;
- 协议是**逐成员**选择的,不是组级设置 —— 同一个组里可以既有走 AP1 的成员,也有走 AP2 的成员;
- AirPlay 桥是组泵 PCM 的**旁路接收者**:只负责把组泵产出的 PCM 加密发给设备,**不参与选歌、不推进队列**;选什么歌、放到哪儿一律以组泵为准。

### 延迟补偿
- 每个组可分别设置三格:\`airplay_delay_ms\`(AirPlay 1)、\`airplay2_delay_ms\`(AirPlay 2)、\`sendspin_delay_ms\`;
- 三侧语义一致:**正数 = 该侧更晚出声,负数 = 该侧更早出声**;
- 取值范围 ±30000ms,步进 10ms;
- **AP1 与 AP2 为什么要分开**:AP1 走 44.1kHz 重采样,AirPlay 2 走 48kHz 直通,两条链路的抵达延迟不是同一个数,共用一格的话调一格会同时动两台设备,谁也调不准。取值是**逐成员**的 —— 每台 AirPlay 成员按自己实际用的协议读对应那一格,不是组级开关;
- 改 AP1 或 AP2 任一格都会**重建该组的桥**(锚点在会话建立时算死),表现为该组 AirPlay 成员约 **1~2 秒静音**;Sendspin 侧是帧级下发戳偏移,约 0.5~1 秒后生效,不中断播放。

### AirPlay 2 支持情况
- 已配对且支持 AP2 的设备走 **AP2 realtime(48kHz)**;
- 未配对的设备**自动回落 AirPlay 1**(44.1kHz),照常能放;
- 但**未配对的设备不会出现在可选播放器列表里,也不能加入群组** —— 半可用的设备只会在投屏那一刻才报错,不如在选择阶段就说清楚;
- 首次使用需在「群组 / 播放器」页对该设备点「配对」,输入**设备屏幕上显示的 4 位 PIN**;配对凭证保存在服务端设备档案里,之后免 PIN;
- **不支持 AP2 buffered 模式**(type 103 / PTP 时基):只实现 realtime,这类设备按 AirPlay 1 使用。

### 说明
- **始终启用**:内置渲染器一律不可停用(2026-11-27 裁决);发现 / 子进程 / 设备注册随进程常驻;
- 设备需支持 AirPlay 1 (RAOP,RTSP + RSA);常见的有源音箱 / 回音壁基本都支持,个别实现存在差异,遇异常可在群组页先禁用 / 删除设备排查;
- 已测设备见 CHANGELOG;AP2 首次使用建议在群组页做一次延迟标定(各设备解码缓冲不一致);
- 音频由服务器端 ffmpeg 解码后转码(无需设备支持音源格式)。`,
};

export const airplayRendererPlugin: RendererPlugin = {
  manifest: airplayRendererManifest,
  pipelineChannel: { key: "airplay", labelKey: "settings.pipeline.channelAirplay", order: 40 },
  /**
   * 播放器工厂(阶段 2 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或设备不在 AirPlay 设备档案中一律返回 null
   * (归属校验用 AirPlay 自身设备表,禁止盲透传);每次调用新建实例,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "airplay") return null;
    // [MA-Only 2026-12-09] 未配置 MA 时投屏链路整体不启用（播放器页为空，提示去插件页配置）。
    // 这一条 `return null` 使原先末尾的 `createAirPlayPlayerForDevice(deviceId)` 分支
    // **永不可达**（native AirPlay 播放器在 MA-Only 下属待删死代码，不是回退路径），
    // 已随本批摘除；同时把第二层冗余的 `if (isMaBackend())` 拍平。
    if (!isMaBackend()) return null;
    if (!hasAirPlayDevice(deviceId)) return null;
    // MA 模式：设备发现/推流/控制都由 MA 执行，本进程只提供出流 URL。
    return createMaProtocolPlayer("airplay", deviceId, {
      // [B 方案 2026-12-10] 交给 MA 的是**原始字节**（`/rest/membuf/<签名>`）。
      // 旧实现走 MF 自己的 `/rest/airplay/stream/:token`：那条会把 MF 的解码 + 转码 +
      // `-af`（含 DSP、变速）整链跑一遍，MA 再处理一次 ⇒ 双重处理，而且 MA 的
      // output plan 反而被跳过（DSP 只在 MF 这边生效，MA 侧那份是死的）。
      // 归位后：MF 只交付源字节，解码/音色/编码全部由 MA 的 output plan 负责。
      mint: (item, baseUrl) => mintStableMemStreamUrl(baseUrl, item.songId),
    });
  },
  /**
   * 阶段 5.4 / V19:设备健康。三种「不出声」在这里可区分:
   * - 禁用 → disabled;AP2 未配对 → needsSetup + ap2-unpaired;mDNS 不在线 → offline。
   * 只读设备视图,不发起网络探测(health 查询每 5s 一次)。
   */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = listAirPlayDevices().find((x) => x.id === deviceId);
    if (!d) return { available: false, needsSetup: false, setupReason: "not-found", lastError: null };
    if (d.disabled) return { available: false, needsSetup: false, setupReason: "disabled", lastError: null };
    // [A4 2026-12-10] 「AP2 未配对」不再是 MF 侧的准备项：配对/加密归 MA provider，
    // MF 只镜像台账。此处据实报可用性（离线才 needsSetup=false/offline）。
    return {
      available: !!d.available,
      needsSetup: false,
      ...(d.available ? {} : { setupReason: "offline" }),
      lastError: null,
    };
  },
  async discover() {
    // 未配置 MA：设备发现由 MA 负责，本进程不输出任何设备（播放器页为空）。
    if (!isMaBackend()) return [];
    return listAirPlayDevices().map((d) => ({
      id: d.id,
      name: d.name,
      type: "airplay",
      available: d.available,
      meta: {
        // [A10] TXT manufacturer/model 优先,其次 am;都没有才回落协议占位。
        manufacturer: d.manufacturer || d.am || "AirPlay",
        model: d.deviceModel || d.am || "RAOP",
        hasVolumeControl: true,
        supportsRsa: d.supportsRsa,
        supportsAp2: d.supportsAp2,
        ap2Protovers: d.ap2?.protovers,
      },
    }));
  },
  /**
   * 「重新扫描」：MA 模式下让 MA **真的查一轮**（shim 唤醒窗口 → 逐台定向 mDNS
   * 查询 + TCP 探活），再重拉台账。旧实现只 `syncNow()`：重拉本地台账、不产生任何
   * 网络探测，设备掉电再上电后点它永远没反应（MA 的 airplay available 恒 true，
   * 也等不到任何周期性重查）。本进程仍然绝不启动 mDNS 浏览器。
   */
  async scan() {
    if (!isMaBackend()) return 0;
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("airplay", () => listAirPlayDevices().length);
  },

  // ---- 播放器页模块(B3) ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "airplay",
      titleKey: "groups.airplayDevices",
      noteKey: isMaBackend() ? "groups.airplayNote" : "groups.maNotConfigured",
      emptyKey: "groups.noAirplayDevices",
      icon: "Airplay",
      order: 30,
      supportsScan: !!ctx?.perms?.use,
      layout: "list",
      moduleActions: [],
    }];
  },
  playerPageRows(_moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    // [A4 2026-12-10] AirPlay 的五个偏好旋钮（AP2 缓冲 / 加密口径 / RAOP 密码 / 传输模式 /
    // hires）与配对 PIN 随 native 传输退役：MA 管播，这些能力归 MA provider。本页只保留
    // 协议无关的「输出配置 / 改名 / 禁用 / 删除」，禁用与删除走统一台账端点
    // `/v1/peers/:peerId[/disabled]`。
    return listAirPlayDevices()
      .filter((d) => ctx.isAdmin || (!d.disabled && canUseRenderer(ctx.userId, false, `airplay:${d.id}`)))
      .map((d) => {
        const peerId = `airplay:${d.id}`;
        const actions: PlayerPageRow["actions"] = [];
        if (ctx.perms.use) {
          actions.push({
            key: "output",
            labelKey: "groups.outputConfig",
            icon: "SlidersHorizontal",
            component: "audio-output",
            componentProps: { peerIds: [peerId], title: d.displayName },
          });
          actions.push({
            key: "rename",
            labelKey: "groups.rename",
            icon: "Pencil",
            clientAction: "rename-peer",
            componentProps: { peerId },
          });
        }
        if (ctx.perms.manage) {
          actions.push({
            key: "disabled",
            labelKey: d.disabled ? "groups.enable" : "groups.disable",
            icon: "CircleSlash",
            variant: d.disabled ? "default" : "danger",
            confirmKey: d.disabled ? "groups.enableConfirm" : "groups.disableConfirm",
            request: { method: "PUT", url: `/v1/peers/${peerId}/disabled`, body: { disabled: !d.disabled } },
            successKey: d.disabled ? "groups.enabledNamed" : "groups.disabledNamed",
          });
          if (!d.available) {
            actions.push({
              key: "delete",
              labelKey: "groups.delete",
              icon: "Trash2",
              variant: "danger",
              confirmKey: "groups.deleteDeviceConfirm",
              request: { method: "DELETE", url: `/v1/peers/${peerId}` },
              successKey: "groups.deviceDeleted",
            });
          }
        }
        return {
          key: peerId,
          peerId,
          title: d.displayName,
          subtitle: `${d.host}:${d.port}`,
          icon: "Airplay",
          available: !!d.available,
          disabled: !!d.disabled,
          renamed: !!d.alias,
          tags: [
            ...(d.available ? [{ textKey: "groups.airplayLinkOn", type: "success" as const }] : []),
            ...(d.available ? [] : [{ textKey: "groups.offline", type: "warning" as const }]),
            ...(d.disabled ? [{ textKey: "common.disabled", type: "danger" as const }] : []),
            ...(d.alias ? [{ textKey: "groups.renamed", type: "warning" as const }] : []),
          ],
          actions,
        };
      });
  },
  async playerPageScan() {
    if (!isMaBackend()) return 0;
    // 播放器页的「扫描」与 `scan()` 同一条链路：shim 唤醒窗口 → 逐台定向查询 → 重拉台账。
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("airplay", () => listAirPlayDevices().length);
  },
};
