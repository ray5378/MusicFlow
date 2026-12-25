// ==================== 批量任务运行器(父进程侧) ====================
//
// 职责:
//   - 持有全局批量闸(acquireBatchLock)串行化所有批量任务(同一时刻只跑 1 个批量任务);
//   - fork 子进程 → 等 ready → 发 run → 转发 progress → 收 result/error;
//     默认一次性子进程(跑完退出);传 sessionKey 时复用常驻子进程(fetch 分片循环用),
//     空闲子进程不占闸、任务结束由 closeBatchSession 回收;
//   - 看门狗:心跳/进度超时或子进程崩溃 → kill + 标记失败;
//   - abort:父进程 AbortSignal 触发时向子进程发 abort(如扫描停止),宽限期后强杀;
//   - pace:父进程交互窗口(搜索/导入)变化时向子进程发 pace,让批量任务让路;
//   - 收尾:任务结束统一 clearLibraryIndex() + touch()(子进程改了库,主进程缓存失效),
//     并记录子进程峰值 RSS 与主进程前后占用(方案3 的核心观测指标)。

import { fork, type ChildProcess } from "child_process";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { acquireBatchLock, isInteractiveActive, onInteractiveChange } from "../services/plugin/batchPacer.js";
import { clearLibraryIndex } from "../services/plugin/libraryIndex.js";
import { touch } from "../services/memory/reclaim.js";
import { createLogger } from "../utils/logger.js";
import type { BatchJobKind, ChildToParentMessage, ParentToChildMessage } from "./types.js";

const log = createLogger("batch-runner");

// 看门狗:子进程超过该时长无任何消息(心跳 30s 打底,长任务也有 progress)即视为卡死。
const WATCHDOG_TIMEOUT_MS = 15 * 60 * 1000;
const WATCHDOG_CHECK_MS = 30 * 1000;
// abort 宽限期:发 abort 后若子进程仍不退(如卡在网络调用),强杀。
const ABORT_GRACE_MS = 30 * 1000;

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD_ENTRY = fs.existsSync(path.join(here, "child.js"))
  ? path.join(here, "child.js")
  : path.join(here, "child.ts");

/** 批量子进程的独立堆上限（MB，2026-12-02；2026-12-22 注释对齐主进程新默认）。
 *
 *  容器 `NODE_OPTIONS=--max-old-space-size=<N>` 是给**主进程**定的（默认 256MB，
 *  可在「设置 → 内存回收 → 主进程堆上限」配置并由 entrypoint 读取 heap-limit.txt 注入）；
 *  fork 默认继承 ⇒ 批量子进程也会被压到主进程的值。批量任务要一次性建大
 *  索引/歌曲表（实测 maintenance 峰值 175MB、scan 188~191MB），于是「跑一半
 *  `Reached heap limit` → SIGABRT」：
 *  240 实证 2026-12-02 03:00 `[INDEX][DAILY-SCHEDULER] 批量任务子进程异常退出
 *  (code=null, signal=SIGABRT)`，Mark-Compact 156.3→154.9MB 后 abort。
 *
 *  修法只动**子进程**：重写它继承的 NODE_OPTIONS 里的堆上限（保留其它 flag ——
 *  dev 的 tsx loader 也靠 NODE_OPTIONS/execArgv 传递，整体替换会弄坏加载器）。
 *  `execArgv` 不参与：它会在 argv 里追加，且 fork 的 execArgv 默认继承主进程，
 *  改动面更大；只改 env 最窄、且与 dev/prod 都一致生效。
 *  子进程固定 512MB，不随主进程设置变化（避免用户调小主进程堆后批量任务被误杀）。 */
const BATCH_CHILD_MAX_OLD_SPACE_MB = 512;

