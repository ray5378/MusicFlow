import { describe, it, expect } from "vitest";
import { isVisibleInSwitcher } from "./playerTargetMeta";

const OWN = "local:u1";

function peer(over: any = {}) {
  return {
    peerId: "dlna:d1",
    kind: "dlna",
    available: true,
    meta: {
      protocol: "dlna",
      labelKey: "playerTarget.dlna",
      icon: "Speaker",
      order: 20,
      remote: true,
      canGroup: true,
    },
    ...over,
  };
}

describe("isVisibleInSwitcher(流转播放选择器只列在线目标)", () => {
  it("在线设备展示", () => {
    expect(isVisibleInSwitcher(peer(), OWN)).toBe(true);
  });

  it("离线设备隐藏", () => {
    expect(isVisibleInSwitcher(peer({ available: false }), OWN)).toBe(false);
  });

  it("available 缺省视为在线(展示)", () => {
    const p: any = peer();
    delete p.available;
    expect(isVisibleInSwitcher(p, OWN)).toBe(true);
  });

  it("别的本机实例离线隐藏、在线展示", () => {
    const localMeta = {
      protocol: "local",
      labelKey: "playerTarget.local",
      icon: "Monitor",
      order: 0,
      remote: false,
      canGroup: false,
    };
    expect(isVisibleInSwitcher(peer({ peerId: "local:u2", kind: "local", available: false, meta: localMeta }), OWN)).toBe(false);
    expect(isVisibleInSwitcher(peer({ peerId: "local:u2", kind: "local", available: true, meta: localMeta }), OWN)).toBe(true);
  });

  it("自己那条本机恒展示(即使 available=false)", () => {
    const self = peer({
      peerId: OWN,
      kind: "local",
      available: false,
      meta: { protocol: "local", labelKey: "playerTarget.local", icon: "Monitor", order: 0, remote: false, canGroup: false },
    });
    expect(isVisibleInSwitcher(self, OWN)).toBe(true);
  });

  it("群组恒展示(容器,成员全离线/空组也要能点进去管理)", () => {
    const group = peer({
      peerId: "group:g1",
      kind: "group",
      available: false,
      meta: { protocol: "group", labelKey: "playerTarget.group", icon: "Users", order: 10, remote: true, canGroup: false },
    });
    expect(isVisibleInSwitcher(group, OWN)).toBe(true);
  });

  it("空值不展示", () => {
    expect(isVisibleInSwitcher(null, OWN)).toBe(false);
    expect(isVisibleInSwitcher(undefined, OWN)).toBe(false);
  });
});
