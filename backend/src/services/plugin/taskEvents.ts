// ==================== 插件任务进度/完成事件总线 ====================
//
// 轻量进程内事件源:jobRunner / asyncTasks 在任务状态变化时 emit;
// services/ws/index.ts 订阅后经现有 /ws 通道广播给已连接客户端
// (消息 type = "task_progress" / "task_finished",与已有 peer/player 消息并列)。
//
// 单独成模块的目的:任务执行方(含单测)不必 import ws/index(会拉入
// dlnaEventing/queue 等一大片依赖),测试可安全引入本模块断言事件发出。

import { EventEmitter } from "events";

export interface TaskEventPayload {
  /** 事件类型:进度变化 / 终态(ok|error) */
  type: "task_progress" | "task_finished";
  /** 任务运行 id(taskStore 主键) */
  taskId: string;
  /** 任务类别:plugin-job(插件后台方法)或 asyncTasks 的 kind */
  kind: string;
  pluginId?: string;
  method?: string;
  status: "running" | "ok" | "error";
  progress?: unknown;
  summary?: unknown;
  error?: string;
  sandboxCode?: string;
  hint?: string;
  attempts?: number;
  startedAt?: string;
  finishedAt?: string;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(50);

export const TASK_EVENT = "plugin-task";

/** 订阅任务事件(ws 推送层使用)。 */
export function onTaskEvent(fn: (ev: TaskEventPayload) => void): () => void {
  emitter.on(TASK_EVENT, fn);
  return () => emitter.off(TASK_EVENT, fn);
}

// progress 事件按任务限流:批量子进程进度回调可能非常密集(每首歌一次),
// 200ms 内同一任务只发一条(终态事件不受限,始终送达)。
const THROTTLE_MS = 200;
const lastProgressAt = new Map<string, number>();

/** 发送任务事件(同步、不抛错)。 */
export function emitTaskEvent(ev: TaskEventPayload): void {
  try {
    if (ev.type === "task_progress") {
      const last = lastProgressAt.get(ev.taskId) ?? 0;
      const now = Date.now();
      if (now - last < THROTTLE_MS) return;
      lastProgressAt.set(ev.taskId, now);
      if (lastProgressAt.size > 2000) {
        // 防长期运行内存膨胀:只清最老的一批
        const it = lastProgressAt.keys();
        for (let i = 0; i < 500; i++) { const k = it.next().value; if (k === undefined) break; lastProgressAt.delete(k); }
      }
    } else {
      lastProgressAt.delete(ev.taskId);
    }
    emitter.emit(TASK_EVENT, ev);
  } catch { /* 事件推送失败不得影响任务本身 */ }
}

/** 测试专用:清空限流状态。 */
export function _resetTaskEventsForTest(): void {
  lastProgressAt.clear();
  emitter.removeAllListeners(TASK_EVENT);
}
