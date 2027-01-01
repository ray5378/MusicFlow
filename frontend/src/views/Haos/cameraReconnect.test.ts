import { describe, expect, it } from "vitest";
import { cameraReconnectDelayMs, isCameraAuthError } from "./cameraReconnect";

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
