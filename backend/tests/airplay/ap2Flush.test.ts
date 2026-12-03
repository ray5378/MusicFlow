// ==================== AP2 原地 FLUSH(P1-12)====================
//
// seek/手动换曲不再拆会话：Ap2StreamSession.flush() 发恰 1 次 RTSP FLUSH，
// RTP-Info 指向下一包 seq/rtptime（seq/ts 严格单调、绝不重置），并重新武装
// 首包 marker(M=1)，让接收端把后续包当新 spurt 起点。零网络：FakeClient/FakeSink。
import { describe, it, expect } from "vitest";
import { Ap2StreamSession, type Ap2AudioSink } from "../../src/services/airplay/ap2/ap2Stream.js";
import type { Ap2RtspClient } from "../../src/services/airplay/ap2/rtspClient.js";
import { bplistEncode } from "../../src/services/airplay/ap2/bplist.js";

type Req = {
  method: string;
  url: string;
  contentType?: string;
  body?: Buffer | string | null;
  extraHeaders?: Record<string, string>;
};

class FakeClient {
  connected = true;
  readonly requests: Req[] = [];
  private setups = 0;

  on(): this { return this; }
  removeListener(): this { return this; }
  destroy(): void { this.connected = false; }

  async request(opts: Req): Promise<{ status: number; statusText: string; headers: Map<string, string>; body: Buffer }> {
    this.requests.push(opts);
    let body = Buffer.alloc(0);
    if (opts.method === "SETUP") {
      this.setups += 1;
      body = bplistEncode(this.setups === 1
        ? { eventPort: 0, timingPort: 0 }
        : { streams: [{ dataPort: 41000, controlPort: 41001, streamID: 1 }] });
    }
    return { status: 200, statusText: "OK", headers: new Map(), body };
  }
}

function mkSink(): Ap2AudioSink & { packets: Buffer[] } {
  const packets: Buffer[] = [];
  return {
    packets,
    connect: async () => { /* no-op */ },
    send: (pkt: Buffer) => { packets.push(pkt); },
    destroy: () => { /* no-op */ },
  };
}

async function openSession(client: FakeClient, sink: Ap2AudioSink): Promise<Ap2StreamSession> {
  const session = new Ap2StreamSession({
    host: "127.0.0.1",
    port: 7000,
    controllerId: "AA:BB:CC:DD:EE:FF",
    client: client as unknown as Ap2RtspClient,
    sink,
    sourceRate: 48000,
    spf: 352,
  });
  await session.open();
  return session;
}

const FRAME = 352 * 4;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Ap2StreamSession.flush(原地 FLUSH,不拆会话)", () => {
  it("★ 发恰 1 次 FLUSH:RTP-Info=下一包 seq/rtptime;下一包 marker 重新置 1 且 seq/ts 单调", async () => {
    const client = new FakeClient();
    const sink = mkSink();
    const session = await openSession(client, sink);

    session.pump(Buffer.alloc(FRAME, 1));
    expect(sink.packets).toHaveLength(1);
    const firstSeq = sink.packets[0]!.readUInt16BE(2);
    const firstTs = sink.packets[0]!.readUInt32BE(4);
    expect(sink.packets[0]![1]! & 0x80).toBe(0x80); // 会话首包 M=1

    expect(session.flush("seek")).toBe(true);
    await tick();

    const flushes = client.requests.filter((r) => r.method === "FLUSH");
    expect(flushes).toHaveLength(1);
    expect(flushes[0]!.url).toMatch(/^rtsp:\/\/127\.0\.0\.1\/\d+$/);
    expect(flushes[0]!.extraHeaders?.["RTP-Info"]).toBe(`seq=${firstSeq + 1};rtptime=${firstTs + 352}`);

    session.pump(Buffer.alloc(FRAME, 2));
    expect(sink.packets).toHaveLength(2);
    const after = sink.packets[1]!;
    expect(after[1]! & 0x80).toBe(0x80); // FLUSH 后首包重新 M=1
    expect(after.readUInt16BE(2)).toBe(firstSeq + 1); // seq 连续,不重置
    expect(after.readUInt32BE(4)).toBe(firstTs + 352); // ts 连续,不重置
    await session.close();
  });

  it("★ 清掉未编码残帧(carry):FLUSH 后不会把旧时间线余料拼进新内容", async () => {
    const client = new FakeClient();
    const sink = mkSink();
    const session = await openSession(client, sink);

    session.pump(Buffer.alloc(1000, 1)); // < 1 帧,只进 carry
    expect(sink.packets).toHaveLength(0);
    session.flush("seek");
    await tick();
    session.pump(Buffer.alloc(1000, 2)); // 清过 carry ⇒ 仍不足 1 帧
    expect(sink.packets).toHaveLength(0);
    await session.close();
  });

  it("未 open / 已关闭:flush 返回 false 且不发请求(不阻断调用方)", () => {
    const client = new FakeClient();
    const session = new Ap2StreamSession({
      host: "127.0.0.1",
      port: 7000,
      controllerId: "AA:BB:CC:DD:EE:FF",
      client: client as unknown as Ap2RtspClient,
      sink: mkSink(),
    });
    expect(session.flush("seek")).toBe(false);
    expect(client.requests.some((r) => r.method === "FLUSH")).toBe(false);
  });
});
