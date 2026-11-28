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
// NOTE: the proven /v1/dlna/cast endpoint calls castToDevice() directly (it
// needs the request-derived LAN base URL for the stream). The unified
// `castToRenderer()` dispatcher was removed in v4.15.15 - playback must go
// through QueueController + ProtocolPlayer, never through a "hand the URL to
// the device" path (that bypasses progress / hold / delay handling).

import {
  getCachedDevices,
  castToDevice,
  getEffectiveBaseUrl,
  deviceDisplayName,
  createDlnaProtocolPlayer,
} from "../../../services/dlna/control.js";
import { markStaleDevices } from "../../../services/dlna/discovery.js";
import { db } from "../../../db/index.js";
import { songs } from "../../../db/schema.js";
import { eq } from "drizzle-orm";
import type { RendererPlugin, RendererDevice, PluginManifest } from "../../../plugins/types.js";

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
  /**
   * 播放器工厂(阶段 1 起,见 renderer-plugin-migration-plan §2.7a):
   * 必须同步返回;协议不匹配、或设备不在 DLNA 发现缓存中一律返回 null
   * (归属校验用 DLNA 自身设备表,禁止盲透传);每次调用新建实例,不缓存。
   */
  createPlayer(protocol, deviceId: string) {
    if (protocol !== "dlna") return null;
    if (!getCachedDevices().some((d) => d.id === deviceId)) return null;
    return createDlnaProtocolPlayer(deviceId);
  },
  /** 阶段 5.4 / V19:设备健康(只读发现缓存,不触发网络探测)。 */
  getDeviceHealth(deviceId: string) {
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
  async cast(deviceId: string, songId: string) {
    const baseUrl = getEffectiveBaseUrl();
    if (!baseUrl) throw new Error("未确定 DLNA 流地址(请先进行一次投屏或设置 DLNA_BASE_URL)");
    const song: any = db.select().from(songs).where(eq(songs.id, songId)).get();
    if (!song) throw new Error("歌曲不存在");
    // P2-2 MIME 同步:DIDL mime 必须等于出流实际格式(resolveDlnaOutput,ogg 系回退 mp3)。
    const { resolveDlnaOutput } = await import("../../../services/audio/pipeline.js");
    return castToDevice({
      deviceId,
      songId,
      title: song.title || "未知",
      artist: song.artist || undefined,
      album: song.album || undefined,
      mime: resolveDlnaOutput(song.suffix).mime,
      baseUrl,
      coverArt: song.coverArt || undefined,
    });
  },
  async control(deviceId: string, action: string, payload?: any) {
    const { playDevice, pauseDevice, stopDevice, seekDevice, setDeviceVolume } = await import("../../../services/dlna/control.js");
    switch (action) {
      case "play": return playDevice(deviceId);
      case "pause": return pauseDevice(deviceId);
      case "stop": return stopDevice(deviceId);
      case "seek": return seekDevice(deviceId, payload?.seconds ?? 0);
      case "volume": return setDeviceVolume(deviceId, payload?.volume ?? 0);
      default: throw new Error(`不支持的渲染器操作: ${action}`);
    }
  },
};
