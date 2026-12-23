// ==================== 整曲内存缓冲 + 内存流出流注册表(batch44) ====================
//
// **要解决的问题**(240 生产实测):服务端断网几秒后恢复,之后所有播放都给不出真实
// 音频内容,但播放器进度条照常走 —— 僵尸流:上游死了下游响应没终止,客户端基于时间
// 推进的进度与实际内容脱节。另外插件源(lx 类)解析出的在线 URL 多为**临时外链**,
// 本身不稳定、有效期短:整曲一次取完反而是最稳策略。
//
// **做法**:在源解析之后的统一取流层(两条调用方链:/rest/stream 与 DLNA/AirPlay
// cast 出流,都经 resolveTranscodeInput)把**网络源**(web 插件行 / WebDAV 行)的歌曲
// 先整曲取进内存,再经 `/rest/membuf/:token` 回环喂 ffmpeg。取完之后播放/转码全走
// 内存,中途上游断网不影响本首。本地磁盘文件不经过本层。
//
// ### 保护(全部环境变量可调,读值在调用时发生,测试可按用例覆写)
// - 单文件上限(缺省 100MB):Content-Length 预检 + 流式累计双保险,超限回退直通;
// - 全局并发预算(缺省 300MB):进入时按单文件上限**悲观占位**判断
//   `inFlight + maxFile > budget ⇒ 拒绝`(选择「立即回退直通」而非等待 —— 等待会
//   把起播延迟叠加到不可控,直通是旧行为,永远安全);
// - 停摆看门狗(缺省 10s 无字节):abort 本次尝试,计入瞬时错误参与重试;
// - 总取流时长硬顶(缺省 18s):跨重试共享截止线,超时回退直通;
// - 瞬时错误有限重试(缺省 2 次,退避 400ms×attempt):网络抖动/5xx/429/停摆;
//   明确死亡(403/404/410 / 显式非音频 content-type / 空体)不重试。
//
// ### 失败语义(与「僵尸流修复」契约对齐)
// - `too-big` / `budget` / `timeout` ⇒ **回退直通**(loopbackRawStreamUrl 旧行为);
// - `dead` / `stalled` / `error` ⇒ **显式失败**(resolveTranscodeInput 返回 null ⇒
//   调用方回 fail,客户端收到明确错误走既有跳歌/重试,绝不发一个挂着的 200)。
//
// ### 与回环流代理(services/dlna/rawStreamCache.ts)的分层关系
// 本层在 rawStreamCache **上游**:缓冲成功时整条 rawStreamCache 被绕过(零上游往返);
// 缓冲回退直通时,行为与改动前完全一致(rawStreamCache 照常工作)。不重复建设、
// 不破坏其形态红线(首响应不等数据的性质由「回退直通」路径保住)。
//
// ### 取流进度上报(2026-10-13,投影早退的输入)
// 读循环把 `{downloaded, elapsedMs, sizeBytes}` 写进调用方给的 progress 对象
// (节流:两次写入间隔 >= PROJECTION_TICK_MS)。唯一消费者是 routes/rest/index.ts
// 的 bufferNetworkSource:它用 `retryLoopProgress(key)` 读 single-flight 循环的
// 最新进度,推算「照此速率整曲还要多久」,慢源不必傻等到上界就回退直通(首字节优先)。
// **纯观测,零行为改变**:不传 progress 的调用方(后台预取/测试)字节级行为与以前一致。

import { randomBytes } from "node:crypto";
import { createLogger } from "../../utils/logger.js";
import { getPlaybackBufferTimeoutsMs, getPrefetchCandidateTimeoutsMs } from "./streamBufferConfig.js";

const log = createLogger("BUF-STREAM");

const MB = 1024 * 1024;

