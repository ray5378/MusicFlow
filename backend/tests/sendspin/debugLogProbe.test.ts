// P4-c④ 收尾回归守卫:debugLog(中立层)改为经注入探针读插件配置,
// 不再反向 import sendspin/index.js(P4-b' 遗漏,曾阻塞 P4-d 整删子树)。
// - 注册探针 → refresh 跟随返回值(开/关),5s 缓存内改值不生效;
// - 未注册探针 → refresh 保持现状态(等价原 catch 路径,MA-only/子树删除后形态)。
// 每个用例 vi.resetModules() 取全新模块实例——debugLog 是有状态单例。
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let tmp = "";

beforeEach(() => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mf-dbgprobe-"));
  process.env.DATA_DIR = tmp;
});

afterEach(() => {
  delete process.env.DATA_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("debugLog 配置探针(依赖倒置)", () => {
  it("注册探针后 refresh 跟随配置:开→启用并记录 state 事件", async () => {
    const dbg = await import("../../src/services/protocol/debugLog.js");
    expect(dbg.isSendspinDebugEnabled()).toBe(false);
    dbg.setSendspinDebugConfigProbe(() => true);
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
    const snap = dbg.getSendspinDebugSnapshot();
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0].kind).toBe("debug_log.state");
    expect(snap.entries[0].msg).toContain("已开启");
  });

  it("注册探针后 5s 缓存内改值不生效(同原缓存口径)", async () => {
    const dbg = await import("../../src/services/protocol/debugLog.js");
    let flag = true;
    dbg.setSendspinDebugConfigProbe(() => flag);
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
    flag = false;
    await dbg.refreshSendspinDebugEnabled(); // 命中 5s 缓存,直接返回
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
  });

  it("注册探针返回 false → 关闭(关闭态 record 为 no-op,无 state 事件——沿用原实现语义)", async () => {
    const dbg = await import("../../src/services/protocol/debugLog.js");
    dbg.setSendspinDebugEnabled(true);
    dbg.setSendspinDebugConfigProbe(() => false);
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(false);
    // 原实现即先置 enabled=false 再 record,而关闭态 record 直接返回:
    // 「已关闭」事件从来记不下来,这里锁定该既有语义,不在本次倒置中改变。
    expect(dbg.getSendspinDebugSnapshot().entries).toHaveLength(0);
  });

  it("探针抛错 → 保持现状态(等价原 catch 路径)", async () => {
    const dbg = await import("../../src/services/protocol/debugLog.js");
    dbg.setSendspinDebugEnabled(true);
    dbg.setSendspinDebugConfigProbe(() => {
      throw new Error("db gone");
    });
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
  });

  it("未注册探针 → refresh 保持现状态(子树删除后形态)", async () => {
    const dbg = await import("../../src/services/protocol/debugLog.js");
    dbg.setSendspinDebugEnabled(true);
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
    dbg.setSendspinDebugConfigProbe(null);
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(true);
  });

  it("sendspin/index.ts 模块加载即注册探针,读真实插件配置", async () => {
    // 走真实 index 模块:探针应指向 readSendspinPluginConfig().debugLog(plugins 表无配置 → false)
    await import("../../src/services/sendspin/index.js");
    const dbg = await import("../../src/services/protocol/debugLog.js");
    await dbg.refreshSendspinDebugEnabled();
    expect(dbg.isSendspinDebugEnabled()).toBe(false);
  });
});
