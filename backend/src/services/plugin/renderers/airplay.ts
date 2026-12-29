// ==================== AirPlay (RAOP) 渲染器插件 ====================
//
// 把 Music Assistant（MA）接入的 AirPlay 设备投影到 MusicFlow 播放器页。
// 设备的发现、配对、加密、推流与多房同步全部由 MA 的 airplay provider 执行；
// 本插件是 MA 设备台账与播放器页 / 播放器工厂之间的适配层：
//   - 设备清单取自 services/ma/airplayDeviceView.ts；
//   - 播放走 services/ma/player.ts 的 MA 协议播放器；
//   - 出流地址由 services/source/stableStreamToken.ts 铸造无状态签名 URL。
// 本文件不实现 RTSP / RTP / ALAC 协议栈。DLNA / Sendspin 是并列的适配层，互不依赖。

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
  description: "把 Music Assistant 接入的 AirPlay 设备投影到播放器页；发现、配对、加密、推流与多房同步均由 MA 负责，本插件只做设备清单与出流地址适配。",
  capabilities: ["renderer"],
  // 自述归属协议 + 播放器能力位（开放集合）。核心据此筛选 / 查能力，不认插件名。
  protocols: ["airplay"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  // 内置渲染器不可停用：随进程启动常驻，停机函数只由进程停机路径调用。
  defaultEnabled: true,
  configSchema: [],
  // 插件侧 i18n 字典：默认文案即中文，故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "AirPlay Renderer",
      description:
        "Projects AirPlay devices connected to Music Assistant into the MusicFlow player page; discovery, pairing, encryption, streaming and multi-room sync are all handled by MA. This plugin only adapts the device list and stream URLs.",
      documentation: `### What this plugin does
MusicFlow runs on Music Assistant (MA). AirPlay discovery, pairing, encryption, streaming and multi-room sync are executed by **MA's airplay provider**; this plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's AirPlay devices into \`discover()\` and the player page rows (name / online / disabled);
2. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` only signs a **stateless URL** \`/rest/membuf/<token>\` (stable for a given track, valid across processes and restarts). The audio bytes are served by this process, fetched on demand; MA pulls the stream and delivers it to the device;
3. **Rescan** — asks MA to probe the devices once (wake window → per-device query + TCP liveness), then re-pulls the ledger. This process does not start an mDNS browser.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Device management (enable/disable, delete, rename) goes through the protocol-neutral \`/v1/peers/:peerId\` endpoints;
- AP2 pairing, jitter-buffer depth, encryption mode, RAOP password and hires switching are **MA provider settings**, edited in MA rather than here;
- Sample rate and codec are decided by MA's output plan; this plugin exposes no such options.`,
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）接入的 AirPlay 设备（AirPlay 音箱、电视、回音壁等）投影到 MusicFlow 播放器页。**发现、配对、加密、推流与多房同步全部由 MA 的 airplay provider 执行**；本插件是 MA 设备台账与播放器页之间的适配层，只负责设备清单与出流地址。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 AirPlay 设备投影成播放器页的行（名称 / 在线 / 禁用）；
2. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 只铸一枚**无状态签名地址** \`/rest/membuf/<token>\`（同一首歌恒定，跨进程/跨重启有效）。**音频字节仍由本进程提供**，在请求时现取；MA 拉流后推给设备；
3. **重新扫描**：让 MA **真的查一轮**（唤醒窗口 → 逐台定向查询 + TCP 探活），再重拉台账。本进程不启动 mDNS 浏览器。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 设备的启用/禁用、删除、改名走协议中立的 \`/v1/peers/:peerId\` 端点；
- AP2 配对、抖动缓冲深度、加密模式、RAOP 密码、hires 等旋钮都是 **MA provider 的配置项**，请在 MA 侧调整；
- 采样率与编码由 MA 的 output plan 决定，本插件不提供这些选项。`,
};

export const airplayRendererPlugin: RendererPlugin = {
  manifest: airplayRendererManifest,
  pipelineChannel: { key: "airplay", labelKey: "settings.pipeline.channelAirplay", order: 40 },
  /**
   * 播放器工厂：必须同步返回；协议不匹配、未配置 MA 或设备不在 AirPlay 台账中
   * 一律返回 null（归属校验用 AirPlay 自身设备台账，禁止盲透传）；每次调用新建实例，不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "airplay") return null;
    // 未配置 MA：投屏链路整体不启用（播放器页为空，提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (!hasAirPlayDevice(deviceId)) return null;
    // MA 模式：设备发现 / 推流 / 控制都由 MA 执行，本进程只提供出流 URL。
    return createMaProtocolPlayer("airplay", deviceId, {
      // 交给 MA 的是原始字节（`/rest/membuf/<签名>`）：MF 只交付源字节，
      // 解码 / 音色 / 编码全部由 MA 的 output plan 负责，避免两边重复处理。
      mint: (item, baseUrl) => mintStableMemStreamUrl(baseUrl, item.songId),
    });
  },
  /**
   * 设备健康（只读设备视图，不发起网络探测；health 查询每 5s 一次）：
   * 未配置 MA → ma-not-configured；台账无此设备 → not-found；禁用 → disabled；
   * 台账不在线 → offline；其余 available=true、needsSetup=false。
   * 配对 / 加密归 MA provider，本插件不设「待配对」准备项。
   */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = listAirPlayDevices().find((x) => x.id === deviceId);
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
    return listAirPlayDevices().map((d) => ({
      id: d.id,
      name: d.name,
      type: "airplay",
      available: d.available,
      meta: {
        // TXT manufacturer/model 优先，其次 am；都没有才回落协议占位。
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
   * 「重新扫描」：让 MA 真的查一轮（shim 唤醒窗口 → 逐台定向 mDNS 查询 + TCP 探活），
   * 再重拉台账。只重拉本地台账不会产生网络探测，设备掉电再上电后无法靠它恢复；
   * 本进程不启动 mDNS 浏览器。
   */
  async scan() {
    if (!isMaBackend()) return 0;
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("airplay", () => listAirPlayDevices().length);
  },

  // ---- 播放器页模块 ----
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
    // AP2 配对、缓冲、加密、RAOP 密码、传输模式、hires 等参数在 MA provider 侧配置；
    // 本页只提供协议无关的「改名 / 禁用 / 删除」，禁用与删除走统一台账端点
    // `/v1/peers/:peerId[/disabled]`。
    return listAirPlayDevices()
      .filter((d) => ctx.isAdmin || (!d.disabled && canUseRenderer(ctx.userId, false, `airplay:${d.id}`)))
      .map((d) => {
        const peerId = `airplay:${d.id}`;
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
