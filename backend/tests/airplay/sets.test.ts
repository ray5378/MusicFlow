// ==================== P1-10 Home Theater / Stereo Pair 建模 ====================
import { describe, expect, it } from "vitest";
import { deriveAirPlaySets, setForDevice } from "../../src/services/airplay/sets.js";

const ht = [
  { id: "atv", psgid: "SET1", psgtp: "1", pgmid: "0", psgsz: "3", gpn: "客厅" },
  { id: "hp1", psgid: "SET1", psgtp: "1", pgmid: "1", psgsz: "3" },
  { id: "hp2", psgid: "SET1", psgtp: "1", pgmid: "2", psgsz: "3" },
];

describe("Home Theater Set", () => {
  it("★ carrier=Apple TV, silent_member=carrier, endpoints 只含 speaker", () => {
    const sets = deriveAirPlaySets(ht);
    expect(sets).toHaveLength(1);
    const s = sets[0];
    expect(s.kind).toBe("home-theater");
    expect(s.carrierId).toBe("atv");
    expect(s.members).toEqual(["atv", "hp1", "hp2"]);
    expect(s.endpoints).toEqual(["hp1", "hp2"]);
    expect(s.silentMemberId).toBe("atv");
    expect(s.rendersAudio).toEqual({ atv: false, hp1: true, hp2: true });
    expect(s.roles).toEqual({ atv: "carrier", hp1: "speaker", hp2: "speaker" });
    expect(s.roomName).toBe("客厅");
  });

  it("缺 carrier 记录(pgmid>0)也不崩:位置最小者代理 carrier", () => {
    const s = deriveAirPlaySets([
      { id: "hp2", psgid: "S2", psgtp: "1", pgmid: "2" },
      { id: "hp1", psgid: "S2", psgtp: "1", pgmid: "1" },
    ])[0];
    expect(s.carrierId).toBe("hp1");
    expect(s.endpoints).toEqual(["hp2"]);
  });

  it("psgtp != 1 不按 Home Theater 处理", () => {
    expect(deriveAirPlaySets([{ id: "x", psgid: "S3", psgtp: "0", pgmid: "0" }])).toHaveLength(0);
  });
});

describe("Stereo Pair", () => {
  it("★ 同 tsid 两台 = 一个 pair,两端点都出声,无 silent member", () => {
    const sets = deriveAirPlaySets([{ id: "b", tsid: "PAIR1" }, { id: "a", tsid: "PAIR1" }]);
    expect(sets).toHaveLength(1);
    const s = sets[0];
    expect(s.kind).toBe("stereo-pair");
    expect(s.carrierId).toBe("a"); // 稳定:deviceId 最小
    expect(s.endpoints).toEqual(["a", "b"]);
    expect(s.silentMemberId).toBeUndefined();
    expect(s.rendersAudio).toEqual({ a: true, b: true });
  });

  it("只有单边 tsid 记录 → 不建 pair(等人到齐)", () => {
    expect(deriveAirPlaySets([{ id: "a", tsid: "PAIR2" }])).toHaveLength(0);
  });

  it("★ Home Theater 成员同时带 tsid → 归属 set,不再建 pair", () => {
    const sets = deriveAirPlaySets([
      ...ht,
      { id: "hp1", tsid: "PAIRX" },
      { id: "hp2", tsid: "PAIRX" },
    ]);
    expect(sets.map((s) => s.kind)).toEqual(["home-theater"]);
    expect(setForDevice(ht, "hp1")?.carrierId).toBe("atv");
  });
});
