// ==================== AP2 Now Playing 元数据 / 封面 / 进度(T-08)====================
//
// 缺陷:桥与单播此前只有 RAOP 出口发 SET_PARAMETER 元数据,AP2 realtime 会话
// 被显式跳过 ⇒ AP2-only 设备 Now Playing 恒空。
//
// 契约(与 RAOP/metadata.ts 同源,MA cliairplay 同报文):
//   ① 文本:SET_PARAMETER + application/x-dmap-tagged,body = DMAP mlit,RTP-Info 指向曲目零点;
//   ② 封面:SET_PARAMETER + image/*,body 原样字节;
//   ③ 进度:SET_PARAMETER + text/parameters,body = progress: display/pos/end(采样位置),
//      <2s 去重、force 必发;wantProgress=false 不启定时器。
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

function mkSink(): Ap2AudioSink {
  return {
    connect: async () => { /* no-op */ },
    send: () => { /* no-op */ },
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

function setParams(client: FakeClient): Req[] {
  return client.requests.filter((r) => r.method === "SET_PARAMETER");
}

describe("Ap2StreamSession Now Playing(T-08)", () => {
  it("sendMetadata 发 DMAP mlit + RTP-Info,进度定时器可关闭", async () => {
    const client = new FakeClient();
    const session = await openSession(client, mkSink());
    session.sendMetadata(
      { title: "夜曲", artist: "周杰伦", album: "十一月的萧邦", durationSec: 185 },
      { wantProgress: false },
    );
    await tick();
    const reqs = setParams(client);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.contentType).toBe("application/x-dmap-tagged");
    expect(reqs[0]!.extraHeaders?.["RTP-Info"]).toBe("rtptime=0");
    const body = reqs[0]!.body as Buffer;
    expect(body.subarray(0, 4).toString("latin1")).toBe("mlit");
    expect(body.includes(Buffer.from("夜曲", "utf8"))).toBe(true);
    expect(body.includes(Buffer.from("周杰伦", "utf8"))).toBe(true);
    // wantProgress=false ⇒ 不启动任何进度定时器。
    expect((session as unknown as { mdFirstProgressTimer: unknown }).mdFirstProgressTimer).toBeNull();
    expect((session as unknown as { mdProgressTimer: unknown }).mdProgressTimer).toBeNull();
    await session.close();
  });

  it("sendArtwork 按二进制原样发送(image/jpeg)", async () => {
    const client = new FakeClient();
    const session = await openSession(client, mkSink());
    const img = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x10, 0x80]);
    session.sendArtwork(img, "image/jpeg");
    await tick();
    const reqs = setParams(client);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.contentType).toBe("image/jpeg");
    expect((reqs[0]!.body as Buffer).equals(img)).toBe(true);
    await session.close();
  });

  it("sendProgress 用 RTP 采样位置;<2s 去重,force 必发", async () => {
    const client = new FakeClient();
    const session = await openSession(client, mkSink());
    session.sendMetadata({ title: "t", durationSec: 100 }, { wantText: false, wantProgress: false });
    await tick();
    client.requests.length = 0;

    expect(session.sendProgress({ startup: true, force: true, positionSec: 10, durationSec: 100 })).toBe(true);
    await tick();
    let reqs = setParams(client);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.contentType).toBe("text/parameters");
    expect((reqs[0]!.body as string)).toBe(
      `progress: ${(0 - 15360) >>> 0}/${10 * 48000}/${100 * 48000}\r\n`,
    );

    expect(session.sendProgress({ startup: false, positionSec: 10.5 })).toBe(false);
    expect(setParams(client)).toHaveLength(1);

    expect(session.sendProgress({ startup: false, positionSec: 12.1 })).toBe(true);
    await tick();
    reqs = setParams(client);
    expect(reqs).toHaveLength(2);
    expect(String(reqs[1]!.body)).toContain("progress: ");
    await session.close();
  });

  it("pump 后 positionSec 按实际发包推进(换曲零点=RTP 当前值)", async () => {
    const client = new FakeClient();
    const session = await openSession(client, mkSink());
    session.pump(Buffer.alloc(FRAME * 10, 1));
    expect((session as unknown as { positionSec: number }).positionSec).toBeCloseTo((10 * 352) / 48000, 6);

    // 暖复用换曲:metadata 重新下发后零点跟随当前 RTP 时间戳,位置归零。
    session.sendMetadata({ title: "next", durationSec: 60 }, { wantText: false, wantProgress: false });
    const anyS = session as unknown as { positionSec: number; progressBaseTs: number };
    expect(anyS.positionSec).toBe(0);
    expect(anyS.progressBaseTs).toBe(10 * 352);
    await session.close();
  });
});
