// ==================== Sendspin renderer plugin ====================
//
// Wraps the Sendspin server (services/sendspin/*) as a `renderer` plugin so the
// core can treat Sendspin clients (Xbox / Android cast speakers etc.) as
// controllable playback devices. The heavy lifting — Noise KKpsk2 handshake,
// mDNS broadcast, push-stream engine, per-client opus/flac/pcm encoding, group
// volume distribution — lives in the sendspin package; this plugin is a thin,
// capability-shaped adapter matching the DLNA / AirPlay renderer plugin pattern.
//
// Sendspin is a server role: clients connect to MusicFlow and play back the
// library, so `cast()` is not normally used (clients drive playback after
// pairing). The discover/cast/control surface is still exposed for symmetry
// with the other renderers and for future controller-based explicit casting.

import type {
  RendererPlugin,
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../../plugins/types.js";
import {
  listSendspinPlayers,
} from "../../../services/sendspin/control.js";
import { isSendspinClientKnown } from "../../../services/sendspin/index.js";
import { createSendspinProtocolPlayer } from "../../../services/sendspin/protocolPlayer.js";
import { isMaBackend } from "../../../services/ma/config.js";
import { createMaProtocolPlayer, isMaDeviceKnown, listMaDevices } from "../../../services/ma/player.js";

export const SENDSPIN_RENDERER_ID = "sendspin-renderer";

export const sendspinRendererManifest: PluginManifest = {
  id: SENDSPIN_RENDERER_ID,
  name: "Sendspin 播放器",
  version: "1.0.0",
  type: "renderer",
  description: "将 MusicFlow 作为 Sendspin Server,让 Xbox/Android 音箱等 Sendspin 客户端直接播放曲库",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["sendspin"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 默认开启(2026-11-27 用户裁决:内置渲染器一律不可停用):桥接投递与直连播放
  // 都依赖它,新装实例必须开箱可用;常驻监听 38927 端口 + mDNS 广播。
  defaultEnabled: true,
  configSchema: [
    {
      key: "port",
      label: "监听端口",
      type: "number",
      default: 38927,
      help: "Sendspin 服务端 WebSocket 监听端口(默认 38927,避开 Music Assistant 的 8927)。修改后自动重启服务生效,已连客户端会断开重连。",
    },
    {
      key: "allow_legacy_clients",
      label: "允许 legacy 明文客户端",
      type: "switch",
      default: true,
      help: "兼容前加密时代客户端(如 ESPHome/sendspin-cpp、aiosendspin<7):它们发明文 client/hello、无 Noise 加密。开启后这类设备可直连播(配对不可用,流量明文);关闭则仅合规加密客户端可连。对照 MA 的 allow_legacy_clients(默认开)。",
    },
    {
      key: "preferred_codec",
      label: "默认音频编码",
      type: "select",
      default: "pcm",
      options: [
        { label: "PCM(默认,零延迟)", value: "pcm" },
        { label: "FLAC(省带宽)", value: "flac" },
      ],
      help: "推流优先使用的编码。PCM:服务端不编码、设备侧 memcpy 直接播,延迟最低、ESP32 实测零卡顿,代价是带宽约 1.5 Mbps/设备;FLAC:带宽仅约 1/3,但设备每 85ms 要解一个 4096 样本帧,低端 ESP32 可能失步卡顿。若所选编码设备不支持会自动退到另一种;切换后重新投一次歌曲生效(当前正在播的不中断)。",
    },
    {
      key: "auto_discover",
      label: "自动发现播放器",
      type: "switch",
      default: true,
      help: "浏览局域网 _sendspin._tcp,新设备出现即自动拨号接入(只发现、不自动播放)。关闭则只靠手工拨号与记忆重拨。",
    },
    {
      key: "stream_window_seconds",
      label: "解码窗口上限",
      type: "select",
      default: "30",
      options: [
        { label: "30 秒(默认,≈11MB)", value: "30" },
        { label: "1 分钟(≈23MB)", value: "60" },
        { label: "2 分钟(≈46MB)", value: "120" },
        { label: "3 分钟(≈69MB)", value: "180" },
        { label: "4 分钟(≈92MB)", value: "240" },
        { label: "5 分钟(≈115MB)", value: "300" },
        { label: "6 分钟(≈138MB)", value: "360" },
        { label: "7 分钟(≈161MB)", value: "420" },
        { label: "8 分钟(≈184MB)", value: "480" },
        { label: "9 分钟(≈207MB)", value: "540" },
        { label: "10 分钟(≈230MB)", value: "600" },
      ],
      help: "流式解码恒开(无开关,旧 stream_source 开关已移除)。本项控制滑动窗口保留多少未消费音频(每个正在播放的组一份,约 0.375MB/秒)。歌长 ≤ 本值的曲目自动进入**整曲保留**:不淘汰、不背压,前后拖动 seek 全程命中窗口(零成本、不重起 ffmpeg);歌长 > 本值的曲目走滑动窗口(边解边播+背压+淘汰),**照样正常播完**,只是回退/前跳超出窗口时会重建解码(约 1 秒空窗)。默认 30 秒(最省内存档)。下一首生效。",
    },
    {
      key: "debug_log",
      label: "解码调试日志",
      type: "switch",
      default: false,
      help:
        "排查播放不稳时打开:记录解码链路全部异常与波动事件 —— ffmpeg 非正常退出(退出码+stderr 错误尾巴+已解码时长+存活时长)、启动失败/进程错误、一次性解码失败、推帧中断、滑动窗口背压暂停/恢复、开始淘汰、seek 重建、自然 EOF、起播/结束,以及全部 sendspin 警告/错误日志。每条含精确时间与原因。\n" +
        "日志保留 **1 天**:文件 DATA_DIR/logs/sendspin-debug.log(JSONL,一行一条),单文件超 16MB 自动轮转留一份,超 24h 自动清理;内存另存最近 2000 条。\n" +
        "查看:GET /rest/sendspin-debug-log(需管理员,返回 JSON),或直接读上述文件(docker exec musicflow cat /app/backend/data/logs/sendspin-debug.log)。\n" +
        "开关改动 ≤5 秒生效,无需重启、不中断当前播放;关闭时零开销。",
    },
    {
      key: "prefill_buffer_ms",
      label: "设备缓冲深度(抗卡顿)",
      type: "select",
      default: "3000",
      options: [
        { label: "0.8 秒(关闭预填充,等同旧行为)", value: "800" },
        { label: "1.5 秒", value: "1500" },
        { label: "3 秒(默认)", value: "3000" },
        { label: "5 秒", value: "5000" },
        { label: "10 秒", value: "10000" },
        { label: "15 秒", value: "15000" },
        { label: "20 秒", value: "20000" },
        { label: "25 秒", value: "25000" },
        { label: "30 秒", value: "30000" },
      ],
      help:
        "起播/卡顿恢复后,先把设备缓冲灌到这个水位再按实时速率推 —— 这就是设备能吸收的抖动与停顿窗口,越大越抗卡顿。\n" +
        "**本值是「期望水位」,实际水位还会按设备自己宣告的缓冲容量自动钳制**:服务端读 `client/hello` 里的 `buffer_capacity`(就是 ESPHome 的 `buffer_size`,单位字节,真机实测 1.6MB),乘 0.6 的安全余量后除以实测压缩码率,得到设备装得下的最长秒数,取更小的那个;并打一条日志。\n" +
        "> 真机实测(1.6MB + FLAC 105KB/s)≈ **9 秒**。选 15/20/25/30 秒会被钳到 9 秒 —— **不是档位失效**:实测把设备灌到 100% 后,设备立刻开始逐帧拒收(`Failed to send audio chunk`)并伴随失步,听感就是「卡一卡」。想让高档位真正生效,请在 ESPHome 里调大 `buffer_size`。\n" +
        "**起播延迟不随本值变化**(恒 ≈0.8 秒,由首帧锚点决定);卡顿把缓冲抽干后会自动回补到实际水位。\n" +
        "**进度条/歌词按「实际听到的位置」显示**,已扣除缓冲深度,不随本值偏移。\n" +
        "代价:**切歌间隙 ≈ 实际水位 − 0.8 秒**(曲末要等设备把缓冲播完)—— 档位越高,切歌停顿越明显。\n" +
        "**Web 改完立即生效**(无需重启、不中断当前播放);只在当前这首歌上最多延迟 5 秒生效。",
    },
    // ⚠️ 这里**没有** ESPHome(6053)的开关/密钥输入框,是刻意的 ——
    // ESPHome 每台设备的 api.encryption.key 是各自生成的,一把全局密钥只能连上
    // 一台;而且早期版本「测试连接」取的是「任意一台已连设备的 IP」,填 A 的密钥
    // 却拿 B 的门去试,必然 auth 失败。现改为**每台设备各自配置**:
    // 播放器页 Sendspin 设备行上填自己的密钥 + 测试连接 + 设备音量,
    // 存 sendspin_device_state(clientId → psk/port),见 services/sendspin/deviceState.ts。
  ],
  i18n: {
    en: {
      name: "Sendspin Player",
      description:
        "Turn MusicFlow into a Sendspin Server so Sendspin clients (Xbox, Android speakers, ...) can play the library directly",
      documentation: `### Features
Makes MusicFlow a **Sendspin Server** (port 38927) that Sendspin clients — Xbox, Android cast speakers, etc. — discover over mDNS and connect to for multi-room synchronized playback.

### How it works
1. When enabled, starts the Sendspin WebSocket server (port 38927) and advertises it via mDNS as a \`sendspin-server\`;
2. Sendspin clients connect and pair (PSK / dynamic code / static code);
3. MusicFlow decodes tracks with ffmpeg → PCM and re-encodes for each client (opus / flac / pcm) with sample-accurate multi-room sync;
4. Playback state and group volume are managed per client group.

### Notes
- **Always enabled**: built-in renderers cannot be disabled (2026-11-27). The server holds the listening port + mDNS broadcast;
- Legacy (pre-encryption) clients such as ESPHome/sendspin-cpp are accepted by default (\`allow_legacy_clients\`, mirroring Music Assistant): they play as-is over cleartext, pairing is unavailable for them and LAN traffic can be intercepted;
- Encrypted spec-compliant clients stream after pairing (pairing flows landing progressively).`,
      fields: {
        preferred_codec: {
          label: "Default audio codec",
          help: "Preferred codec for streaming. PCM: no server-side encoding and a plain memcpy on the device — lowest latency, verified stutter-free on ESP32, costs ~1.5 Mbps per player. FLAC: ~1/3 the bandwidth, but the device must decode a 4096-sample frame every 85 ms, which can desync low-end ESP32 boards. Falls back to the other codec if the device does not support the selected one; takes effect on the next track you cast (the stream currently playing is untouched).",
          options: {
            pcm: "PCM (default, zero latency)",
            flac: "FLAC (saves bandwidth)",
          },
        },
        stream_window_seconds: {
          label: "解码窗口上限",
          help: "流式解码恒开(无开关,旧 stream_source 开关已移除)。本项控制滑动窗口保留多少未消费音频(每个正在播放的组一份,约 0.375MB/秒)。歌长 ≤ 本值的曲目自动进入整曲保留:不淘汰、不背压,前后拖动 seek 全程零成本;歌长 > 本值的曲目走滑动窗口,照样正常播完,仅超窗回退/前跳需重建解码(约 1 秒空窗)。默认 30 秒。下一首生效。",
          options: {
            "30": "30 秒(默认,≈11MB)",
            "60": "1 分钟(≈23MB)",
            "120": "2 分钟(≈46MB)",
            "180": "3 分钟(≈69MB)",
            "240": "4 分钟(≈92MB)",
            "300": "5 分钟(≈115MB)",
            "360": "6 分钟(≈138MB)",
            "420": "7 分钟(≈161MB)",
            "480": "8 分钟(≈184MB)",
            "540": "9 分钟(≈207MB)",
            "600": "10 分钟(≈230MB)",
          },
        },
        // 按 ray 要求:该配置项**统一显示中文**(英文界面下同样用中文文案)。
        debug_log: {
          label: "解码调试日志",
          help:
            "排查播放不稳时打开:记录解码链路全部异常与波动事件(ffmpeg 非正常退出/启动失败/推帧中断/背压暂停与恢复/淘汰/seek 重建/起播与结束),每条含精确时间与原因。\n" +
            "日志保留 1 天:文件 DATA_DIR/logs/sendspin-debug.log,超 16MB 轮转、超 24h 自动清理;查看用 GET /rest/sendspin-debug-log(管理员)或直接读文件。开关 ≤5 秒生效,无需重启;关闭时零开销。",
        },
        prefill_buffer_ms: {
          label: "设备缓冲深度(抗卡顿)",
          help:
            "起播/卡顿恢复后,先把设备缓冲灌到这个水位再按实时速率推 —— 这就是设备能吸收的抖动与停顿窗口,越大越抗卡顿。\n" +
            "**本值是「期望水位」,实际水位还会按设备自己宣告的缓冲容量自动钳制**:服务端读 `client/hello` 里的 `buffer_capacity`(就是 ESPHome 的 `buffer_size`,单位字节,真机实测 1.6MB),除以实测压缩码率得到设备装得下的最长秒数,取更小的那个;并提示一条日志。\n" +
            "> 例:设备 1.6MB + FLAC 实测 ≈ 十来秒。此时选 20/25/30 秒会被钳到那个秒数 —— **不是档位失效**,超出部分设备放不下,推过去只会堆在服务端内存并抽干设备缓冲,反而变成「卡一卡」。想让高档位真正生效,请在 ESPHome 里调大 `buffer_size`。\n" +
            "**起播延迟不随本值变化**(恒 ≈0.8 秒,由首帧锚点决定);卡顿把缓冲抽干后会自动回补到实际水位。\n" +
            "**进度条/歌词按「实际听到的位置」显示**,已扣除缓冲深度,不随本值偏移。\n" +
            "代价:**切歌间隙 ≈ 实际水位 − 0.8 秒**(曲末要等设备把缓冲播完)—— 档位越高,切歌停顿越明显。\n" +
            "**Web 改完立即生效**(无需重启、不中断当前播放);只在当前这首歌上最多延迟 5 秒生效。",
          options: {
            "800": "0.8 秒(关闭预填充,等同旧行为)",
            "1500": "1.5 秒",
            "3000": "3 秒(默认)",
            "5000": "5 秒",
            "10000": "10 秒",
            "15000": "15 秒",
            "20000": "20 秒",
            "25000": "25 秒",
            "30000": "30 秒",
          },
        },
      },
    },
  },
  documentation: `### 功能介绍
把 MusicFlow 变成 **Sendspin 服务端**(端口 38927),让 Xbox、Android 音箱等 Sendspin 客户端通过 mDNS 发现并连接,直接播放曲库,支持多房同步。

### 处理逻辑
1. 启用后启动 Sendspin WebSocket 服务(端口 38927),并以 \`sendspin-server\` 类型经 mDNS 广播;
2. Sendspin 客户端连入并按三种配对方式之一完成配对(配对码 / 动态码 / 静态码);
3. 由系统 ffmpeg 解码任意音源 → PCM,再按每个客户端支持的格式独立编码(opus / flac / pcm),按组公共时钟做样本级多房同步;
4. 播放状态与组音量按客户端分组统一管理。

### 说明
- **始终启用**:内置渲染器一律不可停用(2026-11-27 裁决);服务端常驻监听 38927 端口并做 mDNS 广播,无需按需开启;
- 前加密时代客户端(如 ESPHome/sendspin-cpp)默认允许直连(\`allow_legacy_clients\`,对齐 Music Assistant):明文播放,配对不可用,局域网流量可被截获;
- 合规加密客户端需配对后拉流(配对流程分批落地)。`,
};

export const sendspinRendererPlugin: RendererPlugin = {
  manifest: sendspinRendererManifest,
  pipelineChannel: { key: "sendspin", labelKey: "settings.pipeline.channelSendspin", order: 30 },
  /**
   * 播放器工厂(阶段 3 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或 clientId 不在 Sendspin 当前客户端名单中一律返回 null
   * (归属校验读 sendspin/proxy 的同步客户视图,fork 与 in-proc 同源);每次新建,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "sendspin") return null;
    // 未配置 MA：投屏链路整体不启用（播放器页为空，提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (isMaBackend()) {
      // MA 模式：Sendspin 设备由 MA 的 provider 直连，本进程不再有客户端连接；
      // 归属校验改用 MA 设备台账。
      if (!isMaDeviceKnown("sendspin", deviceId)) return null;
      return createMaProtocolPlayer("sendspin", deviceId, {
        // 整曲字节 → `/rest/membuf/:token`（MA shim 按原样拉流，不做改写）。
        // ⚠️ source 模块必须**动态导入**：它们会经 online/index → plugins/builtins，
        // 与插件层初始化形成循环（TDZ: Cannot access 'registered' before initialization，
        // 子进程 ensureChildPluginLayer 会直接失败）。
        mint: async (item, baseUrl) => {
          const [{ resolvePlayableRow, fetchRowBytes }, { registerMemStream }] = await Promise.all([
            import("../../../services/source/resolveAudio.js"),
            import("../../../services/source/bufferedFetch.js"),
          ]);
          const resolved = await resolvePlayableRow(item.songId);
          if (!resolved.row) throw new Error(`无可用音源: ${item.songId} (${resolved.reason})`);
          const bytes = await fetchRowBytes(resolved.row);
          if (!bytes || bytes.length === 0) throw new Error(`读取音源失败: ${item.songId}`);
          const token = registerMemStream(bytes, item.mime || "audio/flac", { songId: item.songId });
          if (!token) throw new Error("membuf 注册失败（内存条数/容量已满）");
          return `${baseUrl.replace(/\/+$/, "")}/rest/membuf/${token}`;
        },
        query: () => ({
          musicflow_sendspin_bit_depth: "16",
          musicflow_sendspin_sample_rate: "48000",
          musicflow_sendspin_channels: "2",
        }),
      });
    }
    if (!isSendspinClientKnown(deviceId)) return null;
    return createSendspinProtocolPlayer(deviceId);
  },
  /** 阶段 5.4 / V19:离线/禁用后不在客户端名单 → offline(只读视图,不探测)。 */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    if (isMaBackend()) {
      const d = listMaDevices("sendspin").find((x) => x.deviceId === deviceId);
      return {
        available: !!d?.available,
        needsSetup: false,
        ...(d?.available ? {} : { setupReason: "offline" }),
        lastError: null,
      };
    }
    const known = isSendspinClientKnown(deviceId);
    return {
      available: known,
      needsSetup: false,
      ...(known ? {} : { setupReason: "offline" }),
      lastError: null,
    };
  },
  async discover() {
    // 未配置 MA：设备发现由 MA 负责，本进程不输出任何设备（播放器页为空）。
    if (!isMaBackend()) return [];
    if (isMaBackend()) {
      return listMaDevices("sendspin").map((d) => ({
        id: d.deviceId,
        name: d.name,
        type: "sendspin",
        available: d.available,
        meta: {},
      }));
    }
    return listSendspinPlayers();
  },

  // ---- 播放器页模块(B3) ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "sendspin",
      titleKey: "groups.sendspinDevices",
      noteKey: isMaBackend() ? "groups.sendspinPageNote" : "groups.maNotConfigured",
      emptyKey: "groups.noSendspinDevices",
      icon: "Speaker",
      order: 40,
      supportsScan: !!ctx?.perms?.use,
      // 6053(ESPHome)连接态由服务端后台维护,页面可见时静默刷新(旧页 20s)。
      pollMs: 20_000,
      layout: "list",
      // 旧页的「添加播放器」属于管理入口(POST /v1/sendspin/dial = adminMiddleware)。
      // 新页默认生效后这个入口随旧页一起下线,等于管理员再也无法手动添加监听中的
      // 播放器 —— 这里按权限下发给管理员,普通账号连按钮都不出现。
      moduleActions: ctx.isAdmin ? [{
        key: "add-dial-target",
        labelKey: "groups.sendspinAdd",
        icon: "Plus",
        dialog: {
          titleKey: "groups.sendspinAdd",
          fields: [
            {
              key: "host",
              labelKey: "groups.sendspinDialHost",
              type: "text",
              required: true,
              maxlength: 253,
              placeholderKey: "groups.sendspinDialPh",
              helpKey: "groups.sendspinDialTip",
            },
            {
              key: "port",
              labelKey: "groups.sendspinDialPort",
              type: "number",
              required: true,
              min: 1,
              max: 65535,
              step: 1,
              defaultValue: 8928,
            },
          ],
        },
        request: {
          method: "POST",
          url: "/v1/sendspin/dial",
          body: { host: "{{host}}", port: "{{port}}" },
        },
        successKey: "groups.sendspinDialStarted",
      }] : [],
    }];
  },
  async playerPageRows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    // MA 模式：本进程不再运行 sendspin server（front 为空），设备行改读 MA 台账。
    if (isMaBackend()) {
      return listMaDevices("sendspin").map((d) => ({
        key: `sendspin:${d.deviceId}`,
        title: d.name || d.deviceId,
        icon: "Speaker",
        available: d.available,
        tags: d.available
          ? [{ textKey: "groups.online", type: "success" as const }]
          : [{ textKey: "groups.offline", type: "warning" as const }],
        actions: [],
      }));
    }
    const { getSendspinFront } = await import("../../../services/sendspin/index.js");
    const srv = getSendspinFront();
    if (!srv) return [];
    const { getDeviceDisabled, getDeviceLastHost, listDisabledDeviceIds, listKnownDeviceIds } =
      await import("../../../services/sendspin/deviceState.js");
    const store: any = (srv as any).pairingStore;
    const live = new Set<string>();
    // 在线拨号连接的 host:port —— 对应的「已记住的拨号目标」不再单独出行。
    const onlineDialKeys = new Set<string>();
    const rows: PlayerPageRow[] = [];
    // 6053 桥接快照(按 host 索引):行内「已连接/未连接」必须反映实际握手结果,
    // 不能只看有没有填密钥。读不到就当未连接,不影响设备行本身。
    const esphomeConnectedByHost = new Map<string, boolean>();
    try {
      const { sendspinEsphomeStatus } = await import("../../../services/sendspin/index.js");
      const st = await sendspinEsphomeStatus();
      for (const d of ((st?.devices ?? []) as any[])) {
        if (d?.host) esphomeConnectedByHost.set(String(d.host), !!d.connected);
      }
    } catch { /* 忽略 */ }
    const build = (dev: {
      clientId: string; name: string; roles?: string[]; legacy?: boolean; paired?: boolean;
      approved?: boolean; disabled?: boolean; host?: string; port?: number; online: boolean;
      esphomeConnected?: boolean;
    }): PlayerPageRow => {
      const cid = dev.clientId;
      const name = dev.name || cid;
      const shortId = cid.length > 12 ? `…${cid.slice(-8)}` : cid;
      const actions: PlayerPageRow["actions"] = [];
      if (ctx.perms.use) {
        // 音频输出(采样率 + 位深):与 DLNA 设备行 / 群组同入口。
        actions.push({
          key: "output",
          labelKey: "groups.outputConfig",
          icon: "SlidersHorizontal",
          component: "audio-output",
          componentProps: { peerIds: [`sendspin:${cid}`], title: name },
        });
        actions.push({
          key: "rename",
          labelKey: "groups.rename",
          icon: "Pencil",
          clientAction: "rename-peer",
          componentProps: { peerId: `sendspin:${cid}` },
        });
        actions.push({
          key: "device-volume",
          labelKey: "groups.sendspinDeviceVolume",
          icon: "Volume2",
          component: "device-volume",
          componentProps: { clientId: cid, name },
        });
        if (!dev.paired && !dev.legacy) {
          actions.push({
            key: "pairing",
            labelKey: "groups.sendspinPair",
            icon: "Pin",
            component: "pairing",
            componentProps: { clientId: cid, name },
          });
        }
      }
      if (ctx.perms.manage) {
        actions.push({
          key: "esphome",
          labelKey: "groups.sendspinEsphomeKey",
          icon: "KeyRound",
          component: "esphome-key",
          componentProps: { clientId: cid, name },
        });
        // 在线设备同样可禁用(旧页一致);离线且未禁用的不显示该按钮。
        if (dev.online || dev.disabled) {
          actions.push({
            key: "disabled",
            labelKey: dev.disabled ? "groups.enable" : "groups.disable",
            icon: "CircleSlash",
            variant: dev.disabled ? "default" : "danger",
            request: { method: "PUT", url: `/v1/sendspin/devices/${encodeURIComponent(cid)}/disabled`, body: { disabled: !dev.disabled } },
            successKey: dev.disabled ? "groups.enabledNamed" : "groups.disabledNamed",
          });
        }
        if (!dev.online) {
          actions.push({
            key: "delete",
            labelKey: "groups.delete",
            icon: "Trash2",
            variant: "danger",
            confirmKey: "groups.sendspinDeleteConfirm",
            request: { method: "DELETE", url: `/v1/sendspin/devices/${encodeURIComponent(cid)}` },
            successKey: "groups.deviceDeleted",
          });
        }
      }
      if (ctx.isAdmin) {
        // 审批 / 撤销审批:只对在线、未配对、非 legacy、未禁用的设备(旧页同判据)。
        if (dev.online && !dev.paired && !dev.legacy && !dev.disabled) {
          actions.push(dev.approved ? {
            key: "unapprove",
            labelKey: "groups.sendspinUnapprove",
            icon: "X",
            request: { method: "POST", url: "/v1/sendspin/approve", body: { clientId: cid, approved: false } },
          } : {
            key: "approve",
            labelKey: "groups.sendspinApprove",
            icon: "Check",
            request: { method: "POST", url: "/v1/sendspin/approve", body: { clientId: cid, approved: true } },
            successKey: "groups.sendspinApproved",
          });
        }
        // 解绑一次只解一层、配对优先(旧页语义):
        //   已配对 → 清配对;否则若被服务端记住拨号目标 → 撤销自动重拨。
        if (dev.paired && !dev.disabled) {
          actions.push({
            key: "unpair",
            labelKey: "groups.sendspinUnpair",
            icon: "Link2Off",
            variant: "danger",
            confirmKey: "groups.sendspinUnpairConfirm",
            request: { method: "POST", url: "/v1/sendspin/unpair", body: { clientId: cid } },
            successKey: "groups.sendspinUnpaired",
          });
        } else if (dev.host) {
          actions.push({
            key: "unbind-target",
            labelKey: "groups.sendspinUnpair",
            icon: "Link2Off",
            variant: "danger",
            confirmKey: "groups.sendspinUnbindTargetConfirm",
            request: {
              method: "DELETE",
              url: "/v1/sendspin/dial-targets",
              body: { host: dev.host, port: dev.port ?? 0 },
            },
            successKey: "groups.sendspinUnbound",
          });
        }
      }
      return {
        key: `sendspin:${cid}`,
        peerId: `sendspin:${cid}`,
        title: name,
        subtitle: dev.online
          ? [shortId, ...(dev.roles ?? [])].filter(Boolean).join(" · ")
          : (dev.host ? `${dev.host}:${dev.port ?? 0}` : shortId),
        icon: "Speaker",
        available: !!dev.online,
        disabled: !!dev.disabled,
        tags: [
          // 三者互斥:已配对 / 明文直连(legacy) / 未配对。
          ...(dev.paired
            ? [{ textKey: "groups.sendspinPaired", type: "success" as const }]
            : dev.legacy
              ? [{ textKey: "groups.sendspinLegacy", type: "info" as const }]
              : [{ textKey: "groups.sendspinUnpaired", type: "info" as const }]),
          // 设备 API(6053)通断:与「怎么连的」并排的独立指示(旧页同款)。
          ...(dev.legacy && dev.online ? [{
            textKey: dev.esphomeConnected ? "groups.sendspinLinkOn" : "groups.sendspinLinkOff",
            type: dev.esphomeConnected ? "success" as const : "info" as const,
          }] : []),
          ...(!dev.paired && !dev.legacy && dev.approved ? [{ textKey: "groups.sendspinApproved", type: "info" as const }] : []),
          ...(dev.online ? [] : [{ textKey: "groups.offline", type: "warning" as const }]),
          ...(dev.disabled ? [{ textKey: "common.disabled", type: "danger" as const }] : []),
        ],
        actions,
      };
    };
    for (const conn of (srv as any).clients.values()) {
      if (!conn.clientId) continue;
      const cid = conn.clientId;
      live.add(cid);
      if (conn.dialed && conn.dialHost) onlineDialKeys.add(`${conn.dialHost}:${conn.dialPort ?? 0}`);
      const rec = store?.getRecord(cid);
      rows.push(build({
        clientId: cid,
        name: conn.name || cid,
        roles: conn.roles,
        legacy: conn.legacy,
        paired: !!rec,
        approved: store?.isApproved(cid) ?? false,
        disabled: getDeviceDisabled(cid),
        online: true,
        // 服务端主动拨出的连接:host/port 就是「已记住的拨号目标」,在线行的
        // 「解绑」据此撤销自动重拨(明文直连 legacy 没有配对记录可解)。
        host: conn.dialed ? String(conn.dialHost || "") : undefined,
        port: conn.dialed ? (Number(conn.dialPort) || 0) : undefined,
        esphomeConnected: esphomeConnectedByHost.get(String(conn.remoteHost || "")) ?? false,
      }));
    }
    const offline = new Map<string, boolean>();
    for (const cid of listKnownDeviceIds()) offline.set(cid, false);
    for (const cid of listDisabledDeviceIds()) offline.set(cid, true);
    for (const [cid, disabled] of offline) {
      if (live.has(cid)) continue;
      rows.push(build({
        clientId: cid,
        name: cid,
        paired: !!store?.getRecord(cid),
        approved: store?.isApproved(cid) ?? false,
        disabled,
        online: false,
      }));
    }
    // ③ 已记住但当前离线的拨号目标(只有 host:port,没有 clientId)。
    // 旧页把它们并入设备列表(连接 / 解绑);新页默认生效后不并 = 这类目标
    // 在界面上完全消失,用户既连不上也删不掉。已经有档案行(设备连过)的按
    // host 去重 —— 删除语义同样是「忘掉该 host 的全部目标」。
    const knownHosts = new Set<string>();
    for (const cid of new Set<string>([...live, ...listKnownDeviceIds(), ...listDisabledDeviceIds()])) {
      try {
        const h = getDeviceLastHost(cid);
        if (h) knownHosts.add(h);
      } catch { /* 档案不可读时按未知处理 */ }
    }
    const { listDialTargets } = await import("../../../services/sendspin/index.js");
    let targets: { host?: string; port?: number }[] = [];
    try {
      targets = await listDialTargets();
    } catch { /* 目标列表不可读 = 本轮不出这些行 */ }
    for (const tg of targets) {
      const host = String(tg?.host || "");
      const port = Number(tg?.port) || 0;
      if (!host || !port) continue;
      if (onlineDialKeys.has(`${host}:${port}`)) continue;
      if (knownHosts.has(host)) continue;
      const targetActions: PlayerPageRow["actions"] = [];
      // 拨号与解绑都是管理员接口(adminMiddleware),不给普通账号下发点了就 403 的按钮。
      if (ctx.isAdmin) {
        targetActions.push({
          key: "reconnect-target",
          labelKey: "groups.sendspinReconnect",
          icon: "RefreshCw",
          request: {
            method: "POST",
            url: "/v1/sendspin/dial",
            body: { host, port },
          },
          successKey: "groups.sendspinDialStarted",
        });
        targetActions.push({
          key: "unbind-target",
          labelKey: "groups.sendspinUnpair",
          icon: "Link2Off",
          variant: "danger",
          confirmKey: "groups.sendspinUnbindTargetConfirm",
          request: {
            method: "DELETE",
            url: "/v1/sendspin/dial-targets",
            body: { host, port },
          },
          successKey: "groups.sendspinUnbound",
        });
      }
      rows.push({
        key: `sendspin:target:${host}:${port}`,
        title: `${host}:${port}`,
        icon: "Speaker",
        available: false,
        tags: [
          { textKey: "groups.sendspinTargetTag", type: "info" },
          { textKey: "groups.offline", type: "warning" },
        ],
        actions: targetActions,
      });
    }
    return rows;
  },
  async playerPageScan() {
    if (!isMaBackend()) return 0;
    return listMaDevices("sendspin").length;
  },
};
