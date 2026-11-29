// [P0-A 2026-11-29] 同目标拨号单飞:并发两次 dialPlayer 只能落一次 socket,
//   两次调用复用一个 promise;在途期间 isDialing() 为 true,落地后清空。
import { describe, it, expect, vi } from "vitest";
import { SendspinServer } from "../../src/services/sendspin/server.js";

function makeBareServer() {
  const srv: any = Object.create(SendspinServer.prototype);
  srv.pendingDials = new Map();
  srv.clients = new Map();
  srv.log = vi.fn();
  return srv;
}

describe("P0-A ESP32 重连单飞", () => {
  it("同一设备并发两次拨号 → 只发一次", async () => {
    const srv = makeBareServer();
    let innerCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fakeConn = { clientId: "dev-1" };
    srv.dialPlayerInner = vi.fn(async () => {
      innerCalls += 1;
      await gate;
      return fakeConn;
    });

    const url = "ws://192.168.10.246:8928/sendspin";
    const p1 = srv.dialPlayer(url, 5_000);
    const p2 = srv.dialPlayer(url, 5_000);
    expect(srv.isDialing("192.168.10.246", 8928)).toBe(true);
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(innerCalls).toBe(1);
    expect(a).toBe(fakeConn);
    expect(b).toBe(fakeConn);
    expect(srv.isDialing("192.168.10.246", 8928)).toBe(false);
    expect(srv.pendingDials.size).toBe(0);
  });
});
