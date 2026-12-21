// ==================== 子进程插件歌单刷新 → 主进程 WS 定向推送 ====================
//
// 问题:每日任务/插件 runDailyJob 在**一次性批量子进程**里执行(randomSongs 等),
// 子进程内 EventEmitter.emit 只作用于子进程内存,主进程的 WS 服务收不到 →
// 客户端拿不到刷新通知。进程内 EventEmitter 不跨进程。
//
// 方案:子进程刷新后写一行 `plugin_pending_notifications` 标记(logical_id+user_id+
// event_type),主进程 worker 定时消费 → 经本模块的 EventEmitter 发给 ws/index 订阅者
// 定向推送 → 删除标记。DB 幂等(复合主键),重复写覆盖同一行;主进程单飞消费。
//
// 本模块**不 import ws/index**(避免 randomSongs → notificationQueue → ws/index →
// randomSongs 的循环依赖);只导出轻量 EventEmitter,由 ws/index 订阅(与订阅
// randomSongsEvents 同款)。randomSongs 侧只调 enqueuePendingNotification 写 DB。

import { EventEmitter } from "events";
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("NOTIF-QUEUE");

/** 主进程消费到待推送标记时 emit:(userId, eventType, playlistId)。ws/index 订阅后 sendToUser。 */
export const pendingNotifEvents = new EventEmitter();
export const PENDING_NOTIF_EVENT = "pending-notification";

/** 子进程写待通知标记(幂等;复合主键冲突时刷新 created_at)。 */
export function enqueuePendingNotification(logicalId: string, userId: string, eventType: string): void {
  const lid = String(logicalId || "").trim();
  const uid = String(userId || "").trim();
  const type = String(eventType || "").trim();
  if (!lid || !uid || !type) return;
  try {
    sqlite.prepare(
      `INSERT INTO plugin_pending_notifications (logical_id, user_id, event_type, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(logical_id, user_id, event_type) DO UPDATE SET created_at = excluded.created_at`,
    ).run(lid, uid, type, new Date().toISOString());
  } catch (e: any) {
    // 表未建(老库迁移未跑)时静默跳过,不影响生成主流程。
    log.warn(`写待通知标记失败(${lid}, ${uid}, ${type}): ${e?.message || e}`);
  }
}

/** 主进程消费一次:读取全部标记 → emit → 删除。返回消费条数。 */
export function drainPendingNotifications(): number {
  let rows: any[];
  try {
    rows = sqlite.prepare("SELECT logical_id, user_id, event_type FROM plugin_pending_notifications").all() as any[];
  } catch {
    return 0;
  }
  if (!rows.length) return 0;
  let n = 0;
  for (const r of rows) {
    try {
      pendingNotifEvents.emit(PENDING_NOTIF_EVENT, r.user_id, r.event_type, r.logical_id);
      sqlite.prepare(
        "DELETE FROM plugin_pending_notifications WHERE logical_id=? AND user_id=? AND event_type=?",
      ).run(r.logical_id, r.user_id, r.event_type);
      n++;
    } catch (e: any) {
      log.warn(`消费待通知标记失败(${r.logical_id}, ${r.user_id}): ${e?.message || e}`);
    }
  }
  return n;
}

let timer: ReturnType<typeof setInterval> | null = null;
let draining = false;

/** 启动主进程待通知消费 worker(3s 一轮,单飞)。 */
export function startNotificationWorker(intervalMs = 3000): void {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    if (draining) return;
    draining = true;
    try { drainPendingNotifications(); } catch { /* 单轮失败不影响下轮 */ }
    finally { draining = false; }
  }, intervalMs);
  timer.unref?.();
}

export function stopNotificationWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
