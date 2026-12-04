// ==================== AP2 seek/换曲同会话重锚(P1-12)====================
//
// 差距：runAp2Output 循环一结束就 session.close() ⇒ seek/手动换曲把整条 AP2 会话
// 拆掉，中断 1~2s 并丢已排队音频。修复后边界只中止输出循环：
//   - 恰 1 次原地 FLUSH（stop→track 手动序列也只发 1 次）；
//   - 会话保留，新代次首帧在同一会话内重新锚定（不重 RECORD）；
//   - 链路故障（link-loss）仍按原语义回收会话。
// 全部注入假会话，不连设备。
// MUST be the first import: bridgeSession 链路会碰 DB(deviceState)。
import "../plugins/_env.js";

import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";
import { BridgeSession, type Ap2SessionLike } from "../../src/services/airplay/bridgeSession.js";
import { nowUs } from "../../src/utils/hostClock.js";

interface FakeAp2 extends Ap2SessionLike {
  opened: number;
  closed: number;
  flushed: number;
  flushReasons: string[];
  pumped: Buffer[];
  failAfter: number;
  state: "open" | "error";
  errors: number;
}

function mkFakeAp2(opts: { failAfter?: number } = {}): FakeAp2 {
  const f: FakeAp2 = {
    opened: 0,
    closed: 0,
    flushed: 0,
    flushReasons: [],
    pumped: [],
    failAfter: opts.failAfter ?? Number.POSITIVE_INFINITY,
    state: "open",
    errors: 0,
    async open() {
      f.opened++;
      return {};
    },
    pump(pcm: Buffer) {
      f.pumped.push(pcm);
      if (f.pumped.length > f.failAfter) {
        f.state = "error";
        f.errors++;
        throw new Error("udp unreachable(注入)");
      }
      return 1;
    },
    flush(reason?: string) {
      f.flushed++;
      f.flushReasons.push(reason ?? "");
      return true;
    },
    async close() {
      f.closed++;
    },
    get currentState() {
      return f.state;
    },
    get stats() {
      return {
        sent: f.pumped.length,
        errors: f.errors,
        lastError: f.state === "error" ? "udp unreachable(注入)" : null,
        linkLoss: f.state === "error" ? "udp-unreachable" : null,
      };
    },
  };
  return f;
}

let n = 0;
function mkDry(over: Record<string, unknown> = {}): BridgeSession {
  const id = `ap2-reuse-${Date.now()}-${++n}`;
  return new BridgeSession({
    deviceId: id,
    token: `${id}-t`,
    protocol: "ap2-realtime",
    socketPath: bridgeSocketPath(id, id),
    dry: true,
    ap2: { controllerId: "AABBCCDDEEFF0011" },
    ...over,
  } as any);
}

const live: BridgeSession[] = [];
function mkLive(fake: FakeAp2): BridgeSession {
  const id = `ap2-live-${Date.now()}-${++n}`;
  const s = new BridgeSession({
    deviceId: id,
    token: `${id}-t`,
    protocol: "ap2-realtime",
    socketPath: bridgeSocketPath(id, id),
    host: "127.0.0.1",
    port: 5000,
    waitDataMs: 10,
    statsIntervalMs: 0,
    ap2: { controllerId: "AABBCCDDEEFF0011" },
    ap2SessionFactory: () => fake,
  } as any);
  live.push(s);
  return s;
}

afterEach(async () => {
  while (live.length > 0) await live.pop()!.stop().catch(() => {});
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn() && Date.now() < deadline) await sleep(10);
}

