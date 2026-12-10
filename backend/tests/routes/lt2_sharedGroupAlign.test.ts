// MUST be the first import:隔离 DATA_DIR 后再加载后端模块。
import "../plugins/_env.js";

// `routes/api/shared.ts` 里「流转/组对齐」三处运行时的残余未覆盖分支补测:
//   tryArmSendspinBorrow  557-561(reason 回执 + armed 回执)/ 566-568(武装异常吞掉)
//   detachFromActiveGroups 593-599(显式操控→自动脱离组:成功 + 失败)
//   alignGroupMembers     611-614(DLNA 成员加入对齐失败)/
//                         623-624(sendspin 加入失败)/ 630-631(sendspin 摘除失败)
//
// 为什么用叶子 mock 而不是打 HTTP:这三段的调用方是"设备/服务层",真实触发需要两台
// sendspin 设备 + DLNA 设备同时在线。这里锁的是**失败语义**:借流没成必须退回常规对齐、
// 单个成员对齐失败必须被吞掉且不影响其余成员 —— 这些正是零覆盖的 catch 分支。
//
// 手法参照 sharedHelpers.test.ts:**以真实模块为底,只换叶子**;gm / 队列控制器单例
// 换成受控假体,断言打在"对外可见的副作用"上(调用参数),而不是内部实现。
import { beforeEach, describe, expect, it, vi } from "vitest";

type Any = any;

const leaf = vi.hoisted(() => ({
  sendspinArmBorrow: vi.fn(),
  sendspinGroupNameForPeer: vi.fn(),
  sendspinGroupJoin: vi.fn(),
  sendspinGroupLeave: vi.fn(),
  sendspinGroupTransport: vi.fn(),
  gmGet: vi.fn(),
  gmApplyMemberDelta: vi.fn(),
  gmGetVolume: vi.fn(),
  activeGroupOfDevice: vi.fn(),
  rejoinMembers: vi.fn(),
}));


vi.mock("../../src/services/group/index.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  getGroupManager: () => ({
    get: leaf.gmGet,
    applyMemberDelta: leaf.gmApplyMemberDelta,
    getVolume: leaf.gmGetVolume,
  }),
}));

vi.mock("../../src/services/player/index.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  getQueueController: () => ({
    activeGroupOfDevice: leaf.activeGroupOfDevice,
    rejoinMembers: leaf.rejoinMembers,
  }),
}));

import {
  tryArmSendspinBorrow,
  detachFromActiveGroups,
  alignGroupMembers,
} from "../../src/routes/api/shared.js";

const MISS = { armed: false, positionSeconds: null, songId: null };

beforeEach(() => {
  for (const f of Object.values(leaf)) (f as Any).mockReset();
  leaf.sendspinGroupJoin.mockResolvedValue(undefined);
  leaf.sendspinGroupLeave.mockResolvedValue(undefined);
  leaf.sendspinGroupTransport.mockResolvedValue(undefined);
  leaf.rejoinMembers.mockResolvedValue(undefined);
  leaf.gmApplyMemberDelta.mockReturnValue(undefined);
  leaf.gmGetVolume.mockReturnValue(100);
});

describe("tryArmSendspinBorrow", () => {
  it("有一端不是 sendspin → 未武装(没有可移交的流对象)", async () => {
    leaf.sendspinGroupNameForPeer.mockReturnValueOnce(null).mockReturnValueOnce("to");
    await expect(tryArmSendspinBorrow("dlna:d1", "sendspin:c1", 5)).resolves.toEqual(MISS);
  });

  // [MA-Only 2026-12-10] 借流是 native sendspin 专属捷径（把源端已解码的整条流接到
  // 目标端）。MA 成为唯一渲染后端后本进程没有「泵」，无流可移交 ⇒ 恒 miss，
  // 调用方一律走常规对齐（seek + 落位确认）。
  it("两端都是 sendspin 也恒未武装(本进程已无泵可移交)", async () => {
    leaf.sendspinGroupNameForPeer.mockReturnValue("grp");
    leaf.sendspinArmBorrow.mockResolvedValue({ armed: true, positionMs: 12500, songId: "sg1" });
    await expect(tryArmSendspinBorrow("sendspin:a", "sendspin:b", 5)).resolves.toEqual(MISS);
    expect(leaf.sendspinArmBorrow).not.toHaveBeenCalled();
  });
});

