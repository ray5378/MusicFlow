// ==================== Sendspin 渲染器插件 ====================
//
// 把 Music Assistant（MA）接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）
// 投影到 MusicFlow 播放器页。客户端连接、推流与多房同步由 **MA 的 sendspin provider**
// 执行；本插件是 MA 设备台账与播放器页 / 播放器工厂之间的适配层，职责三件事：
//
//   1. 设备台账投影：把 MA 台账里的 Sendspin 设备输出为 `discover()` 结果与
//      播放器页的行（名称 / 在线）；
//   2. 播放器页模块：`playerPageModules()` 声明模块，`playerPageRows()` 每台设备一行
//      （名称 / 在线），仅下发「重命名」（每用户偏好，协议无关）；「显示/隐藏」由壳按
//      peerId 渲染；台账由 MA 维护，页面可见时按 pollMs 静默重拉；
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
  // 自述归属协议 + 播放器能力位（开放集合）。核心据此筛选 / 查能力，不认插件名。
  protocols: ["sendspin"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 默认开启：内置渲染器不可停用，播放器页的 Sendspin 模块与出流地址铸造都挂在本插件上，
  // 新装实例开箱可用。
  defaultEnabled: true,
  // 无配置项：编码 / 缓冲 / 解码窗口等参数都在 MA 侧配置。
  configSchema: [],
  i18n: {
    en: {
      name: "Sendspin Player",
      description:
        "Projects Sendspin devices connected to Music Assistant (Xbox / Android speakers / ESP32 ...) into the MusicFlow player page as a device list; connection, streaming and multi-room sync are handled by MA.",
      documentation: `### What this plugin does
MusicFlow runs on Music Assistant (MA). Sendspin clients (Xbox / Android speakers / ESP32 ...) are connected and streamed to by **MA's sendspin provider**; this plugin adapts MA's device ledger for the player page:

1. **Device list** — projects MA's Sendspin devices into \`discover()\` and the player page rows (name / online);
2. **Player page module** — declares the Sendspin module and projects one row per device (name / online). Each row offers only **rename** (per-user pref, protocol-neutral); **show/hide** is rendered by the shell from \`peerId\`. The ledger is maintained by MA and silently re-pulled every 20s while the page is visible; disable/delete belong to MA (MF backend returns 400 for sendspin);
3. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` only signs a **stateless URL** \`/rest/membuf/<token>\` (stable for a given track, valid across processes and restarts, so MA can always re-pull it). The **audio bytes are still served by this process**, fetched on demand (prefetch hit → memory, miss → pull from the source); MA pulls the stream and delivers it to the device.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Codec choice, device buffer depth and the decode window all live on the MA side; this plugin exposes no such options.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）接入的 Sendspin 设备（Xbox / Android 音箱 / ESP32 等）投影到 MusicFlow 播放器页。**客户端的连接、推流与多房同步都由 MA 的 sendspin provider 负责**；本插件是 MA 设备台账与播放器页之间的适配层，只负责设备清单与出流地址。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 Sendspin 设备投影成播放器页的行（名称 / 在线）；
2. **播放器页模块**：本插件声明 Sendspin 模块，每台设备一行（名称 / 在线）；仅提供「重命名」（每用户偏好，协议无关），「显示/隐藏」由壳按 peerId 渲染；台账由 MA 维护，页面可见时每 20 秒静默重拉一次；禁用/删除归 MA（MF 后端对 sendspin 返回 400）；
3. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 只铸一枚**无状态签名地址** \`/rest/membuf/<token>\`（同一首歌恒定，跨进程/跨重启有效，MA 随时可重新拉流）。**音频字节仍由本进程提供**，在请求时现取（预取命中 → 内存；miss → 回源）；MA 拉流后推给设备。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 编码选择、设备缓冲深度、解码窗口等参数都在 MA 侧，本插件不提供这些选项。`,
};

export const sendspinRendererPlugin: RendererPlugin = {
  manifest: sendspinRendererManifest,
  pipelineChannel: { key: "sendspin", labelKey: "settings.pipeline.channelSendspin", order: 30 },
  /**
   * 播放器工厂：必须同步返回；协议不匹配、未配置 MA 或 clientId 不在 MA 的 Sendspin
   * 设备台账中一律返回 null（归属校验用 MA 设备台账）；每次调用新建实例，不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "sendspin") return null;
    // 未配置 MA：没有任何设备来源，播放器页为空（提示去插件页配置）。
    if (!isMaBackend()) return null;
    // 设备连接 / 推流 / 控制都由 MA 的 provider 执行，本进程只出流。
    if (!isMaDeviceKnown("sendspin", deviceId)) return null;
    return createMaProtocolPlayer("sendspin", deviceId, {
      mint: (item, baseUrl) => {
        // 默认走无状态签名地址 → `/rest/membuf/<token>`（MA shim 按原样拉流，不做改写）。
        // mint 阶段只签名、不下载字节；音频在请求时现取（预取命中 → 内存；miss → 回源整曲，
        // 单飞去重），URL 只由 songId 决定 ⇒ 跨重启、跨进程恒定，MA 随时可重新拉流。
        // ⚠️ source 模块必须动态导入：它们会经 online/index → plugins/builtins，
        // 与插件层初始化形成循环（TDZ: Cannot access 'registered' before initialization，
        // 子进程 ensureChildPluginLayer 会直接失败）。
        return mintStableMemStreamUrl(baseUrl, item.songId);
      },
    });
  },
  /** 设备健康（只读 MA 台账，不探测）：未配置 MA → ma-not-configured；不在台账/离线 → offline。 */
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

  // ---- 播放器页模块 ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "sendspin",
      titleKey: "groups.sendspinDevices",
      noteKey: isMaBackend() ? "groups.sendspinPageNote" : "groups.maNotConfigured",
      emptyKey: "groups.noSendspinDevices",
      icon: "Speaker",
      order: 40,
      supportsScan: !!ctx?.perms?.use,
      // 台账由 MA 维护；页面可见时静默重拉一次。
      pollMs: 20_000,
      layout: "list",
      // 设备发现与配对归 MA provider，本模块不提供「添加播放器」等模块级动作。
      moduleActions: [],
    }];
  },
  async playerPageRows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    // 设备行读 MA 台账；下发 peerId（壳据此渲染「显示/隐藏」开关）与「重命名」。
    // 改名走 playerStore（每用户偏好，协议无关）。禁用/删除属设备台账，sendspin 归 MA 管，
    // 后端对 sendspin 返回 400，故不下发。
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
    // 设备发现由 MA 负责；这里只回传当前台账数量（不触发网络探测）。
    return listMaDevices("sendspin").length;
  },
};