function envInt(name: string, dflt: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

// ---------------- 配置常量(缺省值;env 覆盖见各字段) ----------------

/**
 * 单文件缓冲上限(MB)。env `STREAM_BUFFER_MAX_MB`。
 * 2026-12-23 用户拍板 100MB → 1024MB(1G):无损专辑整轨/大体积 FLAC 可能超过 100MB。
 */
export const STREAM_BUFFER_MAX_FILE_MB = 1024;
/**
 * 全局并发缓冲预算(MB)。env `STREAM_BUFFER_BUDGET_MB`。
 * 2026-12-23 用户拍板 300MB → 3072MB(3G):配合单曲 1G 上限,可同时容纳多首无损大文件。
 */
export const STREAM_BUFFER_BUDGET_MB = 3072;
/**
 * 播放整曲缓冲默认停摆判据(ms,2026-12-23 用户拍板 10s → 15s)。
 * 运行时真源是 Web「媒体获取」页设置(streamBufferConfig.ts),本常量仅作文档默认值
 * 与测试常量锁;旧 env `STREAM_BUFFER_STALL_MS` 只在设置从未保存过时兜底。
 */
export const STREAM_BUFFER_STALL_MS = 15_000;
/**
 * 播放整曲缓冲默认总时长硬顶(ms,2026-12-23 用户拍板 18s → 25s)。
 * 运行时真源同上(设置项 > 旧 env 兜底 > 本默认)。
 */
export const STREAM_BUFFER_TOTAL_TIMEOUT_MS = 25_000;
/** 首次失败后的额外重试次数(瞬时错误)。env `STREAM_BUFFER_RETRIES`。 */
export const STREAM_BUFFER_RETRIES = 2;
/** 重试退避基数(ms),实际 = 基数 × 第几次重试。env `STREAM_BUFFER_BACKOFF_MS`。 */
export const STREAM_BUFFER_BACKOFF_MS = 400;
/** WebDAV 源放宽缺省:停摆 30s、总时长 120s(网盘慢但可播;沿用旧 env 覆写能力便于运维/测试)。 */
export const WEBDAV_STREAM_STALL_MS = 30_000;
export const WEBDAV_STREAM_DEADLINE_MS = 120_000;

// ---------------- 投影早退(慢源起播保护,2026-10-13) ----------------
// 动机:起播等待上界从 6s 提到 8s(size 已知)后,更需要「不等死」—— 慢源(在线源
// 0.85~2.3MB/s 实测)照旧等满上界只会白等 + 逼近反代 10s 超时线。做法:读循环
// 上报进度,消费端(index.ts bufferNetworkSource)按 100ms tick 推算整曲总时长,
// 超上界立即回退直通(后台 single-flight 循环照常跑,缓冲落地后下一个请求命中)。

/** 最少观察时长(ms):少于此不做投影判定 —— 刚下一点算出的速率没有意义。 */
export const PROJECTION_MIN_OBSERVE_MS = 1_200;
/** 最少采样字节:少于此不做投影判定 —— 样本不足,速率不可信。 */
export const PROJECTION_MIN_SAMPLE_BYTES = 256 * 1024;
/** 进度上报节流周期(ms),也是消费端轮询周期。env 不可调(内部机制常量)。 */
export const PROJECTION_TICK_MS = 100;

/** 单次取流尝试的进度快照(由 attemptOnce 写、消费端轮询读;跨 attempt 重置)。 */
export interface BufferProgress {
  /** 本次 attempt 已下载字节。 */
  downloaded: number;
  /** 本次 attempt 已耗时(ms)。 */
  elapsedMs: number;
  /** 上游 Content-Length(拿不到 = null ⇒ 无法投影,维持固定上界)。 */
  sizeBytes: number | null;
}

/**
 * 推算「照当前速率整曲取完还要多久」(纯函数,单测直调)。
 * 观测不充分(elapsed < 1200ms 或 downloaded < 256KB)或 size 未知 ⇒ 返回 null
 * (调用方不得据此早退,继续等到上界 —— 宁可多等,不可误判)。
 */
export function projectedTotalMs(
  downloaded: number,
  elapsedMs: number,
  sizeBytes: number | null,
): number | null {
  if (sizeBytes === null || !(sizeBytes > 0)) return null;
  if (!Number.isFinite(downloaded) || !Number.isFinite(elapsedMs)) return null;
  if (elapsedMs < PROJECTION_MIN_OBSERVE_MS) return null;
  if (downloaded < PROJECTION_MIN_SAMPLE_BYTES) return null;
  if (downloaded >= sizeBytes) return elapsedMs; // 已下完(理论上 tick 不会再跑到)
  const rate = downloaded / elapsedMs; // B/ms;downloaded >= 256KB 保证 rate > 0
  return elapsedMs + (sizeBytes - downloaded) / rate;
}

/**
 * 投影早退判定(纯函数):观测充分且推算总时长超过 ceiling ⇒ true(立即回退直通)。
 * 任何观测不足/size 未知的情形一律 false —— 没有把握就按固定上界等,不赌。
 */
export function shouldBailEarly(
  progress: { downloaded: number; elapsedMs: number; sizeBytes: number | null } | null,
  ceilingMs: number,
): boolean {
  if (!progress) return false;
  const total = projectedTotalMs(progress.downloaded, progress.elapsedMs, progress.sizeBytes);
  return total !== null && total > ceilingMs;
}

interface BufferCfg {
  maxFileBytes: number;
  budgetBytes: number;
  stallMs: number;
  deadlineMs: number;
  retries: number;
  backoffMs: number;
}

/**
 * 调用方可选的超时覆写:
 *   - `webdav: true` 固定用 WebDAV 放宽档(停摆 30s / 总时长 120s,不被 env 覆盖);
 *   - `profile: "playback"`(缺省)读「播放整曲缓冲」设置(默认 15s/25s);
 *   - `profile: "prefetch"` 读「预取候选」设置(默认 10s/25s);
 *   - 显式 `stallMs/deadlineMs` 仍最优先(测试注入小超时用)。
 */
interface BufferCfgOver extends Partial<BufferCfg> {
  webdav?: boolean;
  profile?: "playback" | "prefetch";
}

function resolveCfg(over?: BufferCfgOver): BufferCfg {
  // WebDAV 档沿用旧口径:缺省 30s/120s,显式 env 可覆写(既有运维/测试契约)。
  // 在线源(播放/预取)走 UI 设置项(设置 > 旧 env 兜底 > 默认),env 绝不覆盖已保存设置。
  const profileTimeouts = over?.webdav
    ? {
        stallMs: envInt("STREAM_BUFFER_STALL_MS", WEBDAV_STREAM_STALL_MS),
        deadlineMs: envInt("STREAM_BUFFER_TIMEOUT_MS", WEBDAV_STREAM_DEADLINE_MS),
      }
    : over?.profile === "prefetch"
      ? getPrefetchCandidateTimeoutsMs()
      : getPlaybackBufferTimeoutsMs();
  return {
    maxFileBytes: over?.maxFileBytes ?? envInt("STREAM_BUFFER_MAX_MB", STREAM_BUFFER_MAX_FILE_MB) * MB,
    budgetBytes: over?.budgetBytes ?? envInt("STREAM_BUFFER_BUDGET_MB", STREAM_BUFFER_BUDGET_MB) * MB,
    stallMs: over?.stallMs ?? profileTimeouts.stallMs,
    deadlineMs: over?.deadlineMs ?? profileTimeouts.deadlineMs,
    retries: over?.retries ?? envInt("STREAM_BUFFER_RETRIES", STREAM_BUFFER_RETRIES),
    backoffMs: over?.backoffMs ?? envInt("STREAM_BUFFER_BACKOFF_MS", STREAM_BUFFER_BACKOFF_MS),
  };
}

/** 当前生效的全局缓冲预算(字节)与单文件上限(字节),供填充入口做预算闸门。 */
export function streamBufferBudgetBytes(): number {
  return envInt("STREAM_BUFFER_BUDGET_MB", STREAM_BUFFER_BUDGET_MB) * MB;
}
export function streamBufferMaxFileBytes(): number {
  return envInt("STREAM_BUFFER_MAX_MB", STREAM_BUFFER_MAX_FILE_MB) * MB;
}

/**
 * 取流边到边交付钩子(2026-12-23 统一下载器/渐进填充):
 * 读循环每收到一块就回调 `onChunk`,由 MemFill 填充器写入条目,读者立即可取。
 * `emittedBytes()` 用于判断「是否已经向下游出过字节」—— 一旦出过字节,瞬时失败
 * **不得**自动重试(重试会从 0 再写一遍造成重复/错位),应直接以失败收尾。
 */
export interface BufferSink {
  onHeaders?(sizeBytes: number | null): void;
  onChunk?(chunk: Buffer): void;
  emittedBytes?(): number;
}

// ---------------- 结果类型与语义 ----------------

export type BufferedKind =
  | "too-big"   // 超单文件上限 → 回退直通
  | "budget"    // 并发预算不足 → 回退直通
  | "timeout"   // 总时长硬顶 → 回退直通
  | "stalled"   // 上游停摆(重试耗尽) → 显式失败
  | "dead"      // 明确不可播(403/404/410/非音频/空体) → 显式失败
  | "error";    // 其它网络错误(重试耗尽) → 显式失败

export type BufferedFetchResult =
  | { ok: true; buf: Buffer; bytes: number; attempts: number; ms: number }
  | { ok: false; kind: BufferedKind; status?: number; attempts: number; ms: number; err?: string };

/** 显式失败类 kind(调用方不得回退直通,应让下游看到明确错误)。 */
export function isBufferedDeadKind(kind: BufferedKind): boolean {
  return kind === "dead" || kind === "stalled" || kind === "error";
}

/** content-type 明确非音频(JSON/text 错误体)—— 与 streamFallback.probe 同一把尺子。 */
function isExplicitNonAudioContentType(contentType: string | null): boolean {
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return false;
  return ct === "application/json" || ct.endsWith("+json") || ct.startsWith("text/");
}

// ---------------- 并发预算记账 ----------------

let inFlightBytes = 0;

/** 当前在途缓冲字节数(观测/测试用)。 */
export function bufferedInFlightBytes(): number {
  return inFlightBytes;
}

// ---------------- 停摆/截止 abort 原因 ----------------

class StallAbort extends Error {
  constructor() { super("stream-buffer: 上游停摆(连续无字节超时)"); this.name = "StallAbort"; }
}
class DeadlineAbort extends Error {
  constructor() { super("stream-buffer: 总取流时长超限"); this.name = "DeadlineAbort"; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- 单次尝试 ----------------

/** 上游截断对账容差:实收 < content-length × 0.9 ⇒ 判「上游截断」(2026-10-27)。 */
const TRUNCATION_TOLERANCE = 0.9;

async function attemptOnce(
  url: string,
  headers: Record<string, string>,
  cfg: BufferCfg,
  deadlineLeftMs: number,
  outer?: { signal?: AbortSignal },
  progress?: BufferProgress,
  sink?: BufferSink,
): Promise<BufferedFetchResult> {
  const t0 = Date.now();
  // 每次 attempt 重置进度快照:重试间隔里消费端读到的是 {0,0}(投影返回 null,
  // 不会拿上一次 attempt 的陈旧速率误判早退)。
  if (progress) {
    progress.downloaded = 0;
    progress.elapsedMs = 0;
  }
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(new DeadlineAbort());
  if (outer?.signal) {
    if (outer.signal.aborted) return { ok: false, kind: "error", attempts: 1, ms: 0, err: "caller aborted" };
    outer.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let downloaded = 0; // 已计入 inFlightBytes 的字节数(finally 里归还)
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => ctrl.abort(new StallAbort()), cfg.stallMs);
  };
  const disarm = () => {
    if (stallTimer) clearTimeout(stallTimer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (outer?.signal) outer.signal.removeEventListener("abort", onOuterAbort);
  };
  try {
    deadlineTimer = setTimeout(() => ctrl.abort(new DeadlineAbort()), Math.max(1, deadlineLeftMs));
    const res = await fetch(url, { headers, redirect: "follow", signal: ctrl.signal });
    if (res.status === 403 || res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, kind: "dead", status: res.status, attempts: 1, ms: Date.now() - t0 };
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      // 瞬时状态 → 调用方决定是否重试
      return { ok: false, kind: "error", status: res.status, attempts: 1, ms: Date.now() - t0, err: `upstream ${res.status}` };
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, kind: "dead", status: res.status, attempts: 1, ms: Date.now() - t0 };
    }
    const ct = res.headers.get("content-type");
    if (isExplicitNonAudioContentType(ct)) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, kind: "dead", status: res.status, attempts: 1, ms: Date.now() - t0, err: `non-audio content-type ${ct}` };
    }
    const cl = Number(res.headers.get("content-length") || "");
    // 总大小一知道就上报(不等第一个 chunk):消费端可立即把起播上界从「未知档」
    // 提到「已知档」。206/分片响应不经过本层(无 Range 请求),cl 即整曲大小。
    if (progress) progress.sizeBytes = Number.isFinite(cl) && cl > 0 ? cl : null;
    sink?.onHeaders?.(Number.isFinite(cl) && cl > 0 ? cl : null);
    if (Number.isFinite(cl) && cl > 0 && cl > cfg.maxFileBytes) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, kind: "too-big", status: res.status, attempts: 1, ms: Date.now() - t0 };
    }
    if (!res.body) {
      return { ok: false, kind: "dead", status: res.status, attempts: 1, ms: Date.now() - t0, err: "empty body" };
    }
    armStall();
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let lastProgressAt = 0; // 进度写入节流:距上次写入 < TICK 则跳过(纯观测,不阻流)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStall();
      const chunk = Buffer.from(value);
      downloaded += chunk.length;
      inFlightBytes += chunk.length;
      if (downloaded > cfg.maxFileBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, kind: "too-big", status: res.status, attempts: 1, ms: Date.now() - t0 };
      }
      chunks.push(chunk);
      sink?.onChunk?.(chunk);
      if (progress) {
        const now = Date.now();
        if (now - lastProgressAt >= PROJECTION_TICK_MS) {
          lastProgressAt = now;
          progress.downloaded = downloaded;
          progress.elapsedMs = now - t0;
        }
      }
    }
    // ===== 上游截断对账(2026-10-27,《纵身一跃》事故) =====
    // 上游提前 EOF(连接被代理/源中途掐断)时 reader.read() 同样返回 done —— 不对账
    // 就会把残缺字节当 ok:true 交回:答应 972KB 实收 <64KB,判官只能按 too-small
    // 弱信号放行,坏源永远建立不起「无源」结论。响应头有 content-length 且实收
    // 明显不足(<90%)⇒ 判「上游截断」,走 stalled 语义(transient:可重试、不写
    // 可播性缓存)。只对「缺」判死;超发(downloaded > cl)不拦 —— 打包差异不该挡
    // 真音频。无 content-length(chunked)对不了账,交由判官 too-small 硬下界兜底。
    if (Number.isFinite(cl) && cl > 0 && downloaded < cl * TRUNCATION_TOLERANCE) {
      return {
        ok: false,
        kind: "stalled",
        attempts: 1,
        ms: Date.now() - t0,
        err: `upstream truncated: content-length=${cl} received=${downloaded}`,
      };
    }
    if (downloaded === 0) {
      return { ok: false, kind: "dead", status: res.status, attempts: 1, ms: Date.now() - t0, err: "empty body" };
    }
    return { ok: true, buf: Buffer.concat(chunks), bytes: downloaded, attempts: 1, ms: Date.now() - t0 };
  } catch (e: any) {
    // abort 原因会原样作为 rejection 抛出(StallAbort/DeadlineAbort 是 Error 子类);
    // 无 reason 的 abort → DOMException(name=AbortError),只可能是外部 signal。
    if (e instanceof StallAbort) {
      return { ok: false, kind: "stalled", attempts: 1, ms: Date.now() - t0, err: e.message };
    }
    if (e instanceof DeadlineAbort) {
      return { ok: false, kind: "timeout", attempts: 1, ms: Date.now() - t0, err: e.message };
    }
    if (e?.name === "AbortError") {
      return { ok: false, kind: "error", attempts: 1, ms: Date.now() - t0, err: "aborted" };
    }
    return { ok: false, kind: "error", attempts: 1, ms: Date.now() - t0, err: String(e?.message || e).slice(0, 200) };
  } finally {
    disarm();
    inFlightBytes -= downloaded;
  }
}

