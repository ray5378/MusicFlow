// HAOS WS 服务器生命周期回归(2026-12-30):
// 管理端关闭 HAOS 开关会调用 closeAllHaosClients() 断开客户端;它绝不能销毁升级处理器。
// 否则开关再次打开后,首次 /ws/haos 升级在 haosWss.handleUpgrade 处读 null 抛 TypeError 崩进程。
import "../plugins/_env.js";
import { EventEmitter } from "node:events";
import { describe, it, expect } from "vitest";
import { closeAllHaosClients, haosWsServerReady, initHaosWs } from "../../src/services/haos/ws.js";

describe("HAOS WS 服务器生命周期", () => {
  it("initHaosWs 挂载后就绪;closeAllHaosClients 只断客户端,升级处理器仍可用(不得置空 haosWss)", () => {
    const fakeServer = new EventEmitter();
    initHaosWs(fakeServer as any);
    expect(fakeServer.listenerCount("upgrade")).toBeGreaterThan(0);
    expect(haosWsServerReady()).toBe(true);
    closeAllHaosClients();
    expect(haosWsServerReady()).toBe(true);
    // 再调一次 initHaosWs 不应重复挂监听
    const before = fakeServer.listenerCount("upgrade");
    initHaosWs(fakeServer as any);
    expect(fakeServer.listenerCount("upgrade")).toBe(before);
  });
});
