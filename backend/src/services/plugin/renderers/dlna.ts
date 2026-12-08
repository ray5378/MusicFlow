// ==================== DLNA 渲染器插件 ====================
//
// 【当前定位：MA 模式下的 DLNA 适配层】
// MusicFlow 已强制走 Music Assistant（MA）后端：DLNA 设备的发现、SOAP 控制、
// 队列与进度时间线全部由 MA 负责。本插件不再做任何原生 DLNA 推流/发现，
// 只保留三件事：
//
//   1. 设备台账投影：把 MA 同步回来的 DLNA 设备（devices.syncSink）输出为
//      `discover()` 结果与播放器页的行（名称/厂商/在线/禁用/别名）；
//   2. 播放器页模块：`playerPageModules()` 声明模块（标题/图标/扫描权限），
//      `playerPageRows()` 输出每台设备的操作（音频输出、改名、启用/禁用、删除）；
//      「重新扫描」只是让 MA 重拉一次台账（`getMaDeviceSync().syncNow()`），
//      本进程绝不启动 SSDP。
//   3. 出流地址铸造：`createPlayer()` 返回 MA 协议播放器，`mint` 委托给
//      `/rest/dlna/stream/:token`（**音频字节仍由本进程提供**，MA 只做设备侧
//      控制与时间线）。因此「大文件直通」这个开关仍在本插件里，且仍然有效。
//
// 未配置 MA（`isMaBackend()` 为假）时不输出任何设备、播放器页为空，
// 页面提示用户去 MA 渲染后端插件填写地址与 Token。

import {
  getCachedDevices,
  deviceDisplayName,
  createCastSession,
} from "../../../services/dlna/control.js";
import { markStaleDevices } from "../../../services/dlna/discovery.js";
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

// P2-2 MIME 同步:cast 时 DIDL mime 不再查本地表,直接用 resolveDlnaOutput
// (与 /rest/dlna/stream 出流 Content-Type 同一来源,ogg 系回退 mp3)。

export const DLNA_RENDERER_ID = "dlna-renderer";

export const dlnaRendererManifest: PluginManifest = {
  id: DLNA_RENDERER_ID,
  name: "DLNA 渲染器",
  version: "1.1.0",
  type: "renderer",
  // 描述按当前真实职责写：这是 MA 台账的 DLNA 投影 + 出流地址提供者，
  // 不是一台自己-discovery/自己推流的 DLNA 栈。
  description:
    "把 Music Assistant 发现到的 DLNA 设备接入 MusicFlow 播放器页：设备清单、每台设备的操作，以及 DLNA 出流地址（发现与控制由 MA 负责）",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["dlna"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  defaultEnabled: true,
  // 配置表单完全由 configSchema 驱动（前端零改动）。
  // 当前只剩一项，且它确实仍在本进程生效：DLNA 出流的字节由
  // `/rest/dlna/stream/:token` 提供，那条链路读到这个开关。
  // 2026-10-21:默认关闭「大文件直通」—— 网络源先整曲缓冲,完整性判官(试听/
  // 截断)才能拿到整首字节;需要更快的首字节时用户可在这里手动打开。
  configSchema: [
    {
      key: "largeFileDirect",
      label: "大文件直通（仅 DLNA 出流）",
      type: "switch",
      default: false,
      help:
        "默认关闭：网络源先整曲下载到内存，可判定试听/截断文件，且起播后不受上游抖动影响。" +
        "开启后，已知大小超过 20MB 的歌曲会跳过整曲缓冲直接播放（首字节更快，但会错过完整性判定）；" +
        "只影响 DLNA 出流，不影响客户端 / AirPlay 出流。",
    },
  ],
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "DLNA Renderer",
      description:
        "Brings the DLNA devices discovered by Music Assistant into the MusicFlow player page: device list, per-device actions, and the DLNA stream URL (discovery and control are handled by MA)",
      documentation: `### What this plugin does now
MusicFlow runs on Music Assistant (MA). All DLNA work — device discovery, SOAP control, queue and progress timeline — is done by MA. This plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's DLNA devices into \`discover()\` and the player page rows (name / manufacturer / online / disabled / alias);
2. **Player page module** — declares the DLNA module and the per-device actions: audio output config, rename (per-user display name), enable/disable, delete offline devices. "Rescan" only asks MA to re-pull its device ledger; this process never starts SSDP;
3. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` delegates to \`/rest/dlna/stream/:token\`. The **audio bytes are still served by this process**; MA handles device-side control and the shared timeline.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- The only option, "Large-file direct streaming", **off by default**: network sources are fully buffered first so preview/truncated files can be detected. When on, songs known to exceed 20MB skip the whole-song buffer (faster first byte, no integrity check). It affects the DLNA stream only.`,
      fields: {
        largeFileDirect: {
          label: "Large-file direct streaming (DLNA stream only)",
          help:
            "Off by default: network sources are fully buffered first, so preview/truncated files can be judged and playback is immune to upstream jitter. When on, songs known to exceed 20MB skip the whole-song buffer (faster first byte, no integrity check). DLNA stream only — the client / AirPlay streams are unaffected.",
        },
      },
    },
  },
  documentation: `### 功能介绍
把 Music Assistant（MA）发现到的 DLNA 设备接入 MusicFlow 播放器页，并提供 DLNA 出流地址。**设备的发现、控制、队列与进度时间线都由 MA 负责**，本插件不做原生 DLNA 发现与推流。

### 处理逻辑
1. **设备清单**：把 MA 同步回来的 DLNA 设备投影成播放器页的行（名称 / 厂商 / 在线 / 禁用 / 改名状态）；
2. **播放器页模块**：本插件声明 DLNA 模块，并为每台设备下发操作 —— 音频输出配置、改名（每用户显示名，不写全局设备别名）、启用/禁用、离线设备删除；「重新扫描」只是让 MA 重拉一次台账（\`getMaDeviceSync().syncNow()\`），本进程绝不启动 SSDP；
3. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 委托给 \`/rest/dlna/stream/:token\`。**音频字节仍由本进程提供**，MA 只负责设备侧控制与时间线。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 唯一配置项「大文件直通」**默认关闭**：网络源先整曲缓冲，才能判定试听/截断文件；开启后已知超过 20MB 的歌曲跳过整曲缓冲（首字节更快，但失去完整性判定）。该开关只影响 DLNA 出流。`,
};

