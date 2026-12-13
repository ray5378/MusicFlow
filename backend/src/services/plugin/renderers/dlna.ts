// ==================== DLNA renderer plugin ====================
//
// MA-Only（v5.1.0 起）：本仓不再内置 UPnP AV / SOAP 传输（原 services/dlna/* 已整树
// 删除）。DLNA 设备的发现与推流由 Music Assistant 执行，本插件只是「能力形状」的
// 适配层：设备列表取自 services/ma/dlnaDeviceView.ts，播放走 services/ma/player.ts。
// 其它协议渲染器仍按同一 RendererPlugin 契约实现，无需改核心。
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
  description: "把 Music Assistant 接入的 DLNA/UPnP 设备投影到播放器页；SSDP 发现、SOAP 控制与推流均由 MA 负责，本插件只做设备清单与出流地址适配。",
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
        "Projects DLNA/UPnP devices connected to Music Assistant into the MusicFlow player page; SSDP discovery, SOAP control and streaming are all handled by MA. This plugin only adapts the device list and stream URLs.",
      documentation: `### What this plugin does now
MusicFlow runs on Music Assistant (MA). DLNA discovery (SSDP), SOAP transport control and streaming are executed by **MA's dlna provider**; this process no longer acts as a DLNA media server and no longer sends SOAP commands (the old \`services/dlna/*\` tree was removed in v5.1.0).

This plugin is the adapter between MA's device ledger and the MusicFlow player page:

1. **Device list** — projects MA's DLNA devices into \`discover()\` and the player page rows (name / online / disabled);
2. **Stream URL** — \`createPlayer()\` returns an MA protocol player whose \`mint\` only signs a **stateless URL** \`/rest/membuf/<token>\`. The audio bytes are served by this process on demand; MA pulls the stream and delivers it to the device;
3. **Rescan** — asks MA to run a real SSDP round (wake window), then re-pulls the ledger.

### Notes
- With MA not configured, no devices are listed and the player page stays empty — configure the MA renderer backend plugin first;
- Device management (enable/disable, delete, rename) goes through the protocol-neutral \`/v1/peers/:peerId\` endpoints;
- One DLNA-specific endpoint is kept: \`POST /v1/dlna/stream-url\` mints a token for an unauthenticated \`/rest/dlna/stream/<token>\` URL, used by the **Flutter client** after its own SSDP discovery, for receivers that cannot carry Subsonic auth parameters while pulling the stream;
- The only option is "Large-file direct streaming (DLNA only)", **off by default**: network sources are fully buffered first so preview/truncated files can be detected.`,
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
把 Music Assistant（MA）接入的 DLNA/UPnP 设备（音箱、电视、功放等）投影到 MusicFlow 播放器页。**SSDP 发现、SOAP 控制与推流全部由 MA 的 dlna provider 执行**；本进程不再是 DLNA 媒体服务器、也不再发送 SOAP 指令（原 \`services/dlna/*\` 已于 v5.1.0 整树删除）。

### 处理逻辑
1. **设备清单**：把 MA 台账里的 DLNA 设备投影成播放器页的行（名称 / 在线 / 禁用）；
2. **出流地址**：\`createPlayer()\` 返回 MA 协议播放器，\`mint\` 只铸一枚**无状态签名地址** \`/rest/membuf/<token>\`；**音频字节仍由本进程现取现发**，MA 拉流后推给设备；
3. **重新扫描**：让 MA 跑一轮真实的 SSDP（唤醒窗口），再重拉台账。

### 说明
- 未配置 MA 时不输出任何设备、播放器页为空，请先到「Music Assistant 渲染后端」插件填写地址与 Token；
- 设备的启用/禁用、删除、改名走协议中立的 \`/v1/peers/:peerId\` 端点；
- 保留了一条 DLNA 专属端点 \`POST /v1/dlna/stream-url\`：为 \`/rest/dlna/stream/<token>\` 签发免鉴权流地址，供 **Flutter 客户端**自己做 SSDP 发现后投屏（部分接收端拉流时带不了 Subsonic 的 u/t/s 参数）；
- 唯一选项是「大文件直连（仅 DLNA）」，**默认关闭**：网络源先完整缓冲，才能识别预览/截断文件。`,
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
        // 转码 / DSP / 编码全归 MA 的 output plan。
        // [2026-12-11] 不再透传 `musicflow_dlna_mime`：shim 的 DIDL 覆盖已撤除，
        // MA 直接用 `resolve_stream_url` 生成的 `/flow/.../<player>.<codec>` 扩展名
        // 推导 protocolInfo 的 MIME —— 与官方行为一致。
        mint: (item, baseUrl) => mintStableMemStreamUrl(baseUrl, item.songId),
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
