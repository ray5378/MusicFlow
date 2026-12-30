// HAOS 按用户会话池隔离测试。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { v4 as uuidv4 } from "uuid";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import {
  __setHaosTestClientFactory,
  broadcastToSession,
  dropHaosSession,
  getOrCreateHaosSession,
  haosSessionCount,
  refreshHaosSession,
  stopAllHaosSessions,
} from "../../src/services/haos/session.js";
import { clearUserHaosConfig, writeUserHaosConfig } from "../../src/services/haos/config.js";

function seedUser() {
  const id = uuidv4();
  db.insert(users).values({
    id,
    username: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    password: "",
    salt: "salt",
    subsonicSalt: "subsalt",
    passEnc: encryptPassword("pw"),
    isAdmin: 0,
    isActive: 1,
    email: "",
  }).run();
  return id;
}

function fakeWs() {
  const sent: any[] = [];
  return { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)), sent } as any;
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

beforeEach(() => {
  db.delete(users).run();
  stopAllHaosSessions();
  __setHaosTestClientFactory(() => ({ callService: async () => ({}), start: () => {}, stop: () => {}, getCameraStreamUrl: async () => "" }));
});

afterEach(() => {
  stopAllHaosSessions();
  __setHaosTestClientFactory(null);
});

describe("HAOS 会话池按用户隔离", () => {
  it("不同用户的配置/store/client 完全独立", () => {
    const a = seedUser();
    const b = seedUser();
    writeUserHaosConfig(a, { haUrl: "http://127.0.0.1:8123", haToken: "TOKEN_A", allowSelfSigned: false });
    writeUserHaosConfig(b, { haUrl: "http://127.0.0.1:9999", haToken: "TOKEN_B", allowSelfSigned: true });

    const sa = getOrCreateHaosSession(a);
    const sb = getOrCreateHaosSession(b);
    expect(sa).not.toBe(sb);
    expect(sa.store).not.toBe(sb.store);
    expect(sa.client).not.toBe(sb.client);
    expect(sa.config.url).toBe("http://127.0.0.1:8123");
    expect(sb.config.url).toBe("http://127.0.0.1:9999");
    expect(sb.config.allowSelfSigned).toBe(true);

    sa.store.applyHaosSnapshot({ states: [{ entity_id: "switch.a", state: "on" }] });
    expect(sa.store.getHaosEntity("switch.a")?.state).toBe("on");
    expect(sb.store.getHaosEntity("switch.a")).toBeNull();
    expect(sb.store.getHaosStatus().entityCount).toBe(0);
  });

  it("广播只发给该用户会话下的页面", () => {
    const a = seedUser();
    const b = seedUser();
    const sa = getOrCreateHaosSession(a);
    const sb = getOrCreateHaosSession(b);
    const wa = fakeWs();
    const wb = fakeWs();
    sa.wsClients.add(wa);
    sb.wsClients.add(wb);

    broadcastToSession(sa, { type: "haos_state_changed", entity_id: "switch.a", state: "on" });
    expect(wa.sent).toEqual([{ type: "haos_state_changed", entity_id: "switch.a", state: "on" }]);
    expect(wb.sent).toEqual([]);
  });

  it("刷新配置后重建会话并丢弃旧快照", () => {
    const a = seedUser();
    const s1 = getOrCreateHaosSession(a);
    s1.store.applyHaosSnapshot({ states: [{ entity_id: "switch.old", state: "on" }] });
    writeUserHaosConfig(a, { haUrl: "http://127.0.0.1:8124", haToken: "NEW", allowSelfSigned: false });
    const s2 = refreshHaosSession(a);
    expect(s2).not.toBe(s1);
    expect(s2.config.url).toBe("http://127.0.0.1:8124");
    expect(s2.store.getHaosEntity("switch.old")).toBeNull();
  });

  it("drop 后会话从池中移除", () => {
    const a = seedUser();
    getOrCreateHaosSession(a);
    expect(haosSessionCount()).toBe(1);
    dropHaosSession(a);
    expect(haosSessionCount()).toBe(0);
    clearUserHaosConfig(a);
  });
});