/**
 * 整曲取进内存(带瞬时错误重试 / 停摆看门狗 / 总时长硬顶 / 单文件上限 / 并发预算)。
 * 失败语义见文件头;`opts` 逐项覆写配置(测试注入小超时用)。
 */
export async function fetchWholeSongBuffered(
  url: string,
  headers: Record<string, string> = {},
  opts?: { signal?: AbortSignal; progress?: BufferProgress; sink?: BufferSink } & BufferCfgOver,
): Promise<BufferedFetchResult> {
  const cfg = resolveCfg(opts);
  const t0 = Date.now();
  const profile = opts?.webdav ? "webdav" : (opts?.profile ?? "playback");
  log.info(`buf-start ${url.slice(0, 120)} profile=${profile} stall=${cfg.stallMs} deadline=${cfg.deadlineMs} retries=${cfg.retries} maxFile=${cfg.maxFileBytes} budget=${cfg.budgetBytes} inFlight=${inFlightBytes}`);
  // 预算判断:在途字节数已达预算 ⇒ 立即回退直通(不等待 —— 等待会把起播延迟叠成不可控)。
  // 不按单文件上限悲观占位:那会让 budget ≈ maxFile 的合法组合永远进不来。
  // 并发上界 = 预算 + 单文件上限(已入场的各自最多涨到 maxFile)。
  if (inFlightBytes >= cfg.budgetBytes) {
    log.warn("stream-buffer: 并发预算不足,回退直通", { inFlightBytes, budgetBytes: cfg.budgetBytes });
    return { ok: false, kind: "budget", attempts: 0, ms: 0 };
  }
  let attempts = 0;
  for (;;) {
    if (opts?.signal?.aborted) {
      return { ok: false, kind: "error", attempts, ms: Date.now() - t0, err: "caller aborted" };
    }
    attempts++;
    const left = cfg.deadlineMs - (Date.now() - t0);
    if (left <= 0) {
      return { ok: false, kind: "timeout", attempts, ms: Date.now() - t0, err: "deadline before attempt" };
    }
    const r = await attemptOnce(url, headers, cfg, left, { signal: opts?.signal }, opts?.progress, opts?.sink);
    const transient = r.ok === false && (r.kind === "stalled" || r.kind === "error");
    // 已向下游(渐进填充读者)出过字节 ⇒ 不得自动重试:重试会从 0 重写造成重复/错位。
    const emitted = opts?.sink?.emittedBytes?.() ?? 0;
    if (r.ok || !transient || attempts > cfg.retries || emitted > 0) {
      return r.ok ? r : { ...r, attempts, ms: Date.now() - t0 };
    }
    const backoff = Math.min(cfg.backoffMs * attempts, Math.max(0, cfg.deadlineMs - (Date.now() - t0)));
    if (backoff > 0) await sleep(backoff);
  }
}

