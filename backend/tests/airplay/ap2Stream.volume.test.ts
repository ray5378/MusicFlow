import { describe, it, expect } from "vitest";
import { Ap2StreamSession, type Ap2AudioSink } from "../../src/services/airplay/ap2/ap2Stream.js";
import type { Ap2RtspClient } from "../../src/services/airplay/ap2/rtspClient.js";
import { bplistEncode } from "../../src/services/airplay/ap2/bplist.js";

type Req = {
  method: string;
  url: string;
  contentType?: string;
  body?: Buffer | string | null;
};

/** 只回答 open() 需要的三个请求；其余（SET_PARAMETER/TEARDOWN/feedback）一律 200。 */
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

const fakeSink: Ap2AudioSink = {
  connect: async () => { /* no-op */ },
  send: () => { /* no-op */ },
  destroy: () => { /* no-op */ },
};

async function openSession(client: FakeClient): Promise<Ap2StreamSession> {
  const session = new Ap2StreamSession({
    host: "127.0.0.1",
    port: 7000,
    controllerId: "AA:BB:CC:DD:EE:FF",
    client: client as unknown as Ap2RtspClient,
    sink: fakeSink,
    sourceRate: 48000,
    spf: 352,
  });
  await session.open();
  return session;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Ap2StreamSession 音量下发", () => {
  it("open 后发送 SET_PARAMETER text/parameters", async () => {
    const client = new FakeClient();
    const session = await openSession(client);
    session.setVolumeDb(-12.34);
    await tick();

    const call = client.requests.find((r) => r.method === "SET_PARAMETER");
    expect(call).toBeTruthy();
    expect(call?.contentType).toBe("text/parameters");
    expect(String(call?.body)).toBe("volume: -12.340000\r\n");
    expect(call?.url).toMatch(/^rtsp:\/\/127\.0\.0\.1\/\d+$/);
    await session.close();
  });

  it("非有限值按静音 -144 下发", async () => {
    const client = new FakeClient();
    const session = await openSession(client);
    session.setVolumeDb(Number.NaN);
    await tick();
    expect(String(client.requests.at(-1)?.body)).toBe("volume: -144.000000\r\n");
    await session.close();
  });

  it("open 前不下发（不产生 SET_PARAMETER）", () => {
    const client = new FakeClient();
    const session = new Ap2StreamSession({
      host: "127.0.0.1",
      port: 7000,
      controllerId: "AA:BB:CC:DD:EE:FF",
      client: client as unknown as Ap2RtspClient,
      sink: fakeSink,
    });
    session.setVolumeDb(-10);
    expect(client.requests.some((r) => r.method === "SET_PARAMETER")).toBe(false);
  });
});
