// ==================== DLNA 渲染器插件 ====================
//
// 把 Music Assistant（MA）接入的 DLNA/UPnP 设备（音箱、电视、功放等）投影到
// MusicFlow 播放器页。设备发现（SSDP）、控制（SOAP）与推流全部由 MA 的 dlna
// provider 执行；本插件是 MA 设备台账与播放器页 / 播放器工厂之间的适配层：
//   - 设备清单取自 services/ma/dlnaDeviceView.ts（底层为 deviceRegistry 台账，
//     在线态与陈旧标记由该视图统一给出）；
//   - 播放走 services/ma/player.ts 的 MA 协议播放器；
//   - 出流地址由 services/source/stableStreamToken.ts 铸造无状态签名 URL。
// 播放统一经 QueueController + ProtocolPlayer 编排，不把 URL 直接交给设备，
// 以保证进度 / 保持 / 延迟处理一致。DLNA 与 AirPlay / Sendspin 是并列的适配层，
// 按同一 RendererPlugin 契约实现，互不依赖。
import { deviceDisplayName } from "../../../services/deviceRegistry/dlnaRecords.js";
import { listDlnaDevices } from "../../../services/ma/dlnaDeviceView.js";
import { mintStableMemStreamUrl } from "../../../services/source/stableStreamToken.js";
import { isMaBackend } from "../../../services/ma/config.js";
import { createMaProtocolPlayer } from "../../../services/ma/player.js";
import { canUseRenderer } from "../../../services/access.js";
import type {
  RendererPlugin,
  RendererDevice,
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../../plugins/types.js";

export const DLNA_RENDERER_ID = "dlna-renderer";

export const dlnaRendererManifest: PluginManifest = {
  id: DLNA_RENDERER_ID,
  name: "DLNA 渲染器",
  version: "1.0.0",
  type: "renderer",
  description: "把 Music Assistant 接入的 DLNA/UPnP 设备投影到播放器页；SSDP 发现、SOAP 控制与推流均由 MA 负责，本插件只做设备清单与出流地址适配。",
  capabilities: ["renderer"],
  // 自述归属协议 + 播放器能力位（开放集合）。核心据此筛选 / 查能力，不认插件名。
  protocols: ["dlna"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  defaultEnabled: true,
  // 无配置项：网络源统一先走内存缓存路径，插件列表不显示「配置」按钮，
  // 详情弹窗也不渲染配置表单。
  configSchema: [],
  // 插件侧 i18n 字典：默认文案即中文，故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "DLNA Renderer",
      description:
        "Projects DLNA/UPnP devices connected to Music Assistant into the MusicFlow player page; SSDP discovery, SOAP control and streaming are all handled by MA. This plugin only adapts the device list and stream URLs.",
      documentation: `### What this plugin does
MusicFlow runs on Music Assistant (MA). DLNA discovery (SSDP), SOAP transport control and streaming are executed by **MA's dlna provider**; this plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's DLNA devices into \`discover()\` and the player page rows (name / online / disabled);
2. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` only signs a **stateless URL** \`/rest/membuf/<token>\`. The audio bytes are served by this process on demand; MA pulls the stream and delivers it to the device;
3. **Rescan** — asks MA to run a real SSDP round (wake window), then re-pulls the ledger.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Device management (enable/disable, delete, rename) goes through the protocol-neutral \`/v1/peers/:peerId\` endpoints;
- The DLNA-specific endpoint \`POST /v1/dlna/stream-url\` mints a token for an unauthenticated \`/rest/dlna/stream/<token>\` URL, used by the **Flutter client** after its own SSDP discovery, for receivers that cannot carry Subsonic auth parameters while pulling the stream;
- Network sources on all playback paths (including DLNA) are uniformly buffered in memory first.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）接入的 DLNA/UPnP 设备（音箱、电视、功放等）投影到 MusicFlow 播放器页。**SSDP 发现、SOAP 控制与推流全部由 MA 的 dlna provider 执行**；本插件是 MA 设备台账与播放器页之间的适配层，只负责设备清单与出流地址。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 DLNA 设备投影成播放器页的行（名称 / 在线 / 禁用）；
2. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 只铸一枚**无状态签名地址** \`/rest/membuf/<token>\`；**音频字节仍由本进程现取现发**，MA 拉流后推给设备；
3. **重新扫描**：让 MA 跑一轮真实的 SSDP（唤醒窗口），再重拉台账。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 设备的启用/禁用、删除、改名走协议中立的 \`/v1/peers/:peerId\` 端点；
- DLNA 专属端点 \`POST /v1/dlna/stream-url\`：为 \`/rest/dlna/stream/<token>\` 签发免鉴权流地址，供 **Flutter 客户端**自己做 SSDP 发现后投屏（部分接收端拉流时带不了 Subsonic 的 u/t/s 参数）；
- 所有播放链路（含 DLNA）的网络源统一先走内存缓存路径，不提供大文件直通。`,
};

export const dlnaRendererPlugin: RendererPlugin = {
  manifest: dlnaRendererManifest,
  pipelineChannel: { key: "dlna", labelKey: "settings.pipeline.channelDlna", order: 20 },
  /** 音频管道「单设备回退」候选：当前发现的 DLNA 设备（协议参数由核心拼）。 */
  pipelineFallbackDevices() {
    return listDlnaDevices().map((d) => ({ deviceId: d.id, name: d.name || d.id }));
  },
  /**
   * 播放器工厂：必须同步返回；协议不匹配、未配置 MA 或设备不在 DLNA 台账中
   * 一律返回 null（归属校验用 DLNA 自身设备台账，禁止盲透传）；每次调用新建实例，不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "dlna") return null;
    // 未配置 MA：投屏链路整体不启用（播放器页为空，提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (!listDlnaDevices().some((d) => d.id === deviceId)) return null;
    // MA 模式：设备控制/DIDL 由 MA 完成，本进程只提供出流地址。
    return createMaProtocolPlayer("dlna", deviceId, {
      // 交给 MA 的是原始字节（`/rest/membuf/<签名>`）：解码、转码、DSP 与编码
      // 全归 MA 的 output plan，避免两边重复处理。
      // 地址按 songId 无状态签名，同一（歌, 设备）恒定、跨进程/跨重启有效：
      // MA 会把流地址存进队列项并反复重试，进程内会话表在重启后会失效。
      mint: (item, baseUrl) => mintStableMemStreamUrl(baseUrl, item.songId),
    });
  },
  /**
   * 设备健康（只读设备视图，不触发网络探测；health 查询每 5s 一次）：
   * 未配置 MA → ma-not-configured；台账无此设备 → not-found；禁用 → disabled；离线 → offline。
   */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = listDlnaDevices().find((x) => x.id === deviceId);
    if (!d) return { available: false, needsSetup: false, setupReason: "not-found", lastError: null };
    if (d.disabled) return { available: false, needsSetup: false, setupReason: "disabled", lastError: null };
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
    return listDlnaDevices().map((d) => ({
      id: d.id,
      name: deviceDisplayName(d),
      type: "dlna",
      available: d.available,
      meta: {
        manufacturer: d.manufacturer,
        model: d.model,
        hasVolumeControl: !!d.renderingControlUrl,
        alias: d.alias || "",
      },
    }));
  },
  /**
   * 「重新扫描」：让 MA 真的扫一轮（shim 唤醒窗口 → 一轮 SSDP），再重拉台账。
   * 只重拉本地台账不会产生网络探测，设备掉线后点它不会有反应，因此必须触发 MA 侧扫描；
   * 本进程不启动 SSDP。
   */
  async scan() {
    if (!isMaBackend()) return 0;
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("dlna", () => listDlnaDevices().length);
  },

  // ---- 播放器页模块：协议数据在本插件归一化，壳只认 DTO ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "dlna",
      titleKey: "groups.dlnaDevices",
      noteKey: isMaBackend() ? undefined : "groups.maNotConfigured",
      emptyKey: "groups.noDlnaDevices",
      icon: "Monitor",
      order: 20,
      // 扫描需要 renderer.use 权限；无权限时不下发扫描按钮，避免点击必 403。
      supportsScan: !!ctx?.perms?.use,
      layout: "list",
      moduleActions: [],
    }];
  },
  playerPageRows(_moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    // 禁用 / 删除走统一台账端点 `/v1/peers/:peerId[/disabled]`。
    return listDlnaDevices()
      .filter((d) => ctx.isAdmin || (!d.disabled && canUseRenderer(ctx.userId, false, `dlna:${d.id}`)))
      .map((d) => {
        const name = deviceDisplayName(d);
        const peerId = `dlna:${d.id}`;
        const actions: PlayerPageRow["actions"] = [];
        if (ctx.perms.use) {
          // 改名是每用户显示名（playerPrefs），不写全局设备 alias。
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
          title: name,
          subtitle: d.manufacturer || d.model || "",
          icon: "Monitor",
          available: !!d.available,
          disabled: !!d.disabled,
          renamed: !!d.alias,
          tags: [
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
    // 播放器页的「扫描」与 `scan()` 同一条链路：shim 唤醒窗口 → 一轮 SSDP → 重拉台账。
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("dlna", () => listDlnaDevices().length);
  },
};
