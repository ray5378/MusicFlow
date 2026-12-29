// ==================== 任务落库 / WS 事件 / 失败重试(2026-12-29) ====================
// 覆盖主线2第3项:
//   - jobRunner:启动/结束都落库 plugin_task_runs,并 emit task_progress/task_finished;
//   - 瞬时错误自动重试(指数退避,MF_PLUGIN_JOB_MAX_ATTEMPTS/RETRY_BASE_MS 可调),
//     沙箱限制类错误不重试(保持既有语义);
//   - asyncTasks:启动/进度/终态落库 + emit 事件。
import "./_env.js";

import { describe, it, expect, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  runBatchJob: vi.fn(async (kind: string, args: any, opts?: any) => ({ result: { kind, args }, childRss: 0 })),
}));
vi.mock("../../src/batch/runner.js", () => ({ runBatchJob: h.runBatchJob }));

import { initDatabase } from "../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import {
  runPluginJob,
  getPluginJobState,
  _setPluginJobExecForTest,
  isRetryableJobError,
} from "../../src/services/plugin/jobRunner.js";
import { getTaskRun, listTaskRuns } from "../../src/services/plugin/taskStore.js";
import { onTaskEvent, _resetTaskEventsForTest, type TaskEventPayload } from "../../src/services/plugin/taskEvents.js";
import {
  startAsyncTask,
  getAsyncTask,
  _resetAsyncTasksForTest,
  _setBatchRunnerForTest,
} from "../../src/services/plugin/asyncTasks.js";

initDatabase();

const U = Math.random().toString(36).slice(2, 8);
const pid = (s: string) => `lt5-${s}-${U}`;
const manifest = (id: string) => ({ id, name: id, version: "1.0.0", type: "recommender", capabilities: ["dailyPlaylist"] } as any);

