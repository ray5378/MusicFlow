// ==================== DLNA renderer plugin ====================
//
// Wraps the existing DLNA adapter (services/dlna/*) as a `renderer` plugin so
// the core can treat device-casting as a capability rather than a hardcoded
// subsystem. The heavy lifting (SSDP discovery, UPnP AV control, queue
// persistence) stays in the dlna package; this plugin is a thin, capability-
// shaped adapter. A Chromecast / AirPlay / Kodi renderer could be added later
// as a separate plugin implementing the same RendererPlugin interface — no core
// change required.
//
// NOTE: the legacy single-track endpoints `/v1/dlna/cast` + `/v1/dlna/enqueue`
// were removed on 2026-12-09 (MA-only). The unified `castToRenderer()`
// dispatcher was removed back in v4.15.15 for the same reason: playback must go
// through QueueController + ProtocolPlayer, never through a "hand the URL to
// the device" path (that bypasses progress / hold / delay handling).

// [A3 2026-12-10] native DLNA 子树删除：设备台账读 deviceRegistry，在线态/陈旧判定
// 走 ma/dlnaDeviceView 的 MA 视图（`listDlnaDevices` 内置陈旧标记）；
// `createDlnaProtocolPlayer`（native SOAP 播放器）随子树删除。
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

// P2-2 MIME 同步:cast 时 DIDL mime 不再查本地表,直接用 resolveDlnaOutput
// (与 /rest/dlna/stream 出流 Content-Type 同一来源,ogg 系回退 mp3)。

export const DLNA_RENDERER_ID = "dlna-renderer";

export const dlnaRendererManifest: PluginManifest = {
  id: DLNA_RENDERER_ID,
  name: "DLNA 渲染器",
  version: "1.0.0",
  type: "renderer",
  description: "通过 DLNA/UPnP 将音乐投屏到局域网内的音箱、电视等播放设备",
  capabilities: ["renderer"],
  // 阶段 5.1/5.2:自述归属协议 + 播放器能力位(开放集合)。核心据此筛选/查能力,不认插件名。
  protocols: ["dlna"],
  playerCapabilities: ["play", "pause", "seek", "volume", "next_previous"],
  defaultEnabled: true,
  // 插件详情弹窗的配置表单完全由 configSchema 驱动(前端零改动)。
  // 2026-10-21:默认关闭「大文件直通」—— 网络源先整曲缓冲,完整性判官(试听/
  // 截断)才能拿到整首字节;需要更快的首字节时用户可在这里手动打开。
  configSchema: [
    {
      key: "largeFileDirect",
      label: "大文件直通（仅 DLNA）",
      type: "switch",
      default: false,
      help:
        "默认关闭：网络源先整曲下载到内存，可判定试听/截断文件，且起播后不受上游抖动影响。" +
        "开启后，已知大小超过 20MB 的歌曲会跳过整曲缓冲直接播放（首字节更快，但会错过完整性判定）；" +
        "仅影响 DLNA 投屏，不影响客户端 / AirPlay 出流。",
    },
  ],
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "DLNA Renderer",
      description:
        "Cast music via DLNA/UPnP to speakers, TVs and other playback devices on the LAN",
      documentation: `### Features
Casts music via DLNA/UPnP to speakers, TVs and other playback devices on the LAN.

### How it works
1. Enables the DLNA media server / renderer endpoints (\`/dlna\` etc.) so DLNA devices can discover MusicFlow as a renderer;
2. Cast requests (from the client / HA integration / queue) are forwarded to the selected DLNA device for playback;
3. Playback state (playing / paused / position / volume) is synced back to the server.

### Notes
- The only option is "Large-file direct streaming (DLNA only)", **off by default**: network sources are fully buffered first so preview/truncated files can be detected;
- Devices appear in the client's cast list once they respond on the LAN.`,
      fields: {
        largeFileDirect: {
          label: "Large-file direct streaming (DLNA only)",
          help:
            "Off by default: network sources are fully buffered first, so preview/truncated files can be judged and playback is immune to upstream jitter. When on, songs known to exceed 20MB skip the whole-song buffer (faster first byte, but no integrity check). DLNA casts only — client/AirPlay streaming is unaffected.",
        },
      },
    },
  },
  documentation: `### 功能介绍
通过 DLNA/UPnP 把音乐投屏到局域网内的音箱、电视、功放等播放设备（renderer 能力）。

### 处理逻辑
1. \`discoverRenderers()\` 通过 SSDP 多播在局域网发现 DLNA 设备，随设备上下线自动增删（Web/HA 里离线设备不显示，重上线自动找回）；
2. 投屏时把音频流地址 + 曲目元数据用 SOAP 控制指令发给设备，由设备自行拉流播放；
3. 播放 / 暂停 / 音量 / 进度等控制指令经 DLNA SOAP 转发；
4. 后端持有每台设备的持久化队列（\`device_queues\`），后端重启或浏览器断开后设备仍可继续播放，重启后可恢复续播。

### 说明
- 需要 host 网络（SSDP 多播要求）；Docker Desktop（macOS/Windows）上多播不可用；
- 多网卡场景设备拉流地址探测错误时，在系统设置填 \`DLNA_BASE_URL\` 覆盖。`,
};

