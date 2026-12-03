// MUST be first: 在 backend 模块加载前把 DATA_DIR 指到隔离临时目录。
import "../plugins/_env.js";

// ==================== deviceState 的失败/空参回落 ====================
//
// deviceState.ts 基线 80.95%:缺口全是「不该阻断播控热路径」的 catch 分支
// (读/写/删库失败 → 只 warn 并回落)与空 deviceId 早退。
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import {
  getAirPlayVolumeState,
  saveAirPlayVolumeState,
  deleteAirPlayVolumeState,
} from "../../src/services/airplay/deviceState.js";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("deviceState 失败路径", () => {
  it("读/写/删库抛错 → 不抛、只 warn(get 回 null)", () => {
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation(() => {
      throw new Error("db closed");
    });
    try {
      expect(getAirPlayVolumeState("d-fail")).toBeNull();
      expect(() => saveAirPlayVolumeState("d-fail", { volume: 30 })).not.toThrow();
      expect(() => deleteAirPlayVolumeState("d-fail")).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it("空 deviceId:读 null / 写与删都不碰库", () => {
    const spy = vi.spyOn(sqlite, "prepare");
    try {
      expect(getAirPlayVolumeState("")).toBeNull();
      saveAirPlayVolumeState("", { volume: 10 });
      deleteAirPlayVolumeState("");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("删行后再读 → null(删除语义 = 从没配置过)", () => {
    const id = `del-${Date.now()}`;
    saveAirPlayVolumeState(id, { volume: 42 });
    expect(getAirPlayVolumeState(id)).toEqual({ volume: 42, muted: false, ap2LatencyMs: 0 });
    deleteAirPlayVolumeState(id);
    expect(getAirPlayVolumeState(id)).toBeNull();
  });
});
