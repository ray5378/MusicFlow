// ==================== P1-07 被其他发送者接管的识别 ====================
//
// 钉死:
//   ① 403/470(RAOP/AP2 两种错误对象)与 receiver_closed 文本 ⇒ 判接管;
//   ② 400/404/453/500/普通断链 ⇒ 不判接管(不能因此放弃本流);
//   ③ 跨 IPC 只保留 message:标记追加后仍可识别,且不重复追加;
//   ④ AP2 建链 403 ⇒ start() 抛出带标记错误(主进程 prepare 不再抢回);
//   ⑤ 接管 ⇒ 可用性立即判不可用(yielded)。
import "../plugins/_env.js";

import { afterEach, describe, expect, it } from "vitest";

import {
  TAKEOVER_RTSP_STATUSES,
  isReceiverTakeoverError,
  markTakeoverError,
} from "../../src/services/airplay/takeover.js";
import { RaopRtspError } from "../../src/services/airplay/raop.js";
import { RtspError } from "../../src/services/airplay/ap2/rtspClient.js";
import {
  BridgeSession,
  computeAvailabilityState,
  type Ap2SessionLike,
} from "../../src/services/airplay/bridgeSession.js";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";

describe("isReceiverTakeoverError:判据", () => {
  it("★ RAOP RTSP 403/470 ⇒ 接管", () => {
    expect(isReceiverTakeoverError(new RaopRtspError("RTSP SETUP failed: RTSP/1.0 403 Forbidden", 403, "SETUP"))).toBe(true);
    expect(isReceiverTakeoverError(new RaopRtspError("RTSP RECORD failed: RTSP/1.0 470", 470, "RECORD"))).toBe(true);
  });

  it("★ AP2 RtspError 403 ⇒ 接管(与 RAOP 同判据)", () => {
    expect(isReceiverTakeoverError(new RtspError("SETUP → 403", 403))).toBe(true);
  });

  it("非接管:400/401/404/453/500、超时、普通断链", () => {
    for (const s of [400, 401, 404, 453, 500]) {
      expect(isReceiverTakeoverError(new RaopRtspError(`x ${s}`, s, "SETUP"))).toBe(false);
    }
    expect(isReceiverTakeoverError(new Error("socket hang up"))).toBe(false);
    expect(isReceiverTakeoverError(new Error("ETIMEDOUT"))).toBe(false);
    expect(isReceiverTakeoverError(null)).toBe(false);
    expect(isReceiverTakeoverError(undefined)).toBe(false);
  });

  it("文本口径:receiver_closed / taken over / another sender", () => {
    expect(isReceiverTakeoverError(new Error("receiver_closed"))).toBe(true);
    expect(isReceiverTakeoverError(new Error("Receiver taken over by another sender"))).toBe(true);
    expect(isReceiverTakeoverError(new Error("another controller"))).toBe(true);
  });

  it("★ 跨 IPC:markTakeoverError 追加标记且可识别(不重复追加)", () => {
    const e = new Error("RTSP SETUP failed: RTSP/1.0 403 Forbidden");
    // 原始 plain Error 无 status 也无文本 ⇒ 不识别
    expect(isReceiverTakeoverError(e)).toBe(false);
    markTakeoverError(new RaopRtspError("RTSP SETUP failed: RTSP/1.0 403 Forbidden", 403, "SETUP"));
    // 用 IPC 后只剩 message 的形态验证
    const ipc = new Error("ap2-setup: SETUP → 403 Forbidden [receiver-closed]");
    expect(isReceiverTakeoverError(ipc)).toBe(true);
    const marked = markTakeoverError(new RaopRtspError("RTSP SETUP failed: RTSP/1.0 403 Forbidden", 403, "SETUP"));
    expect(marked.message).toContain("[receiver-closed]");
    markTakeoverError(marked);
    expect(marked.message.match(/\[receiver-closed\]/g)).toHaveLength(1);
    // 非接管错误不被改写
    const plain = new Error("boom");
    markTakeoverError(plain);
    expect(plain.message).toBe("boom");
  });

  it("状态码集合固化:403/470(多一个少一个都算口径变更)", () => {
    expect([...TAKEOVER_RTSP_STATUSES].sort((a, b) => a - b)).toEqual([403, 470]);
  });
});

describe("接管 ⇒ 可用性立即不可用", () => {
  it("yielded=true 时 unavailable,且与重建失败次数无关", () => {
    const r = computeAvailabilityState({
      nowMs: 1_000_000,
      eligible: true,
      sendErrors30s: 0,
      consecutiveRebuildFailures: 0,
      noneProbeDead: false,
      yielded: true,
      prev: { lastHealthyTickAtMs: 999_000, unavailableSinceMs: 0, healthySinceMs: 0, recoveredAtMs: 0 },
    });
    expect(r.availability).toBe("unavailable");
    expect(r.unavailableSinceMs).toBe(1_000_000);
  });
});

describe("BridgeSession · AP2 建链 403 ⇒ 让位标记", () => {
  const live: BridgeSession[] = [];
  afterEach(async () => {
    while (live.length > 0) await live.pop()!.stop().catch(() => {});
  });

  it("★ open() 抛 403 ⇒ start() 抛出的错误可被识别为接管(已追加跨 IPC 标记)", async () => {
    const fake: Ap2SessionLike = {
      async open() {
        throw new RtspError("SETUP → 403 Forbidden", 403);
      },
      pump: () => 1,
      async close() {},
    };
    const n = Math.floor(Math.random() * 1e9);
    const s = new BridgeSession({
      deviceId: `takeover-${n}`,
      token: `takeover-${n}`,
      protocol: "ap2-realtime",
      socketPath: bridgeSocketPath(`takeover-${n}`, `takeover-${n}`),
      host: "127.0.0.1",
      port: 5000,
      waitDataMs: 10,
      statsIntervalMs: 0,
      ap2: { controllerId: "AABBCCDDEEFF0011" },
      ap2SessionFactory: () => fake,
    });
    live.push(s);
    const err = await s.start().then(() => null).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isReceiverTakeoverError(err)).toBe(true);
    expect((err as Error).message).toContain("[receiver-closed]");
  });

  it("非接管错误(500)不被标记", async () => {
    const fake: Ap2SessionLike = {
      async open() {
        throw new RtspError("SETUP → 500", 500);
      },
      pump: () => 1,
      async close() {},
    };
    const n = Math.floor(Math.random() * 1e9);
    const s = new BridgeSession({
      deviceId: `takeover-${n}`,
      token: `takeover-${n}`,
      protocol: "ap2-realtime",
      socketPath: bridgeSocketPath(`takeover-${n}`, `takeover-${n}`),
      host: "127.0.0.1",
      port: 5000,
      waitDataMs: 10,
      statsIntervalMs: 0,
      ap2: { controllerId: "AABBCCDDEEFF0011" },
      ap2SessionFactory: () => fake,
    });
    live.push(s);
    const err = await s.start().then(() => null).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isReceiverTakeoverError(err)).toBe(false);
    expect((err as Error).message).not.toContain("[receiver-closed]");
  });
});