export const dlnaRendererPlugin: RendererPlugin = {
  manifest: dlnaRendererManifest,
  pipelineChannel: { key: "dlna", labelKey: "settings.pipeline.channelDlna", order: 20 },
  /** 音频管道「单设备回退」候选:当前发现的 DLNA 设备(协议参数由核心拼)。 */
  pipelineFallbackDevices() {
    return listDlnaDevices().map((d) => ({ deviceId: d.id, name: d.name || d.id }));
  },
  /**
   * 播放器工厂(阶段 1 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或设备不在 DLNA 发现缓存中一律返回 null
   * (归属校验用 DLNA 自身设备表,禁止盲透传);每次调用新建实例,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "dlna") return null;
    // 未配置 MA：投屏链路整体不启用（播放器页为空，提示去插件页配置）。
    if (!isMaBackend()) return null;
    if (!listDlnaDevices().some((d) => d.id === deviceId)) return null;
    // MA 模式：DLNA 出流仍由本进程的 `/rest/dlna/stream/:token` 提供，
    // 设备控制/DIDL 由 MA 完成；把 MIME 透传给 shim。
    if (isMaBackend()) {
      return createMaProtocolPlayer("dlna", deviceId, {
        // [2026-12-08 稳定地址] MA 会把流地址存进队列项，而 createCastSession 的会话表
        // 在进程内存里 —— MF 一重启就空，MA 每 10s 重试恒 403(240 事故：ffmpeg 报
        // "Error opening input file ... 403 Forbidden"，token 一字不差)。
        // 改无状态签名 URL：同一 (歌, 设备) 恒定；出流时按 songId 现解析音源。
        // 见 services/source/stableStreamToken.ts + 文档 §7.1-G。
        // [B 方案 2026-12-10] 与 AirPlay 同口径：给 MA 原始字节（`/rest/membuf/<签名>`），
        // 转码 / DSP / 编码全归 MA 的 output plan。DIDL 需要的 MIME 仍经 query 的
        // `musicflow_dlna_mime` 传给 shim（shim 只改 DIDL 元数据，不碰流）。
        mint: (item, baseUrl) => mintStableMemStreamUrl(baseUrl, item.songId),
        query: (item) => ({ musicflow_dlna_mime: item.mime || "audio/flac" }),
      });
    }
    // [A3 2026-12-10] 不可达：上面 `!isMaBackend()` 已 early-return。native 播放器已删除。
    return null;
  },
  /** 阶段 5.4 / V19:设备健康(只读发现缓存,不触发网络探测)。 */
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
   * 「重新扫描」：MA 模式下让 MA **真的扫一轮**（shim 唤醒窗口 → 一轮 SSDP），
   * 再重拉台账。旧实现只 `syncNow()`：重拉的是本地台账、不产生任何网络探测，
   * 设备掉线后点它永远没反应（2026-12-08 实测：MUZO 上电后 3m52s 才靠 MA 的
   * 300s SSDP 周期自己回来）。本进程仍然绝不启动 SSDP。
   */
  async scan() {
    if (!isMaBackend()) return 0;
    const { rescanWithWake } = await import("../../../services/ma/wake.js");
    return rescanWithWake("dlna", () => listDlnaDevices().length);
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
    // [A4 2026-12-10] 禁用/删除改走统一台账端点 `/v1/peers/:peerId[/disabled]`
    // （原 `/v1/dlna/devices/:id/disabled|delete` 已随 native 路由退役）。
    return listDlnaDevices()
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
