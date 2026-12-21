// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { sqlite, initDatabase } from "../../../src/db/index.js";
import {
  enqueuePendingNotification,
  drainPendingNotifications,
  pendingNotifEvents,
  PENDING_NOTIF_EVENT,
} from "../../../src/services/ws/notificationQueue.js";

beforeAll(() => { initDatabase(); });
beforeEach(() => {
  sqlite.prepare("DELETE FROM plugin_pending_notifications").run();
});

describe("阶段4B:batch 子进程待通知标记 → 主进程消费", () => {
  it("写标记幂等(同 logical+user+type 覆盖一行)", () => {
    enqueuePendingNotification("pl-random-songs", "u1", "random-songs-changed");
    enqueuePendingNotification("pl-random-songs", "u1", "random-songs-changed");
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_pending_notifications").get() as any).n).toBe(1);
  });

  it("消费 emit 定向事件并删除标记", () => {
    const seen: any[] = [];
    const handler = (...a: any[]) => seen.push(a);
    pendingNotifEvents.on(PENDING_NOTIF_EVENT, handler);
    try {
      enqueuePendingNotification("pl-random-songs", "u1", "random-songs-changed");
      enqueuePendingNotification("pl-daily-today", "u2", "playlist:generated");
      expect(drainPendingNotifications()).toBe(2);
      expect(seen).toContainEqual(["u1", "random-songs-changed", "pl-random-songs"]);
      expect(seen).toContainEqual(["u2", "playlist:generated", "pl-daily-today"]);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_pending_notifications").get() as any).n).toBe(0);
      expect(drainPendingNotifications()).toBe(0);
    } finally {
      pendingNotifEvents.off(PENDING_NOTIF_EVENT, handler);
    }
  });

  it("不同用户/事件类型各自独立", () => {
    enqueuePendingNotification("pl-random-songs", "u1", "random-songs-changed");
    enqueuePendingNotification("pl-random-songs", "u2", "random-songs-changed");
    enqueuePendingNotification("pl-random-songs", "u1", "playlist:generated");
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_pending_notifications").get() as any).n).toBe(3);
  });

  it("空参数不写标记", () => {
    enqueuePendingNotification("", "u1", "x");
    enqueuePendingNotification("pl-x", "", "x");
    enqueuePendingNotification("pl-x", "u1", "");
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_pending_notifications").get() as any).n).toBe(0);
  });
});