describe("detachFromActiveGroups", () => {
  it("设备不属于任何活跃组 → 直接返回(不触碰组状态)", async () => {
    leaf.activeGroupOfDevice.mockReturnValue(undefined);
    await expect(detachFromActiveGroups({ kind: "sendspin", id: "c1" })).resolves.toBeUndefined();
    expect(leaf.gmApplyMemberDelta).not.toHaveBeenCalled();
  });

  it("活跃组里找不到该成员的原样写法 → 直接返回(不误删别人)", async () => {
    leaf.activeGroupOfDevice.mockReturnValue("g-1");
    leaf.gmGet.mockReturnValue({ memberIds: ["dlna:other"] });
    await expect(detachFromActiveGroups({ kind: "sendspin", id: "c1" })).resolves.toBeUndefined();
    expect(leaf.gmApplyMemberDelta).not.toHaveBeenCalled();
  });

  it("命中成员 → 从组里摘除(按原样写法删),断流对齐交给 MA", async () => {
    leaf.activeGroupOfDevice.mockReturnValue("g-1");
    leaf.gmGet.mockReturnValue({ memberIds: ["sendspin:c1", "sendspin:c2"] });
    await expect(detachFromActiveGroups({ kind: "sendspin", id: "c1" })).resolves.toBeUndefined();
    expect(leaf.gmApplyMemberDelta).toHaveBeenCalledWith("g-1", { remove: ["sendspin:c1"] });
    // [MA-Only 2026-12-10] native 的 sendspin 组会话已删除：set_members 对账由 MA 接管。
    expect(leaf.sendspinGroupLeave).not.toHaveBeenCalled();
  });

  it("脱离过程中抛错 → 记日志吞掉(不能把用户的播放指令打回)", async () => {
    leaf.activeGroupOfDevice.mockReturnValue("g-1");
    leaf.gmGet.mockReturnValue({ memberIds: ["sendspin:c1"] });
    leaf.gmApplyMemberDelta.mockImplementationOnce(() => { throw new Error("库里没有这个组"); });
    await expect(detachFromActiveGroups({ kind: "sendspin", id: "c1" })).resolves.toBeUndefined();
  });
});

describe("alignGroupMembers", () => {
  it("DLNA 成员加入对齐失败 → 吞掉,不影响接口成功", async () => {
    leaf.rejoinMembers.mockRejectedValueOnce(new Error("cast 失败"));
    await expect(alignGroupMembers("g-1", ["dlna:dev1"], [])).resolves.toBeUndefined();
    expect(leaf.rejoinMembers).toHaveBeenCalledWith("g-1", ["dev1"]);
  });

  // [MA-Only 2026-12-10] sendspin 成员的入组/摘组由 ma/groups.ts 的 set_members 对账
  // 接管，本进程不再维护 sendspin 组会话（native 运行时已随 A3 删除）。
  it("sendspin 成员增删不触碰 native 组会话(全部交给 MA 对账)", async () => {
    await expect(alignGroupMembers("g-1", ["sendspin:c1"], ["sendspin:c2"])).resolves.toBeUndefined();
    expect(leaf.sendspinGroupTransport).not.toHaveBeenCalled();
    expect(leaf.sendspinGroupJoin).not.toHaveBeenCalled();
    expect(leaf.sendspinGroupLeave).not.toHaveBeenCalled();
  });

  it("空增删是 no-op(不触碰任何服务层)", async () => {
    await alignGroupMembers("g-1", [], []);
    expect(leaf.rejoinMembers).not.toHaveBeenCalled();
    expect(leaf.sendspinGroupJoin).not.toHaveBeenCalled();
    expect(leaf.sendspinGroupLeave).not.toHaveBeenCalled();
  });
});
