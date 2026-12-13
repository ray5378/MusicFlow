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
//   2. 播放器页模块：`playerPageModules()` 声明模块，`playerPageRows()` 每台设备一行
//      （名称 / 在线），仅下发「重命名 / 显示-隐藏」（走每用户偏好，协议无关）；配对、
//      批准、ESPHome 桥接、手工拨号随 native sendspin server 在 v5.1.0 退役，禁用/删除
//      归 MA（后端对 sendspin 返回 400），音频输出全站下线由 MA 处理；「重新扫描」只让
//      MA 重拉一次台账；
//   3. 出流地址铸造：`createPlayer()` 返回 MA 协议播放器，`mint` 只铸一枚**无状态
//      签名地址** `/rest/membuf/<token>`（同一首歌恒定，跨进程/跨重启有效；
//      **音频字节仍由本进程提供**，在请求时现取，MA 拉流并推给设备）。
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
import { mintStableMemStreamUrl } from "../../../services/source/stableStreamToken.js";

export const SENDSPIN_RENDERER_ID = "sendspin-renderer";

export const sendspinRendererManifest: PluginManifest = {
  id: SENDSPIN_RENDERER_ID,
  name: "Sendspin 播放器",
  version: "1.0.0",
  type: "renderer",
  description:
    "把 Music Assistant 接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）投影到播放器页，展示设备清单；连接、推流与多房同步由 MA 负责。",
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
        "Projects Sendspin devices connected to Music Assistant (Xbox / Android speakers / ESP32 ...) into the MusicFlow player page as a device list; connection, streaming and multi-room sync are handled by MA.",
      documentation: `### What this plugin does now
MusicFlow runs on Music Assistant (MA). Sendspin clients (Xbox / Android speakers / ESP32 ...) are connected and streamed to by **MA's sendspin provider**; this process no longer starts a Sendspin WebSocket server (38927), no longer does mDNS broadcast, and no longer performs the Noise handshake or per-client encoding. This plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's Sendspin devices into \`discover()\` and the player page rows (name / online / disabled);
2. **Player page module** — declares the Sendspin module and projects one row per device (name / online). Each row offers only **rename** and **show/hide** (both per-user prefs, protocol-neutral): pairing, approval, ESPHome bridging and manual dialling went away with the native sendspin server (v5.1.0); disable/delete belong to MA (MF backend returns 400 for sendspin), and audio output is retired site-wide in favour of MA. "Rescan" only asks MA to re-pull its device ledger;
3. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` only signs a **stateless URL** \`/rest/membuf/<token>\` (stable for a given track, valid across processes and restarts, so MA can always re-pull it). The **audio bytes are still served by this process**, fetched on demand (prefetch hit → memory, miss → pull from the source); MA pulls the stream and delivers it to the device.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Codec choice, device buffer depth and the decode window all live on the MA side; this plugin exposes no such options.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）接入 MusicFlow 播放器页。**客户端的连接、推流与多房同步都由 MA 的 sendspin provider 负责**，本进程不再启动 Sendspin WebSocket 服务端（38927）、不做 mDNS 广播、不做 Noise 握手与逐客户端编码。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 Sendspin 设备投影成播放器页的行（名称 / 在线 / 禁用）；
2. **播放器页模块**：本插件声明 Sendspin 模块，每台设备一行（名称 / 在线）；仅提供「重命名」与「显示/隐藏」（均走每用户偏好，协议无关）—— 配对、批准、ESPHome 桥接、手工拨号随 native sendspin server 在 v5.1.0 退役，禁用/删除归 MA（MF 后端对 sendspin 返回 400），音频输出全站下线由 MA 统一处理；「重新扫描」只让 MA 重拉一次台账；
3. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 只铸一枚**无状态签名地址** \`/rest/membuf/<token>\`（同一首歌恒定，跨进程/跨重启有效，MA 随时可重新拉流）。**音频字节仍由本进程提供**，在请求时现取（预取命中 → 内存；miss → 回源）；MA 拉流后推给设备。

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
      // 无状态签名地址 → `/rest/membuf/<token>`（MA shim 按原样拉流，不做改写）。
      // ⚠️ source 模块必须**动态导入**：它们会经 online/index → plugins/builtins，
      // 与插件层初始化形成循环（TDZ: Cannot access 'registered' before initialization，
      // 子进程 ensureChildPluginLayer 会直接失败）。
      mint: (item, baseUrl) => {
        // [2026-12-08 稳定地址] 只铸**无状态签名 URL**，mint 阶段不下载任何字节。
        // 旧实现在这里把整曲取进内存再给随机 token —— 那是进程内表项，MF 一重启就空，
        // 而 MA 把 URL 存进队列项并每 10s 重试 ⇒ 每次重启后恒 403「无法播放」(240 事故)。
        // 现在取字节下沉到 /rest/membuf/:token 请求时(预取命中 → 内存直出；miss → 回源
        // 整曲，单飞去重)，URL 只由 songId 决定 ⇒ 跨重启、跨进程恒定。
        // 详见 services/source/stableStreamToken.ts 顶端注释 + 文档 §7.1-G。
        return mintStableMemStreamUrl(baseUrl, item.songId);
      },
      // [2026-12-11] 不再透传 `musicflow_sendspin_*` 三参数：shim 侧零消费者（早期用它
      // 做格式声明，后改为直接覆盖 `_preferred_format`）。格式协商完全回到官方
      // `_ensure_preferred_format`。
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
      // 台账由 MA 维护;页面可见时静默重拉一次(旧页 20s 轮询的最小化等价)。
      pollMs: 20_000,
      layout: "list",
      // 旧页的「添加播放器」属于管理入口(POST /v1/sendspin/dial = adminMiddleware)。
      // 新页默认生效后这个入口随旧页一起下线,等于管理员再也无法手动添加监听中的
      // 播放器 —— 这里按权限下发给管理员,普通账号连按钮都不出现。
      // [A4 2026-12-10] 「添加播放器(手动 DIAL)」入口随 native sendspin server 退役：
      // POST /v1/sendspin/dial 已删，设备发现与配对归 MA provider。
      moduleActions: [],
    }];
  },
  async playerPageRows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    // 设备行读 MA 台账（本进程不再运行 sendspin server，front 恒为空）。
    // 与 AirPlay/DLNA 行对齐：下发 peerId（壳据此渲染「显示/隐藏」开关）与「重命名」。
    // 改名走 playerStore（每用户偏好，协议无关）。禁用/删除属设备台账，sendspin 归 MA 管，
    // 后端对 sendspin 返回 400，故不下发；音频输出全站下线，由 MA 统一处理。
    return listMaDevices("sendspin").map((d) => {
      const peerId = `sendspin:${d.deviceId}`;
      const actions: PlayerPageRow["actions"] = [];
      if (ctx.perms.use) {
        actions.push({
          key: "rename",
          labelKey: "groups.rename",
          icon: "Pencil",
          clientAction: "rename-peer",
          componentProps: { peerId },
        });
      }
      return {
        key: peerId,
        peerId,
        title: d.name || d.deviceId,
        icon: "Speaker",
        available: d.available,
        tags: d.available
          ? [{ textKey: "groups.online", type: "success" as const }]
          : [{ textKey: "groups.offline", type: "warning" as const }],
        actions,
      };
    });
  },
  async playerPageScan() {
    if (!isMaBackend()) return 0;
    return listMaDevices("sendspin").length;
  },
};
