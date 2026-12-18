// ==================== MA 运行时生命周期（启动 / 停止 / 热重连） ====================
//
// 插件页保存配置后必须「不重启进程就生效」：
//   reloadMaRuntime() = 停组同步 → 停设备同步 → 按最新配置重新连接 → 重建组同步。
//
// 设备 sink（AirPlay / DLNA / Sendspin 三张表的写入函数）由启动装配层注入，
// 保持 ma 包不反向 import 协议实现目录（守卫 B1）。
import { createLogger } from "../../utils/logger.js";
import { isMaBackend, loadMaConfig } from "./config.js";
import { refreshMaConfig } from "./configStore.js";
import { resyncMaGroups, startMaGroupSync, stopMaGroupSync } from "./groups.js";
import { sweepMaUnconsumedDeliveries } from "./deliveryTracker.js";
import { getMaClient, getMaDeviceSync, startMaDeviceSync, stopMaDeviceSync } from "./runtime.js";
import type { MaDeviceSinks } from "./devices.js";

const log = createLogger("MA-Lifecycle");

let sinks: MaDeviceSinks | null = null;
let reloading: Promise<boolean> | null = null;

// ── MA 未消费投放清理定时器（2026-12-18）───────────────────────────────
// 每 60s 对账一次投放账本：推给 MA 却一直没被消费、仍留在队尾的曲目，超时（默认 30 分钟）
// 逐项 delete_item。只在 control=on 时删；纯读/关闭模式不碰队列。
const DELIVERY_SWEEP_INTERVAL_MS = 60_000;
let deliveryTimer: NodeJS.Timeout | null = null;

