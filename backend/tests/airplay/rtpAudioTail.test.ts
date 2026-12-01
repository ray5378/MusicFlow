// ==================== AP2 realtime RTP 打包/UDP 发送补充 ====================
//
// rtpAudio.ts 基线 85.5%,缺口是错误入口与只读访问:
//   - encryptFrame 的 key 长度校验;
//   - seq/timestamp 访问器与首包 marker(M=1 仅会话首包);
//   - UdpAudioSink 未 connect 时 send 空转、socket error / send 回调错误累计、
//     stats 快照、重复 destroy。
import { describe, it, expect } from "vitest";
import { RtpRealtimeSender, UdpAudioSink } from "../../src/services/airplay/ap2/rtpAudio.js";

const KEY = Buffer.alloc(32, 7);

describe("RtpRealtimeSender", () => {
  it("key 非 32B → 立刻抛错(不发出格式非法的包)", () => {
    const s = new RtpRealtimeSender(Buffer.alloc(31));
    expect(() => s.next(Buffer.alloc(4), 352)).toThrow(/32B/);
  });

  it("首包 marker=1、其后为 0;seq/ts 逐包推进", () => {
    const s = new RtpRealtimeSender(KEY, { ssrc: 0x01020304, payloadType: 96 });
    expect(s.sequence).toBe(0);
    expect(s.timestamp).toBe(0);
    const p1 = s.next(Buffer.alloc(8, 1), 352);
    expect(p1[0]).toBe(0x80);
    expect(p1[1]! & 0x80).toBe(0x80); // M=1
    expect(p1[1]! & 0x7f).toBe(96);
    expect(p1.readUInt16BE(2)).toBe(0);
    expect(s.sequence).toBe(1);
    expect(s.timestamp).toBe(352);

    const p2 = s.next(Buffer.alloc(8, 2), 352);
    expect(p2[1]! & 0x80).toBe(0); // 后续包 M=0
    expect(p2.readUInt16BE(2)).toBe(1);
    expect(p2.readUInt32BE(4)).toBe(352);
    expect(p2.readUInt32BE(8)).toBe(0x01020304);
    expect(s.sequence).toBe(2);
    expect(s.timestamp).toBe(704);
    // 包 = 12B 头 + 密文(8B) + 16B tag + 8B nonce
    expect(p1.length).toBe(12 + 8 + 16 + 8);
  });
});

describe("UdpAudioSink", () => {
  it("未 connect 时 send 为空操作;重复 destroy 不抛", () => {
    const sink = new UdpAudioSink();
    expect(() => sink.send(Buffer.alloc(4))).not.toThrow();
    expect(sink.stats).toEqual({ errorStreak: 0, lastError: null });
    expect(() => sink.destroy()).not.toThrow();
    expect(() => sink.destroy()).not.toThrow();
  });

  it("socket error 累计 errorStreak 并上报 onError;成功 send 归零", async () => {
    const errs: Error[] = [];
    const sink = new UdpAudioSink({ onError: (e) => errs.push(e) });
    await sink.connect("127.0.0.1", 9);
    const udp: any = (sink as any).udp;

    udp.emit("error", new Error("EHOSTUNREACH"));
    expect(sink.stats).toEqual({ errorStreak: 1, lastError: "EHOSTUNREACH" });
    expect(errs).toHaveLength(1);

    // 发送失败回调同样累计
    udp.send = (_pkt: any, _port: any, _host: any, cb: any) => cb(new Error("EAGAIN"));
    sink.send(Buffer.alloc(1));
    expect(sink.stats.errorStreak).toBe(2);
    expect(sink.stats.lastError).toBe("EAGAIN");

    // 成功发送清零
    udp.send = (_pkt: any, _port: any, _host: any, cb: any) => cb(null);
    sink.send(Buffer.alloc(1));
    expect(sink.stats.errorStreak).toBe(0);

    sink.destroy();
    expect((sink as any).udp).toBeNull();
  });
});