describe("onBoundary · AP2 恰 1 次 FLUSH", () => {
  it("★ seek:同会话重锚,发 1 次 FLUSH(boundary-seek)", () => {
    const s: any = mkDry();
    const fake = mkFakeAp2();
    s.ap2Session = fake;
    s.onBoundary(3, "seek");
    expect(s.streamAborted).toBe(true);
    expect(fake.flushed).toBe(1);
    expect(fake.flushReasons).toEqual(["boundary-seek"]);
  });

  it("★ 手动 next(stop→track):全程恰 1 次 FLUSH(stop 发,随后的 track 不重复)", () => {
    const s: any = mkDry();
    const fake = mkFakeAp2();
    s.ap2Session = fake;
    s.markManual();
    s.onBoundary(4, "stop");
    expect(fake.flushed).toBe(1);
    expect(fake.flushReasons).toEqual(["manual-stop"]);
    s.onBoundary(4, "track");
    expect(fake.flushed).toBe(1); // manualFlushDone 生效
  });

  it("换曲 track(换代):同会话重锚,发 1 次 FLUSH", () => {
    const s: any = mkDry();
    const fake = mkFakeAp2();
    s.ap2Session = fake;
    s.anchoredOnce = true; // 已在播(锚定过)⇒ 换曲照常 FLUSH
    s.onBoundary(2, "track");
    expect(fake.flushed).toBe(1);
    expect(fake.flushReasons).toEqual(["track-reanchor"]);
  });

  it("从未锚定(新会话首帧前)换代 track ⇒ 不发 FLUSH(2026-12-04 GGMM 实证)", () => {
    const s: any = mkDry();
    const fake = mkFakeAp2();
    s.ap2Session = fake;
    s.onBoundary(2, "track");
    expect(fake.flushed).toBe(0);
  });

  it("同代 initial-seek(track→seek ≤10s):吸收,不再 FLUSH", () => {
    const s: any = mkDry();
    const fake = mkFakeAp2();
    s.ap2Session = fake;
    s.anchoredOnce = true;
    s.onBoundary(5, "track");
    expect(fake.flushed).toBe(1);
    s.onBoundary(5, "seek");
    expect(fake.flushed).toBe(1); // absorbInitialSeek 直接返回,不重复冲刷
  });

  it("RAOP 出口:边界不触发 AP2 flush(无 ap2Session 时零副作用)", () => {
    const id = `raop-${Date.now()}-${++n}`;
    const s: any = new BridgeSession({
      deviceId: id, token: `${id}-t`, protocol: "raop",
      socketPath: bridgeSocketPath(id, id), dry: true,
    } as any);
    const fake = mkFakeAp2();
    expect(() => s.onBoundary(1, "seek")).not.toThrow();
    expect(fake.flushed).toBe(0);
  });
});

describe("runAp2Output · 边界不拆会话 / 链路故障仍回收", () => {
  it("★ seek 中止输出循环但会话保留;新代次在同一会话里继续出声(open 只 1 次)", async () => {
    const fake = mkFakeAp2();
    const s: any = mkLive(fake);
    await s.start();
    expect(fake.opened).toBe(1);

    s.firstFrameTsUs = nowUs() + 300_000n;
    await s.maybeBeginStream();
    await waitFor(() => fake.pumped.length > 0);
    const before = fake.pumped.length;
    expect(before).toBeGreaterThan(0);

    s.onBoundary(1, "seek");
    await sleep(150);
    expect(fake.flushed).toBe(1);
    expect(fake.closed).toBe(0); // 关键:不再 session.close()

    s.firstFrameTsUs = nowUs() + 200_000n;
    await s.maybeBeginStream();
    await waitFor(() => fake.pumped.length > before);
    expect(fake.pumped.length).toBeGreaterThan(before);
    expect(fake.closed).toBe(0);
    expect(fake.opened).toBe(1); // 没有重 RECORD/重建会话
  });

  it("链路故障(link-loss)仍回收会话(不因复用路径泄漏 socket)", async () => {
    const fake = mkFakeAp2({ failAfter: 0 });
    const s: any = mkLive(fake);
    await s.start();
    s.firstFrameTsUs = nowUs() + 300_000n;
    await s.maybeBeginStream();
    await waitFor(() => s.snapshot().degraded === true, 5000);
    await waitFor(() => fake.closed > 0, 1000);
    expect(fake.closed).toBeGreaterThanOrEqual(1);
  });
});
