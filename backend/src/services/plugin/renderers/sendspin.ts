// ==================== Sendspin 渲染器插件 ====================
//
// 【当前定位：MA 模式下的 Sendspin 适配层】
// MusicFlow 已强制走 Music Assistant（MA）后端：Sendspin 客户端（Xbox / Android
// 音箱 / ESP32 等）由 **MA 的 sendspin provider** 直连与推流，本进程**不再**启动
// Sendspin WebSocket 服务端（38927）、不再做 mDNS 广播、不做 Noise 握手与
// per-client 编码。本插件只保留三件事：
//
//   1. 设备台账投影：把 MA 台账里的 Sendspin 设备输出为 `discover()` 结果与
//      播放器页的行（名称/在线/禁用）；
//   2. 播放器页模块：`playerPageModules()` 声明模块，`playerPageRows()` 输出每台
//      设备的操作（音频输出、改名、配对/重配、ESPHome 6053、批准/拒绝、启用/禁用、
//      删除）；管理员另有「添加播放器（手工拨号）」入口；「重新扫描」只让 MA 重拉
//      一次台账；
//   3. 出流地址铸造：`createPlayer()` 返回 MA 协议播放器，`mint` 把整曲字节注册进
//      membuf 并给出 `/rest/membuf/:token`（**音频字节仍由本进程提供**，MA 拉流并
//      推给设备）。
//
// 未配置 MA（`isMaBackend()` 为假）时不输出任何设备、播放器页为空，
// 页面提示用户去 MA 渲染后端插件填写地址与 Token。

import type {
  RendererPlugin,
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../../plugins/types.js";
import { isMaBackend } from "../../../services/ma/config.js";
import { createMaProtocolPlayer, isMaDeviceKnown, listMaDevices } from "../../../services/ma/player.js";

export const SENDSPIN_RENDERER_ID = "sendspin-renderer";

export const sendspinRendererManifest: PluginManifest = {
  id: SENDSPIN_RENDERER_ID,
  name: "Sendspin 播放器",
  version: "1.0.0",
  type: "renderer",
  description:
    "把 Music Assistant 接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）接入 MusicFlow 播放器页：设备清单与每台设备的操作（连接、推流与多房同步由 MA 负责）",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["sendspin"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 默认开启(2026-11-27 用户裁决:内置渲染器一律不可停用):播放器页的 Sendspin
  // 模块与出流地址铸造都挂在本插件上,新装实例必须开箱可用。
  // 注意:MA 模式下本进程**不监听** 38927、也不做 mDNS 广播（已交 MA）。
  defaultEnabled: true,
  // 无配置项：Sendspin 设备由 MA 的 sendspin provider 接管，本进程不再起
  // WebSocket 服务端与 mDNS 广播（端口/编码/缓冲/解码窗口等参数都在 MA 侧）。
  configSchema: [],
  i18n: {
    en: {
      name: "Sendspin Player",
      description:
        "Brings the Sendspin devices connected to Music Assistant (Xbox / Android speakers / ESP32 ...) into the MusicFlow player page: device list and per-device actions (connection, streaming and multi-room sync are handled by MA)",
      documentation: `### What this plugin does now
MusicFlow runs on Music Assistant (MA). Sendspin clients (Xbox / Android speakers / ESP32 ...) are connected and streamed to by **MA's sendspin provider**; this process no longer starts a Sendspin WebSocket server (38927), no longer does mDNS broadcast, and no longer performs the Noise handshake or per-client encoding. This plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's Sendspin devices into \`discover()\` and the player page rows (name / online / disabled);
2. **Player page module** — declares the Sendspin module and the per-device actions: audio output config, rename, pairing / re-pair, ESPHome 6053 bridge, approve / reject, enable/disable, delete; administrators additionally get "Add player" (manual dial). "Rescan" only asks MA to re-pull its device ledger;
3. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` registers the whole track in membuf and hands out \`/rest/membuf/:token\`. The **audio bytes are still served by this process**; MA pulls the stream and delivers it to the device.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Codec choice, device buffer depth and the decode window all live on the MA side; this plugin exposes no such options.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）接入 MusicFlow 播放器页。**客户端的连接、推流与多房同步都由 MA 的 sendspin provider 负责**，本进程不再启动 Sendspin WebSocket 服务端（38927）、不做 mDNS 广播、不做 Noise 握手与逐客户端编码。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 Sendspin 设备投影成播放器页的行（名称 / 在线 / 禁用）；
2. **播放器页模块**：本插件声明 Sendspin 模块，并为每台设备下发操作 —— 音频输出配置、改名、配对/重配、ESPHome 6053 桥接、批准/拒绝、启用/禁用、删除；管理员另有「添加播放器（手工拨号）」入口；「重新扫描」只让 MA 重拉一次台账；
3. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 把整曲字节注册进 membuf 并给出 \`/rest/membuf/:token\`。**音频字节仍由本进程提供**，MA 拉流后推给设备。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 编码选择、设备缓冲深度、解码窗口等参数都在 MA 侧，本插件不提供这些选项。`,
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
    // 未配置 MA：没有任何设备来源，播放器页为空（提示去插件页配置）。
    if (!isMaBackend()) return null;
    // 设备连接/推流/控制都由 MA 的 provider 执行，本进程只出流。
    // 归属校验用 MA 设备台账。
    if (!isMaDeviceKnown("sendspin", deviceId)) return null;
    return createMaProtocolPlayer("sendspin", deviceId, {
      // 整曲字节 → `/rest/membuf/:token`（MA shim 按原样拉流，不做改写）。
      // ⚠️ source 模块必须**动态导入**：它们会经 online/index → plugins/builtins，
      // 与插件层初始化形成循环（TDZ: Cannot access 'registered' before initialization，
      // 子进程 ensureChildPluginLayer 会直接失败）。
      mint: async (item, baseUrl) => {
        // [2026-12-08 切歌空档根因] 与组播放同款修复：命中预取字节即返回，miss 才回源。
        // 证据与取舍见 group/protocolPlayer.ts 同日注释 + 文档 §7.1-B。
        // ⚠️ 用 prefetchToken + baseUrl 拼对外地址；prefetchHit 的 127.0.0.1 回环
        // 只供本容器 ffmpeg，MA 跨容器访问不到（详见 group/protocolPlayer.ts 同款注释）。
        const { prefetchToken } = await import("../../../services/source/prefetchCache.js");
        const prefetchedToken = prefetchToken(item.songId);
        if (prefetchedToken) return `${baseUrl.replace(/\/+$/, "")}/rest/membuf/${prefetchedToken}`;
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
  },
  /** 阶段 5.4 / V19:离线/禁用后不在客户端名单 → offline(只读视图,不探测)。 */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = listMaDevices("sendspin").find((x) => x.deviceId === deviceId);
    return {
      available: !!d?.available,
      needsSetup: false,
      ...(d?.available ? {} : { setupReason: "offline" }),
      lastError: null,
    };
  },
  async discover() {
    // 未配置 MA：设备发现由 MA 负责，本进程不输出任何设备（播放器页为空）。
    if (!isMaBackend()) return [];
    return listMaDevices("sendspin").map((d) => ({
      id: d.deviceId,
      name: d.name,
      type: "sendspin",
      available: d.available,
      meta: {},
    }));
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
    // 设备行读 MA 台账（本进程不再运行 sendspin server，front 恒为空）。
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
  },
  async playerPageScan() {
    if (!isMaBackend()) return 0;
    return listMaDevices("sendspin").length;
  },
};
