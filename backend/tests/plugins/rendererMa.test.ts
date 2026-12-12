// ==================== MA 渲染后端插件(只承载配置) ====================
// 三个协议渲染器(airplay / dlna / sendspin)负责把 MA 台账投影成播放器页;
// 本插件只提供「MA 地址 / Token / 控制模式」等配置,discover 恒为空。这里钉住
// manifest 契约,防止有人往 ma.ts 里塞设备发现(会与协议渲染器重复输出)。
import { describe, expect, it } from "vitest";
import {
  MA_RENDERER_ID,
  maRendererManifest,
  maRendererPlugin,
} from "../../src/services/plugin/renderers/ma.js";

describe("MA 渲染后端插件", () => {
  it("manifest:renderer 类型、不声明协议、默认启用", () => {
    expect(maRendererManifest.id).toBe(MA_RENDERER_ID);
    expect(maRendererManifest.type).toBe("renderer");
    expect(maRendererManifest.capabilities).toEqual(["renderer"]);
    expect(maRendererManifest.protocols).toEqual([]);
    expect(maRendererManifest.playerCapabilities).toEqual([]);
    expect(maRendererManifest.defaultEnabled).toBe(true);
  });

  it("manifest:配置项固定十二项(前端表单完全由 configSchema 驱动)", () => {
    expect((maRendererManifest.configSchema ?? []).map((f) => f.key)).toEqual([
      "baseUrl",
      "token",
      "mfSourceUrl",
      "library_sync_artists",
      "library_sync_albums",
      "library_sync_tracks",
      "library_sync_playlists",
      "library_sync_podcasts",
      "library_sync_radios",
      "library_sync_back",
      "control",
      "allowlist",
    ]);
    expect(
      (maRendererManifest.configSchema ?? []).find((f) => f.key === "mfSourceUrl"),
    ).toMatchObject({ required: false, default: "" });
    const syncFields = (maRendererManifest.configSchema ?? []).filter(
      (f) => f.group === "ma-library-sync",
    );
    expect(syncFields).toHaveLength(7);
    expect(syncFields.every((f) => f.type === "switch" && f.default === false)).toBe(true);
  });

  it("discover 恒为空:设备由三个协议渲染器按 MA 台账输出", async () => {
    await expect(maRendererPlugin.discover()).resolves.toEqual([]);
  });
});