// ==================== 内存流出流注册表 ====================
//
// 缓冲结果在这里登记,ffmpeg 经 `${loopbackBase()}/rest/membuf/:token` 回环取字节
// (路由在 routes/rest/index.ts,支持 Range —— ffmpeg 输入侧定位零上游往返)。
// 仅同进程服务进程消费(/rest/* 出流的 ffmpeg 都是主进程子进程;sendspin fork
// 子进程走的是 fetchRowBytes/WindowSource,不经本注册表),故用进程内存 Map 即可,
// **不**沿用 raw_stream_tokens 的 SQLite 形态。

/** 注册表条目空闲多久可回收（默认 30 分钟）。env `MEMBUF_TTL_MIN`(分钟)。 */
export const MEM_STREAM_TTL_MS = 30 * 60 * 1000;
/** 最多同时保留多少条。env `MEMBUF_MAX_ENTRIES`。 */
export const MEM_STREAM_MAX_ENTRIES = 16;
/** 注册表总字节上限。env `MEMBUF_MAX_TOTAL_MB`。
 *  2026-12-23 与整曲缓冲预算同步放大到 3G(单曲上限 1G),否则大无损文件即使缓冲
 *  成功也会因注册表容量不足而登记失败。 */
export const MEM_STREAM_MAX_TOTAL_BYTES = 3072 * MB;

interface MemStreamEntry {
  buf: Buffer;
  mime?: string;
  at: number;
  /** 最近一次被消费(membuf 路由 GET)的时间。undefined = 注册后从未被消费。
   *  每次新 stream 请求都重新整曲缓冲(条目不复用),消费完的条目是死重,
   *  由 sweepMemStreams 按空闲阈值主动回收,不必等 TTL。 */
  lastReadAt?: number;
  /** 登记的 songId(仅观测/预取索引用,不参与查找)。 */
  songId?: string;
  /** 由后台预取产生(services/source/prefetchCache.ts):未被消费前可被优先驱逐。 */
  prefetched?: boolean;
  /** 绝对到期时刻(A5 切歌即时释放用):到点即删,**不等空闲阈值**。
   *  之所以不是「立即删」:MA 自切瞬间上一首的 ffmpeg 可能还在读尾巴,硬删会让它
   *  下一次 Range 拿 403 ⇒ 正在播的流当场断掉。宽限期见 MEM_STREAM_RELEASE_GRACE_MS。
   *  若该曲重新进入在播(回退/重播),清扫会撤销本字段。 */
  evictAt?: number;
}

const memStreams = new Map<string, MemStreamEntry>();

// ==================== 三态生命周期(A1′ 2026-12-11) ====================
// 判据从「有没有被读过」换成「还在不在下一步播放路径上」。旧判据的两个方向都错:
//   · 被读过 ≠ 在用 —— MA 的 StreamFeeder 会在曲末前约 95s 预打开下一首,读一次后静置;
//   · 没被读过 ≠ 没用 —— 刚预取落地、还没起播的条目。
// 三态:
//   PINNED  = 在播曲              → 不回收(仅受 MEM_STREAM_PIN_MAX_MS 绝对上限)
//   STANDBY = 队列后续窗口(2 首)  → 空闲 MEM_STREAM_STANDBY_IDLE_MS 回收
//   DEAD    = 其余                → 空闲 MEM_STREAM_IDLE_RECYCLE_MS 回收,且可被驱逐
// 两个集合都由播放层反向注册 —— 本模块**不得** import services/player/*(分层纪律)。
let nowPlayingSongIds: (() => Set<string>) | null = null;
let standbySongIds: (() => Set<string>) | null = null;

/** 装配「在播 songId」来源。services/player/index.ts 启动接线时调一次。 */
export function setNowPlayingSongIds(fn: (() => Set<string>) | null): void {
  nowPlayingSongIds = fn;
}

/** 装配「队列后续窗口 songId」来源(预打开候选)。同一条接线路径注入。 */
export function setStandbySongIds(fn: (() => Set<string>) | null): void {
  standbySongIds = fn;
}

/** 在播条目的**绝对**驻留上限:长时间暂停/单曲循环也不会无限占内存。 */
export const MEM_STREAM_PIN_MAX_MS = 30 * 60 * 1000;
/** STANDBY 条目的空闲回收阈值:覆盖 MA 预打开下一首的提前量(实测 95s)并留 2.5 倍余量。
 *  刻意**不**用 TTL(30min) —— 那会把「已读免死」的条目长时间钉在预算里,
 *  16 条塞满后 `registerMemStream` 腾不出位(反噬,见 2026-12-11 记录)。 */
export const MEM_STREAM_STANDBY_IDLE_MS = 240_000;
/** 切歌即时释放的宽限期(见 MemStreamEntry.evictAt)。 */
export const MEM_STREAM_RELEASE_GRACE_MS = 15_000;

/** 取集合(provider 抛错绝不打打断清扫 —— 回收是兜底,不是关键路径)。 */
function callProvider(fn: (() => Set<string>) | null): Set<string> | null {
  if (!fn) return null;
  try {
    return fn();
  } catch {
    return null;
  }
}

function currentNowPlaying(): Set<string> | null {
  return callProvider(nowPlayingSongIds);
}

function currentStandby(): Set<string> | null {
  return callProvider(standbySongIds);
}

/** 条目此刻的生命态。pinned 超绝对上限时降级(先看是否仍在候选窗口)。 */
function lifeOf(
  e: MemStreamEntry,
  pinned: Set<string> | null,
  standby: Set<string> | null,
  now: number,
  idleAt: number,
): "pinned" | "standby" | "dead" {
  if (pinned && e.songId && pinned.has(e.songId) && now - idleAt <= MEM_STREAM_PIN_MAX_MS) {
    return "pinned";
  }
  if (standby && e.songId && standby.has(e.songId)) return "standby";
  return "dead";
}

/** 内存流被回收的通知（预取索引联动用，2026-12-01）。
 *  背景：`prefetchCache` 的 `bySong/alias` 只在 `prefetchToken` 被查到时才自愈；
 *  sweep 回收条目后索引仍留「活条目」⇒ `aliasLive()` 恒真 ⇒ `prefetchSong` 在闸门 1
 *  静默 return（0 字节 0 日志），真正切过去时才发现 memstream 没了、回源空窗（240 实测 1.8s）。
 *  这里在**回收点**同步通知，索引侧据此立即删条目与别名。 */
export type MemStreamEvictedListener = (token: string, songId?: string) => void;
const evictListeners = new Set<MemStreamEvictedListener>();

/** 注册回收监听，返回注销函数。监听器异常绝不影响回收本身。 */
export function onMemStreamEvicted(fn: MemStreamEvictedListener): () => void {
  evictListeners.add(fn);
  return () => { evictListeners.delete(fn); };
}

function notifyEvicted(token: string, entry: MemStreamEntry): void {
  if (evictListeners.size === 0) return;
  for (const fn of evictListeners) {
    try { fn(token, entry.songId); } catch { /* 监听器异常不影响回收 */ }
  }
}

function memCfg() {
  return {
    ttlMs: envInt("MEMBUF_TTL_MIN", MEM_STREAM_TTL_MS / 60000) * 60000,
    maxEntries: envInt("MEMBUF_MAX_ENTRIES", MEM_STREAM_MAX_ENTRIES),
    maxTotalBytes: envInt("MEMBUF_MAX_TOTAL_MB", MEM_STREAM_MAX_TOTAL_BYTES / MB) * MB,
  };
}

function memTotalBytes(): number {
  let n = 0;
  for (const e of memStreams.values()) n += e.buf.length;
  return n;
}

