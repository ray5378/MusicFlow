import { describe, expect, it } from "vitest";

import { RaopPlayer } from "../../src/services/airplay/raop.js";

/** 不连接,只看构造期决定的加密标记与 SDP 里的加密参数。 */
function sdpOf(opts: Record<string, unknown>): { sdp: string; encrypted: boolean } {
  const p = new RaopPlayer({ host: "127.0.0.1", port: 5000, ...opts } as any) as any;
  return { sdp: p.sdp() as string, encrypted: !!p.encrypted };
}

describe("RAOP 加密模式(P2 D03)", () => {
  it("auto:沿用 et 判定(et 含 1 ⇒ 加密)", () => {
    const on = sdpOf({ et: "0,1", encryptionMode: "auto" });
    expect(on.encrypted).toBe(true);
    expect(on.sdp).toContain("a=rsaaeskey:");
    const off = sdpOf({ et: "0", encryptionMode: "auto" });
    expect(off.encrypted).toBe(false);
    expect(off.sdp).not.toContain("a=rsaaeskey:");
  });

  it("on:et 缺失也强制加密(个别设备不广播 et)", () => {
    const r = sdpOf({ et: "", encryptionMode: "on" });
    expect(r.encrypted).toBe(true);
    expect(r.sdp).toContain("a=rsaaeskey:");
    expect(r.sdp).toContain("a=aesiv:");
  });

  it("off:et 含 1 也强制不加密(排障用)", () => {
    const r = sdpOf({ et: "0,1", encryptionMode: "off" });
    expect(r.encrypted).toBe(false);
    expect(r.sdp).not.toContain("a=rsaaeskey:");
  });

  it("缺省仍是旧行为(无 et/无模式 ⇒ 不加密)", () => {
    expect(sdpOf({}).encrypted).toBe(false);
  });
});
