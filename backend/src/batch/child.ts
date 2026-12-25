// ==================== 批量任务子进程入口 ====================
//
// 子进程启动时完成与主进程一致的插件/DB bootstrap(内置插件 + 建表 + 类型回填 +
// 外置插件发现),**不**启动 HTTP/WS/播放器/DLNA/热重载/内存回收/调度器。
// 随后进入消息循环处理 job:
//   - 默认一次性:run 不带 keepAlive → 跑完发送 result 并 process.exit(0),峰值内存随
//     进程销毁归还操作系统(大多数单任务场景);
//   - 会话复用:run 带 keepAlive=true → 跑完发送 result 但不退出,继续等待下一条 run。
//     fetch 分片循环(500 首/25 片)据此复用同一子进程,避免每片都重新 bootstrap
//     (建 DB/发现加载插件),任务结束由父进程发 shutdown 回收。
//
// 本文件同时会被 runner 直接 fork:prod 用 dist/batch/child.js,dev 用 src/batch/child.ts
// (tsx 的 loader 经 execArgv 继承)。

import { registerBuiltinPlugins } from "../plugins/builtins.js";
import { initDatabase, backfillGenres } from "../db/index.js";
import { discoverExternalPlugins } from "../plugins/discovery.js";
import { setRemoteInteractive } from "../services/plugin/batchPacer.js";
import { batchJobHandlers } from "./jobs.js";
import type { ChildToParentMessage, ParentToChildMessage } from "./types.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("batch-child");
const APP_VERSION = process.env.APP_VERSION || "dev";

function send(msg: ChildToParentMessage): void {
  if (typeof process.send === "function") process.send(msg);
}

/** 发送终结消息后退出(process.send 是异步的,必须等回调再 exit,否则消息可能丢失)。 */
function sendAndExit(msg: ChildToParentMessage, code: number): void {
  if (typeof process.send === "function") {
    process.send(msg, () => process.exit(code));
  } else {
    process.exit(code);
  }
}

// 心跳:每 30s 上报一次,父进程看门狗据此区分「正常长任务」与「卡死」。unref 不阻止退出。
const heartbeat = setInterval(() => send({ type: "heartbeat", pid: process.pid }), 30000);
heartbeat.unref?.();

let jobId: string | null = null;
let running = false;
/** 当前在跑 job 的独立取消通道(每条 run 新建,保证会话复用下互不污染)。 */
let current: { jobId: string; abort: AbortController; drain: AbortController } | null = null;

function finishCurrent(): void {
  running = false;
  current = null;
  jobId = null;
}

process.on("message", async (raw: ParentToChildMessage) => {
  if (!raw || typeof raw !== "object") return;
  if (raw.type === "pace") {
    setRemoteInteractive(!!raw.active);
    return;
  }
  if (raw.type === "abort") {
    if (current && (!raw.jobId || raw.jobId === current.jobId)) current.abort.abort();
    return;
  }
  if (raw.type === "drain") {
    if (current && (!raw.jobId || raw.jobId === current.jobId)) current.drain.abort();
    return;
  }
  if (raw.type === "shutdown") {
    // 空闲时优雅退出;在途任务由父进程按宽限期强杀兜底。
    if (!running) process.exit(0);
    return;
  }
  if (raw.type !== "run" || running) return;
  running = true;
  jobId = raw.jobId;
  const abort = new AbortController();
  const drain = new AbortController();
  current = { jobId: raw.jobId, abort, drain };
  const keepAlive = raw.keepAlive === true;

  const handler = batchJobHandlers[raw.kind];
  if (!handler) {
    const msg: ChildToParentMessage = { type: "error", jobId: raw.jobId, error: `未知批量任务类型: ${raw.kind}` };
    if (keepAlive) {
      send(msg);
      finishCurrent();
    } else {
      sendAndExit(msg, 1);
    }
    return;
  }
  try {
    const result = await handler(raw.args || {}, {
      onProgress: (payload) => send({ type: "progress", jobId: raw.jobId, payload }),
      signal: abort.signal,
      drainSignal: drain.signal,
    });
    const msg: ChildToParentMessage = {
      type: "result",
      jobId: raw.jobId,
      result: result ?? null,
      rss: process.memoryUsage().rss,
    };
    if (keepAlive) {
      send(msg);
      finishCurrent();
    } else {
      sendAndExit(msg, 0);
    }
  } catch (e: any) {
    log.error(`批量任务失败 ${raw.kind}`, { err: e?.message || e });
    const msg: ChildToParentMessage = {
      type: "error",
      jobId: raw.jobId,
      error: String((e && e.message) || e),
      sandboxCode: e?.sandboxCode,
      hint: e?.hint,
    };
    // 失败即退出:会话模式下父进程会丢弃该子进程,下一片重新 fork,避免带病复用。
    sendAndExit(msg, 1);
  }
});

process.on("uncaughtException", (e: any) => {
  if (jobId) sendAndExit({ type: "error", jobId, error: String(e?.message || e) }, 1);
  else process.exit(1);
});
process.on("unhandledRejection", (e: any) => {
  if (jobId) sendAndExit({ type: "error", jobId, error: String(e?.message || e) }, 1);
  else process.exit(1);
});
// 父进程异常退出(IPC 通道断开)时不要留下孤儿常驻子进程。
process.on("disconnect", () => process.exit(0));

// Bootstrap(与主进程 index.ts 顺序一致,但不启动任何服务)。
// MF_BATCH_BOOTSTRAP=1 期间插件 host.log 的 info 输出降级 debug(见 discovery.ts),
// 避免子进程 bootstrap 的插件加载日志刷屏;bootstrap 完成后清除,任务执行期日志正常。
process.env.MF_BATCH_BOOTSTRAP = "1";
registerBuiltinPlugins();
initDatabase();
backfillGenres();
discoverExternalPlugins(APP_VERSION, undefined, { lazy: true })
  .then(() => {
    delete process.env.MF_BATCH_BOOTSTRAP;
    send({ type: "ready", pid: process.pid });
  })
  .catch((e: any) => {
    delete process.env.MF_BATCH_BOOTSTRAP;
    log.error("子进程 bootstrap 失败", { err: e?.message || e });
    process.exit(1);
  });