export const dlnaRendererPlugin: RendererPlugin = {
  manifest: dlnaRendererManifest,
  pipelineChannel: { key: "dlna", labelKey: "settings.pipeline.channelDlna", order: 20 },
  /** 音频管道「单设备回退」候选:当前发现的 DLNA 设备(协议参数由核心拼)。 */
  pipelineFallbackDevices() {
    return getCachedDevices().map((d) => ({ deviceId: d.id, name: d.name || d.id }));
  },
  /**
   * 播放器工厂(阶段 1 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或设备不在 DLNA 发现缓存中一律返回 null
   * (归属校验用 DLNA 自身设备表,禁止盲透传);每次调用新建实例,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "dlna") return null;
    // 未配置 MA：没有任何设备来源，播放器页为空（提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (!getCachedDevices().some((d) => d.id === deviceId)) return null;
    // 设备控制/DIDL 由 MA 完成，本进程只出流（mint 到
    // `/rest/dlna/stream/:token`）并把 MIME 透传给 shim。
    return createMaProtocolPlayer("dlna", deviceId, {
      mint: (item, baseUrl) => createCastSession(item.songId, deviceId, baseUrl).streamUrl,
      query: (item) => ({ musicflow_dlna_mime: item.mime || "audio/flac" }),
    });
  },
  /** 阶段 5.4 / V19:设备健康(只读发现缓存,不触发网络探测)。 */
  getDeviceHealth(deviceId: string) {
    if (!isMaBackend()) {
      return { available: false, needsSetup: false, setupReason: "ma-not-configured", lastError: null };
    }
    const d = getCachedDevices().find((x) => x.id === deviceId);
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
    return markStaleDevices(getCachedDevices()).map((d) => ({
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
  /** 「重新扫描」：MA 模式下只让 MA 重拉一次台账，绝不启动本进程 SSDP。 */
  async scan() {
    if (!isMaBackend()) return 0;
    const { getMaDeviceSync } = await import("../../../services/ma/runtime.js");
    await getMaDeviceSync()?.syncNow();
    return getCachedDevices().length;
  },

  // ---- 播放器页模块(B3):协议数据在本插件归一化,壳只认 DTO ----
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "dlna",
      titleKey: "groups.dlnaDevices",
      noteKey: isMaBackend() ? undefined : "groups.maNotConfigured",
      emptyKey: "groups.noDlnaDevices",
      icon: "Monitor",
      order: 20,
      // 扫描与 /v1/dlna/scan 同权限(renderer.use);无权限不显示点了必 403 的按钮。
      supportsScan: !!ctx?.perms?.use,
      layout: "list",
      moduleActions: [],
    }];
  },
  playerPageRows(_moduleId: string, ctx: PlayerPageContext): PlayerPageRow[] {
    // 未配置 MA：不输出任何行（播放器页保持为空）。
    if (!isMaBackend()) return [];
    return getCachedDevices()
      .filter((d) => ctx.isAdmin || (!d.disabled && canUseRenderer(ctx.userId, false, `dlna:${d.id}`)))
      .map((d) => {
        const name = deviceDisplayName(d);
        const peerId = `dlna:${d.id}`;
        const actions: PlayerPageRow["actions"] = [];
        if (ctx.perms.use) {
          actions.push({
            key: "output",
            labelKey: "groups.outputConfig",
            icon: "SlidersHorizontal",
            component: "audio-output",
            componentProps: { peerIds: [peerId], title: name },
          });
          // 与旧页一致:改名是**每用户显示名**(playerPrefs),不写全局设备 alias。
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
            request: { method: "PUT", url: `/v1/dlna/devices/${encodeURIComponent(d.id)}/disabled`, body: { disabled: !d.disabled } },
            successKey: d.disabled ? "groups.enabledNamed" : "groups.disabledNamed",
          });
          if (!d.available) {
            actions.push({
              key: "delete",
              labelKey: "groups.delete",
              icon: "Trash2",
              variant: "danger",
              confirmKey: "groups.deleteDeviceConfirm",
              request: { method: "DELETE", url: `/v1/dlna/devices/${encodeURIComponent(d.id)}` },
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
    const { getMaDeviceSync } = await import("../../../services/ma/runtime.js");
    await getMaDeviceSync()?.syncNow();
    return getCachedDevices().length;
  },
};
