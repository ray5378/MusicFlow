// ==================== sendspin 发送节拍遥测字段守卫（2026-12-02） ====================
//
// 240 采样（6.8h）里 `sendspin-audio-gap` 91 次、gapMs p50 976ms、max 4.18s，但旧事件只有
// queueFrames（= 服务端待发队列长度，**不是**客户端缓冲）与窗口级 blocked 累计，无法判断
// 一次空窗到底是「客户端背压 → 服务端主动停发」还是「服务端没料/被闸住」。
// 本次补齐解释性字段（全部只读、复用既有事件，不新增周期日志/文件）：
//   queueBytes / sendPaused / wsBufferedBytes / maxWsBufferedBytes / sendPauseCount。
//
// 本文件是**源码静态守卫**：这些字段一旦被删/改名，真机取证口径就断了（单测不会红、
// 日志也不会报错），所以在 CI 阶段钉死。

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = (p: string) => readFileSync(new URL(`../../src/${p}`, import.meta.url), "utf8");

describe("sendspin 发送节拍遥测字段守卫", () => {
  const s = SRC("services/sendspin/server.ts");

  it("gate-stat 窗口统计带队列字节 + 客户端背压字段", () => {
    for (const key of [
      "queueBytes:",
      "sendPaused:",
      "wsBufferedBytes:",
      "maxWsBufferedBytes:",
      "sendPauseCount:",
    ]) {
      expect(s).toContain(key);
    }
  });

  it("sendspin-audio-gap 事件可归因（队列 + 背压 + 窗口阻断累计）", () => {
    const start = s.indexOf("const gapEvt = {");
    expect(start).toBeGreaterThan(0);
    const block = s.slice(start, s.indexOf("};", start));
    for (const key of [
      "queueFrames:",
      "queueBytes:",
      "sendPaused:",
      "wsBufferedBytes:",
      "maxWsBufferedBytes:",
      "sendPauseCount:",
      "blockedMsCapacity:",
      "blockedMsPrefill:",
      "blockedMsBridge:",
    ]) {
      expect(block).toContain(key);
    }
  });

  it("窗口重置同时清空背压统计（避免跨窗口串账）", () => {
    expect(s).toContain("d.maxBufferedBytes = 0;");
    expect(s).toContain("d.sendPauseCount = 0;");
  });
});