/**
 * 登记一条内存流,返回不可猜 token。**腾不出空位时返回空串 `""`** —— 调用方必须按失败处理
 * (出流侧：回退直通;预取侧：静默放弃)。
 *
 * 驱逐顺序(2026-12-11 修订,原为 2026-10-12 的「已读免疫」版):
 *   ① **DEAD**(既不在播也不在候选窗口) —— 无论读过没读过都可驱逐,同态取最久未读(LRU);
 *   ② **STANDBY**(候选窗口内) —— 次之,同态取最久未读;
 *   ③ **PINNED**(在播) —— **绝不驱逐**。
 * 2026-10-12 的版本是「已消费(`lastReadAt` 有值)一律不参与驱逐」,用它修掉了
 * 「预取把正在播的条目顶掉 → ffmpeg 下一次 Range 拿 403 → 正在播的流当场断掉」。
 * 但那个判据是错的:**「读过一次」≠「正在用」** —— MA 的 StreamFeeder 会在曲末前
 * 约 95s 预打开下一首,读一次后静置待播;这类条目会被「已读免疫」永久钉在预算里,
 * 16 条塞满后 `full()` 恒真却无 victim ⇒ 本函数只能返回 "" ⇒ 预取静默放弃、
 * 出流回退源侧(正是要消除的直出)。真实护栏是 PINNED,判据改成「态」后预算永远腾得出位。
 * 未接线(`setNowPlayingSongIds` 未调)时无法判定在播 ⇒ 保守沿用旧规则:已读不驱逐。
 */
export function registerMemStream(
  buf: Buffer,
  mime?: string,
  tag?: { songId?: string; prefetched?: boolean },
): string {
  const c = memCfg();
  const now = Date.now();
  for (const [k, v] of memStreams) {
    if (now - v.at > c.ttlMs) {
      memStreams.delete(k);
      notifyEvicted(k, v);
    }
  }
  const full = () => memStreams.size >= c.maxEntries || memTotalBytes() + buf.length > c.maxTotalBytes;
  const pinned = currentNowPlaying();
  const standby = currentStandby();
  const wired = nowPlayingSongIds !== null;
  while (memStreams.size > 0 && full()) {
    let victim: string | undefined;
    let vRank = 3;
    let vIdle = Infinity;
    for (const [k, v] of memStreams) {
      const idleAt = Math.max(v.at, v.lastReadAt ?? 0);
      let rank: number;
      if (!wired) {
        if (v.lastReadAt !== undefined) continue; // 保守:无在播信息时,已读的可能正在用
        rank = v.prefetched ? 0 : 1;
      } else {
        const life = lifeOf(v, pinned, standby, now, idleAt);
        if (life === "pinned") continue; // 在播:绝不驱逐(403 断流护栏)
        rank = life === "dead" ? 0 : 1;
      }
      if (rank < vRank || (rank === vRank && idleAt < vIdle)) {
        victim = k;
        vRank = rank;
        vIdle = idleAt;
      }
    }
    if (victim === undefined) break; // 只剩 PINNED → 不再驱逐
    const victimEntry = memStreams.get(victim);
    memStreams.delete(victim);
    if (victimEntry) notifyEvicted(victim, victimEntry);
  }
  if (full()) {
    log.warn(
      `[membuf] 注册表无空位(${memStreams.size} 条/${Math.round(memTotalBytes() / MB)}MB),放弃本次登记`,
    );
    return "";
  }
  const token = randomBytes(16).toString("hex");
  const entry: MemStreamEntry = { buf, mime, at: now };
  if (tag?.songId) entry.songId = tag.songId;
  if (tag?.prefetched) entry.prefetched = true;
  memStreams.set(token, entry);
  return token;
}

// ==================== 渐进式内存流(方案A 2026-12-11) ====================
// 背景：`/rest/membuf` 在条目还没落地时，过去走「源侧流式直出」这条**独立出流实现**
// (serveSongRawResponse)。它的代价是同一首歌被源读两遍：直出自己拉一遍，后台的
// ensureSongMemStream 又拉一遍整曲(240 实测日志 21:56:28 直出 → 21:56:30 回源登记)，
// 而且「直出」这条 WARN 会让排障把「有源但慢」与「源已判死」混在一起。
// 现在把「字节从哪来」收敛成**一份内存字节**：条目支持「填充中」状态，源侧单次流式读,
// 每到一块就追加进条目并唤醒正在等该区间的读者。
//   · 首字节 = 源首字节(不含 resolve/probe 的固定成本)，**不是**整曲时间 ——
//     后者正是「曲中静音几秒」的放大器(240 实测整曲 68MB 3.5s 全空白);
//   · 后续 Range 命中同一份字节，源只读一次；
//   · 填充完成即登记进 memStreams，之后按常规内存条目出流(单一出流真源)。
/** 同时在填的条目上限：多设备并发时防止把上游与内存预算打满(超出 ⇒ 502，让 MA 重试)。 */
export const MEM_FILL_MAX_ACTIVE = 4;
/** 单条填充的最长存活：源挂死时由清扫标死，读者拿到 error 而不是永久挂住。 */
export const MEM_FILL_MAX_MS = 120_000;
/** 失败态驻留：避免每个请求都把同一个死源重试一遍(与 B1 的 unplayable 负缓存互补)。 */
export const MEM_FILL_FAIL_TTL_MS = 30_000;
/** 读者等待新字节的上限：超时抛错让这条连接收尾(客户端重连会命中已到达的部分)。 */
export const MEM_FILL_STALL_MS = 30_000;

export interface MemFill {
  songId: string;
  /** 进程内填充地址 token(冷路径未整曲落地时直接回这个 `/rest/membuf/:token`,边到边发)。 */
  token: string;
  mime?: string;
  /** 已知总字节(本地 stat / 上游 content-length)。undefined = 不可知 ⇒ 不发 Content-Length。 */
  total?: number;
  chunks: Buffer[];
  /** 与 chunks 平行的起始偏移，读侧据此定位起始块。 */
  chunkStarts: number[];
  received: number;
  /** 源已读完(字节完整)。 */
  ended: boolean;
  /** 失败原因(源 resolve 失败 / HTTP 非 2xx / 读流抛错)。 */
  error?: string;
  startedAt: number;
  /** 被读者取用过的时间(仅未登记的完成条目需要按空闲回收)。 */
  lastReadAt?: number;
  /** 有新字节或状态变化时唤醒的等待者。 */
  waiters: Set<() => void>;
  /** 完成登记后的内存条目 token；腾不出空位时为 undefined(仍可继续从本对象读)。 */
  readyToken?: string;
  /** 由后台预取创建(驱逐优先级同预取条目)。 */
  prefetched?: boolean;
  /** 驱动器的 abort 通道:清扫/放弃填充时由 abortMemFill 触发,停止上游读取。 */
  abort?: AbortController;
}

const memFills = new Map<string, MemFill>();
/** 每个填充条目实例最多一个驱动器(按对象身份,不按 songId)。 */
const fillDrivers = new WeakSet<MemFill>();

/** 占用某填充条目的驱动器名额:true = 由本次调用启动驱动;false = 已有驱动器。 */
export function claimFillDriver(f: MemFill): boolean {
  if (fillDrivers.has(f)) return false;
  fillDrivers.add(f);
  return true;
}

/** 取填充条目(命中即记一次取用)。已失败/已超时的条目也返回，由调用方决定 502。 */
export function getMemFill(songId: string): MemFill | undefined {
  const f = memFills.get(songId);
  if (!f) return undefined;
  f.lastReadAt = Date.now();
  return f;
}

/** 按填充地址 token 取填充条目(冷路径渐进出流用)。 */
export function getMemFillByToken(token: string): MemFill | undefined {
  if (!token) return undefined;
  for (const f of memFills.values()) {
    if (f.token === token) {
      f.lastReadAt = Date.now();
      return f;
    }
  }
  return undefined;
}

// 填充 token → 完成后登记的内存条目 token。填充完成后清扫会从 memFills 摘除条目,
// 但冷路径渐进 URL(ffmpeg 已拿到的地址)后续 Range 重连仍需可解析 ⇒ 记一条别名。
const fillTokenAliases = new Map<string, string>();
const FILL_TOKEN_ALIAS_MAX = 128;

