// ==================== player/index.ts 的真实接线 ====================
// 其它 tests/player 文件几乎都 vi.mock("services/player/index.js")(为了注入 fake
// 控制器),于是这个文件的单例工厂与 wirePlayerQueueControllers 长期 0 覆盖。
// 渲染器插件化覆盖率门禁把 src/services/player/** 计入统计,这里补一个**不 mock**
// 的接线用例:验证「PlayerController 决策 → QueueController.handleDecision」真的接上,
// 而不是只靠测试里的本地复刻假定。
import { afterEach, describe, expect, it, vi } from "vitest";

describe("player/index.ts 单例与接线", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getPlayerController / getQueueController 各自返回同一实例(接线只建一次)", async () => {
    const mod = await import("../../src/services/player/index.js");
    expect(mod.getPlayerController()).toBe(mod.getPlayerController());
    expect(mod.getQueueController()).toBe(mod.getQueueController());
  });

  it("wirePlayerQueueControllers 把决策转发给 QueueController.handleDecision", async () => {
    const mod = await import("../../src/services/player/index.js");
    const pc = mod.getPlayerController();
    const qc = mod.getQueueController();
    const spy = vi.spyOn(qc, "handleDecision").mockResolvedValue(undefined);

    mod.wirePlayerQueueControllers();
    pc.onDecision("advance", "dlna:d1");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("advance", "dlna:d1");
  });
});