function startDeliveryJanitor(): void {
  if (deliveryTimer) return;
  // 测试/排障可关：`MF_MA_DELIVERY_JANITOR=0` 不启动 60s 对账定时器（不清队列投放）。
  if (process.env.MF_MA_DELIVERY_JANITOR === "0") return;
  deliveryTimer = setInterval(() => {
    const client = getMaClient();
    if (!client) return;
    if (loadMaConfig().control !== "on") return;
    void sweepMaUnconsumedDeliveries(client).catch((err) => {
      log.debug("MA 未消费投放清理失败", {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }, DELIVERY_SWEEP_INTERVAL_MS);
  deliveryTimer.unref?.();
  log.info("MA 未消费投放清理定时器已启动", { intervalMs: DELIVERY_SWEEP_INTERVAL_MS });
}

function stopDeliveryJanitor(): void {
  if (!deliveryTimer) return;
  clearInterval(deliveryTimer);
  deliveryTimer = null;
}

/** 启动装配层注册设备 sink（只需注册一次，热重连复用）。 */
export function setMaDeviceSinks(next: MaDeviceSinks): void {
  sinks = next;
}

/** 按当前（已刷新的）配置启动 MA 运行时。未配置返回 false，不报错。 */
export async function startMaRuntime(): Promise<boolean> {
  refreshMaConfig();
  if (!isMaBackend()) return false;
  if (!sinks) {
    log.warn("MA 已配置但未注册设备 sink，跳过启动");
    return false;
  }
  const enabled = await startMaDeviceSync(sinks);
  if (!enabled) return false;
  // 每次连接就绪（首连 + 断线自动重连）都刷新设备台账并重新注入全部 MF 组：
  // MA 容器重建/数据丢失后 sync_group 会消失、universal id 全部重生成，
  // 必须在新连接上跑一遍对账，否则 `ma.group.*` 里残留的旧 id 会让组播永久失败。
  // （ensureMaGroupPlayer 内部另有一次存在性校验做兜底，见 groups.ts）
  // 连接就绪后的旁路：组对账 + 建源 + DSP 对齐（均幂等，可重复调用）。
  // 注意 onConnect 只在 WS 打开瞬间触发，而这个注册发生在首连之后 —— 首连必须
  // 主动跑一次 runConnectedSideEffects()，否则建源/DSP 要等下次断线重连才做。
  const runConnectedSideEffects = () => {
    void resyncMaGroups(0);
    // [A 方案自动建源 2026-12-12] 确保 MA 有指向 MF 的 opensubsonic provider
    //（幂等；已有则不动，失败只记日志不影响播放）。
    void import("./ensureProvider.js")
      .then((m) => m.ensureMaProvider(getMaClient()))
      .catch(() => {});
    // [B 方案 2026-12-10] 台账就绪后把存量音色推一遍 MA。
    // DSP 配置留在 MF，执行方是 MA，两边不共享存储，每次连接都要重新对齐。
    void import("./dsp.js")
      .then((m) => m.syncAllDspToMa())
      .catch(() => {});
  };

  getMaClient()?.onConnect(() => {
    // 重连：先重建设备台账，再做旁路。
    void getMaDeviceSync()
      ?.syncNow()
      .catch(() => {})
      .finally(runConnectedSideEffects);
  });
  // 首连：startMaDeviceSync 已完成首轮台账同步，这里直接跑一次旁路。
  runConnectedSideEffects();
  startMaGroupSync();
  startDeliveryJanitor();
  const cfg = loadMaConfig();
  log.info("MA 运行时已启动", { url: cfg.url, control: cfg.control });
  return true;
}

// ==================== 就绪退避（MA 冷启动） ====================
//
// 2026-12-08 240 真机：MF 与 MA 同机重启时 MF 往往先就绪，首次连接拿到
// ECONNREFUSED（MA 还没 listen）⇒ `startMaDeviceSync` 抛错 ⇒ runtime 永久不启动，
// 之后所有控制命令直接 500「MA 未连接」，直到用户重存配置或再重启一次。
// MA 冷启动要几十秒到几分钟（provider 加载更慢），这里改成指数退避重试：
// 1s → 2s → 4s … 封顶 30s，连上一次即归零；`stop` / 热重连会取消挂起的重试。
let retryTimer: NodeJS.Timeout | null = null;
let retryAttempt = 0;
let retryStopped = false;
let starting: Promise<boolean> | null = null;

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

/** boot 入口：MA 未就绪不抛错，后台按退避继续重试。 */
export async function startMaRuntimeWithRetry(): Promise<boolean> {
  retryStopped = false;
  return attemptStart();
}

async function attemptStart(): Promise<boolean> {
  // 单飞：退避定时器与热重连可能同时在跑，重复构造 client 会漏一条连接。
  if (starting) return starting;
  starting = runAttempt().finally(() => {
    starting = null;
  });
  return starting;
}

async function runAttempt(): Promise<boolean> {
  try {
    const ok = await startMaRuntime();
    retryAttempt = 0;
    return ok;
  } catch (err) {
    if (retryStopped) return false;
    const delayMs = Math.min(1000 * 2 ** retryAttempt, 30_000);
    retryAttempt += 1;
    log.warn("MA 未就绪，退避后重试", {
      attempt: retryAttempt,
      delayMs,
      err: err instanceof Error ? err.message : String(err),
    });
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attemptStart();
    }, delayMs);
    retryTimer.unref?.();
    return false;
  }
}

/** 当前是否处于「等 MA 就绪」的重试中（诊断/测试用）。 */
export function isMaStartupRetrying(): boolean {
  return retryTimer !== null;
}

/** 停止 MA 运行时（组同步 → 设备同步 → 旁路）。 */
async function stopInternal(): Promise<void> {
  stopDeliveryJanitor();
  stopMaGroupSync();
  await stopMaDeviceSync();
}

export async function stopMaRuntime(): Promise<void> {
  retryStopped = true;
  clearRetryTimer();
  retryAttempt = 0;
  await stopInternal();
}

/** 按最新配置热重连；并发保存共享同一次重连。 */
export async function reloadMaRuntime(): Promise<boolean> {
  if (reloading) return reloading;
  reloading = (async () => {
    // 热重连不清旁路广告：onStarted 会用新配置重新发布，避免客户端看到 mDNS 闪断。
    // 先取消挂起的就绪重试：用户保存了新配置，旧的重试循环必须以新配置为准。
    retryStopped = true;
    clearRetryTimer();
    await stopInternal();
    retryStopped = false;
    return startMaRuntime();
  })().finally(() => {
    reloading = null;
  });
  return reloading;
}
