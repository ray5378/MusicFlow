// ==================== T-05:RAOP FLUSH 等设备回执 ====================
//
// 对齐 MA `[STATUS] flushed`(airplay-cli DESIGN §10):FLUSH 之后必须知道设备
// 是否真的处理了旧时间线,回执里的 head 是热锚点的下限。
//
// 本仓 RAOP 直连没有 cli 的 STDERR 状态行,等价物 = RTSP FLUSH 的 2xx 应答:
//   - 收到 ⇒ `lastFlushAck` 记录 status/seq/rtptime/headHostUs/Audio-Latency/rtt;
//   - 设备不答(实测 HiVi)⇒ 2.5s 超时兜底,只 warn,**绝不阻断 seek**;
//   - 上一轮回执在途 ⇒ 新 FLUSH 仍立即下发(no-wait),不叠加第二个等待者。
import { describe, expect, it, vi } from "vitest";
import { RaopPlayer } from "../../src/services/airplay/raop.js";

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  silent?: boolean;
}

/** 假 RTSP socket:捕获写入,并按回复配置异步回一帧(同一事件循环 tick)。 */
function harness(reply: Reply = {}) {
  const writes: string[] = [];
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  const sock: any = {
    destroyed: false,
    writable: true,
    write(buf: Buffer) {
      const text = Buffer.from(buf).toString("latin1");
      writes.push(text);
      if (reply.silent) return true;
      const cseq = /CSeq: (\d+)/.exec(text)?.[1] ?? "0";
      const body = "";
      const lines = [`RTSP/1.0 ${reply.status ?? 200} OK`, `CSeq: ${cseq}`];
      for (const [k, v] of Object.entries(reply.headers ?? {})) lines.push(`${k}: ${v}`);
      lines.push(`Content-Length: ${body.length}`);
      const resp = Buffer.from(lines.join("\r\n") + "\r\n\r\n" + body, "latin1");
      setTimeout(() => {
        for (const cb of [...(listeners["data"] ?? [])]) cb(resp);
      }, 0);
      return true;
    },
    on(ev: string, cb: (...args: any[]) => void) {
      (listeners[ev] ??= []).push(cb);
      return this;
    },
    once(ev: string, cb: (...args: any[]) => void) {
      const wrap = (...args: any[]) => {
        this.off(ev, wrap);
        cb(...args);
      };
      return this.on(ev, wrap);
    },
    off(ev: string, cb: (...args: any[]) => void) {
      listeners[ev] = (listeners[ev] ?? []).filter((x) => x !== cb);
      return this;
    },
    removeAllListeners(ev?: string) {
      if (ev) listeners[ev] = [];
      else for (const k of Object.keys(listeners)) listeners[k] = [];
      return this;
    },
    setTimeout() {},
    destroy() { this.destroyed = true; },
    end() {},
  };
  const player = new RaopPlayer({
    host: "127.0.0.1",
    port: 5000,
    activeRemote: "1234567890",
    dacpId: "ABCDEF0123456789",
  });
  const anyPlayer = player as any;
  anyPlayer.socket = sock;
  anyPlayer.session = "SID";
  anyPlayer.seq = 1234;
  anyPlayer.baseTs = 44_100;
  anyPlayer.startTs = 44_100;
  anyPlayer.headTs = 88_200;
  anyPlayer.startNtp = 1n; // 只需非 0 ⇒ headHostUs 可计算
  return { player, writes, anyPlayer };
}

describe("RaopPlayer T-05:FLUSH 回执", () => {
  it("收到 2xx ⇒ 记录 status/seq/rtptime/head/Audio-Latency/rtt", async () => {
    const { player, writes, anyPlayer } = harness({
      status: 200,
      headers: { "Audio-Latency": "88200" },
    });
    await player.flush();

    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("FLUSH ");
    expect(writes[0]).toContain("RTP-Info: seq=1234;rtptime=88200");

    const ack = anyPlayer.lastFlushAck;
    expect(ack).not.toBeNull();
    expect(ack.status).toBe(200);
    expect(ack.seq).toBe(1234);
    expect(ack.rtptime).toBe(88_200);
    expect(ack.latencyFrames).toBe(88_200);
    expect(typeof ack.headHostUs).toBe("number");
    expect(ack.rttMs).toBeGreaterThanOrEqual(0);
  });

  it("设备不回包 ⇒ 2.5s 超时兜底,flush 正常返回且不阻断", async () => {
    vi.useFakeTimers();
    try {
      const { player, anyPlayer } = harness({ silent: true });
      const p = player.flush();
      await vi.advanceTimersByTimeAsync(2_600);
      await expect(p).resolves.toBeUndefined();
      expect(anyPlayer.lastFlushAck).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("上一轮回执在途 ⇒ 新 FLUSH 仍立即下发,不叠加第二个等待者", async () => {
    vi.useFakeTimers();
    try {
      const { player, writes } = harness({ silent: true });
      const first = player.flush();
      const second = player.flush(); // 在途 ⇒ no-wait 直接写
      expect(writes).toHaveLength(2);
      await second;
      expect(writes[1]).toContain("RTP-Info: seq=1234");
      await vi.advanceTimersByTimeAsync(2_600);
      await first;
    } finally {
      vi.useRealTimers();
    }
  });
});
