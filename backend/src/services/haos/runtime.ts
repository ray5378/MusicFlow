// ==================== HAOS 运行时装配(按用户会话) ====================
// 不再维护全局单例:每个用户一份 HaosSession(store + client + cameraProxy),
// 由 routes/api/haos.ts 与 ws.ts 按当前登录用户取得。
import {
  acquireHaosSession,
  getOrCreateHaosSession,
  haosSnapshotOf,
  haosStatusOf,
  refreshHaosSession,
  releaseHaosSession,
  stopAllHaosSessions,
  type HaosSession,
} from "./session.js";

export function getHaosSession(userId: string): HaosSession {
  return getOrCreateHaosSession(userId);
}

export function refreshUserHaosSession(userId: string): HaosSession {
  return refreshHaosSession(userId);
}

export function stopHaosRuntime(): void {
  stopAllHaosSessions();
}

export function getHaosStatusForUser(userId: string) {
  return haosStatusOf(getOrCreateHaosSession(userId));
}

export function getHaosSnapshotForUser(userId: string) {
  return haosSnapshotOf(getOrCreateHaosSession(userId));
}

export { acquireHaosSession, releaseHaosSession, haosStatusOf, haosSnapshotOf };
export type { HaosSession };