/** 解析填充 token 的完成态别名(填充已登记后仍可按旧填充地址取整曲内存)。 */
export function resolveFillTokenAlias(token: string): string | null {
  return fillTokenAliases.get(token) ?? null;
}

/** 正在填(未被标死)的条目数，用于并发上限。 */
export function activeFillCount(): number {
  let n = 0;
  for (const f of memFills.values()) if (!f.ended && !f.error) n++;
  return n;
}

/** 开一条填充条目。已有(含失败态)直接复用；并发到上限返回 null。 */
export function startMemFill(songId: string): MemFill | null {
  const exist = memFills.get(songId);
  if (exist) return exist;
  if (activeFillCount() >= MEM_FILL_MAX_ACTIVE) return null;
  const f: MemFill = {
    songId,
    token: randomBytes(16).toString("hex"),
    chunks: [],
    chunkStarts: [],
    received: 0,
    ended: false,
    startedAt: Date.now(),
    lastReadAt: Date.now(),
    waiters: new Set(),
  };
  memFills.set(songId, f);
  return f;
}

function wakeFill(f: MemFill): void {
  if (f.waiters.size === 0) return;
  for (const fn of f.waiters) {
    try { fn(); } catch { /* 等待者异常不影响填充 */ }
  }
  f.waiters.clear();
}

/** 追加一块(填充器唯一写入口)。 */
export function appendMemFill(f: MemFill, chunk: Buffer): void {
  if (f.ended || f.error || chunk.length === 0) return;
  f.chunkStarts.push(f.received);
  f.chunks.push(chunk);
  f.received += chunk.length;
  wakeFill(f);
}

/** 源读完：合并成整块并登记进 memStreams(后续 Range 走常规内存条目)。
 *  登记失败(预算腾不出位)时保留本对象可读，不丢字节、也不阻塞正在读的连接。 */
export function finishMemFill(f: MemFill): void {
  if (f.ended || f.error) return;
  f.ended = true;
  const buf = f.chunks.length === 1 ? f.chunks[0]! : Buffer.concat(f.chunks, f.received);
  const token = registerMemStream(buf, f.mime, { songId: f.songId, prefetched: f.prefetched === true });
  if (token) {
    f.readyToken = token;
    f.chunks = [buf];
    f.chunkStarts = [0];
    // 记住填充地址 → 登记 token,保证渐进 URL 在填充表清扫后 Range 重连仍可命中。
    fillTokenAliases.set(f.token, token);
    if (fillTokenAliases.size > FILL_TOKEN_ALIAS_MAX) {
      const oldest = fillTokenAliases.keys().next().value;
      if (oldest) fillTokenAliases.delete(oldest);
    }
  }
  wakeFill(f);
}

/** 标死(源失败/超时)。保留在表里 MEM_FILL_FAIL_TTL_MS 供后续请求直接 502，不重试死源。 */
export function abortMemFill(f: MemFill, reason: string): void {
  if (f.ended || f.error) return;
  f.error = reason;
  // 中止驱动器(上游读取/重试等待):失败态已定,不再占带宽。
  try { f.abort?.abort(new Error(reason)); } catch { /* abort 失败不影响失败态 */ }
  wakeFill(f);
}

/**
 * 放弃并移除一个填充条目(预取换源候选 / 判官判死时用):
 * 先标死让正在读的连接立即收尾,再从填充表摘除 —— 后续请求(或下一个候选)
 * 可以重新开一条新填充,而不是一直撞在失败态上。
 */
export function discardMemFill(f: MemFill, reason: string = "discarded"): void {
  if (!f.ended && !f.error) abortMemFill(f, reason);
  if (memFills.get(f.songId) === f) memFills.delete(f.songId);
}

/** 填充条目的字节数(未登记的完成条目参与日志口径)。 */
export function memFillByteLength(f: MemFill): number {
  return f.received;
}

/** 等新字节到达(或状态变化)。超时/失败抛错。 */
function waitFillProgress(f: MemFill, off: number): Promise<void> {
  if (f.received > off || f.ended || f.error) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const wake = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      f.waiters.delete(wake);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      f.waiters.delete(wake);
      reject(new Error(f.error ? `memfill:${f.error}` : "memfill:stall"));
    }, MEM_FILL_STALL_MS);
    (timer as any).unref?.();
    f.waiters.add(wake);
  });
}

/** 从 start 连续吐字节到 endExclusive(不含)。数据不足时等待；源结束且仍不足 ⇒ 正常收尾
 *  (调用方按 Content-Length 裁剪，客户端据此判截断)；源失败/等待超时 ⇒ 抛错。 */
export async function* readMemFill(
  f: MemFill,
  start: number,
  endExclusive: number,
): AsyncGenerator<Buffer> {
  let off = Math.max(0, start);
  let ci = 0;
  while (ci < f.chunks.length && f.chunkStarts[ci]! + f.chunks[ci]!.length <= off) ci++;
  let local = ci < f.chunks.length ? off - f.chunkStarts[ci]! : 0;
  while (off < endExclusive) {
    if (f.error) throw new Error(`memfill:${f.error}`);
    if (ci >= f.chunks.length) {
      if (f.ended) return;
      await waitFillProgress(f, off);
      continue;
    }
    const chunk = f.chunks[ci]!;
    const take = Math.min(chunk.length - local, endExclusive - off);
    if (take > 0) {
      yield chunk.subarray(local, local + take);
      off += take;
      local += take;
    }
    if (local >= chunk.length) {
      ci++;
      local = 0;
    }
  }
}

/** 测试用:清空填充表。 */
export function resetMemFillsForTest(): void {
  memFills.clear();
}

/** 条目是否仍存活(**不续期、不写 lastReadAt**)—— 预取索引探测用。
 *  与 `resolveMemStream` 的区别:后者会把条目标记为「已消费」,进而按 120s 空闲回收;
 *  预取索引只想确认 token 还在,不能替用户把它提前判死。 */
export function peekMemStream(token: string): boolean {
  const e = memStreams.get(token);
  if (!e) return false;
  if (Date.now() - e.at > memCfg().ttlMs) return false;
  return true;
}

/** 续期一条仍存活的内存流（不写 lastReadAt）—— 预取索引 cached/复用命中时延长 TTL。
 *  已过期/不存在返回 false（并同步通知回收监听器，索引侧据此清掉陈旧条目）。 */
export function touchMemStream(token: string, now: number = Date.now()): boolean {
  const e = memStreams.get(token);
  if (!e) return false;
  if (now - e.at > memCfg().ttlMs) {
    memStreams.delete(token);
    notifyEvicted(token, e);
    return false;
  }
  e.at = now;
  return true;
}

/** 取一条内存流(命中即续期)。过期/不存在返回 null。
 *  `now` 仅供测试注入时间轴(生产不传 = Date.now(),行为不变)。 */
export function resolveMemStream(
  token: string,
  now: number = Date.now(),
): { buf: Buffer; mime?: string } | null {
  const e = memStreams.get(token);
  if (!e) return null;
  if (now - e.at > memCfg().ttlMs) {
    memStreams.delete(token);
    notifyEvicted(token, e);
    return null;
  }
  e.at = now;
  e.lastReadAt = now;
  return { buf: e.buf, mime: e.mime };
}

/** 测试用:清空注册表(含填充表)。 */
export function resetMemStreamsForTest(): void {
  memStreams.clear();
  memFills.clear();
}

/** 立即回收单条内存流（**播放结束/预取桶释放**专用，2026-12-01）。
 *  与 sweep 的区别：不看空闲阈值、不等 TTL —— 调用方已确认「这个播放器不会再消费它」。
 *  回收后照常通知 evict 监听器，预取索引据此同步删条目与别名。
 *  返回释放的字节数（条目不存在 → 0）。 */
