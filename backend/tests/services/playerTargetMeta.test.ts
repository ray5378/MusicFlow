// 播放目标元数据契约(§20.8 PTM-1 / PTM-2)。
//
// 元数据是切换器 / 播放器页 / 下游选择器的**唯一**协议差异来源:
//   · 五类内置目标必须齐全且字段完整;
//   · 未知协议必须落「通用 meta」,绝不默认成 DLNA(旧实现隐式兜底);
//   · `/v1/peers` 与 WS `peer_snapshot` 共用的唯一出口必须每行都带 meta。
import { describe, it, expect } from "vitest";
import {
  BUILTIN_PLAYER_TARGET_PROTOCOLS,
  genericPlayerTargetMeta,
  getPlayerTargetMeta,
  resolvePeerTargetMeta,
} from "../../src/services/playerTargetMeta.js";
import { decoratePeersForClient } from "../../src/services/access.js";

describe("PlayerTargetMeta(PTM-1)", () => {
  it("五类内置目标齐全,字段完整且排序固定(本机/群组置前)", () => {
    expect(BUILTIN_PLAYER_TARGET_PROTOCOLS.sort()).toEqual(
      ["airplay", "dlna", "group", "local", "sendspin"].sort(),
    );
    const order = BUILTIN_PLAYER_TARGET_PROTOCOLS
      .map((k) => getPlayerTargetMeta(k))
      .sort((a, b) => a.order - b.order)
      .map((m) => m.protocol);
    expect(order).toEqual(["local", "group", "dlna", "airplay", "sendspin"]);

    for (const kind of BUILTIN_PLAYER_TARGET_PROTOCOLS) {
      const m = getPlayerTargetMeta(kind);
      expect(m.protocol).toBe(kind);
      expect(m.labelKey).toBe(`playerTarget.${kind}`);
      expect(typeof m.icon).toBe("string");
      expect(m.icon.length).toBeGreaterThan(0);
      expect(typeof m.remote).toBe("boolean");
      expect(typeof m.canGroup).toBe("boolean");
      expect(typeof m.actions.scan).toBe("boolean");
      expect(typeof m.actions.pair).toBe("boolean");
      expect(typeof m.actions.settings).toBe("boolean");
      expect(Array.isArray(m.capabilities)).toBe(true);
      expect(m.capabilities.length).toBeGreaterThan(0);
    }
  });

  it("组队能力:只有 AirPlay / Sendspin 可进组,本机/群组/DLNA 不可", () => {
    expect(getPlayerTargetMeta("airplay").canGroup).toBe(true);
    expect(getPlayerTargetMeta("sendspin").canGroup).toBe(true);
    for (const kind of ["local", "group", "dlna"]) {
      expect(getPlayerTargetMeta(kind).canGroup).toBe(false);
    }
  });

  it("未知协议 → 通用 meta(protocol=kind / order=1000 / 全动作 false),绝不落 DLNA", () => {
    const unknown = getPlayerTargetMeta("third-party-x");
    expect(unknown.protocol).toBe("third-party-x");
    expect(unknown.labelKey).toBe("playerTarget.generic");
    expect(unknown.order).toBe(1000);
    expect(unknown.remote).toBe(true);
    expect(unknown.canGroup).toBe(false);
    expect(unknown.actions).toEqual({ scan: false, pair: false, settings: false });
    expect(unknown.capabilities).toEqual([]);
    expect(unknown).toEqual(genericPlayerTargetMeta("third-party-x"));
    // 不是 DLNA 的隐式兜底
    expect(unknown.labelKey).not.toBe(getPlayerTargetMeta("dlna").labelKey);
  });

  it("空 kind 也走通用 meta(不 panic、不落任何已知协议)", () => {
    expect(getPlayerTargetMeta("").protocol).toBe("unknown");
    expect(getPlayerTargetMeta("").labelKey).toBe("playerTarget.generic");
  });

  it("调用方显式给能力位时优先采用(与 manifest / 设备能力同源)", () => {
    const m = getPlayerTargetMeta("dlna", ["play"]);
    expect(m.capabilities).toEqual(["play"]);
    // 空数组 = 未上报 → 回退协议静态能力
    expect(getPlayerTargetMeta("dlna", []).capabilities).toContain("pause");
  });

  it("resolvePeerTargetMeta:内置协议解析出对应 meta,未知协议仍是通用 meta", () => {
    expect(resolvePeerTargetMeta("group", "g1").protocol).toBe("group");
    expect(resolvePeerTargetMeta("dlna", "d1").protocol).toBe("dlna");
    const unknown = resolvePeerTargetMeta("vendor-x", "v1");
    expect(unknown.protocol).toBe("vendor-x");
    expect(unknown.order).toBe(1000);
  });
});

describe("唯一出口补 meta(PTM-2)", () => {
  it("decoratePeersForClient 每行都带 meta(/v1/peers 与 WS peer_snapshot 共用)", () => {
    const rows = decoratePeersForClient(
      [
        { peerId: "local:u1", kind: "local", name: "我" },
        { peerId: "group:g1", kind: "group", name: "全屋" },
        { peerId: "dlna:d1", kind: "dlna", name: "电视" },
        { peerId: "airplay:ap1", kind: "airplay", name: "客厅" },
        { peerId: "sendspin:s1", kind: "sendspin", name: "ESP" },
        { peerId: "vendor:v1", kind: "vendor", name: "第三方" },
      ],
      "u1",
      true,
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.meta, `row ${row.peerId} 缺 meta`).toBeTruthy();
      expect(row.meta.protocol).toBe(row.kind);
    }
    // 未知协议不得被当成 DLNA
    const vendor = rows.find((r) => r.peerId === "vendor:v1")!;
    expect(vendor.meta).toEqual(genericPlayerTargetMeta("vendor"));
    expect(vendor.meta.actions.scan).toBe(false);
    // 群组带设备级设置入口,本机不带
    expect(rows.find((r) => r.peerId === "group:g1")!.meta.actions.settings).toBe(true);
    expect(rows.find((r) => r.peerId === "local:u1")!.meta.actions.settings).toBe(false);
  });
});
