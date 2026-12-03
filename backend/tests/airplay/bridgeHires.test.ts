// ==================== C04 桥 PCM 升级(hires s24le)钉死用例 ====================
//
// 覆盖:
//  - rates:bridgePcmFormat/FrameBytes/BytesPerSec 的开关与口径;
//  - sendspin PcmEncoder:s24le = s32le 左对齐 24bit(低 8 位 0);
//  - BridgeSession:输入 s24le → AP2 输出 s24le(2816B/块)、RAOP 输出降回 s16le(1408B/块);
//  - announceMix:24bit 媒体与 s16 公告叠加(公告 ×65536 对齐到 32bit 刻度)。
import "../plugins/_env.js";

import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";
import { BridgeSession } from "../../src/services/airplay/bridgeSession.js";
import {
  bridgePcmBytesPerSec,
  bridgePcmFormat,
  bridgePcmFrameBytes,
} from "../../src/services/airplay/rates.js";
import { createChunkEncoder, PcmEncoder } from "../../src/services/sendspin/encoding.js";
import { mixBridgeAnnouncement, type BridgeAnnouncement } from "../../src/services/airplay/announceMix.js";

const sessions: BridgeSession[] = [];

function mkSession(opts: Partial<ConstructorParameters<typeof BridgeSession>[0]> = {}): BridgeSession {
  const n = Math.floor(Math.random() * 1e9);
  const s = new BridgeSession({
    deviceId: `hi-${n}`,
    token: `hi-${n}`,
    protocol: "ap2-realtime",
    socketPath: bridgeSocketPath(`hi-${n}`, `hi-${n}`),
    dry: true,
    waitDataMs: 30,
    pcmFormat: "s24le",
    ...opts,
  });
  sessions.push(s);
  return s;
}

afterEach(async () => {
  while (sessions.length > 0) await sessions.pop()!.stop().catch(() => {});
});

/** 48k s24le(左对齐 s32) 的 ms 毫秒音频;marker 写进左右声道。 */
function pcm24(ms: number, marker: number): Buffer {
  const frames = Math.round((ms / 1000) * 48000);
  const buf = Buffer.alloc(frames * 8);
  const v = marker << 8; // 24bit → s32 左对齐
  for (let i = 0; i < frames; i++) {
    buf.writeInt32LE(v, i * 8);
    buf.writeInt32LE(v, i * 8 + 4);
  }
  return buf;
}

describe("桥 PCM 载体口径(C04)", () => {
  it("MUSICFLOW_AP2_HIRES 开关映射到 s16le/s24le 与每帧字节/码率", () => {
    const old = process.env.MUSICFLOW_AP2_HIRES;
    try {
      delete process.env.MUSICFLOW_AP2_HIRES;
      expect(bridgePcmFormat()).toBe("s16le");
      process.env.MUSICFLOW_AP2_HIRES = "1";
      expect(bridgePcmFormat()).toBe("s24le");
      expect(bridgePcmFrameBytes()).toBe(8);
      expect(bridgePcmBytesPerSec()).toBe(384_000);
      process.env.MUSICFLOW_AP2_HIRES = "0";
      expect(bridgePcmFormat()).toBe("s16le");
      expect(bridgePcmFrameBytes()).toBe(4);
      expect(bridgePcmBytesPerSec()).toBe(192_000);
      // 显式入参不受 env 影响(单测/单会话注入用)。
      expect(bridgePcmFrameBytes("s24le")).toBe(8);
      expect(bridgePcmBytesPerSec("s16le")).toBe(192_000);
    } finally {
      if (old === undefined) delete process.env.MUSICFLOW_AP2_HIRES;
      else process.env.MUSICFLOW_AP2_HIRES = old;
    }
  });

  it("PcmEncoder(s24le)：F32 → s32le 左对齐 24bit，frameSamples 不变", async () => {
    const enc = new PcmEncoder("s24le");
    const out = (await enc.encode(new Float32Array([1, -1, 0.5, 0])))[0]!;
    expect(out.frameSamples).toBe(2);
    expect(out.data.length).toBe(16); // 4 样本 × 4B
    const dv = new DataView(out.data.buffer, out.data.byteOffset, out.data.byteLength);
    expect(dv.getInt32(0, true)).toBe(2147483647);
    expect(dv.getInt32(4, true)).toBe(-2147483648);
    expect(dv.getInt32(8, true)).toBe(1073741824); // 0.5 × 2^31
    expect(dv.getInt32(12, true)).toBe(0);
  });

  it("编码组按 codec 分流:pcm 恒 s16le(不受 env 影响)、pcm24 = s24le", async () => {
    const old = process.env.MUSICFLOW_AP2_HIRES;
    try {
      process.env.MUSICFLOW_AP2_HIRES = "1"; // 旧全局开关不再影响默认 pcm 组
      const pcm = (await createChunkEncoder("pcm").encode(new Float32Array([1, -1])))[0]!;
      expect(pcm.data.length).toBe(4); // 2 样本 × 2B
      const pcm24 = (await createChunkEncoder("pcm24").encode(new Float32Array([1, -1])))[0]!;
      expect(pcm24.data.length).toBe(8); // 2 样本 × 4B
    } finally {
      if (old === undefined) delete process.env.MUSICFLOW_AP2_HIRES;
      else process.env.MUSICFLOW_AP2_HIRES = old;
    }
  });
});

