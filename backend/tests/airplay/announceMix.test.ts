import { describe, expect, it } from "vitest";

import {
  mixBridgeAnnouncement,
  pruneAnnouncements,
  type BridgeAnnouncement,
} from "../../src/services/airplay/announceMix.js";

/** 造一块 n 帧、s16le 立体声、左右同值的媒体 PCM。 */
function media(n: number, v: number): Buffer {
  const b = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    b.writeInt16LE(v, i * 4);
    b.writeInt16LE(v, i * 4 + 2);
  }
  return b;
}

function overlay(n: number, v: number): Int16Array {
  const a = new Int16Array(n * 2);
  a.fill(v);
  return a;
}

const START = 1_000_000n;
const END = 1_500_000n;

function ann(over: Partial<BridgeAnnouncement> = {}): BridgeAnnouncement {
  return {
    pcm: overlay(24_000, 500), // 0.5s @48k
    startUs: START,
    endUs: END,
    duckGain: 0.1, // -20dB
    fadeUs: 0n,
    ...over,
  };
}

describe("mixBridgeAnnouncement(P2 F04)", () => {
  it("窗口内:媒体被 duck + 公告叠加", () => {
    const chunk = media(480, 1000);
    const out = mixBridgeAnnouncement(chunk, START, 48000, [ann()]);
    expect(out).not.toBe(chunk); // NOSONAR 返回副本
    expect(chunk.readInt16LE(0)).toBe(1000); // 入参不被改写
    expect(out.readInt16LE(0)).toBe(Math.round(1000 * 0.1 + 500));
    expect(out.readInt16LE(2)).toBe(Math.round(1000 * 0.1 + 500));
  });

  it("窗口外/无交集:原 buffer 逐字节不变", () => {
    const chunk = media(480, 1000);
    // 块结束恰好等于 start(半开区间)⇒ 无交集
    const before = mixBridgeAnnouncement(chunk, START - 10_000n, 48000, [ann()]);
    expect(before).toBe(chunk);
    const after = mixBridgeAnnouncement(chunk, END, 48000, [ann()]);
    expect(after).toBe(chunk);
  });

  it("fade:起点增益=1,窗口中部=duck", () => {
    const fade = ann({ fadeUs: 100_000n });
    // 首帧(t=start):gain=1 ⇒ 1000 + 500
    const head = mixBridgeAnnouncement(media(1, 1000), START, 48000, [fade]);
    expect(head.readInt16LE(0)).toBe(1500);
    // t=start+50ms:gain=0.55 ⇒ 550 + 500
    const mid = mixBridgeAnnouncement(media(1, 1000), START + 50_000n, 48000, [fade]);
    expect(mid.readInt16LE(0)).toBe(1050);
  });

  it("叠加后裁剪到 int16 范围", () => {
    const loud = ann({ duckGain: 1, pcm: overlay(2400, 30_000) });
    const out = mixBridgeAnnouncement(media(1, 30_000), START, 48000, [loud]);
    expect(out.readInt16LE(0)).toBe(32767);
  });

  it("多个窗口按顺序叠加(后一个窗口会再 duck 前一个的结果)", () => {
    const a = ann({ pcm: overlay(2400, 100), endUs: START + 100_000n });
    const b = ann({ pcm: overlay(2400, 200), endUs: START + 100_000n });
    const out = mixBridgeAnnouncement(media(1, 1000), START, 48000, [a, b]);
    // (1000*0.1 + 100)*0.1 + 200
    expect(out.readInt16LE(0)).toBe(220);
  });

  it("pruneAnnouncements:结束(含 fade)后移除", () => {
    const list = [ann({ fadeUs: 100_000n })];
    pruneAnnouncements(list, END + 99_999n);
    expect(list).toHaveLength(1);
    pruneAnnouncements(list, END + 100_000n);
    expect(list).toHaveLength(0);
  });
});