export function releaseMemStream(token: string): number {
  const e = memStreams.get(token);
  if (!e) return 0;
  memStreams.delete(token);
  notifyEvicted(token, e);
  return e.buf.length;
}

// ==================== 主动回收(周期清扫) ====================
// 旧机制只有注册时惰性驱逐(条数/总量/TTL),低流量时段消费完的整曲会驻留到
// TTL(30min)甚至更久 —— 而 membuf 条目按设计**不复用**(每次新 stream 请求都
// 重新整曲缓冲),滞留即死重。这里按三态(判据见文件上方)主动回收:
//   · PINNED  → 不回收,仅受 MEM_STREAM_PIN_MAX_MS 绝对上限;
//   · STANDBY → 空闲 MEM_STREAM_STANDBY_IDLE_MS 回收(覆盖 MA 预打开提前量);
//   · DEAD    → 空闲 MEM_STREAM_IDLE_RECYCLE_MS 回收;
//   · evictAt → 到点即删(A5 切歌即时释放),仅在非 PINNED 时执行;
//   · 从未被读 → 一律按 TTL 回收(给 ffmpeg 留足起播窗口)。
// sweepMemStreams 是纯函数(测试直调);模块级定时器按 MEM_STREAM_SWEEP_INTERVAL_MS 扫。
/** 消费后空闲回收阈值。ffmpeg 同 token 的 Range 重连间隔为秒级,120s 绰绰有余。 */
export const MEM_STREAM_IDLE_RECYCLE_MS = 120_000;
/** 清扫周期。2026-12-11 由 60s 收到 15s:60s 周期下 120s 空闲阈值最坏要等到 180s
 *  才生效,与「回收及时」相悖;条目上限只有 16 条,单轮遍历成本可忽略。 */
export const MEM_STREAM_SWEEP_INTERVAL_MS = 15_000;

/** 切歌即时释放(A5):把该曲所有条目标上到期时刻,**不立即删**(理由见 evictAt 注释)。
 *  调用方是 QueueController 的切歌点;宽限后由清扫删除,不需要额外定时器。
 *  返回被标记的条目数。 */
export function releaseSongMemStreams(
  songId: string,
  now: number = Date.now(),
  graceMs: number = MEM_STREAM_RELEASE_GRACE_MS,
): number {
  if (!songId) return 0;
  let n = 0;
  for (const e of memStreams.values()) {
    if (e.songId !== songId) continue;
    e.evictAt = now + graceMs;
    n++;
  }
  return n;
}

export function sweepMemStreams(now: number = Date.now()): {
  removed: number;
  remaining: number;
  totalBytes: number;
} {
  const c = memCfg();
  const pinnedSongs = currentNowPlaying();
  const standbySongs = currentStandby();
  let removed = 0;
  for (const [k, e] of memStreams) {
    const idleAt = Math.max(e.at, e.lastReadAt ?? 0);
    const life = lifeOf(e, pinnedSongs, standbySongs, now, idleAt);
    if (life === "pinned") {
      // 回到在播(回退/重播)⇒ 撤销切歌留下的到期标记,绝不删正在播的条目。
      if (e.evictAt !== undefined) delete e.evictAt;
      continue;
    }
    // A5:到点即删,不等空闲阈值。
    if (e.evictAt !== undefined && now >= e.evictAt) {
      memStreams.delete(k);
      notifyEvicted(k, e);
      removed++;
      continue;
    }
    const idleLimit =
      e.lastReadAt === undefined
        ? c.ttlMs
        : Math.min(c.ttlMs, life === "standby" ? MEM_STREAM_STANDBY_IDLE_MS : MEM_STREAM_IDLE_RECYCLE_MS);
    if (now - idleAt > idleLimit) {
      memStreams.delete(k);
      notifyEvicted(k, e);
      removed++;
    }
  }
  let totalBytes = 0;
  for (const e of memStreams.values()) totalBytes += e.buf.length;
  // 填充表同样要收：①填到一半源挂死 ⇒ 标死(读者随之收尾)，失败态留 FAIL_TTL 供后续 502；
  // ②已完成且登记成功的 ⇒ 摘除(后续走 memStreams)；③登记失败但仍可读的 ⇒ 按空闲回收，
  //   否则「预算腾不出位的整曲」会永远挂在一个不被统计的 Map 里。
  let reapedFills = 0;
  for (const [sid, f] of memFills) {
    if (f.ended) {
      const idleAt = f.lastReadAt ?? f.startedAt;
      if (f.readyToken || now - idleAt > MEM_STREAM_IDLE_RECYCLE_MS) {
        memFills.delete(sid);
        reapedFills++;
      }
      continue;
    }
    if (f.error) {
      if (now - f.startedAt > MEM_FILL_FAIL_TTL_MS) {
        memFills.delete(sid);
        reapedFills++;
      }
      continue;
    }
    if (now - f.startedAt > MEM_FILL_MAX_MS) {
      abortMemFill(f, "fill-timeout");
      reapedFills++;
    }
  }
  if (removed > 0) {
    log.info(`[membuf] 清扫回收 ${removed} 条,余 ${memStreams.size} 条/${Math.round(totalBytes / MB)}MB`);
  }
  if (reapedFills > 0) {
    log.info(`[membuf] 填充表清理 ${reapedFills} 条,余 ${memFills.size} 条/填 ${activeFillCount()} 中`);
  }
  return { removed, remaining: memStreams.size, totalBytes };
}

const memSweepTimer = setInterval(() => {
  try {
    sweepMemStreams();
  } catch { /* 清扫失败不影响主流程,下一轮重试 */ }
}, MEM_STREAM_SWEEP_INTERVAL_MS);
memSweepTimer.unref?.();

// ==================== D:取流失败长窗口自动重试(batch44) ====================
//
// 用户拍板节奏:新流取流失败(**完整取流尝试**失败,含其内部的瞬时短重试)后,服务端
// **挂起该请求**自动重试 —— 前 1 分钟每 10 秒一次 → 之后每 1 分钟一次 → 总窗口
// 30 分钟。窗口内任一次成功 ⇒ 立即整曲缓冲→正常供流(用户只感觉起播晚几秒);
// 窗口耗尽 ⇒ 显式失败(与 C3 契约一致:绝不发一个挂着的僵尸 200)。
//
// 分类边界(与上方失败语义表对齐,均不进入本窗口):
//   - `dead`(403/404/410/非音频/空体)= 明确死链:重试同一 URL 不会复活 ⇒ 立即
//     显式失败,客户端走跳歌/重解析,不给用户白等 30 分钟;
//   - `timeout` / `too-big` / `budget` = 「回退直通」类 ⇒ 立即返回,调用方落回
//     loopbackRawStreamUrl 旧行为(慢速大文件不该被挂 30 分钟)。
//   断网场景的真实形态恰好都落在窗口内:接口 down / 连接拒绝 ⇒ `error`;
//   建连黑洞(丢包不回 RST)⇒ undici 连接超时 ⇒ `error`;传输中途黑洞 ⇒
//   停摆看门狗 ⇒ `stalled`。
//
// single-flight:同歌曲(key=songId)的并发挂起请求共享同一个重试循环 —— 后到者直接
// await 先到者的 promise,不叠加上游压力。挂起等待阶段不占全局缓冲预算(预算只在
// fetchWholeSongBuffered 真正开始取流那一刻按在途字节记账)。
// batch44-R(首字节优先)核实并收紧的 abort 语义:每个调用方的 abort signal 仍单独
// 登记为引用,但调用方断开**只解除自己的等待**(引用-1),**绝不**中止共享循环 ——
// 循环持有独立的 AbortController,只由自身的停摆看门狗/单次 deadline/总窗口终止。
// 动机:播放路径现在对缓冲 promise 做有界等待(head-wait),超时回退直通;直通响应
// 结束、客户端连接关闭会让该调用方的 signal abort —— 若引用归零就中止循环,冷启动
// (单客户端)场景下后台缓冲永远落不了地。保留循环继续后台跑(总窗口 30min 硬顶,
// 不会无限空转),下一个请求 join 在途循环即可命中缓冲结果。

