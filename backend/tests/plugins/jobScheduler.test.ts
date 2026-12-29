// ==================== jobScheduler(P2-1 插件 cron 定时)单测 ====================
// 覆盖:首次观察登记基线 / 到点触发走 runPluginJob(批量子进程) / 停机跨多匹配点只补一次 /
//       同插件在跑跳过不排队 / 禁用插件不参与 / 时钟回拨重置基线 / start-stop 真实 tick。
import "./_env.js";

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  runBatchJob: vi.fn(async (kind: string, args: any) => ({ result: { kind, args }, childRss: 0 })),
}));

vi.mock("../../src/batch/runner.js", () => ({
  runBatchJob: h.runBatchJob,
}));

import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import { getPluginJobState, _setPluginJobExecForTest } from "../../src/services/plugin/jobRunner.js";
import {
  runPluginJobSchedulerTick,
  startPluginJobScheduler,
  stopPluginJobScheduler,
} from "../../src/services/plugin/jobScheduler.js";
import { getJobCursor, setJobCursor } from "../../src/services/plugin/jobStateStore.js";

const U = Math.random().toString(36).slice(2, 8);
const pid = (s: string) => `lt5job-${s}-${U}`;
/** 固定基准时刻(本地时间 2026-12-29 10:00:00) */
const T0 = new Date(2026, 11, 29, 10, 0, 0, 0).getTime();
const MIN = 60_000;

beforeAll(() => {
  initDatabase();
});

function mkManifest(id: string, jobs: Array<{ method: string; cron: string }>) {
  return {
    id,
    name: id,
    version: "1.0.0",
    type: "recommender",
    capabilities: ["dailyPlaylist"],
    configSchema: [],
    jobs,
  } as any;
}

function insertPluginRow(id: string, enabled = 1, config: Record<string, any> | string = {}) {
  const cfg = typeof config === "string" ? config : JSON.stringify(config);
  sqlite
    .prepare("INSERT OR REPLACE INTO plugins (id, name, version, description, manifest, enabled, config) VALUES (?,?,?,?,?,?,?)")
    .run(id, id, "1.0.0", "", "{}", enabled, cfg);
}