async function waitSettled(id: string, ms = 4000) {
  const t = Date.now();
  for (;;) {
    const s = getPluginJobState(id);
    if (s && !s.running) return s;
    if (Date.now() - t > ms) throw new Error(`job ${id} 未收敛`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

const origMaxAttempts = process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS;
const origBaseMs = process.env.MF_PLUGIN_JOB_RETRY_BASE_MS;
afterEach(() => {
  _setPluginJobExecForTest(null);
  h.runBatchJob.mockClear();
  if (origMaxAttempts === undefined) delete process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS;
  else process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS = origMaxAttempts;
  if (origBaseMs === undefined) delete process.env.MF_PLUGIN_JOB_RETRY_BASE_MS;
  else process.env.MF_PLUGIN_JOB_RETRY_BASE_MS = origBaseMs;
});

describe("jobRunner 落库 + WS 事件", () => {
  it("成功后:plugin_task_runs 写入 ok 记录(含 runId/summary/attempts),并发出 progress+finished 事件", async () => {
    const id = pid("persist-ok");
    registerPlugin(manifest(id), { runDailyJob: async () => "ok" });
    const events: TaskEventPayload[] = [];
    _resetTaskEventsForTest();
    const off = onTaskEvent((ev) => events.push(ev));
    try {
      _setPluginJobExecForTest(async () => ({ done: 3 }));
      expect(runPluginJob(id, "runDailyJob").started).toBe(true);
      const s = await waitSettled(id);
      expect(s.status).toBe("ok");
      expect(s.runId).toBeTruthy();
      // 落库记录(JSON 序列化还原)
      const rec = getTaskRun(s.runId!);
      expect(rec).toBeTruthy();
      expect(rec!.status).toBe("ok");
      expect(rec!.pluginId).toBe(id);
      expect(rec!.method).toBe("runDailyJob");
      expect(rec!.summary).toEqual({ done: 3 });
      expect(rec!.attempts).toBe(1);
      expect(rec!.finishedAt).toBeTruthy();
      // 事件:至少一条 progress + 一条 finished
      await sleep(0);
      expect(events.some((e) => e.type === "task_progress" && e.taskId === s.runId && e.pluginId === id)).toBe(true);
      const fin = events.find((e) => e.type === "task_finished" && e.taskId === s.runId);
      expect(fin?.status).toBe("ok");
      expect(fin?.summary).toEqual({ done: 3 });
      // 列表查询能按 pluginId 查到
      expect(listTaskRuns(10, { pluginId: id }).some((r) => r.id === s.runId)).toBe(true);
    } finally {
      off();
      unregisterPlugin(id);
    }
  });

  it("瞬时错误自动重试:第 1 次失败(子进程异常退出)→ 退避后第 2 次成功(attempts=2)", async () => {
    const id = pid("retry-ok");
    registerPlugin(manifest(id), { runDailyJob: async () => "ok" });
    process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS = "2";
    process.env.MF_PLUGIN_JOB_RETRY_BASE_MS = "5";
    let calls = 0;
    _setPluginJobExecForTest(async () => {
      calls++;
      if (calls === 1) throw new Error("子进程异常退出(code=1)");
      return "recovered";
    });
    _resetTaskEventsForTest();
    try {
      expect(runPluginJob(id, "runDailyJob").started).toBe(true);
      const s = await waitSettled(id);
      expect(s.status).toBe("ok");
      expect(s.summary).toBe("recovered");
      expect(s.attempts).toBe(2);
      expect(calls).toBe(2);
      const rec = getTaskRun(s.runId!);
      expect(rec!.attempts).toBe(2);
      expect(rec!.status).toBe("ok");
    } finally {
      unregisterPlugin(id);
    }
  });

  it("沙箱限制错误不重试(sandboxCode 透传,attempts=1)", async () => {
    const id = pid("no-retry");
    registerPlugin(manifest(id), { runDailyJob: async () => "ok" });
    process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS = "3";
    process.env.MF_PLUGIN_JOB_RETRY_BASE_MS = "5";
    let calls = 0;
    _setPluginJobExecForTest(async () => {
      calls++;
      const e: any = new Error("沙箱超时");
      e.sandboxCode = "SANDBOX_TIMEOUT";
      throw e;
    });
    try {
      expect(runPluginJob(id, "runDailyJob").started).toBe(true);
      const s = await waitSettled(id);
      expect(s.status).toBe("error");
      expect(s.sandboxCode).toBe("SANDBOX_TIMEOUT");
      expect(s.attempts).toBe(1);
      expect(calls).toBe(1);
    } finally {
      unregisterPlugin(id);
    }
  });

  it("isRetryableJobError:瞬时/显式 retryable 才算,沙箱限制不算", () => {
    expect(isRetryableJobError(Object.assign(new Error("x"), { sandboxCode: "SANDBOX_MEMORY" }))).toBe(false);
    expect(isRetryableJobError(new Error("socket hang up"))).toBe(true);
    expect(isRetryableJobError(new Error("子进程异常退出(code=137)"))).toBe(true);
    expect(isRetryableJobError(Object.assign(new Error("任意"), { retryable: true }))).toBe(true);
    expect(isRetryableJobError(new Error("插件内部业务错误"))).toBe(false);
    expect(isRetryableJobError(null)).toBe(false);
  });
});

describe("asyncTasks 落库 + progress 事件", () => {
  it("进度回调 → plugin_task_runs progress 更新,结束写 ok 记录", async () => {
    _resetAsyncTasksForTest();
    _resetTaskEventsForTest();
    const events: TaskEventPayload[] = [];
    const off = onTaskEvent((ev) => events.push(ev));
    _setBatchRunnerForTest(async (_kind, _args, opts) => {
      opts.onProgress?.({ step: 1, total: 2 });
      await sleep(30);
      opts.onProgress?.({ step: 2, total: 2 });
      return { result: { imported: 2 } };
    });
    try {
      const r = startAsyncTask("playlist-import", `persist-${U}`, { kind: "playlist-import", args: {} });
      expect(r.started).toBe(true);
      const taskId = r.taskId!;
      for (let i = 0; i < 100 && getAsyncTask(taskId)?.status === "running"; i++) await sleep(10);
      await sleep(20);
      expect(getAsyncTask(taskId)!.status).toBe("ok");
      const rec = getTaskRun(taskId);
      expect(rec).toBeTruthy();
      expect(rec!.status).toBe("ok");
      expect(rec!.kind).toBe("playlist-import");
      expect(rec!.summary).toEqual({ imported: 2 });
      expect(events.some((e) => e.type === "task_finished" && e.taskId === taskId && e.status === "ok")).toBe(true);
    } finally {
      off();
      _setBatchRunnerForTest(null);
    }
  });
});