/** 子进程 env：把继承来的 `--max-old-space-size=<n>` 换成子进程专用上限。 */
function batchChildEnv(): NodeJS.ProcessEnv {
  const heap = `--max-old-space-size=${BATCH_CHILD_MAX_OLD_SPACE_MB}`;
  const cur = process.env.NODE_OPTIONS ?? "";
  const next = /--max-old-space-size=\d+/.test(cur)
    ? cur.replace(/--max-old-space-size=\d+/, heap)
    : `${cur} ${heap}`.trim();
  // MF_BATCH_CHILD=1:标记短生命周期批量子进程,DB 初始化/插件登记加载等 bootstrap
  // 日志在子进程里降级 debug(见 logger.isBatchChildProcess),避免分片任务刷屏。
  return { ...process.env, NODE_OPTIONS: next, MF_BATCH_CHILD: "1" };
}

/** 子进程失败时透传沙箱限制错误码/修复提示(与 jobRunner 的 PluginJobState 对齐)。 */
export class BatchJobError extends Error {
  sandboxCode?: string;
  hint?: string;
  constructor(message: string, sandboxCode?: string, hint?: string) {
    super(message);
    this.name = "BatchJobError";
    this.sandboxCode = sandboxCode;
    this.hint = hint;
  }
}

export interface RunBatchJobOptions {
  onProgress?: (payload: any) => void;
  signal?: AbortSignal;
  /** 排空信号：触发时只把 drain 转发给子进程（不再开始新工作、走完在途），绝不挂 killTimer。 */
  drainSignal?: AbortSignal;
  /** 可选会话键：同一 key 的连续 runBatchJob 复用同一个常驻子进程（fetch 分片循环用）。
   *  调用方任务结束/异常时必须调用 closeBatchSession(key) 回收。 */
  sessionKey?: string;
}

export interface RunBatchJobResult {
  result: any;
  childRss: number;
  /** 任务被父进程 abort 中断(如扫描停止)。 */
  aborted?: boolean;
}

const runningChildren = new Set<ChildProcess>();

/** 是否有批量子进程正在运行(供状态端点/测试)。 */
export function anyBatchChildRunning(): boolean {
  return runningChildren.size > 0;
}

/** 测试钩子:替换 fork 实现(注入假子进程)。 */
let forkImpl: typeof fork = fork;
export function _setForkImplForTest(fn: typeof fork): void {
  forkImpl = fn;
}

