// [P0-C 2026-11-29] 换曲连续性接续期间组状态语义:
//   新曲锚在旧曲环尾、旧曲仍在桥侧可听时,`audibleStarted=false` 但音频是连续的,
//   pollCore 不能报 buffering(240 真机 08:04/08:15 实测假 BUFFERING 34.6s/35.0s)。
import { describe, it, expect } from "vitest";
import { pollCore } from "../../src/services/sendspin/playerCore.js";

function makeHarness(opts: { handoff: boolean; progressAgoMs?: number }) {
  const conn: any = { clientId: "c1", group: null };
  const g: any = {
    name: "ug:g1",
    members: new Set([conn]),
    current: { songId: "s1", title: "t", durationMs: 10_000 },
    paused: false,
    positionMs: 0,
    displayPositionMs: 0,
    audibleStarted: false,
    continuityHandoff: opts.handoff,
    continuityProgressAtMs: Date.now() - (opts.progressAgoMs ?? 0),
    hasBridges: () => true,
    continuityHandoffLive(now = Date.now()) {
      return this.continuityHandoff && this.hasBridges() && now - this.continuityProgressAtMs <= 3_000;
    },
  };
  conn.group = g;
  const srv: any = {
    groups: new Map([["ug:g1", g]]),
    clients: new Map([["c1", conn]]),
    group: () => g,
  };
  return { srv, g };
}

describe("P0-C continuityHandoff 状态语义", () => {
  it("连续性接续中 audibleStarted=false 且桥投递在前进 → 组状态 PLAYING(不报 BUFFERING)", () => {
    const { srv } = makeHarness({ handoff: true, progressAgoMs: 100 });
    const st = pollCore(srv, "c1");
    expect(st.playing).toBe(true);
    expect(st.buffering).toBe(false);
  });

  it("非接续的新曲 audibleStarted=false → 仍然 BUFFERING", () => {
    const { srv } = makeHarness({ handoff: false });
    expect(pollCore(srv, "c1").buffering).toBe(true);
  });

  it("接续标记在但桥投递游标已停滞超时 → 回到 BUFFERING(避免假 PLAYING)", () => {
    const { srv } = makeHarness({ handoff: true, progressAgoMs: 10_000 });
    expect(pollCore(srv, "c1").buffering).toBe(true);
  });
});
