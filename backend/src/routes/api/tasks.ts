// 自动生成 —— 由 index.ts 物理拆分而来（tasks 域，2 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  adminMiddleware,
  anyJobRunning,
  anyTaskRunning,
  apiError,
  getAsyncTask,
  isBatchBusy,
} from "./shared.js";
import { listTaskRuns, getTaskRun } from "../../services/plugin/taskStore.js";

export function registerTasks(app: Hono): void {
// GET /v1/tasks —— 最近任务运行记录(落库 plugin_task_runs:插件任务 + 异步任务,最新在前)。
// 内存态查询仍走下方 /v1/tasks/:taskId(实时 result/progress);本接口用于历史回看/排障。
app.get("/v1/tasks", adminMiddleware, (c) => {
  const limit = Number(c.req.query("limit") || 50);
  const kind = c.req.query("kind") || undefined;
  const pluginId = c.req.query("pluginId") || undefined;
  return c.json({ success: true, tasks: listTaskRuns(limit, { kind, pluginId }) });
});

app.get("/v1/tasks/:taskId", (c) => {
  const state = getAsyncTask(c.req.param("taskId")!);
  if (!state) {
    // 内存无记录(已修剪/进程重启)→ 回退落库记录(仅历史摘要,无 result 明细),便于排障。
    const run = getTaskRun(c.req.param("taskId")!);
    if (run) return c.json({ success: true, task: run, persisted: true });
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.task.notFound"), 404);
  }
  return c.json({ success: true, task: state });
});

// 全局 busy 状态(前端横幅提示):批量闸被持有(每日推荐/自动匹配/插件每日任务)或
// 异步任务/插件任务在跑 → busy=true。前端据此显示「后台任务运行中」而非假死。

app.get("/v1/system/busy", (c) => {
  const batch = isBatchBusy();
  const tasks = anyTaskRunning();
  const jobs = anyJobRunning();
  return c.json({ success: true, busy: batch || tasks || jobs, detail: { batch, tasks, jobs } });
});

// ==================== Playlist settings (rename / public toggle / auto-sync toggle) ====================
}