async function waitSettled(id: string, ms = 2000) {
  const t = Date.now();
  for (;;) {
    const s = getPluginJobState(id);
    if (!s || !s.running) return s;
    if (Date.now() - t > ms) throw new Error(`job ${id} 未收敛`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

afterEach(() => {
  stopPluginJobScheduler();
  _setPluginJobExecForTest(null);
  h.runBatchJob.mockClear();
});

describe("jobScheduler tick 判定", () => {
  it("首次观察只登记基线游标不触发;之后跨过 cron 匹配点触发一次并走 runPluginJob", async () => {
    const id = pid("basic");
    registerPlugin(mkManifest(id, [{ method: "refreshHot", cron: "*/5 * * * *" }]), {
      refreshHot: async () => "ok",
    });
    insertPluginRow(id, 1);
    try {
      // 无游标 → 只登记基线(10:00:10),不补跑历史匹配点
      const r0 = runPluginJobSchedulerTick(T0 + 10_000);
      expect(r0.fired).toBe(0);
      expect(r0.evaluated).toBe(1);
      expect(getJobCursor(id, "refreshHot")).toBe(T0 + 10_000);
      expect(h.runBatchJob).not.toHaveBeenCalled();

      // 10:00:10 → 10:05:10 跨过 10:05:00 匹配点 → 触发一次
      const r1 = runPluginJobSchedulerTick(T0 + 5 * MIN + 10_000);
      expect(r1.fired).toBe(1);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
      expect(h.runBatchJob).toHaveBeenCalledWith("plugin-job", {
        pluginId: id,
        method: "refreshHot",
        opts: {},
      });
      expect(getJobCursor(id, "refreshHot")).toBe(T0 + 5 * MIN + 10_000);
      const s = await waitSettled(id);
      expect(s?.status).toBe("ok");

      // 10:05:10 → 10:06:10:区间内无 5 分钟匹配点 → 不触发
      const r2 = runPluginJobSchedulerTick(T0 + 6 * MIN + 10_000);
      expect(r2.fired).toBe(0);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
    } finally {
      unregisterPlugin(id);
    }
  });

  it("停机跨过多个匹配点只补跑一次(每天 03:00,跨 3 天)", async () => {
    const id = pid("catchup");
    registerPlugin(mkManifest(id, [{ method: "dailyDigest", cron: "0 3 * * *" }]), {
      dailyDigest: async () => "ok",
    });
    insertPluginRow(id, 1);
    try {
      setJobCursor(id, "dailyDigest", T0); // 2026-12-29 10:00
      // 3 天后 14:00:区间跨过 12-30/31、01-01 三个 03:00 点 → 只触发一次
      const t3d = new Date(2026, 11, 29, 10, 0, 0, 0);
      t3d.setDate(t3d.getDate() + 3);
      const now = new Date(t3d.getFullYear(), t3d.getMonth(), t3d.getDate(), 14, 0, 0, 0).getTime();
      const r = runPluginJobSchedulerTick(now);
      expect(r.fired).toBe(1);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
      await waitSettled(id);
      // 下一分钟再 tick:区间内无 03:00 → 不再触发
      const r2 = runPluginJobSchedulerTick(now + MIN);
      expect(r2.fired).toBe(0);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
    } finally {
      unregisterPlugin(id);
    }
  });

  it("同插件已有任务在跑 → 到点跳过(warn),不排队不重复启动", async () => {
    const id = pid("overlap");
    registerPlugin(mkManifest(id, [{ method: "longJob", cron: "* * * * *" }]), {
      longJob: async () => "ok",
    });
    insertPluginRow(id, 1);
    let release!: (v: any) => void;
    _setPluginJobExecForTest(() => new Promise((r) => { release = r; }));
    try {
      setJobCursor(id, "longJob", T0);
      const r1 = runPluginJobSchedulerTick(T0 + MIN); // 10:01:00 命中
      expect(r1.fired).toBe(1);
      expect(r1.skipped).toBe(0);
      const r2 = runPluginJobSchedulerTick(T0 + 2 * MIN); // 10:02:00 命中但在跑 → 跳过
      expect(r2.fired).toBe(0);
      expect(r2.skipped).toBe(1);
      // 游标照常前移(该分钟槽位不重复判定)
      expect(getJobCursor(id, "longJob")).toBe(T0 + 2 * MIN);
      release("done");
      const s = await waitSettled(id);
      expect(s?.status).toBe("ok");
    } finally {
      unregisterPlugin(id);
    }
  });

  it("禁用的插件不参与调度;时钟回拨重置基线不触发", () => {
    const id = pid("disabled");
    registerPlugin(mkManifest(id, [{ method: "tickX", cron: "* * * * *" }]), {
      tickX: async () => "ok",
    });
    insertPluginRow(id, 0); // 禁用
    try {
      const r = runPluginJobSchedulerTick(T0 + 5 * MIN);
      expect(r.fired).toBe(0);
      expect(getJobCursor(id, "tickX")).toBe(0);

      // 启用后:预置一个「未来」游标模拟时钟回拨 → 重置为基线,不触发
      insertPluginRow(id, 1);
      setJobCursor(id, "tickX", T0 + 10 * MIN);
      const r2 = runPluginJobSchedulerTick(T0);
      expect(r2.fired).toBe(0);
      expect(getJobCursor(id, "tickX")).toBe(T0);
    } finally {
      unregisterPlugin(id);
      insertPluginRow(id, 0);
    }
  });

  it("cron 非法/缺 method 的 job 被跳过,不影响同插件其它合法 job", async () => {
    const id = pid("badcron");
    registerPlugin(
      mkManifest(id, [
        { method: "bad1", cron: "not a cron" },
        { method: "good1", cron: "*/10 * * * *" },
      ]),
      { bad1: async () => "x", good1: async () => "ok" },
    );
    insertPluginRow(id, 1);
    try {
      setJobCursor(id, "good1", T0);
      const r = runPluginJobSchedulerTick(T0 + 10 * MIN + 5000);
      expect(r.fired).toBe(1);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
      expect(h.runBatchJob.mock.calls[0][1]).toMatchObject({ pluginId: id, method: "good1" });
      await waitSettled(id);
    } finally {
      unregisterPlugin(id);
    }
  });

  it("startPluginJobScheduler 首轮 tick 真实触发一次,stop 后可停", async () => {
    const id = pid("start");
    registerPlugin(mkManifest(id, [{ method: "bootJob", cron: "* * * * *" }]), {
      bootJob: async () => "ok",
    });
    insertPluginRow(id, 1);
    try {
      setJobCursor(id, "bootJob", Date.now() - 5 * MIN);
      startPluginJobScheduler({ tickMs: 30, initialDelayMs: 5 });
      const t = Date.now();
      while (Date.now() - t < 1500) {
        if (h.runBatchJob.mock.calls.some((c) => c[1]?.pluginId === id && c[1]?.method === "bootJob")) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const hit = h.runBatchJob.mock.calls.filter((c) => c[1]?.pluginId === id && c[1]?.method === "bootJob");
      expect(hit.length).toBeGreaterThanOrEqual(1);
      stopPluginJobScheduler();
      await waitSettled(id);
    } finally {
      unregisterPlugin(id);
    }
  });
});

// ==================== 配置驱动 cron(syncCronEnabled / syncCronExpr) ====================
// 与全局每日定时任务完全独立:读插件 config 的开关+表达式,到点触发 runDailyJob;
// 首次开启只登记基线;关闭/重开不补跑;表达式非法/为空跳过并清游标;同插件忙跳过。
function mkConfigManifest(id: string) {
  return {
    id,
    name: id,
    version: "1.0.0",
    type: "recommender",
    capabilities: ["dailyPlaylist"],
    configSchema: [],
  } as any;
}

describe("jobScheduler 配置驱动 cron", () => {
  it("开关打开 → 首次只登记基线,跨过匹配点触发 runDailyJob(游标键为 runDailyJob)", async () => {
    const id = pid("cfg");
    registerPlugin(mkConfigManifest(id), { runDailyJob: async () => "synced" });
    insertPluginRow(id, 1, { syncCronEnabled: true, syncCronExpr: "*/5 * * * *" });
    try {
      const r0 = runPluginJobSchedulerTick(T0 + 10_000);
      expect(r0.fired).toBe(0);
      expect(r0.evaluated).toBe(1);
      expect(getJobCursor(id, "runDailyJob")).toBe(T0 + 10_000);
      expect(h.runBatchJob).not.toHaveBeenCalled();

      const r1 = runPluginJobSchedulerTick(T0 + 5 * MIN + 10_000);
      expect(r1.fired).toBe(1);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
      expect(h.runBatchJob).toHaveBeenCalledWith("plugin-job", {
        pluginId: id,
        method: "runDailyJob",
        opts: {},
      });
      expect(getJobCursor(id, "runDailyJob")).toBe(T0 + 5 * MIN + 10_000);
      const s = await waitSettled(id);
      expect(s?.status).toBe("ok");

      const r2 = runPluginJobSchedulerTick(T0 + 6 * MIN + 10_000);
      expect(r2.fired).toBe(0);
      expect(h.runBatchJob).toHaveBeenCalledTimes(1);
    } finally {
      unregisterPlugin(id);
    }
  });

  it("关闭开关清掉游标 → 重新打开只登记新基线,不补跑关闭期间的匹配点", () => {
    const id = pid("cfgoff");
    registerPlugin(mkConfigManifest(id), { runDailyJob: async () => "ok" });
    insertPluginRow(id, 1, { syncCronEnabled: true, syncCronExpr: "*/5 * * * *" });
    try {
      setJobCursor(id, "runDailyJob", T0);
      // 关闭开关:游标被清掉、不触发
      insertPluginRow(id, 1, { syncCronEnabled: false, syncCronExpr: "*/5 * * * *" });
      const rOff = runPluginJobSchedulerTick(T0 + 60 * MIN);
      expect(rOff.fired).toBe(0);
      expect(getJobCursor(id, "runDailyJob")).toBe(0);
      expect(h.runBatchJob).not.toHaveBeenCalled();

      // 间隔 3 天后重新打开:首轮只登记基线,不因旧表达式补跑
      insertPluginRow(id, 1, { syncCronEnabled: true, syncCronExpr: "*/5 * * * *" });
      const t3d = T0 + 3 * 24 * 60 * MIN + 7 * MIN;
      const rOn = runPluginJobSchedulerTick(t3d);
      expect(rOn.fired).toBe(0);
      expect(getJobCursor(id, "runDailyJob")).toBe(t3d);
      expect(h.runBatchJob).not.toHaveBeenCalled();
    } finally {
      unregisterPlugin(id);
    }
  });

  it("表达式为空/非法时跳过并清游标;修复后重新登记基线", () => {
    const id = pid("cfgbad");
    registerPlugin(mkConfigManifest(id), { runDailyJob: async () => "ok" });
    insertPluginRow(id, 1, { syncCronEnabled: true, syncCronExpr: "not a cron" });
    try {
      setJobCursor(id, "runDailyJob", T0);
      const r = runPluginJobSchedulerTick(T0 + MIN);
      expect(r.fired).toBe(0);
      expect(r.evaluated).toBe(0);
      expect(getJobCursor(id, "runDailyJob")).toBe(0);

      insertPluginRow(id, 1, { syncCronEnabled: true, syncCronExpr: "   " });
      setJobCursor(id, "runDailyJob", T0);
      const r2 = runPluginJobSchedulerTick(T0 + 2 * MIN);
      expect(r2.fired).toBe(0);
      expect(getJobCursor(id, "runDailyJob")).toBe(0);
      expect(h.runBatchJob).not.toHaveBeenCalled();
    } finally {
      unregisterPlugin(id);
    }
  });

  it("与 scheduleEnabled 独立:scheduleEnabled=false 仍按自定义 cron 触发;同插件在跑跳过", async () => {
    const id = pid("cfgind");
    registerPlugin(mkConfigManifest(id), { runDailyJob: async () => "ok" });
    insertPluginRow(id, 1, {
      scheduleEnabled: false,
      runOnBoot: false,
      syncCronEnabled: true,
      syncCronExpr: "* * * * *",
    });
    let release!: (v: any) => void;
    _setPluginJobExecForTest(() => new Promise((r) => { release = r; }));
    try {
      setJobCursor(id, "runDailyJob", T0);
      const r1 = runPluginJobSchedulerTick(T0 + MIN);
      expect(r1.fired).toBe(1);
      const r2 = runPluginJobSchedulerTick(T0 + 2 * MIN); // 在跑 → 跳过
      expect(r2.fired).toBe(0);
      expect(r2.skipped).toBe(1);
      expect(getJobCursor(id, "runDailyJob")).toBe(T0 + 2 * MIN);
      release("done");
      const s = await waitSettled(id);
      expect(s?.status).toBe("ok");
    } finally {
      unregisterPlugin(id);
    }
  });
});
