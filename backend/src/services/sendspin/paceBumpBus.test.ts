// paceBumpBus 上限回归守卫（2026-11-30 17:51:52 120s 锚点跳变事故）。
import { describe, it, expect, beforeEach } from "vitest";
import { paceBumpBus } from "./paceBumpBus.js";

describe("paceBumpBus", () => {
  beforeEach(() => paceBumpBus.reset());

  it("积压封顶 2s：连续请求不会无限累积", () => {
    paceBumpBus.add(2_000); paceBumpBus.add(2_000); paceBumpBus.add(2_000);
    expect(paceBumpBus.peek()).toBe(2_000);
  });

  it("单次放行封顶 1s，超出部分丢弃", () => {
    paceBumpBus.add(2_000);
    paceBumpBus.approve();
    expect(paceBumpBus.takeApproved()).toBe(1_000);
    expect(paceBumpBus.takeApproved()).toBe(0);
    expect(paceBumpBus.peek()).toBe(0);
  });

  it("reject 清空待审与缺口", () => {
    paceBumpBus.add(2_000, 2_400);
    expect(paceBumpBus.peekDeficit()).toBe(2_400);
    expect(paceBumpBus.reject()).toBe(2_000);
    expect(paceBumpBus.peek()).toBe(0);
    expect(paceBumpBus.peekDeficit()).toBe(0);
  });

  it("未 approve 的量泵取不到", () => {
    paceBumpBus.add(2_000);
    expect(paceBumpBus.takeApproved()).toBe(0);
  });

  it("停读追赶：额度封顶 8s，按步释放", () => {
    paceBumpBus.requestCatchup(5_000);
    paceBumpBus.requestCatchup(5_000);
    expect(paceBumpBus.peekCatchup()).toBe(8_000);
    expect(paceBumpBus.takeCatchup(25)).toBe(25);
    expect(paceBumpBus.peekCatchup()).toBe(7_975);
    expect(paceBumpBus.takeCatchup(10_000)).toBe(7_975);
    expect(paceBumpBus.peekCatchup()).toBe(0);
  });

  it("reset 同时清空追赶额度", () => {
    paceBumpBus.requestCatchup(3_000);
    paceBumpBus.reset();
    expect(paceBumpBus.peekCatchup()).toBe(0);
  });
});
