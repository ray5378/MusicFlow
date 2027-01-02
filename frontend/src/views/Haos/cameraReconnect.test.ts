import { describe, expect, it } from "vitest";
import {
  CAMERA_SNAPSHOT_INTERVAL_MS,
  CAMERA_WEBRTC_FIRST_FRAME_TIMEOUT_MS,
  cameraReconnectDelayMs,
  canUseWebRtcPlayer,
  isCameraAuthError,
  supportsWebRtcStream,
} from "./cameraReconnect";
import { cameraStreamUrl } from "./cameraUrls";

describe("cameraReconnectDelayMs", () => {
  it("3/6/12/24/30s 指数退避，超出档位维持 30s 慢探活", () => {
    expect(cameraReconnectDelayMs(0)).toBe(3000);
    expect(cameraReconnectDelayMs(1)).toBe(6000);
    expect(cameraReconnectDelayMs(2)).toBe(12000);
    expect(cameraReconnectDelayMs(3)).toBe(24000);
    expect(cameraReconnectDelayMs(4)).toBe(30000);
    expect(cameraReconnectDelayMs(9)).toBe(30000);
    expect(cameraReconnectDelayMs(-1)).toBe(3000);
  });

  it("jitter 限定 ±0.2，用于多卡错峰", () => {
    expect(cameraReconnectDelayMs(0, 0.2)).toBe(3600);
    expect(cameraReconnectDelayMs(0, -0.2)).toBe(2400);
    expect(cameraReconnectDelayMs(2, 0.5)).toBe(14400);
    expect(cameraReconnectDelayMs(2, -0.5)).toBe(9600);
  });
});

describe("isCameraAuthError", () => {
  it("识别 401 响应码与错误详情", () => {
    expect(isCameraAuthError({ response: { code: 401 } })).toBe(true);
    expect(isCameraAuthError({ details: "HTTP 401 Unauthorized" })).toBe(true);
  });

  it("普通网络错误不判为鉴权失效", () => {
    expect(isCameraAuthError({ details: "networkError" })).toBe(false);
    expect(isCameraAuthError(undefined)).toBe(false);
  });
});

describe("WebRTC 升级能力判定(对齐 HA camera/capabilities)", () => {
  it("frontend_stream_types 含 web_rtc 才支持升级", () => {
    expect(supportsWebRtcStream(["web_rtc", "hls"])).toBe(true);
    expect(supportsWebRtcStream(["hls"])).toBe(false);
    expect(supportsWebRtcStream([])).toBe(false);
    expect(supportsWebRtcStream(null)).toBe(false);
    expect(supportsWebRtcStream(undefined)).toBe(false);
  });

  it("浏览器侧以 RTCPeerConnection 存在与否判定", () => {
    // Node 测试环境无 RTCPeerConnection,与真实浏览器(恒 true)互补。
    expect(canUseWebRtcPlayer()).toBe(false);
  });

  it("首帧超时与 PoC 实测口径一致(12s 远大于实测 856ms)", () => {
    expect(CAMERA_WEBRTC_FIRST_FRAME_TIMEOUT_MS).toBe(12000);
  });

  it("快照轮询间隔对齐 HA 前端 hui-image.ts UPDATE_INTERVAL = 10000", () => {
    expect(CAMERA_SNAPSHOT_INTERVAL_MS).toBe(10000);
  });
});

describe("cameraStreamUrl(media-ticket 鉴权)", () => {
  it("带 media-ticket 时追加 token query,消除 hls.js 子清单 401 空转", () => {
    expect(cameraStreamUrl("camera.men_kou_substream", "tk 1")).toBe(
      "/rest/api/v1/haos/camera/camera.men_kou_substream/hls/master.m3u8?token=tk%201",
    );
    expect(cameraStreamUrl("camera.men_kou_substream")).toBe(
      "/rest/api/v1/haos/camera/camera.men_kou_substream/hls/master.m3u8",
    );
  });
});