/** 快节奏重试间隔(ms):前 1 分钟每 10 秒一次。env `STREAM_RETRY_FAST_MS`。 */
export const STREAM_RETRY_FAST_INTERVAL_MS = 10_000;
/** 慢节奏重试间隔(ms):之后每 1 分钟一次。env `STREAM_RETRY_SLOW_MS`。 */
export const STREAM_RETRY_SLOW_INTERVAL_MS = 60_000;
/** 快节奏重试次数(10s × 6 ≈ 覆盖前 1 分钟)。env `STREAM_RETRY_FAST_COUNT`。 */
export const STREAM_RETRY_FAST_COUNT = 6;
/** 重试总窗口(ms),自首次取流尝试开始计。env `STREAM_RETRY_WINDOW_MS`。 */
export const STREAM_RETRY_WINDOW_MS = 30 * 60_000;

export interface RetryCfg {
  fastMs: number;
  slowMs: number;
  fastCount: number;
  windowMs: number;
}

function resolveRetryCfg(over?: Partial<RetryCfg>): RetryCfg {
  return {
    fastMs: over?.fastMs ?? envInt("STREAM_RETRY_FAST_MS", STREAM_RETRY_FAST_INTERVAL_MS),
    slowMs: over?.slowMs ?? envInt("STREAM_RETRY_SLOW_MS", STREAM_RETRY_SLOW_INTERVAL_MS),
    fastCount: over?.fastCount ?? envInt("STREAM_RETRY_FAST_COUNT", STREAM_RETRY_FAST_COUNT),
    windowMs: over?.windowMs ?? envInt("STREAM_RETRY_WINDOW_MS", STREAM_RETRY_WINDOW_MS),
  };
}

/** 可被 signal 打断的 sleep;返回 true=被打断。 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(true); return; }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => { clearTimeout(t); resolve(true); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 长窗口重试循环本体(无 single-flight 包装,测试可直接驱动)。 */
async function runRetryWindowLoop(
  url: string,
  headers: Record<string, string>,
  opts: { signal?: AbortSignal; progress?: BufferProgress; sink?: BufferSink } & BufferCfgOver & Partial<RetryCfg>,
): Promise<BufferedFetchResult> {
  const rc = resolveRetryCfg(opts);
  const t0 = Date.now();
  let retryNo = 0;
  for (;;) {
    const r = await fetchWholeSongBuffered(url, headers, opts);
    if (r.ok) return r;
    // dead / too-big / budget / timeout:明确死链或回退直通类,不挂窗口立即返回。
    if (r.kind !== "stalled" && r.kind !== "error") return r;
    // 已经向下游出过字节 ⇒ 不再重试(重试会从 0 重写造成重复/错位),直接失败收尾。
    if ((opts?.sink?.emittedBytes?.() ?? 0) > 0) return r;
    const elapsed = Date.now() - t0;
    if (elapsed >= rc.windowMs) {
      return {
        ...r,
        attempts: retryNo + 1,
        ms: elapsed,
        err: `retry window exhausted(${Math.round(rc.windowMs / 1000)}s): ${r.err || r.kind}`,
      };
    }
    retryNo += 1;
    const wait = Math.min(retryNo <= rc.fastCount ? rc.fastMs : rc.slowMs, rc.windowMs - elapsed);
    if (await sleepAbortable(wait, opts?.signal)) {
      return { ok: false, kind: "error", attempts: retryNo, ms: Date.now() - t0, err: "caller aborted during retry wait" };
    }
  }
}

// ---------------- single-flight 注册表 ----------------

interface SharedRetryLoop {
  /** 仍在等待本次循环的调用方数(含创建者);归零仅记账,循环照常跑完(batch44-R)。 */
  refs: number;
  promise: Promise<BufferedFetchResult>;
  /** 循环独立的 abort 通道(传给循环当 outer signal);调用方断开不触发(batch44-R)。 */
  ctrl: AbortController;
  /** 取流进度快照(attemptOnce 每 tick 写;消费端经 retryLoopProgress 读,投影早退用)。 */
  progress: BufferProgress;
}
const retryLoops = new Map<string, SharedRetryLoop>();

/**
 * 带长窗口自动重试 + 同曲 single-flight 的整曲取流(bufferNetworkSource 统一入口)。
 * `key` 用 songId;`opts` 同时透传 BufferCfg / RetryCfg 覆写(测试注入小节奏用)。
 */
export async function fetchSongWithRetryWindow(
  key: string,
  url: string,
  headers: Record<string, string> = {},
  opts?: { signal?: AbortSignal; singleFlight?: boolean; sink?: BufferSink } & BufferCfgOver & Partial<RetryCfg>,
): Promise<BufferedFetchResult> {
  if (opts?.signal?.aborted) {
    return { ok: false, kind: "error", attempts: 0, ms: 0, err: "caller aborted" };
  }
  if (opts?.singleFlight === false) return runRetryWindowLoop(url, headers, opts);
  let shared = retryLoops.get(key);
  if (!shared) {
    const ctrl = new AbortController();
    const entry: SharedRetryLoop = {
      refs: 0,
      promise: null as unknown as Promise<BufferedFetchResult>,
      ctrl,
      progress: { downloaded: 0, elapsedMs: 0, sizeBytes: null },
    };
    entry.promise = runRetryWindowLoop(url, headers, { ...opts, signal: ctrl.signal, progress: entry.progress }).finally(() => {
      retryLoops.delete(key);
    });
    shared = entry;
    retryLoops.set(key, entry);
  }
  const mine = shared;
  mine.refs += 1;
  let left = false;
  const onAbort = () => {
    if (left) return;
    left = true;
    // batch44-R:调用方断开只解除自己的等待(引用-1),绝不中止共享循环 —— ctrl 由
    // 循环内部(停摆看门狗/单次 deadline)专用,外部永不触发;循环自身有总窗口硬顶,
    // 不会无限后台空转,缓冲落地后下一个请求 join 在途循环即可命中。
    mine.refs -= 1;
  };
  opts?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await mine.promise;
  } finally {
    onAbort();
  }
}

/** 测试用:清空 single-flight 注册表。 */
export function resetRetryLoopsForTest(): void {
  retryLoops.clear();
}

/**
 * 测试用:当前 single-flight 重试循环的 key 列表。
 *
 * 存在意义(预缓冲的红线守卫):`fetchSongWithRetryWindow` 的 key 与**播放路径共用**
 * (`song:${songId}`),后台预取一旦进了这张表,播放请求就会 join 到预取创建的循环上并
 * **继承预取的 cfg**(30 分钟重试窗被改短 / 后台任务被挂 30 分钟)。预取必须走
 * `fetchWholeSongBuffered` 且这张表保持为空。
 */
export function retryLoopKeysForTest(): string[] {
  return [...retryLoops.keys()];
}

/**
 * 读某 single-flight 循环的最新取流进度(投影早退的输入;拷贝返回,防外部改写)。
 * 无活跃循环(还没建 / 已结束)⇒ null —— 消费端不得据此早退,按固定上界等。
 */
export function retryLoopProgress(key: string): BufferProgress | null {
  const e = retryLoops.get(key);
  return e ? { downloaded: e.progress.downloaded, elapsedMs: e.progress.elapsedMs, sizeBytes: e.progress.sizeBytes } : null;
}