describe("BridgeSession 24bit 输入/输出(C04)", () => {
  it("AP2 realtime：s24le 输入 → s24le 输出，块长 352×8=2816B 且样本精确", async () => {
    const s = mkSession();
    expect((s as any).outPcmFormat).toBe("s24le");
    expect((s as any).outFrameBytes).toBe(8);
    await s.start();
    s.ingest(pcm24(1000, 0x1234));
    const chunk = await s.pullOutChunk();
    expect(chunk).not.toBeNull();
    expect(chunk!.length).toBe(352 * 8);
    // 48k 直通、无对齐器 ⇒ 首块样本应逐样本精确等于输入载体(24bit 左对齐)。
    expect(chunk!.readInt32LE(0)).toBe(0x1234 << 8);
    expect(chunk!.readInt32LE(4)).toBe(0x1234 << 8);
  });

  it("RAOP：s24le 输入 → 降回 s16le 输出(1408B/块)", async () => {
    const s = mkSession({ protocol: "raop" });
    expect((s as any).outPcmFormat).toBe("s16le");
    expect((s as any).outFrameBytes).toBe(4);
    await s.start();
    s.ingest(pcm24(1000, 0x1234));
    const chunk = await s.pullOutChunk();
    expect(chunk).not.toBeNull();
    expect(chunk!.length).toBe(352 * 4);
    // 重采样有滤波器起步延迟 ⇒ 首样本可能为 0；只要块内出现非零即证明
    // s24le → s16le 降位链路生效。
    let hasSignal = false;
    for (let i = 0; i < chunk!.length / 2; i++) {
      if (chunk!.readInt16LE(i * 2) !== 0) { hasSignal = true; break; }
    }
    expect(hasSignal).toBe(true);
  });
});

describe("announceMix 24bit(C04)", () => {
  it("24bit 媒体块叠加 s16 公告(×65536)且 duck=1 时逐样本相加", () => {
    const chunk = Buffer.alloc(8);
    chunk.writeInt32LE(0x01000000, 0); // L
    chunk.writeInt32LE(0x01000000, 4); // R
    const a: BridgeAnnouncement = {
      pcm: Int16Array.from([100, -100]),
      startUs: 0n,
      endUs: 1_000_000n,
      duckGain: 1,
      fadeUs: 0n,
    };
    const out = mixBridgeAnnouncement(chunk, 0n, 48000, [a], 4);
    expect(out.readInt32LE(0)).toBe(0x01000000 + 100 * 65536);
    expect(out.readInt32LE(4)).toBe(0x01000000 - 100 * 65536);
    // 入参不被修改(只在首次命中时复制)。
    expect(chunk.readInt32LE(0)).toBe(0x01000000);
  });
});