/** 运行一个一次性批量子进程任务(先拿全局批量闸,FIFO 串行)。 */
export async function runBatchJob(
  kind: BatchJobKind,
  args: Record<string, any>,
  opts?: RunBatchJobOptions,
): Promise<RunBatchJobResult> {
  if (opts?.sessionKey) return runInSession(opts.sessionKey, kind, args, opts);
  const release = await acquireBatchLock();
  const jobId = `b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startRss = process.memoryUsage().rss;
  try {
    return await new Promise<RunBatchJobResult>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let lastActivity = Date.now();
      let child: ChildProcess | null = null;
      let watchdog: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      let unsubscribePace: (() => void) | null = null;
      let drainListener: (() => void) | null = null;
      let abortListener: (() => void) | null = null;

      const cleanup = () => {
        if (watchdog) { clearInterval(watchdog); watchdog = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (unsubscribePace) { unsubscribePace(); unsubscribePace = null; }
        if (drainListener && opts?.drainSignal) {
          opts.drainSignal.removeEventListener("abort", drainListener);
          drainListener = null;
        }
        // 正常完成时若 signal 从未 abort，{once:true} 的监听不会被触发/移除，会挂在
        // 同一个 signal 上跨片累积（MaxListeners 告警、abort 时重复回调）—— 必须显式摘除。
        if (abortListener && opts?.signal) {
          opts.signal.removeEventListener("abort", abortListener);
          abortListener = null;
        }
        if (child) runningChildren.delete(child);
      };

      const finishLog = (rss: number) => {
        const peak = process.memoryUsage().rss;
        log.info(
          `[BATCH] ${kind} 完成: 子进程峰值 ${Math.round(rss / 1048576)}MB, ` +
          `主进程 ${Math.round(startRss / 1048576)}MB → ${Math.round(peak / 1048576)}MB`,
        );
      };

      const settleResult = (result: any, rss: number) => {
        if (settled) return;
        settled = true;
        cleanup();
        // 子进程改了库,主进程缓存一律失效;标记活动(回收器只有在空闲时才跑)。
        clearLibraryIndex();
        touch();
        finishLog(rss);
        resolve({ result, childRss: rss, aborted });
      };

      const settleError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        clearLibraryIndex();
        touch();
        reject(err);
      };

      const sendToChild = (msg: ParentToChildMessage) => {
        if (child && child.connected && !child.killed) child.send(msg);
      };

      const abortNow = () => {
        if (aborted) return;
        aborted = true;
        sendToChild({ type: "abort", jobId });
        // 宽限期后仍不退则强杀(扫描函数支持 AbortSignal,正常会在宽限期内退出)。
        killTimer = setTimeout(() => {
          try { child?.kill("SIGKILL"); } catch { /* ignore */ }
        }, ABORT_GRACE_MS);
      };

      // 交互窗口联动:用户搜索/导入开始或结束时,把当前交互状态同步给子进程。
      unsubscribePace = onInteractiveChange((active) => sendToChild({ type: "pace", active }));

      try {
        child = forkImpl(CHILD_ENTRY, [], {
          stdio: ["inherit", "inherit", "inherit", "ipc"],
          env: batchChildEnv(),
        });
      } catch (e: any) {
        settleError(new BatchJobError(`批量任务子进程启动失败: ${e?.message || e}`));
        return;
      }
      runningChildren.add(child);

      // 看门狗:无任何消息超时 → 卡死,强杀并报错。
      watchdog = setInterval(() => {
        if (Date.now() - lastActivity > WATCHDOG_TIMEOUT_MS) {
          log.error(`[BATCH] ${kind} 看门狗超时,强杀子进程`, { jobId });
          try { child?.kill("SIGKILL"); } catch { /* ignore */ }
          settleError(new BatchJobError("批量任务超时,已强制终止"));
        }
      }, WATCHDOG_CHECK_MS);
      watchdog.unref?.();

      // abort:父进程信号触发时转发给子进程。
      if (opts?.signal) {
        if (opts.signal.aborted) abortNow();
        else {
          abortListener = abortNow;
          opts.signal.addEventListener("abort", abortNow, { once: true });
        }
      }

      // drain:排空信号触发时**只**把 drain 转发给子进程 —— 不挂 killTimer、不标 aborted。
      // 与 abort 完全并行：子进程据此停止开始新工作，但走完已开始/已缓存的工作。
      if (opts?.drainSignal) {
        const drainNow = () => sendToChild({ type: "drain", jobId });
        drainListener = drainNow;
        if (opts.drainSignal.aborted) drainNow();
        else opts.drainSignal.addEventListener("abort", drainNow, { once: true });
      }

      child.on("error", (e) => settleError(new BatchJobError(`批量任务子进程异常: ${e?.message || e}`)));

      child.on("exit", (code, signal) => {
        if (!settled) {
          settleError(new BatchJobError(`批量任务子进程异常退出(code=${code}, signal=${signal || "none"})`));
        }
      });

      child.on("message", (raw: ChildToParentMessage) => {
        if (!raw || typeof raw !== "object") return;
        lastActivity = Date.now();
        switch (raw.type) {
          case "ready":
            sendToChild({ type: "pace", active: isInteractiveActive() });
            sendToChild({ type: "run", jobId, kind, args });
            break;
          case "heartbeat":
            break;
          case "progress":
            opts?.onProgress?.(raw.payload);
            break;
          case "result":
            settleResult(raw.result, raw.rss);
            break;
          case "error":
            settleError(new BatchJobError(raw.error || "批量任务失败", raw.sandboxCode, raw.hint));
            break;
        }
      });
    });
  } finally {
    release();
  }
}

// ==================== 会话复用(同任务分片复用常驻子进程) ====================
//
// 背景:fetch 分片循环每个 chunk 调一次 runBatchJob;默认每片 fork 新子进程 →
// 每片都要重新 initDatabase + 发现/加载外置插件(500 首 / chunkSize 20 = 25 片 →
// 25 次 bootstrap),既慢又刷屏。会话模式让同一任务的分片共享一个常驻子进程,
// 任务结束由 closeBatchSession 回收;其它一次性任务仍走上面的原路径(每任务独立
// 子进程,峰值内存随进程销毁归还)。
const SESSION_IDLE_DISPOSE_MS = 60 * 1000;
const SESSION_CLOSE_KILL_MS = 1500;

interface SessionChildHandlers {
  onMessage: (raw: any) => void;
  onError: (e: any) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface ActiveSessionRun {
  jobId: string;
  kind: BatchJobKind;
  opts?: RunBatchJobOptions;
  markActivity: () => void;
  settleResult: (result: any, rss: number) => void;
  settleError: (err: Error) => void;
}

class BatchSessionImpl {
  private child: ChildProcess | null = null;
  private childReady = false;
  private handlers: SessionChildHandlers | null = null;
  private unsubscribePace: (() => void) | null = null;
  private readyWaiter: { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private active: ActiveSessionRun | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private runCount = 0;
  private lastKind: BatchJobKind | null = null;
  private peakChildRss = 0;
  private startRss = process.memoryUsage().rss;

  constructor(private readonly onIdle: () => void) {}

  run(kind: BatchJobKind, args: Record<string, any>, opts?: RunBatchJobOptions): Promise<RunBatchJobResult> {
    const prev = this.queue;
    let releaseQueue!: () => void;
    this.queue = new Promise<void>((r) => { releaseQueue = r; });
    return prev.then(async () => {
      try {
        return await this.runNow(kind, args, opts);
      } finally {
        releaseQueue();
      }
    });
  }

  private async runNow(
    kind: BatchJobKind,
    args: Record<string, any>,
    opts?: RunBatchJobOptions,
  ): Promise<RunBatchJobResult> {
    if (this.closed) throw new BatchJobError("批量任务会话已关闭");
    const release = await acquireBatchLock();
    try {
      if (this.closed) throw new BatchJobError("批量任务会话已关闭");
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
      const child = await this.ensureReadyChild();
      if (this.child !== child || !child.connected || child.killed) {
        throw new BatchJobError("批量任务子进程已退出");
      }
      const jobId = `b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return await new Promise<RunBatchJobResult>((resolve, reject) => {
        let settled = false;
        let aborted = false;
        let lastActivity = Date.now();
        let watchdog: NodeJS.Timeout | null = null;
        let killTimer: NodeJS.Timeout | null = null;
        let drainListener: (() => void) | null = null;
        let abortListener: (() => void) | null = null;
        let active: ActiveSessionRun | null = null;

        const cleanup = () => {
          if (watchdog) { clearInterval(watchdog); watchdog = null; }
          if (killTimer) { clearTimeout(killTimer); killTimer = null; }
          if (drainListener && opts?.drainSignal) {
            opts.drainSignal.removeEventListener("abort", drainListener);
            drainListener = null;
          }
          if (abortListener && opts?.signal) {
            opts.signal.removeEventListener("abort", abortListener);
            abortListener = null;
          }
          if (this.active === active) this.active = null;
        };

        const sendToChild = (msg: ParentToChildMessage) => {
          if (!child.connected || child.killed) return;
          try { child.send(msg); } catch { /* 退出由 exit 监听收口 */ }
        };

        const settleResult = (result: any, rss: number) => {
          if (settled) return;
          settled = true;
          cleanup();
          clearLibraryIndex();
          touch();
          this.runCount++;
          this.lastKind = kind;
          this.peakChildRss = Math.max(this.peakChildRss, rss);
          const peak = process.memoryUsage().rss;
          log.debug(
            `[BATCH] ${kind} 片完成(会话复用): 子进程峰值 ${Math.round(rss / 1048576)}MB, ` +
            `主进程 ${Math.round(this.startRss / 1048576)}MB → ${Math.round(peak / 1048576)}MB`,
          );
          resolve({ result, childRss: rss, aborted });
          if (aborted) this.discardChild(true);
          else if (!this.closed) this.armIdleTimer();
        };

        const settleError = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          clearLibraryIndex();
          touch();
          reject(err);
          this.discardChild(true);
        };

        const abortNow = () => {
          if (aborted) return;
          aborted = true;
          sendToChild({ type: "abort", jobId });
          killTimer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }, ABORT_GRACE_MS);
          killTimer.unref?.();
        };

        active = {
          jobId,
          kind,
          opts,
          markActivity: () => { lastActivity = Date.now(); },
          settleResult,
          settleError,
        };
        this.active = active;

        if (this.child !== child || !child.connected || child.killed) {
          settleError(new BatchJobError("批量任务子进程已退出"));
          return;
        }

        watchdog = setInterval(() => {
          if (Date.now() - lastActivity > WATCHDOG_TIMEOUT_MS) {
            log.error(`[BATCH] ${kind} 看门狗超时,强杀子进程`, { jobId });
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            settleError(new BatchJobError("批量任务超时,已强制终止"));
          }
        }, WATCHDOG_CHECK_MS);
        watchdog.unref?.();

        if (opts?.signal) {
          if (opts.signal.aborted) abortNow();
          else {
            abortListener = abortNow;
            opts.signal.addEventListener("abort", abortNow, { once: true });
          }
        }
        if (opts?.drainSignal) {
          const drainNow = () => sendToChild({ type: "drain", jobId });
          drainListener = drainNow;
          if (opts.drainSignal.aborted) drainNow();
          else opts.drainSignal.addEventListener("abort", drainNow, { once: true });
        }

        // 每次 run 前同步当前交互窗口(子进程在片间空闲时可能错过变化)。
        sendToChild({ type: "pace", active: isInteractiveActive() });
        sendToChild({ type: "run", jobId, kind, args, keepAlive: true });
      });
    } finally {
      release();
    }
  }

  private async ensureReadyChild(): Promise<ChildProcess> {
    if (this.child && this.childReady && this.child.connected && !this.child.killed) return this.child;
    if (this.child && !this.childReady) {
      await this.waitReady();
      return this.child!;
    }
    this.unbindChild(true);
    let child: ChildProcess;
    try {
      child = forkImpl(CHILD_ENTRY, [], {
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        env: batchChildEnv(),
      });
    } catch (e: any) {
      throw new BatchJobError(`批量任务子进程启动失败: ${e?.message || e}`);
    }
    this.bindChild(child);
    await this.waitReady();
    return child;
  }

  private waitReady(): Promise<void> {
    if (this.childReady) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.readyWaiter) return;
        this.readyWaiter = null;
        this.unbindChild(true);
        reject(new BatchJobError("批量任务子进程启动超时"));
      }, WATCHDOG_TIMEOUT_MS);
      timer.unref?.();
      this.readyWaiter = { resolve, reject, timer };
    });
  }

  private bindChild(child: ChildProcess): void {
    this.child = child;
    this.childReady = false;
    runningChildren.add(child);
    const onMessage = (raw: any) => this.handleMessage(child, raw);
    const onError = (e: any) => this.handleChildGone(child, new BatchJobError(`批量任务子进程异常: ${e?.message || e}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      this.handleChildGone(child, new BatchJobError(`批量任务子进程异常退出(code=${code}, signal=${signal || "none"})`));
    this.handlers = { onMessage, onError, onExit };
    child.on("message", onMessage);
    child.on("error", onError);
    child.on("exit", onExit);
    this.unsubscribePace = onInteractiveChange((active) => {
      if (this.child === child && child.connected && !child.killed) {
        try { child.send({ type: "pace", active }); } catch { /* ignore */ }
      }
    });
  }

  private handleMessage(child: ChildProcess, raw: any): void {
    if (this.child !== child || !raw || typeof raw !== "object") return;
    if (raw.type === "ready") {
      this.childReady = true;
      const w = this.readyWaiter;
      if (w) {
        this.readyWaiter = null;
        clearTimeout(w.timer);
        w.resolve();
      }
      return;
    }
    const active = this.active;
    if (!active) return;
    if (raw.jobId && raw.jobId !== active.jobId) return;
    active.markActivity();
    switch (raw.type) {
      case "heartbeat":
        break;
      case "progress":
        active.opts?.onProgress?.(raw.payload);
        break;
      case "result":
        active.settleResult(raw.result, raw.rss);
        break;
      case "error":
        active.settleError(new BatchJobError(raw.error || "批量任务失败", raw.sandboxCode, raw.hint));
        break;
    }
  }

  private handleChildGone(child: ChildProcess, err: Error): void {
    if (this.child !== child) return;
    const active = this.active;
    this.unbindChild(false);
    if (active) active.settleError(err);
  }

  private unbindChild(kill: boolean): void {
    const child = this.child;
    if (!child) return;
    if (this.handlers) {
      child.removeListener("message", this.handlers.onMessage);
      child.removeListener("error", this.handlers.onError);
      child.removeListener("exit", this.handlers.onExit);
      this.handlers = null;
    }
    if (this.unsubscribePace) { this.unsubscribePace(); this.unsubscribePace = null; }
    if (kill) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
    runningChildren.delete(child);
    this.child = null;
    this.childReady = false;
    const w = this.readyWaiter;
    if (w) {
      this.readyWaiter = null;
      clearTimeout(w.timer);
      w.reject(new BatchJobError("批量任务子进程已退出"));
    }
  }

  private discardChild(kill: boolean): void {
    this.unbindChild(kill);
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.active) {
        this.discardChild(true);
        this.onIdle();
      }
    }, SESSION_IDLE_DISPOSE_MS);
    this.idleTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.runCount > 0) {
      const kind = this.lastKind || "fetch";
      const peak = process.memoryUsage().rss;
      log.info(
        `[BATCH] ${kind} 会话结束: 复用子进程 ${this.runCount} 片, ` +
        `子进程峰值 ${Math.round(this.peakChildRss / 1048576)}MB, ` +
        `主进程 ${Math.round(this.startRss / 1048576)}MB → ${Math.round(peak / 1048576)}MB`,
      );
    }
    const child = this.child;
    if (!child) return;
    if (child.connected && !child.killed) {
      try { child.send({ type: "shutdown" }); } catch { /* ignore */ }
      // 正常情况下子进程收到 shutdown 立刻 exit(0);兜底强杀定时器 unref,不阻塞收尾。
      const t = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, SESSION_CLOSE_KILL_MS);
      t.unref?.();
      child.once("exit", () => clearTimeout(t));
    } else {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
    this.unbindChild(false);
  }
}

const sessions = new Map<string, BatchSessionImpl>();

function runInSession(
  key: string,
  kind: BatchJobKind,
  args: Record<string, any>,
  opts?: RunBatchJobOptions,
): Promise<RunBatchJobResult> {
  let session = sessions.get(key);
  if (!session) {
    const created = new BatchSessionImpl(() => {
      if (sessions.get(key) === created) sessions.delete(key);
    });
    session = created;
    sessions.set(key, session);
  }
  return session.run(kind, args, opts);
}

/** 关闭并回收 sessionKey 对应的常驻批量子进程(幂等)。任务结束/异常时必须调用。 */
export function closeBatchSession(key: string): void {
  const session = sessions.get(key);
  if (!session) return;
  sessions.delete(key);
  session.close();
}
