// ==================== mDNS 广播生命周期 ====================
// bonjour-service 需要真实 UDP 5353 端口,测试里整体 mock,只验证本模块的
// 发布/撤销/共享实例/异常兜底逻辑。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";

const M = vi.hoisted(() => ({
  published: [] as any[],
  instances: 0,
  destroyed: 0,
  stopped: [] as any[],
  publishThrows: false as boolean,
}));

vi.mock("bonjour-service", () => ({
  Bonjour: class {
    constructor() {
      M.instances++;
    }
    publish(opts: any) {
      if (M.publishThrows) throw new Error("publish failed");
      const svc = { opts, stop: () => M.stopped.push(opts), __svc: true };
      M.published.push(opts);
      return svc;
    }
    destroy() {
      M.destroyed++;
    }
  },
}));

import {
  startMdnsBroadcast,
  stopMdnsBroadcast,
} from "../../../src/services/discovery/mdns.js";

beforeEach(() => {
  // 先复位模块内单例(它会 stop 上一次测试残留的服务),再清零计数,
  // 否则残留的 stop 会被算进本次用例的断言里。
  stopMdnsBroadcast();
  M.published = [];
  M.instances = 0;
  M.destroyed = 0;
  M.stopped = [];
  M.publishThrows = false;
});

describe("mDNS 广播", () => {
  it("startMdnsBroadcast 发布 _musicflow._tcp 并携带 version/uuid", () => {
    startMdnsBroadcast(46400);
    expect(M.published.length).toBe(1);
    const opts = M.published[0];
    expect(opts.type).toBe("musicflow");
    expect(opts.protocol).toBe("tcp");
    expect(opts.port).toBe(46400);
    expect(typeof opts.txt.version).toBe("string");
    // uuid 必须是稳定的 36 位 UUID(HA 用 unique_id 去重)
    expect(opts.txt.uuid).toMatch(/^[0-9a-f-]{36}$/i);
    expect(opts.name.startsWith("MusicFlow-")).toBe(true);
  });

  it("重复 start 不重复发布,也不新建 Bonjour 实例", () => {
    startMdnsBroadcast(46400);
    const before = M.instances;
    startMdnsBroadcast(46400);
    expect(M.published.length).toBe(1);
    expect(M.instances).toBe(before);
  });

  it("publish 抛错被捕获(不冒泡,服务继续可用)", () => {
    M.publishThrows = true;
    expect(() => startMdnsBroadcast(46400)).not.toThrow();
  });

  it("stopMdnsBroadcast 停掉主服务并销毁实例", () => {
    startMdnsBroadcast(46400);
    stopMdnsBroadcast();
    expect(M.stopped.length).toBe(1);
    expect(M.destroyed).toBe(1);
    // 停完可以重新起
    startMdnsBroadcast(46400);
    expect(M.published.length).toBe(2);
  });

});
