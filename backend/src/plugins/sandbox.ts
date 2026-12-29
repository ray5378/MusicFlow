// ==================== Plugin sandbox (QuickJS/WASM) ====================
//
// 方案 B:外置插件在独立 QuickJS 虚拟机里运行(quickjs-emscripten,WASM 引擎)。
// 插件代码拿不到 Node 的任何能力 —— 只能用宿主注入的 `host.*` 反向调用后端。
// 权限(permissions)在宿主函数的调用点强制执行,不再只是契约。
//
// 已验证的技术要点(quickjs-emscripten 0.32.0,sync 变体):
//   - 宿主异步函数用 deferred-promise 模式:newFunction 返回 newPromise().handle,
//     原生 promise 结算后 resolve + executePendingJobs 泵送;
//   - 插件调用统一走「信封」:guest promise 永远 resolve 为 {ok,value}|{ok,false,error},
//     宿主永不面对 guest rejection(避免异步变体的 teardown bug);
//   - 值转换:jsToHandle 纯构造(newString/newNumber/newObject/newArray + 共享 null/true/false),
//     禁止在宿主函数执行期间 evalCode(会破坏 wasm 栈);
//   - teardown:runtime.dispose 在宿主注入的 host.* 函数(host-ref 由模块级 Scope 持有)
//     未释放时会触发 QuickJS gc_obj_list 断言(Aborted)。该 abort 可被 try/catch 捕获,
//     但会毒化「共享 WASM module」(后续 newRuntime/newContext 全崩 "null function")。
//     故 dispose() 捕获后标记 module 已损坏,下一个沙箱经 getQuickJS() 重建全新 module,
//     单插件卸载不会拖垮全局沙箱能力,服务永不因插件卸载崩溃。

import { newQuickJSWASMModule, type QuickJSWASMModule } from "quickjs-emscripten";
import type { QuickJSRuntime, QuickJSContext, QuickJSHandle, QuickJSDeferredPromise } from "quickjs-emscripten";
import type { PluginManifest, PluginSoftEmptyResult, PluginLimits } from "./types.js";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import { dirname, join } from "path";

// ==================== 资源上限(默认硬上限 + 按插件可放宽) ====================
// 2026-12-29:原上限全部是模块级常量;现统一收口为「默认值 + 绝对上下界 + manifest.limits
// 按插件覆盖」,运行期内存/栈/超时/看门狗/在途上限全部读 SandboxedPlugin.limits。
// 注意:本文件由 sandboxWorker.ts 在 fork 子进程里以 Node 原生 ESM(类型剥离)加载,
// src/plugins 下的相对值导入(.js→.ts 不重映射)在子进程里不可用 —— 资源上限与调用指标
// 实现因此内联在本文件,不拆独立模块(tests/plugins/sandbox.test.ts 有自包含守护用例)。

export type PluginLimitsInput = Partial<Record<keyof PluginLimits, number>> | null | undefined;

/** 默认值 = 历史硬上限(保持现状行为不变)。 */
export const DEFAULT_PLUGIN_LIMITS: PluginLimits = {
  memoryMb: 256,
  stackKb: 1024,
  invokeTimeoutMs: 20000,
  longRunningCapMs: 600000,
  maxDefers: 256,
  cpuIdleMs: 60000,
};

/** 绝对上下界:manifest.limits 只能在此区间内取值,越界按区间端点钳制。 */
export const PLUGIN_LIMIT_BOUNDS: Record<keyof PluginLimits, { min: number; max: number }> = {
  memoryMb: { min: 16, max: 1024 },
  stackKb: { min: 256, max: 4096 },
  invokeTimeoutMs: { min: 1000, max: 60000 },
  longRunningCapMs: { min: 10000, max: 1800000 },
  maxDefers: { min: 16, max: 1024 },
  cpuIdleMs: { min: 5000, max: 300000 },
};

export const PLUGIN_LIMIT_KEYS = Object.keys(DEFAULT_PLUGIN_LIMITS) as (keyof PluginLimits)[];

function clampLimit(key: keyof PluginLimits, raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v)) return undefined;
  const { min, max } = PLUGIN_LIMIT_BOUNDS[key];
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** 把 manifest.limits(任意形态)解析为生效上限:缺省回落默认值,非法/越界钳制。 */
export function resolvePluginLimits(input: PluginLimitsInput | unknown): PluginLimits {
  const src = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  const out: PluginLimits = { ...DEFAULT_PLUGIN_LIMITS };
  for (const k of PLUGIN_LIMIT_KEYS) {
    const v = clampLimit(k, src[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** manifest.limits 校验:返回错误信息或 null。非对象/含未知键/含非法数值一律拒绝(fail-closed)。 */
export function validatePluginLimits(limits: unknown): string | null {
  if (limits === undefined || limits === null) return null;
  if (typeof limits !== "object" || Array.isArray(limits)) return "manifest.limits 必须是对象";
  for (const [k, v] of Object.entries(limits as Record<string, unknown>)) {
    if (!(PLUGIN_LIMIT_KEYS as string[]).includes(k)) {
      return `manifest.limits 含未知字段: ${k}(允许: ${PLUGIN_LIMIT_KEYS.join("/")})`;
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      return `manifest.limits.${k} 必须是正数`;
    }
    const { min, max } = PLUGIN_LIMIT_BOUNDS[k as keyof PluginLimits];
    if (v < min || v > max) {
      return `manifest.limits.${k} 超出范围(${min}~${max}): ${v}`;
    }
  }
  return null;
}

const MEMORY_LIMIT = 256 * 1024 * 1024; // 单插件内存上限 256MB
const STACK_LIMIT = 1024 * 1024;        // 单插件栈上限 1MB
const INVOKE_TIMEOUT_MS = 20000;        // 交互型调用超时(卡死可杀);长耗时方法见 manifest.longRunning
const REBUILD_TIMEOUT_MS = 30000;       // OOM 自愈重建的 init 全程预算:触顶可能已耗尽旧 deadline(20s),
                                        // 重建时若沿用旧 deadline,interrupt handler 会立即中断重建代码
                                        // (CI 实测 rebuild 失败 "interrupted" → 沙箱半死)。重建应给足
                                        // 独立预算(init 加载 stdlib + 插件代码正常 <1s,30s 宽裕且不失控)。
const JOB_TIMEOUT_CAP_MS = 600000;      // longRunning 声明预算上限(10 分钟);任务经 jobRunner 异步执行、HTTP 不阻塞、前端轮询,长预算无副作用
const MAX_DEFERS = 256;                 // 单次调用内未结算 deferred 上限(防御性;支持并行 host 调用)
// 单次 executePendingJobs 最多结算的 job 数:分片泵送,避免「结算风暴」一次连续执行全部
// pending 回调(几百首歌的 host 调用结算累积)同步阻塞宿主主线程。剩余 job 由 evalAsync
// 主循环的下一轮(setImmediate 让行后)继续泵送,功能等价、时序更平滑。
const MAX_JOBS_PER_PUMP = 64;
// 沙箱主线程/worker 走原生 ESM 直载，不能 import utils/logger.js（dev 下 .js 不映射 .ts）。
// 这里内联同款格式与等级过滤：[LEVEL] [PLUGIN:<id>] message key=value。
type SandboxLogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";
const SANDBOX_LEVEL_RANK: Record<SandboxLogLevel, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };
type SandboxLog = (level: SandboxLogLevel, msg: string, fields?: Record<string, unknown>) => void;
const sandboxLogs = new Map<string, SandboxLog>();
/** 每插件日志环形缓冲(最近 200 条,内存):供 GET /v1/plugins/:id/logs 展示。 */
export interface SandboxLogEntry {
  at: string;
  level: SandboxLogLevel;
  msg: string;
  fields?: Record<string, unknown>;
}
const SANDBOX_LOG_KEEP_MAX = 200;
const sandboxLogRing = new Map<string, SandboxLogEntry[]>();

/** 读取某插件最近的沙箱日志(旧→新)。 */
export function getSandboxLogs(id: string, limit = 100): SandboxLogEntry[] {
  const ring = sandboxLogRing.get(id);
  if (!ring) return [];
  const n = Math.max(1, Math.min(SANDBOX_LOG_KEEP_MAX, Number(limit) || 100));
  return ring.slice(-n).map((e) => ({ ...e }));
}

/** 测试专用:清空日志环形缓冲。 */
export function _resetSandboxLogsForTest(): void {
  sandboxLogRing.clear();
}

function sandboxLog(id: string): SandboxLog {
  let l = sandboxLogs.get(id);
  if (!l) {
    l = (level, msg, fields) => {
      const configured = String(process.env.LOG_LEVEL || "info").toUpperCase() as SandboxLogLevel;
      if (SANDBOX_LEVEL_RANK[level] < (SANDBOX_LEVEL_RANK[configured] ?? 20)) return;
      let line = `[${level}] [PLUGIN:${id}] ${msg}`;
      if (fields) {
        for (const [k, v] of Object.entries(fields)) {
          if (v === undefined || v === null) continue;
          line += ` ${k}=${typeof v === "object" ? JSON.stringify(v) : v}`;
        }
      }
      if (level === "ERROR") console.error(line);
      else if (level === "WARN") console.warn(line);
      else console.log(line);
      // 环形缓冲(日志/指标可观测性,item 4):失败不影响主流程。
      try {
        let ring = sandboxLogRing.get(id);
        if (!ring) { ring = []; sandboxLogRing.set(id, ring); }
        ring.push({ at: new Date().toISOString(), level, msg, ...(fields ? { fields } : {}) });
        if (ring.length > SANDBOX_LOG_KEEP_MAX) ring.splice(0, ring.length - SANDBOX_LOG_KEEP_MAX);
      } catch { /* ignore */ }
    };
    sandboxLogs.set(id, l);
  }
  return l;
}
// ==================== 插件调用指标(内存计数) ====================
//
// 2026-12-29:插件级可观测性 —— 每个插件方法的调用次数/失败次数/耗时(总计/最大/最近)
// 与 OOM/超时计数,供 GET /v1/plugins/:id/metrics 展示。纯内存(重启清零),不依赖
// db/logger,内联在 sandbox.ts(子进程同样可安全引用;见上方资源上限块说明)。

export interface PluginMethodMetrics {
  invocations: number;
  errors: number;
  totalMs: number;
  maxMs: number;
}

export interface PluginMetrics {
  invocations: number;
  errors: number;
  oom: number;
  timeouts: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastMethod: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastInvokeAt: string | null;
  avgMs: number;
  methods: Record<string, PluginMethodMetrics>;
}

interface InternalMetrics {
  invocations: number;
  errors: number;
  oom: number;
  timeouts: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastMethod: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastInvokeAt: string | null;
  methods: Record<string, PluginMethodMetrics>;
}

const pluginMetricsMap = new Map<string, InternalMetrics>();

function emptyMetrics(): InternalMetrics {
  return {
    invocations: 0, errors: 0, oom: 0, timeouts: 0,
    totalMs: 0, maxMs: 0, lastMs: 0, lastMethod: null,
    lastError: null, lastErrorAt: null, lastInvokeAt: null, methods: {},
  };
}

/** 记录一次插件方法调用结果(失败时传 err;由 sandbox invoke 调用)。 */
export function recordPluginInvoke(pluginId: string, method: string, ms: number, err: unknown): void {
  try {
    let m = pluginMetricsMap.get(pluginId);
    if (!m) { m = emptyMetrics(); pluginMetricsMap.set(pluginId, m); }
    const cost = Math.max(0, Math.round(Number(ms) || 0));
    m.invocations++;
    m.totalMs += cost;
    if (cost > m.maxMs) m.maxMs = cost;
    m.lastMs = cost;
    m.lastMethod = method;
    m.lastInvokeAt = new Date().toISOString();
    let mm = m.methods[method];
    if (!mm) { mm = { invocations: 0, errors: 0, totalMs: 0, maxMs: 0 }; m.methods[method] = mm; }
    mm.invocations++;
    mm.totalMs += cost;
    if (cost > mm.maxMs) mm.maxMs = cost;
    if (err) {
      m.errors++;
      mm.errors++;
      m.lastError = String((err as any)?.message ?? err).slice(0, 500);
      m.lastErrorAt = new Date().toISOString();
      const code = (err as any)?.sandboxCode;
      if (code === "SANDBOX_MEMORY") m.oom++;
      else if (code === "SANDBOX_TIMEOUT") m.timeouts++;
    }
  } catch { /* 指标记录不得影响调用 */ }
}

/** 取单个插件指标(无记录返回全 0 结构)。 */
export function getPluginMetrics(pluginId: string): PluginMetrics {
  const m = pluginMetricsMap.get(pluginId) ?? emptyMetrics();
  return {
    ...m,
    methods: Object.fromEntries(Object.entries(m.methods).map(([k, v]) => [k, { ...v }])),
    avgMs: m.invocations > 0 ? Math.round((m.totalMs / m.invocations) * 100) / 100 : 0,
  };
}

/** 全部有记录的插件指标。 */
export function allPluginMetrics(): Array<{ pluginId: string } & PluginMetrics> {
  return [...pluginMetricsMap.keys()].map((id) => ({ pluginId: id, ...getPluginMetrics(id) }));
}

/** 测试专用:清空计数。 */
export function _resetPluginMetricsForTest(): void {
  pluginMetricsMap.clear();
}

// longRunning 批量任务采用「软看门狗」:无墙钟硬超时(歌单/封面/歌词数量无限,只要每步
// 都在等网络/DB 就永不超时);仅在「连续该时长无任何 host 调用完成」时判定 CPU 空转/
// 死循环并中断(QuickJS interrupt 只在 guest 真正执行 JS 时触发,await 挂起不计时)。
// 支持 SANDBOX_CPU_IDLE_MS 环境变量覆盖(测试用短值,运行时读取便于用例控制)。
function cpuIdleLimitMs(fallback = 60000): number {
  const v = Number(process.env.SANDBOX_CPU_IDLE_MS);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
// 单插件内存上限(QuickJS setMemoryLimit 硬上限,触顶即 OOM):支持 SANDBOX_MEMORY_LIMIT
// 环境变量覆盖(测试用短值便于触发触顶自愈,运行时读取同 cpuIdleLimitMs 模式)。
function memoryLimitBytes(fallback = MEMORY_LIMIT): number {
  const v = Number(process.env.SANDBOX_MEMORY_LIMIT);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
/** 当前生效内存上限(MB):环境变量(测试/运维覆盖)优先,其次 manifest.limits。 */
function memoryLimitMb(limits: PluginLimits): number {
  const v = Number(process.env.SANDBOX_MEMORY_LIMIT);
  return Number.isFinite(v) && v > 0 ? v / 1024 / 1024 : limits.memoryMb;
}
/** 内存超限(OOM)的修复提示:识别后自动重建沙箱,频繁出现指向插件侧 guest 累积。 */
const OOM_HINT = `插件疑似内存泄漏(guest 全局数据跨调用累积,如把搜索结果缓存在模块级变量)。已自动重建沙箱,本次调用失败;若频繁出现请检查插件的全局缓存/累积逻辑`;

/** 沙箱限制类错误:全链路可辨识(稳定错误码 + 中文说明 + 修复提示)。
 *  路由 / jobRunner 透传 sandboxCode/hint 给前端,避免「timeout of 20000ms exceeded」
 *  「HTTP undefined」这类无从排查的裸报错。 */
export class SandboxLimitError extends Error {
  readonly sandboxCode: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "SandboxLimitError";
    this.sandboxCode = code;
    this.hint = hint;
  }
}

// QuickJS 标准库缺失的兼容层(URL / URLSearchParams):插件代码可正常使用,
// 与浏览器/Node 行为保持一致。网络一律走 host.http(自带超时),插件不需要
// fetch / AbortController / setTimeout。
const SANDBOX_STDLIB = `
if (typeof URLSearchParams === "undefined") {
  globalThis.URLSearchParams = class {
    constructor(init) {
      this._p = new Map();
      if (typeof init === "string") {
        const q = init.startsWith("?") ? init.slice(1) : init;
        for (const pair of q.split("&")) {
          if (!pair) continue;
          const eq = pair.indexOf("=");
          const k = eq >= 0 ? pair.slice(0, eq) : pair;
          const v = eq >= 0 ? pair.slice(eq + 1) : "";
          this.append(decodeURIComponent(k.replace(/\\+/g, " ")), decodeURIComponent(v.replace(/\\+/g, " ")));
        }
      } else if (init && typeof init === "object") {
        for (const [k, v] of Object.entries(init)) this.append(k, v);
      }
    }
    append(k, v) { const key = String(k); if (!this._p.has(key)) this._p.set(key, []); this._p.get(key).push(String(v)); }
    set(k, v) { this._p.set(String(k), [String(v)]); }
    get(k) { const a = this._p.get(String(k)); return a && a.length ? a[0] : null; }
    has(k) { return this._p.has(String(k)); }
    delete(k) { this._p.delete(String(k)); }
    entries() { const out = []; for (const [k, vs] of this._p) for (const v of vs) out.push([k, v]); return out[Symbol.iterator](); }
    toString() { const parts = []; for (const [k, vs] of this._p) for (const v of vs) parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v)); return parts.join("&"); }
  };
}
if (typeof URL === "undefined") {
  globalThis.URL = class {
    constructor(url) {
      const s = String(url);
      const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(s);
      if (!m) throw new Error("URL parse error: " + s);
      this.protocol = m[1] + ":";
      this.host = m[2];
      this.pathname = m[3];
      this.search = m[4] || "";
      this.searchParams = new URLSearchParams(this.search);
    }
    toString() {
      const q = this.searchParams.toString();
      this.search = q ? "?" + q : "";
      return this.protocol + "//" + this.host + this.pathname + this.search;
    }
  };
}
if (typeof btoa === "undefined") {
  const _B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  globalThis.btoa = function (str) {
    const b = String(str);
    let out = "";
    for (let i = 0; i < b.length; i += 3) {
      const c1 = b.charCodeAt(i) & 0xff;
      const c2 = i + 1 < b.length ? b.charCodeAt(i + 1) & 0xff : 0;
      const c3 = i + 2 < b.length ? b.charCodeAt(i + 2) & 0xff : 0;
      out += _B64[c1 >> 2] + _B64[((c1 & 3) << 4) | (c2 >> 4)] + (i + 1 < b.length ? _B64[((c2 & 15) << 2) | (c3 >> 6)] : "=") + (i + 2 < b.length ? _B64[c3 & 63] : "=");
    }
    return out;
  };
  // atob:按位累加器实现(修复带 padding 的 base64 解码错乱)。
  // 旧实现按 4 字符组一次取 24 bit,末组缺位时 s[i+n] 为 undefined → indexOf = -1,
  // 其全 1 位经 << / | 污染整个 n → 解出 0xFF 垃圾字节;即任何明文长度 %3 != 0
  // (也就是 btoa 产出带 padding)的输入都满足 atob(btoa(x)) !== x。
  // 现逐字符累加 6 bit,凑满 8 bit 立即输出一字节;Latin-1 字节串语义(每字符一字节)
  // 与 Node Buffer.from(b64,"base64").toString("latin1") 一致;非字母表字符(含 = 与
  // 空白/换行)一律剥除。acc 不掩码是安全的:JS 位运算是 32 位,只丢高位,而每次
  // 仅读取低 (bits+8) < 14 位,全部为有效数据。
  globalThis.atob = function (str) {
    const s = String(str).replace(/[^A-Za-z0-9+/]/g, "");
    let out = "";
    let acc = 0, bits = 0;
    for (let i = 0; i < s.length; i++) {
      acc = (acc << 6) | _B64.indexOf(s[i]); // 正则剥除后只剩字母表字符,idx 必为 0..63
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((acc >> bits) & 0xff);
      }
    }
    return out;
  };
}
`;

// 同步方法:core 同步取值(不能返回 Promise)。插件契约要求这些方法纯同步。
const SYNC_METHODS = new Set(["streamUrl", "lyricUrl", "canHandle", "canHandleFile"]);
// core 以 (host, ...) 调用、但沙箱插件用自己 host.* 的方法 → 剥掉第一个 host 参数。
const STRIP_HOST_FIRST = new Set(["searchLyrics", "searchCover", "onPlay", "onScrobble"]);

// capability → 需要暴露的 impl 方法(在 VM 内调用)。
export const CAP_METHODS: Record<string, string[]> = {
  search: ["search"],
  playlistSearch: ["searchPlaylists"],
  songSearch: ["searchSongs"],
  artistSearch: ["searchArtists"],
  albumSearch: ["searchAlbums"],
  recommend: ["recommend"],
  playlistSongs: ["playlistSongs"],
  // resolveStream:纯 stream 插件(如 lx-source 洛雪取链)的异步按 ID 直查入口。
  // 核心取链兜底(findFallbackStream)在本尊重搜+全平台失败后会调它换链,
  // 2026-10-04 240 真机实锤:白名单里若不含它,makeImpl 永不暴露该方法,
  // 「纯 stream 插件跨插件兜底」在架构上就是死的(插件实现了也调不到)。
  stream: ["streamUrl", "resolveStream", "inspectSong"],
  autoMatch: ["search"],
  lyricProvider: ["searchLyrics"],
  coverProvider: ["searchCover"],
  scrobbler: ["onPlay", "onScrobble"],
  artistInfo: ["fetchArtistInfo"],
  playlistImport: ["canHandle", "fetchPlaylist"],
  playlistFile: ["canHandleFile", "parseFile"],
  dailyPlaylist: ["runDailyJob"],
  localPlaylist: ["runDailyJob"],
  recommendPlaylist: ["runDailyJob", "recommend"],
  localPlatformRecommend: ["runDailyJob", "recommendLocal"],
  playlistCleanup: ["runDailyJob"],
  playlistSync: ["runSyncJob"],
  // qrLogin:扫码登录四方法(startBind 发码 / pollBind 轮询 / cancelBind 清理 /
  // status 配置页常驻绑定状态块)。
  // POST /v1/plugins/:id/action 经 makeImpl 门面调用——白名单不含的方法永远暴露不出来。
  qrLogin: ["startBind", "pollBind", "cancelBind", "status"],
};
// source 插件额外暴露 test(连线探测)
const EXTRA_METHODS = new Set(["test"]);

/** 供 discovery 的「懒加载登记」推导门面会暴露的方法名(与 makeImpl 同一份白名单)。
 *  必须在没有 QuickJS 实例的情况下也能回答,否则懒加载无从知道该挂哪些方法。 */
export function pluginMethodNames(
  manifest: Pick<PluginManifest, "capabilities" | "type" | "runtimeInfo" | "jobs">,
): string[] {
  const out = new Set<string>();
  for (const cap of manifest.capabilities || []) {
    for (const m of CAP_METHODS[cap] || []) out.add(m);
  }
  if (manifest.type === "source") for (const m of EXTRA_METHODS) out.add(m);
  // runtimeInfo:跨能力的可选钩子(不是能力)。声明 manifest.runtimeInfo=true 的
  // 插件才挂 —— 配置页读运行时信息用。必须在这里登记,否则懒加载门面不会暴露它,
  // 「插件声明了也调不到」(与 stream 当年漏登记同一类坑)。
  if (manifest.runtimeInfo) out.add("runtimeInfo");
  // manifest.jobs[].method(P2-1,2026-12-29):自定义 cron 定时方法不是能力方法,但调度器
  // 经 runPluginJob → 批量子进程 reg.impl[method] 调用,不登记则「声明了也调不到」。
  for (const j of Array.isArray(manifest.jobs) ? manifest.jobs : []) {
    const m = typeof j?.method === "string" ? j.method.trim() : "";
    if (m) out.add(m);
  }
  return [...out];
}

/** 该门面方法是否属于「同步契约」(核心同步取值,不能返回 Promise)。
 *  懒加载只能推迟异步方法:同步方法一旦落到未加载的插件上就必须有沙箱实例,
 *  因此声明了这类方法的插件在发现阶段仍然要开机就绪。 */
export function isSyncPluginMethod(m: string): boolean {
  return SYNC_METHODS.has(m);
}

// ---- host.crypto 契约类型(结构必须与 pluginCrypto.ts 的 PluginCrypto 对齐)----
// sandbox.ts 刻意**不 import** pluginCrypto.ts:本文件会被 worker 以原生 ESM 动态加载,
// 保持零新依赖;此处只声明转发契约,实现源唯一 = pluginCrypto.ts(discovery / sandboxWorker 注入)。
/** 原语结果:成功为字符串;失败为 { error }(绝不抛异常,插件侧读返回值判断)。 */
type CryptoPrimResult = string | { error: string };
/** AES-128 加/解密入参。gcm 输出布局 [12B IV]‖[ct]‖[16B tag];mode:"ecb" 忽略 iv。 */
interface CryptoAesOpts {
  mode: "cbc" | "ecb" | "gcm";
  data: string;
  key: string;
  iv?: string;
  dataEncoding?: "utf8" | "base64" | "hex";
  keyEncoding?: "utf8" | "base64" | "hex";
  ivEncoding?: "utf8" | "base64" | "hex";
  outputEncoding?: "base64" | "hex";
}
/** RSA 加密入参。padding:"none" = 宿主左补 0x00 到 128 字节后 RSA_NO_PADDING。 */
interface CryptoRsaOpts {
  data: string;
  publicKey: string;
  padding?: "pkcs1" | "none";
  dataEncoding?: "utf8" | "base64" | "hex";
  outputEncoding?: "hex" | "base64";
}
/** base64Encode 入参(输入编码,默认 utf8)。 */
interface CryptoBase64EncodeOpts {
  inputEncoding?: "utf8" | "latin1" | "hex";
}
/** base64Decode 入参(输出编码,默认 latin1 = 每字符一字节的二进制串,同 atob 语义)。 */
interface CryptoBase64DecodeOpts {
  outputEncoding?: "latin1" | "hex";
}
/** utf8Decode 入参(输入编码,默认 latin1 = 每字符一字节的二进制串)。 */
interface CryptoUtf8DecodeOpts {
  inputEncoding?: "latin1" | "hex";
}

/** 宿主提供给沙箱的环境:副作用全部由宿主实现,沙箱只转发参数/结果。 */
export interface SandboxHostEnv {
  version: string;
  /** 每次调用前刷新(host.config 属性指向最新的插件配置)。 */
  getConfig(): Record<string, any>;
  /** 可选:返回当前配置的原始 JSON 串(插件未启用/不存在返回 null)。提供时 refreshConfig
   *  只在 raw 变化时重建 host.config(跳过每次调用的深拷贝);不提供则回退 getConfig()。 */
  getConfigRaw?: () => string | null;
  /** 可选:宿主侧资源清理钩子(SandboxedPlugin.dispose 联动调用):关闭 jsenv 子环境、
   *  常驻进程、net/ws socket 等。 */
  dispose?: () => void;
  /** 权限白名单(manifest.permissions)。 */
  permissions: string[];
  /** host.http:发起 HTTP 请求,返回 { ok, status, headers, body } 信封。 */
  http(input: string, init?: any): Promise<any>;
  /**
   * host.crypto:纯同步密码学原语(需 crypto 权限)。全部为同步函数,成功返回字符串,
   * 失败返回 { error: string }(绝不抛异常)。实现源唯一 = pluginCrypto.ts:
   *   - md5/sha1/sha256:摘要,返回小写 hex(Last.fm api_sig、网易云/QQ 签名用)。
   *   - randomBytes(len):len 字节随机数据的 hex(1..1024)。
   *   - aesEncrypt / aesDecrypt:AES-128 CBC/ECB/GCM;gcm 布局 [12B IV]‖[ct]‖[16B tag]。
   *   - rsaEncrypt:padding "none" 时左补 0x00 到 128 字节(RSA_NO_PADDING,网易云 encSecKey)。
   *   - base64Encode / base64Decode / utf8Decode:纯字符串出入参,二进制用 latin1 字节串
   *     (每字符一字节,同 atob/btoa 语义)或 hex 表达;**绝无 TypedArray**——主线程
   *     jsToHandle 不认 TypedArray,worker 结构化克隆却认,双通道形态会不对称。
   */
  crypto: {
    md5(input: string): CryptoPrimResult;
    sha1(input: string): CryptoPrimResult;
    sha256(input: string): CryptoPrimResult;
    randomBytes(len: number): CryptoPrimResult;
    aesEncrypt(opts: CryptoAesOpts): CryptoPrimResult;
    aesDecrypt(opts: CryptoAesOpts): CryptoPrimResult;
    rsaEncrypt(opts: CryptoRsaOpts): CryptoPrimResult;
    base64Encode(input: string, opts?: CryptoBase64EncodeOpts): CryptoPrimResult;
    base64Decode(input: string, opts?: CryptoBase64DecodeOpts): CryptoPrimResult;
    utf8Decode(input: string, opts?: CryptoUtf8DecodeOpts): CryptoPrimResult;
  };
  /** host.storage:按插件隔离的 KV(与 host.ts PluginStorage 同契约,异步)。 */
  storage: {
    get(key: string): Promise<any | null>;
    set(key: string, value: any): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };
  /** host.notify:用户可见提醒(需 notify 权限)。同一 key 幂等更新,clear 删除。 */
  notify: {
    upsert(input: { key: string; level?: string; title?: string; message: string }): Promise<null>;
    clear(key: string): Promise<null>;
  };
  log(...args: any[]): void;
  /** host.comm:插件间消息(与 comm.ts CommTarget 同契约)。 */
  comm: {
    send(targetId: string, message: any): void;
    broadcast(message: any): void;
    on(handler: (message: any) => void): void;
    off?(handler: (message: any) => void): void;
  };
  /** host.songs:宿主曲库只读查询(需 songs:read 权限)。返回脱敏视图,不含内部字段。 */
  songs: {
    list(options?: { limit?: number; offset?: number }): Promise<any[]>;
    search(query: string, options?: { limit?: number }): Promise<any[]>;
    getById(id: string): Promise<any | null>;
    /** 批量库内匹配(核心统一四维匹配器):入参/返回等长对齐,未命中为 null。 */
    match(songs: { title?: string; artist?: string; album?: string; duration?: number }[]): Promise<(string | null)[]>;
  };
  /** host.plugin:宿主身份/地址信息(只读,低敏感,无需权限)。 */
  plugin: {
    getHostUrl(): Promise<string>;
    getNetworkAddresses(): Promise<string[]>;
  };
  /** host.fs:插件专属目录(<data>/plugins/<id>/files)内文件读写(需 fs 权限,防路径穿越)。 */
  fs: {
    readFile(path: string, encoding?: string): Promise<string>;
    writeFile(path: string, data: string, encoding?: string): Promise<null>;
    appendFile(path: string, data: string, encoding?: string): Promise<null>;
    readdir(path: string): Promise<string[]>;
    unlink(path: string): Promise<null>;
    exists(path: string): Promise<boolean>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<null>;
    stat(path: string): Promise<any | null>;
    rename(oldPath: string, newPath: string): Promise<null>;
  };
  /** host.command:执行外部命令(需 command 权限)。exec 用 execFile 不经 shell;start/stop 管理常驻进程。 */
  command: {
    exec(program: string, args?: string[], options?: any): Promise<any>;
    start(name: string, program: string, args?: string[]): Promise<any>;
    stop(name: string): Promise<null>;
    isRunning(name: string): Promise<boolean>;
  };
  /** host.net:原始 UDP/TCP socket(需 net 权限)。事件回调经 onData/onClose 推回 VM。 */
  net: {
    udpBind(options?: any): Promise<any>;
    udpSend(socketId: string, data: string, addr?: any): Promise<null>;
    udpClose(socketId: string): Promise<null>;
    udpOnData(socketId: string, handler: (data: any) => void): void;
    tcpConnect(host: string, port: number, options?: any): Promise<any>;
    tcpSend(socketId: string, data: string): Promise<null>;
    tcpClose(socketId: string): Promise<null>;
    tcpOnData(socketId: string, handler: (data: any) => void): void;
    tcpOnClose(socketId: string, handler: () => void): void;
  };
  /** host.ws:WebSocket 客户端(需 websocket 权限)。 */
  ws: {
    connect(url: string, options?: any): Promise<any>;
    wsSend(socketId: string, data: string): Promise<null>;
    wsClose(socketId: string): Promise<null>;
    wsOnMessage(socketId: string, handler: (data: any) => void): void;
    wsOnClose(socketId: string, handler: (code: number, reason: string) => void): void;
  };
  /** host.jsenv:嵌套 QuickJS 子环境跑隔离脚本(需 jsenv 权限)。 */
  jsenv: {
    create(name: string, initCode?: string): Promise<string>;
    execute(name: string, code: string): Promise<any>;
    destroy(name: string): Promise<null>;
  };
  /** host.playlists:受控写推荐歌单(需 playlists:write 权限)。外置推荐插件用
   *  它生成/更新自己的固定歌单;权限门控在 sandbox 调用点(hostAsync)完成。
   *  opts.sourcePlatform / opts.sourceUrl:可选的平台标签(如 "netease"/"qq")与
   *  来源标记,写入 playlists.source_platform / source_url——前端据此显示平台徽标。
   *  opts.externalId:远端平台歌单 ID,配合 findBySource 用于去重判断。 */
  playlists: {
    upsert(playlistId: string, opts: { name?: string; description?: string; entries?: any[]; coverSongId?: string; coverUrl?: string; sourcePlatform?: string; sourceUrl?: string; externalId?: string; matchProvider?: string; skipAutoMatch?: boolean }): Promise<any>;
    get(playlistId: string): Promise<any | null>;
    /** 轻量只读:只回 playlists 行,不查 playlist_songs(榜单类插件只读标量字段)。 */
    getMeta(playlistId: string): Promise<any | null>;
    /** 列出所有歌单(脱敏视图,不含 entries)。 */
    list(): Promise<any[]>;
    replaceEntries(playlistId: string, entries: any[]): Promise<any>;
    updateCover(playlistId: string, coverSongId: string): Promise<any>;
    /** 按 sourcePlatform + externalId 查找已入库歌单,用于关键词搜索导入去重。 */
    findBySource(sourcePlatform: string, externalId: string): Promise<any | null>;
    /** 删除一张歌单及其所有条目(需 playlists:write 权限)。 */
    delete(playlistId: string): Promise<boolean>;
  };
  /** host.sources:在线源补全(需 songs:write 权限)。把匹配不到本地的曲目交给
   *  已启用的 source 插件搜索并导入为可播本地 song,返回 songId。 */
  sources: {
    complete(opts: { artist?: string; title?: string; album?: string; duration?: number; sourceId?: string; source?: string; remoteId?: string; force?: boolean }): Promise<{ songId: string | null }>;
    /** 批量补全(资源优先):搜索串行、命中候选合并为一次批量入库。 */
    completeBatch(list: { artist?: string; title?: string; album?: string; duration?: number; sourceId?: string; source?: string; remoteId?: string; force?: boolean }[]): Promise<{ songId: string | null }[]>;
  };
}

let moduleSingleton: Promise<QuickJSWASMModule> | null = null;
/** 共享 WASM module 是否已被某次 runtime.dispose() 的 QuickJS teardown 断言毒化。
 *  一旦毒化,所有后续 newRuntime/newContext 都会 "null function" / "table index out of
 *  bounds",必须丢弃并重新加载一份全新的 module(见 getQuickJS)。 */
let modulePoisoned = false;
function markModulePoisoned(): void {
  modulePoisoned = true;
}
/** 供宿主端子 RuntimeException(jsenv 子环境)复用:它们的 teardown 与沙箱共享同一个
 *  WASM module,断言失败时同样必须标记,否则后续所有沙箱都会建在被污染的 module 上。 */
export function markSandboxModulePoisoned(): void {
  markModulePoisoned();
}
function getQuickJS(): Promise<QuickJSWASMModule> {
  if (!moduleSingleton || modulePoisoned) {
    modulePoisoned = false;
    moduleSingleton = newQuickJSWASMModule();
  }
  return moduleSingleton;
}
/** 共享 QuickJS WASM 模块(供 jsenv 嵌套子环境等复用,避免重复加载 WASM)。 */
export function getSandboxModule(): Promise<QuickJSWASMModule> {
  return getQuickJS();
}

export class SandboxedPlugin {
  readonly id: string;
  manifest!: PluginManifest;
  private env: SandboxHostEnv;
  private runtime!: QuickJSRuntime;
  private ctx!: QuickJSContext;
  private shared = new Set<QuickJSHandle>();
  private hTrue!: QuickJSHandle;
  private hFalse!: QuickJSHandle;
  private defers: QuickJSDeferredPromise[] = [];
  /** host.comm.on 注册的监听器包装(注册在 env.comm 上)。dispose 时必须 off,否则 hot-reload 重载插件会累积监听器,导致同一条消息被重复投递 N 次。 */
  private commListeners = new Map<QuickJSHandle, (message: any) => void>();
  /** 墙钟基准:仅用于 init/重建代码执行(此期间无在途调用,activeCalls 为空)。
   *  注意:不要在 invoke/invokeSync 里写这个字段——它曾是唯一的看门狗状态,
  *  并发调用互相覆盖(8 worker 下 A 的 20s 配额被 B 重置、重建的 30s 预算被
  *  在途调用踩回 20s → interrupt 误杀重建代码,沙箱半死,pass3 事故根因)。 */
  private deadline = Date.now() + INVOKE_TIMEOUT_MS;
  /** 按调用登记的看门狗上下文:invoke 可并发(guest JS 在 await 边界交错执行,
   *  各调用的 pump 循环共享同一 runtime),中断裁决必须按「活跃调用各自的状态」
   *  判定,而不是单一共享字段。host 调用结算时刷新所有在途条目的进度基准
   *  (无法归因到具体调用,刷新全部=与旧共享语义等价且不再互相覆盖配额)。 */
  private activeCalls = new Map<number, { isLong: boolean; deadline: number; lastProgressAt: number; killed: boolean }>();
  private callSeq = 0;
  private disposed = false;
  /** 自愈重建(内存超限后):dispose + 重新 init。init 入参缓存在此,重建无需上层重新读盘。 */
  private initCode: string | null = null;
  private initManifest: PluginManifest | undefined;
  /** 重建进行中标志:init 是异步的,重建期间拒绝并发调用(防访问已 dispose 的 ctx/runtime)。 */
  private rebuilding = false;
  /** 内存超限标志:置位后 dispose() 先解除限制+触发 GC 再销毁(见 dispose 注释),避免毒化 WASM module。 */
  private oomFaulty = false;
  /** 批量 worker 代理(longRunning 方法执行线程);attachWorker 挂接,dispose 联动销毁。 */
  private workerRemote: SandboxedPluginRemote | null = null;
  /** 上次注入 VM 的配置原始 JSON(undefined=未注入/已销毁)。配置串未变化时 refreshConfig
   *  跳过重建 host.config;插件不应修改 host.config(它是宿主配置的只读投影)。 */
  private lastConfigRaw: string | undefined;
  /** 资源上限:默认硬上限,manifest.limits 可在绝对范围内按插件放宽/收紧(见本文件「资源上限」块)。 */
  private limits: PluginLimits = resolvePluginLimits(undefined);
  /** 交互型调用串行队列尾:同插件交互调用一次只跑一个(保护单 VM 不被并发交错),
   *  longRunning 方法不进此队列(批量长任务仍可并发/走子进程)。 */
  private interactiveTail: Promise<unknown> = Promise.resolve();

  constructor(id: string, env: SandboxHostEnv) {
    this.id = id;
    this.env = env;
  }

  // ---------- 生命周期 ----------

  /** 创建 VM → 注入 host.* → 运行插件代码 → 校验 manifest → 调 create(host) 拿 impl。
   *  @param expectedManifest 可选:plugin.json 里的 manifest,与 VM 内 __mfPlugin.manifest 比对。 */
  async init(code: string, expectedManifest?: PluginManifest): Promise<void> {
    // 缓存 init 入参,供内存超限后自愈重建(rebuild)使用;不随首次加载失败而丢失(init 失败路径 dispose 但不清缓存)。
    this.initCode = code;
    this.initManifest = expectedManifest;
    this.lastConfigRaw = undefined;
    this.limits = resolvePluginLimits((expectedManifest as any)?.limits);
    const module = await getQuickJS();
    this.runtime = module.newRuntime();
    this.runtime.setMemoryLimit(memoryLimitBytes(this.limits.memoryMb * 1024 * 1024));
    this.runtime.setMaxStackSize(this.limits.stackKb * 1024);
    this.runtime.setInterruptHandler(() => {
      // init/重建代码执行(无在途调用):墙钟看门狗,budget 见 REBUILD_TIMEOUT_MS。
      if (this.rebuilding || this.activeCalls.size === 0) {
        return Date.now() > this.deadline;
      }
      // 在途调用存在:任一活跃调用判定「该死」即中断(保守——单 runtime 无法区分
      // 当前执行的 JS 属于哪个调用,但绝不放过任何一个超时/空转的调用)。
      const now = Date.now();
      for (const call of this.activeCalls.values()) {
        if (call.killed) return true;
        if (!call.isLong) {
          // 交互型:墙钟 20s 配额(用户等一个搜索/歌词不该无限等待)。
          if (now > call.deadline) return true;
        } else if (now - call.lastProgressAt > cpuIdleLimitMs(this.limits.cpuIdleMs)) {
          // 长耗时批量任务:软看门狗——连续 cpuIdleLimitMs 无任何 host 调用完成
          // = 死循环/超重计算;等网络/DB(await 挂起)期间 guest 不执行 JS,
          // interrupt 不触发,不计时 → 无限等待合法(歌单/封面/歌词数量不限)。
          call.killed = true;
          return true;
        }
      }
      return false;
    });

    this.ctx = this.runtime.newContext();
    this.hTrue = this.ctx.unwrapResult(this.ctx.evalCode("true"));
    this.hFalse = this.ctx.unwrapResult(this.ctx.evalCode("false"));
    this.shared.add(this.ctx.null);
    this.shared.add(this.hTrue);
    this.shared.add(this.hFalse);

    // 0. 注入 QuickJS 缺失的兼容层(URL/URLSearchParams)
    const std = this.ctx.evalCode(SANDBOX_STDLIB);
    if (std.error !== undefined) {
      const e = this.ctx.dump(std.error);
      std.error.dispose();
      this.dispose();
      throw new SandboxLimitError("SANDBOX_VM", `沙箱限制:stdlib 注入失败,原因: ${e}`);
    }
    this.ctx.unwrapResult(std).dispose();

    // 1. 运行插件代码 → globalThis.__mfPlugin
    const reg = this.ctx.evalCode(code);
    if (reg.error !== undefined) {
      const e = this.ctx.dump(reg.error);
      reg.error.dispose();
      this.dispose();
      throw new SandboxLimitError("SANDBOX_VM", `沙箱限制:插件 ${this.id} 语法/加载错误,原因: ${e}`);
    }
    this.ctx.unwrapResult(reg).dispose();

    // 2. 读取并校验 manifest
    const pluginHandle = this.ctx.getProp(this.ctx.global, "__mfPlugin");
    if (!this.ctx.typeof(pluginHandle) || !["object", "function"].includes(this.ctx.typeof(pluginHandle))) {
      pluginHandle.dispose();
      this.dispose();
      throw new Error(`插件 ${this.id} 未定义 globalThis.__mfPlugin`);
    }
    const mHandle = this.ctx.getProp(pluginHandle, "manifest");
    const vmManifest = this.ctx.dump(mHandle) as PluginManifest;
    mHandle.dispose();
    if (!vmManifest || typeof vmManifest.id !== "string") {
      pluginHandle.dispose();
      this.dispose();
      throw new Error(`插件 ${this.id} 的 __mfPlugin.manifest 缺失`);
    }
    if (vmManifest.id !== this.id) {
      pluginHandle.dispose();
      this.dispose();
      throw new Error(`插件 ${this.id}: manifest.id(${vmManifest.id}) 与目录名不一致`);
    }
    if (expectedManifest && (expectedManifest.id !== vmManifest.id || expectedManifest.version !== vmManifest.version)) {
      pluginHandle.dispose();
      this.dispose();
      throw new Error(`插件 ${this.id} 的 index.js manifest 与 plugin.json 不一致(js=${vmManifest.version}, json=${expectedManifest.version})`);
    }
    this.manifest = vmManifest;
    // manifest 权威值确定后再解析一次(裸目录插件没有 plugin.json,limits 只能来自 index.js)。
    if (!expectedManifest) {
      const resolved = resolvePluginLimits((vmManifest as any).limits);
      const memChanged = resolved.memoryMb !== this.limits.memoryMb;
      const stackChanged = resolved.stackKb !== this.limits.stackKb;
      this.limits = resolved;
      if (memChanged) {
        try { this.runtime.setMemoryLimit(memoryLimitBytes(this.limits.memoryMb * 1024 * 1024)); } catch { /* ignore */ }
      }
      if (stackChanged) {
        try { this.runtime.setMaxStackSize(this.limits.stackKb * 1024); } catch { /* ignore */ }
      }
    }

    // 3. 注入 host.* 对象并调用 create(host)
    this.injectHost();
    const hostHandle = this.ctx.getProp(this.ctx.global, "__mfHost");
    const createFn = this.ctx.getProp(pluginHandle, "create");
    const implResult = this.ctx.callFunction(createFn, this.ctx.undefined, hostHandle);
    createFn.dispose();
    hostHandle.dispose();
    if (implResult.error !== undefined) {
      const e = this.ctx.dump(implResult.error);
      implResult.error.dispose();
      pluginHandle.dispose(); // create() 失败路径同样先释放 pluginHandle:残句柄会把对象钉在 gc_obj_list 上,runtime.dispose() 必触发 JS_FreeRuntime 断言(与其余 init 失败分支对齐)。
      this.dispose();
      const msg = e && typeof e === "object" ? (e.message || e.name || JSON.stringify(e)) : String(e);
      throw new Error(`插件 ${this.id} create() 失败: ${msg}`);
    }
    const implHandle = this.ctx.unwrapResult(implResult);
    this.ctx.setProp(this.ctx.global, "__mfImpl", implHandle);
    implHandle.dispose();
    pluginHandle.dispose();
    // init 完成:失效 init 期墙钟。此后 activeCalls 为空的 guest 执行只剩 comm
    // 派发/事件回调,不再受陈旧 deadline 误杀(旧实现靠 invoke 反复刷新 deadline
    // 间接掩盖;显式置无限后语义清晰:墙钟只属于 init/重建与在途调用)。
    this.deadline = Number.MAX_SAFE_INTEGER;
  }

  /** 当前插件在 VM 里实现了哪些方法(用于 facade 只暴露存在的)。 */
  presentMethods(): Set<string> {
    const r = this.ctx.evalCode(`JSON.stringify(Object.keys(globalThis.__mfImpl || {}))`);
    if (r.error !== undefined) { r.error.dispose(); return new Set(); }
    const vh = this.ctx.unwrapResult(r);
    const v = this.ctx.dump(vh) as string;
    vh.dispose();
    try { return new Set(JSON.parse(v)); } catch { return new Set(); }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lastConfigRaw = undefined;
    this.activeCalls.clear();
    try { this.workerRemote?.dispose(); } catch { /* ignore */ }
    // 先移除 host.comm.on 注册的监听器,避免 hot-reload 累积导致消息重复投递
    for (const listener of this.commListeners.values()) {
      try { this.env.comm.off?.(listener); } catch { /* ignore */ }
    }
    this.commListeners.clear();
    for (const d of this.defers) { try { if (d.alive) d.dispose(); } catch { /* ignore */ } }
    this.defers = [];
    for (const h of [this.hTrue, this.hFalse]) { try { if (h.alive) h.dispose(); } catch { /* ignore */ } }
    // 内存超限(OOM)后的 runtime 处于「malloc 超限」状态,直接 dispose 会触发 QuickJS
    // gc_obj_list 断言(Aborted)把 WASM function table 打坏(实测后续 newContext 全崩
    // "RuntimeError: null function")。先走 oomCleanup(解除限制+禁用 interrupt+触发 GC
    // 清空对象列表),dispose 恢复安全(实测连续多次 OOM 自愈均干净、module 不毒化)。
    // dispose 是**终态销毁**,一律先排空再 teardown,不再用 oomFaulty 守卫。
    // 历史教训:曾用 `if (this.oomFaulty && this.runtime)` 守卫 —— 并发两条 leak
    // 触顶时,rebuild 的 dispose 会先消费掉标记,后续 dispose 便跳过排空,残句柄
    // 钉住 gc_obj_list → JS_FreeRuntime 断言 abort(SIGABRT,try/catch 抓不住)。
    // oomCleanup 内部已全 try/catch,普通卸载多跑一次也安全。
    if (this.runtime) this.oomCleanup();
    try { this.ctx?.dispose(); } catch { /* ignore */ }
    // 兜底:QuickJS teardown 断言(gc_obj_list 非空)若仍发生(如某插件/宿主侧句柄泄漏),
    // 该 abort 会永久毒化「共享 WASM module」(后续 newRuntime/newContext 全崩
    // "null function" / "table index out of bounds")。捕获后标记 module 已损坏,下一个
    // 沙箱会用全新 module 重建(见 getQuickJS),避免单个插件卸载拖垮全局沙箱能力。
    try { this.runtime?.dispose(); } catch { markModulePoisoned(); }
    // 宿主侧资源联动清理(discovery 注入的 jsenv 子环境 / 常驻进程 / net/ws socket)。
    try { this.env.dispose?.(); } catch { /* ignore */ }
  }

  /** OOM 后清理 runtime:① 解除内存限制(否则任何分配都抛 OOM);② 禁用 interrupt handler
   *   (否则 deadline 已过 → evalCode 一执行就被 interrupt 中断,GC 代码跑不完);
   *   ③ 排空 pending jobs:被 interrupt 打断的 async continuation 若残留,其持有
   *   的句柄会钉住 gc_obj_list,随后 dispose 必触发 teardown 断言 abort(该 abort
   *   是 WASM 层 SIGABRT,宿主 try/catch 抓不住,会直接杀死整个 vitest worker);
   *   ④ 触发一次小分配驱动 QuickJS 周期 GC 清空 gc_obj_list,dispose 不再断言失败。 */
  /** 销毁/重建前给在途调用一个异步让出窗口。
   *  根因:dispose() 是同步的,而 evalAsync 的 promiseHandle 在其 finally(异步)里
   *  释放。并发调用仍在途时同步 teardown,GC 对象仍被在途句柄钉住 → JS_FreeRuntime
   *  断言 list_empty(&rt->gc_obj_list) → SIGABRT(try/catch 抓不住,杀死整个 worker)。
   *  注意不能用 activeCalls 判断:rebuild 触发时发起方那条调用自己早已结算并注销
   *  了条目,该等的是「还有多少 evalAsync 的 finally 没跑完」。 */
  private async settleHandlers(ticks = 8): Promise<void> {
    for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
  }

  private oomCleanup(): void {
    try { this.runtime.setMemoryLimit(-1); } catch { /* ignore */ }
    try { this.runtime.setInterruptHandler(() => false); } catch { /* ignore */ }
    try { this.runtime.executePendingJobs(); } catch { /* ignore */ }
    try {
      this.ctx?.evalCode(
        `let __mfGc__ = []; for (let __mfI__ = 0; __mfI__ < 128; __mfI__++) __mfGc__.push({ __mfS__: "y".repeat(2048) }); __mfGc__ = null; 1;`
      );
    } catch { /* ignore */ }
    try { this.runtime.executePendingJobs(); } catch { /* ignore */ }
  }

  /** 挂接批量 worker 代理(dispose 时一并销毁)。 */
  attachWorker(worker: SandboxedPluginRemote): void {
    this.workerRemote = worker;
  }

  /** 调用前守卫:沙箱已销毁或重建进行中时拒绝执行(防访问已释放的 ctx/runtime 崩溃)。 */
  private assertUsable(): void {
    if (this.disposed) throw new Error(`插件 ${this.id} 沙箱不可用(已销毁)`);
    if (this.rebuilding) throw new Error(`插件 ${this.id} 沙箱重建中,请重试`);
  }

  /** 自愈重建:销毁当前 VM 后用缓存的 init 入参重建全新 runtime。
   *   impl 门面(makeImpl 产物)闭包引用本实例的 invoke/this,重建后无需重新注册。
   *   注意:dispose 会一并销毁批量 worker(workerRemote),重建后 longRunning 方法回退
   *   主线程执行(既有合法回退路径);shared 句柄集合整体重建,防旧句柄残留累积。 */
  async rebuild(): Promise<void> {
    if (this.rebuilding) return;
    const code = this.initCode;
    if (!code) return;
    const manifest = this.initManifest;
    this.rebuilding = true;
    // 清场:重建会销毁 runtime,所有在途调用的条目随旧 VM 一起失效——不清除的话,
    // 它们的过期 deadline/空转状态会误杀重建代码(旧实现单共享字段的死法)。
    // 在途调用本身会在旧 runtime 销毁后以沙箱错误结算,由上层重试。
    this.activeCalls.clear();
    try {
      // 内存超限后 runtime.dispose() 会抛 QuickJS gc 断言异常(实测 abort 可捕获),
      // dispose 内部已 try/catch 吞掉;全新 init 不受旧 runtime 状态影响。
      // 关键:OOM 触顶可能已耗尽旧 deadline(默认 20s),init() 会重新设置 interrupt
      // handler(Date.now() > this.deadline),若沿用旧 deadline,重建代码一执行就被
      // 中断 → rebuild 失败 "interrupted" → 沙箱半死(CI 实测)。重置 deadline 给
      // 重建独立预算(REBUILD_TIMEOUT_MS),init 全程不被看门狗打断。
      // 先给在途调用一个异步让出窗口(见 settleHandlers):同步 dispose 会把仍被
      // promiseHandle 钉住的 GC 对象一起 teardown → JS_FreeRuntime 断言 abort。
      await this.settleHandlers();
      this.deadline = Date.now() + REBUILD_TIMEOUT_MS;
      this.dispose();
      this.disposed = false;
      this.oomFaulty = false;
      this.shared = new Set<QuickJSHandle>();
      await this.init(code, manifest);
    } catch (e) {
      // init 失败:沙箱保持已销毁状态,后续调用被 assertUsable 拦截,
      // 避免「半死沙箱」访问未就绪的 __mfImpl 等全局导致 cannot read property 类崩溃。
      this.disposed = true;
      throw e;
    } finally {
      this.rebuilding = false;
    }
  }

  /** 识别 QuickJS 内存超限错误(实测:guest 抛 InternalError "out of memory",invoke 信封 message 即此)。 */
  private isOomMessage(msg: unknown): boolean {
    const s = String(msg || "");
    return /out of memory/i.test(s) || /OutOfMemory/i.test(s) || /cannot allocate/i.test(s);
  }

  /** 异步上下文 OOM 处理:打日志 → 自愈重建(await 完成后再抛)→ 抛 SANDBOX_MEMORY。
   *   rebuild 失败(如插件 create() 依赖异常状态)时沙箱保持已销毁,后续调用被 assertUsable 拦截。 */
  private async handleOom(method?: string): Promise<never> {
    sandboxLog(this.id)("WARN",`内存超限(> ${memoryLimitMb(this.limits)}MB)，自动重建沙箱${method ? `（${method}()）` : ""}`);
    this.oomFaulty = true;
    try {
      await this.rebuild();
      sandboxLog(this.id)("INFO","沙箱已重建，后续调用生效");
    } catch (e: any) {
      sandboxLog(this.id)("ERROR","沙箱重建失败，插件暂不可用", { err: e?.message || e });
    }
    throw new SandboxLimitError("SANDBOX_MEMORY", `沙箱限制:插件 ${this.id} 内存超限(${memoryLimitMb(this.limits)}MB),已自动重建沙箱`, OOM_HINT);
  }

  /** 同步上下文 OOM 处理(invokeSync 是同步方法,rebuild 为异步 → fire-and-forget;
   *   重建期间并发调用被 assertUsable 的 rebuilding 标志拦截)。 */
  private handleOomSync(method?: string): never {
    sandboxLog(this.id)("WARN",`内存超限(> ${memoryLimitMb(this.limits)}MB)，自动重建沙箱${method ? `（${method}()）` : ""}`);
    this.oomFaulty = true;
    void this.rebuild();
    throw new SandboxLimitError("SANDBOX_MEMORY", `沙箱限制:插件 ${this.id} 内存超限(${memoryLimitMb(this.limits)}MB),已自动重建沙箱`, OOM_HINT);
  }

  // ---------- 宿主 host.* 注入 ----------

  private hasPerm(perm: string): boolean {
    const perms = this.env.permissions || [];
    if (perms.includes(perm) || perms.includes("*")) return true;
    if (perm.includes(":")) {
      const ns = perm.split(":")[0];
      if (perms.includes(`${ns}.*`)) return true;
    }
    return false;
  }

  private jsToHandle(value: any): QuickJSHandle {
    if (value === null || value === undefined) return this.ctx.null;
    const t = typeof value;
    if (t === "boolean") return value ? this.hTrue : this.hFalse;
    if (t === "string") return this.ctx.newString(value);
    if (t === "number") return this.ctx.newNumber(value);
    if (Array.isArray(value)) {
      const arr = this.ctx.newArray();
      value.forEach((item, i) => { const h = this.jsToHandle(item); this.ctx.setProp(arr, i, h); this.safeDispose(h); });
      return arr;
    }
    const obj = this.ctx.newObject();
    for (const [k, v] of Object.entries(value)) {
      const vh = this.jsToHandle(v);
      this.ctx.setProp(obj, k, vh);
      this.safeDispose(vh);
    }
    return obj;
  }

  private safeDispose(h: QuickJSHandle): void {
    if (h && !this.shared.has(h)) { try { h.dispose(); } catch { /* ignore */ } }
  }

  /** 仅测试用:置 SANDBOX_LEAK_HOST_RESULT=1 时故意跳过异步结果句柄释放,
   *  复现「resolve 后不 dispose」的泄漏以验证内存防护测试的灵敏度;生产恒为 false。 */
  private skipHostResultDispose(): boolean {
    return process.env.SANDBOX_LEAK_HOST_RESULT === "1";
  }

  /** 从在途清单移除已结算的 deferred(避免 defers 数组只增不减导致误限流)。 */
  private removeDefer(d: QuickJSDeferredPromise): void {
    const i = this.defers.indexOf(d);
    if (i >= 0) this.defers.splice(i, 1);
    // host 调用结算(成功/失败/拒绝)即视为任务有进展:刷新所有在途调用的
    // CPU 空转基准(无法归因到具体调用,刷新全部与旧共享语义等价)。
    // 批量任务只要持续有网络/DB 调用完成,就永不触发软看门狗。
    const now = Date.now();
    for (const call of this.activeCalls.values()) call.lastProgressAt = now;
  }

  /** 宿主异常兜底信封:必须带 status 字段,否则插件读 r.status 得 undefined
   *  (表现为 "HTTP undefined" 这类无从排查的报错)。补 status:0 + 真实原因。 */
  private hostErrorEnvelope(message: string, name = "HostError"): any {
    return { ok: false, status: 0, error: { name, message } };
  }

  /** 分片泵送:单次最多结算 MAX_JOBS_PER_PUMP 个 pending job,避免同步段长时间占用宿主主线程。
   *  剩余 job 由 evalAsync 主循环(setImmediate 让行)继续泵送;宿主事件派发点同样限次。 */
  private pumpJobs(): void {
    if (this.runtime?.alive) this.runtime.executePendingJobs(MAX_JOBS_PER_PUMP);
  }

  /** 宿主异步函数:deferred-promise 模式。返回 VM promise handle。 */
  private hostAsync(name: string, impl: (...args: any[]) => Promise<any>, perm: string | null): QuickJSHandle {
    const fn = this.ctx.newFunction(name, (...argHandles: QuickJSHandle[]) => {
      const args = argHandles.map((h) => this.ctx.dump(h));
      const deferred = this.ctx.newPromise();
      this.defers.push(deferred);
      // 仅当「同时未结算」(in-flight)的 host 调用数超上限才拒绝,防御失控并发。
      // 关键:defers 必须只统计在途请求——每次结算后由 finally 移除(见 removeDefer),
      // 否则它会随插件整个生命周期只增不减;累计约 MAX_DEFERS 次调用后就永久误报
      // "调用过于密集,拒绝新请求",使搜索/歌词/封面等长跑功能间歇性全部失败。
      if (this.defers.length > this.limits.maxDefers) {
        this.removeDefer(deferred);
        const msg = `[SANDBOX_CONCURRENCY] 沙箱限制:并发宿主调用过多(在途 ${this.defers.length} > 上限 ${this.limits.maxDefers})。插件应降低并行度或分批串行`;
        // [A] resolve 不消费句柄:必须显式释放,否则每次拒绝泄漏一个宿主句柄
        // (QuickJS 引用计数钉住对象 → GC 永不回收 → 堆单调增长 + teardown 断言)。
        const rejectHandle = this.jsToHandle({ ok: false, error: { message: msg } });
        deferred.resolve(rejectHandle);
        if (!this.skipHostResultDispose()) this.safeDispose(rejectHandle);
        // 极少触发的分支:先泵送结算,再延后一拍释放 handle,避免 VM 尚未读取就被 dispose
        try { this.pumpJobs(); } catch { /* ignore */ }
        Promise.resolve().then(() => { try { deferred.dispose(); } catch { /* ignore */ } });
        return deferred.handle;
      }
      Promise.resolve()
        .then(() => {
          if (perm && !this.hasPerm(perm)) {
            // 权限拒绝要打日志:否则容器日志完全静默,前端只看到 HTTP undefined
            // 之类无从排查的报错(如 plugin.json 缺 permissions 时 host.http 被拒)。
            sandboxLog(this.id)("WARN",`host.${name} 权限拒绝: ${perm}`, { permissions: JSON.stringify(this.env.permissions || []) });
            return { ok: false, error: { message: `[SANDBOX_PERMISSION] 沙箱限制:权限不足(缺少 ${perm})。请确认插件 manifest 已声明所需权限` } };
          }
          return impl(...args);
        })
        .then((value) => {
          if (deferred.alive) {
            // raw-handle 通道:impl 返回 { __mfRawHandle } 时直接 resolve 该 handle
            // (用于 tcpConnect / ws.connect 这类需要返回「含函数对象」的场景)。
            const raw = value && (value as any).__mfRawHandle;
            if (raw) { deferred.resolve(raw); try { raw.dispose(); } catch { /* ignore */ } }
            else { const h = this.jsToHandle(value); deferred.resolve(h); if (!this.skipHostResultDispose()) this.safeDispose(h); }
          }
        })
        .catch((err) => {
          const msg = String((err && err.message) || err);
          // 任何宿主侧实现抛出都到此兜底:服务端记真实错误便于排查(plugin id + 方法 + 所需权限),
          // 同时给插件一个带 status:0 的透明信封,使其能读出真实原因而非 undefined。
          sandboxLog(this.id)("ERROR",`host.${name} 执行异常`, { err: msg, perm: perm ?? undefined });
          if (deferred.alive) { const h = this.jsToHandle(this.hostErrorEnvelope(msg)); deferred.resolve(h); if (!this.skipHostResultDispose()) this.safeDispose(h); }
        })
        .finally(() => {
          this.removeDefer(deferred);
          try { this.pumpJobs(); } catch { /* ignore */ }
          try { deferred.dispose(); } catch { /* ignore */ }
        });
      return deferred.handle;
    });
    return fn;
  }

  /** 宿主同步函数(返回 handle;仅用于纯同步能力如 storage)。 */
  private hostSync(name: string, impl: (...args: any[]) => any, perm: string | null): QuickJSHandle {
    const fn = this.ctx.newFunction(name, (...argHandles: QuickJSHandle[]) => {
      const args = argHandles.map((h) => this.ctx.dump(h));
      if (perm && !this.hasPerm(perm)) {
        sandboxLog(this.id)("WARN",`host.${name} 权限拒绝: ${perm}`, { permissions: JSON.stringify(this.env.permissions || []) });
        return this.jsToHandle({ error: `[SANDBOX_PERMISSION] 沙箱限制:权限不足(缺少 ${perm})。请确认插件 manifest 已声明所需权限` });
      }
      try {
        return this.jsToHandle(impl(...args));
      } catch (e) {
        return this.jsToHandle({ error: String((e && (e as any).message) || e) });
      }
    });
    return fn;
  }

  private injectHost(): void {
    const c = this.ctx;
    // host.http(委托宿主 env.http,便于测试 mock 与宿主统一封装)。
    // 统一在此记录失败(超时/DNS 解析失败/非 2xx),否则容器日志静默、真因无法定位。
    const httpFn = this.hostAsync("http", async (input: any, init: any) => {
      const url = String(input);
      try {
        const r = await this.env.http(url, init || {});
        if (r.ok === false && (r.status === 0 || (typeof r.status === "number" && r.status >= 400))) {
          sandboxLog(this.id)("WARN",`host.http 请求失败 ${r.status} ${url}`, { err: r.error ? String(r.error) : undefined });
        }
        return r;
      } catch (e: any) {
        sandboxLog(this.id)("ERROR",`host.http 请求异常 ${url}`, { err: e?.message || e });
        throw e;
      }
    }, "net");

    // host.storage(异步,与 host.ts PluginStorage 同契约)
    const storageObj = c.newObject();
    const storageGet = this.hostAsync("get", (k: string) => this.env.storage.get(String(k)), "storage");
    const storageSet = this.hostAsync("set", async (k: string, v: any) => { await this.env.storage.set(String(k), v); return null; }, "storage");
    const storageDelete = this.hostAsync("delete", async (k: string) => { await this.env.storage.delete(String(k)); return null; }, "storage");
    const storageKeys = this.hostAsync("keys", () => this.env.storage.keys(), "storage");
    c.setProp(storageObj, "get", storageGet);
    c.setProp(storageObj, "set", storageSet);
    c.setProp(storageObj, "delete", storageDelete);
    c.setProp(storageObj, "keys", storageKeys);
    storageGet.dispose(); storageSet.dispose(); storageDelete.dispose(); storageKeys.dispose();

    // host.comm(与 comm.ts CommTarget 同契约:send/broadcast/on)
    const commObj = c.newObject();
    const commSend = this.hostAsync("send", async (target, message) => { this.env.comm.send(String(target), message); return null; }, "inter-plugin");
    const commBroadcast = this.hostAsync("broadcast", async (message) => { this.env.comm.broadcast(message); return null; }, "inter-plugin");
    c.setProp(commObj, "send", commSend);
    c.setProp(commObj, "broadcast", commBroadcast);
    commSend.dispose(); commBroadcast.dispose();
    // host.comm.on(handler):插件侧注册的 VM 函数 → 收到消息时经信封调用(防异常扩散)
    // 关键:必须把注册的闭包存进 commListeners,dispose 时调 env.comm.off 移除,否则
    // hot-reload 重载插件会累积监听器,导致同一条消息被重复投递 N 次(累计型隐患)。
    const commOn = c.newFunction("on", (handlerHandle: QuickJSHandle) => {
      const listener = (message: any) => {
        if (this.disposed || !this.ctx || !this.runtime?.alive) return;
        try {
          const payload = JSON.stringify(message === undefined ? null : message);
          const code = `(async () => { try { const h = globalThis.__mfCommOn; if (typeof h !== "function") return; await h(${payload}); return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })()`;
          const r = this.ctx.evalCode(code);
          if (r.error !== undefined) { r.error.dispose(); return; }
          const ph = this.ctx.unwrapResult(r);
          const rp = this.ctx.resolvePromise(ph);
          rp.then(() => { try { ph.dispose(); } catch { /* ignore */ } }, () => { try { ph.dispose(); } catch { /* ignore */ } });
          this.pumpJobs();
        } catch { /* 消息回调异常不影响宿主 */ }
      };
      this.env.comm.on(listener);
      this.commListeners.set(handlerHandle, listener);
      this.ctx.setProp(this.ctx.global, "__mfCommOn", handlerHandle);
      return this.ctx.undefined;
    });
    // host.comm.off(handler):按 VM 函数引用移除监听器(配对 on)。
    const commOff = c.newFunction("off", (handlerHandle: QuickJSHandle) => {
      const listener = this.commListeners.get(handlerHandle);
      if (listener) {
        try { this.env.comm.off?.(listener); } catch { /* ignore */ }
        this.commListeners.delete(handlerHandle);
      }
      return this.ctx.undefined;
    });
    c.setProp(commObj, "on", commOn);
    c.setProp(commObj, "off", commOff);
    commOn.dispose(); commOff.dispose();

    // host.log(无需权限)
    const logFn = c.newFunction("log", (...args: QuickJSHandle[]) => {
      this.env.log(...args.map((h) => c.dump(h)));
      return c.undefined;
    });

    // host.songs(曲库只读查询,需 songs:read;支持 songs:* 通配)
    const songsObj = c.newObject();
    const songsList = this.hostAsync("list", (options: any) => this.env.songs.list(options || {}), "songs:read");
    const songsSearch = this.hostAsync("search", (query: any, options: any) => this.env.songs.search(String(query ?? ""), options || {}), "songs:read");
    const songsGetById = this.hostAsync("getById", (id: any) => this.env.songs.getById(String(id)), "songs:read");
    const songsMatch = this.hostAsync("match", (list: any) => this.env.songs.match(Array.isArray(list) ? list : []), "songs:read");
    c.setProp(songsObj, "list", songsList);
    c.setProp(songsObj, "search", songsSearch);
    c.setProp(songsObj, "getById", songsGetById);
    c.setProp(songsObj, "match", songsMatch);
    songsList.dispose(); songsSearch.dispose(); songsGetById.dispose(); songsMatch.dispose();

    // host.plugin(宿主身份/地址,只读低敏,无需权限)
    const pluginObj = c.newObject();
    const pluginGetHostUrl = this.hostAsync("getHostUrl", () => this.env.plugin.getHostUrl(), null);
    const pluginGetAddresses = this.hostAsync("getNetworkAddresses", () => this.env.plugin.getNetworkAddresses(), null);
    c.setProp(pluginObj, "getHostUrl", pluginGetHostUrl);
    c.setProp(pluginObj, "getNetworkAddresses", pluginGetAddresses);
    pluginGetHostUrl.dispose(); pluginGetAddresses.dispose();

    // host.playlists(受控写,需 playlists:write)
    const playlistsObj = c.newObject();
    const plUpsert = this.hostAsync("upsert", (playlistId: any, opts: any) => this.env.playlists.upsert(String(playlistId), opts || {}), "playlists:write");
    const plGet = this.hostAsync("get", (playlistId: any) => this.env.playlists.get(String(playlistId)), "playlists:write");
    // P1-2:轻量只读入口(只回 playlists 行,不查 playlist_songs)。权限与 get 一致
    // (playlists:write),榜单插件无需新增授权即可改用。
    const plGetMeta = this.hostAsync("getMeta", (playlistId: any) => this.env.playlists.getMeta(String(playlistId)), "playlists:write");
    const plList = this.hostAsync("list", () => this.env.playlists.list(), "playlists:read");
    const plReplace = this.hostAsync("replaceEntries", (playlistId: any, entries: any) => this.env.playlists.replaceEntries(String(playlistId), entries || []), "playlists:write");
    const plCover = this.hostAsync("updateCover", (playlistId: any, coverSongId: any) => this.env.playlists.updateCover(String(playlistId), String(coverSongId)), "playlists:write");
    const plFindBySource = this.hostAsync("findBySource", (sourcePlatform: any, externalId: any) => this.env.playlists.findBySource(String(sourcePlatform), String(externalId)), "playlists:read");
    const plDelete = this.hostAsync("delete", (playlistId: any) => this.env.playlists.delete(String(playlistId)), "playlists:write");
    c.setProp(playlistsObj, "upsert", plUpsert);
    c.setProp(playlistsObj, "get", plGet);
    c.setProp(playlistsObj, "getMeta", plGetMeta);
    c.setProp(playlistsObj, "list", plList);
    c.setProp(playlistsObj, "replaceEntries", plReplace);
    c.setProp(playlistsObj, "updateCover", plCover);
    c.setProp(playlistsObj, "findBySource", plFindBySource);
    c.setProp(playlistsObj, "delete", plDelete);
    plUpsert.dispose(); plGet.dispose(); plGetMeta.dispose(); plList.dispose(); plReplace.dispose(); plCover.dispose(); plFindBySource.dispose(); plDelete.dispose();

    // host.fallback(软失败空结果契约 helper:无需权限,纯形状构造)
    const fallbackObj = c.newObject();
    const fbMakeEmpty = this.hostSync(
      "makeEmptyResult",
      (message: any, trace: any) => sandbox_makeEmptyResult(String(message ?? ""), trace ?? []),
      null,
    );
    c.setProp(fallbackObj, "makeEmptyResult", fbMakeEmpty);
    fbMakeEmpty.dispose();

    // host.sources(在线源补全,需 songs:write)
    const sourcesObj = c.newObject();
    const srcComplete = this.hostAsync("complete", (opts: any) => this.env.sources.complete(opts || {}), "songs:write");
    const srcCompleteBatch = this.hostAsync("completeBatch", (list: any) => this.env.sources.completeBatch(Array.isArray(list) ? list : []), "songs:write");
    c.setProp(sourcesObj, "complete", srcComplete);
    c.setProp(sourcesObj, "completeBatch", srcCompleteBatch);
    srcComplete.dispose();
    srcCompleteBatch.dispose();

    // host.notify(用户可见提醒,需 notify 权限):同一 key 幂等更新,clear 删除。
    const notifyObj = c.newObject();
    const notifyUpsert = this.hostAsync("upsert", (input: any) => this.env.notify.upsert(input || {}), "notify");
    const notifyClear = this.hostAsync("clear", (key: any) => this.env.notify.clear(String(key ?? "")), "notify");
    c.setProp(notifyObj, "upsert", notifyUpsert);
    c.setProp(notifyObj, "clear", notifyClear);
    notifyUpsert.dispose(); notifyClear.dispose();

    // host.config(每次调用前刷新)/ host.version
    // host.crypto(纯同步密码学原语,需 crypto 权限;实现源唯一 = pluginCrypto.ts:
    // 摘要族 + randomBytes + AES(cbc/ecb/gcm) + RSA。hostSync 把失败信封 { error } 原样透传。)
    const cryptoObj = c.newObject();
    const cryptoMd5 = this.hostSync("md5", (s: any) => this.env.crypto.md5(String(s ?? "")), "crypto");
    const cryptoSha1 = this.hostSync("sha1", (s: any) => this.env.crypto.sha1(String(s ?? "")), "crypto");
    const cryptoSha256 = this.hostSync("sha256", (s: any) => this.env.crypto.sha256(String(s ?? "")), "crypto");
    const cryptoRandomBytes = this.hostSync("randomBytes", (n: any) => this.env.crypto.randomBytes(Number(n)), "crypto");
    // 对象入参由 QuickJS dump 成纯 JS 对象后原样透传;枚举/长度/编码校验与错误信封由实现源负责。
    const cryptoAesEncrypt = this.hostSync("aesEncrypt", (o: any) => this.env.crypto.aesEncrypt(o), "crypto");
    const cryptoAesDecrypt = this.hostSync("aesDecrypt", (o: any) => this.env.crypto.aesDecrypt(o), "crypto");
    const cryptoRsaEncrypt = this.hostSync("rsaEncrypt", (o: any) => this.env.crypto.rsaEncrypt(o), "crypto");
    // base64 / UTF-8 原语:纯字符串出入参(二进制用 latin1 字节串 / hex 表达,绝无 TypedArray)。
    const cryptoBase64Encode = this.hostSync("base64Encode", (s: any, o: any) => this.env.crypto.base64Encode(String(s ?? ""), o), "crypto");
    const cryptoBase64Decode = this.hostSync("base64Decode", (s: any, o: any) => this.env.crypto.base64Decode(String(s ?? ""), o), "crypto");
    const cryptoUtf8Decode = this.hostSync("utf8Decode", (s: any, o: any) => this.env.crypto.utf8Decode(String(s ?? ""), o), "crypto");
    c.setProp(cryptoObj, "md5", cryptoMd5);
    c.setProp(cryptoObj, "sha1", cryptoSha1);
    c.setProp(cryptoObj, "sha256", cryptoSha256);
    c.setProp(cryptoObj, "randomBytes", cryptoRandomBytes);
    c.setProp(cryptoObj, "aesEncrypt", cryptoAesEncrypt);
    c.setProp(cryptoObj, "aesDecrypt", cryptoAesDecrypt);
    c.setProp(cryptoObj, "rsaEncrypt", cryptoRsaEncrypt);
    c.setProp(cryptoObj, "base64Encode", cryptoBase64Encode);
    c.setProp(cryptoObj, "base64Decode", cryptoBase64Decode);
    c.setProp(cryptoObj, "utf8Decode", cryptoUtf8Decode);
    cryptoMd5.dispose(); cryptoSha1.dispose(); cryptoSha256.dispose(); cryptoRandomBytes.dispose();
    cryptoAesEncrypt.dispose(); cryptoAesDecrypt.dispose(); cryptoRsaEncrypt.dispose();
    cryptoBase64Encode.dispose(); cryptoBase64Decode.dispose(); cryptoUtf8Decode.dispose();

    const hostObj = c.newObject();
    c.setProp(hostObj, "http", httpFn);
    c.setProp(hostObj, "storage", storageObj);
    c.setProp(hostObj, "comm", commObj);
    c.setProp(hostObj, "songs", songsObj);
    c.setProp(hostObj, "playlists", playlistsObj);
    c.setProp(hostObj, "fallback", fallbackObj);
    c.setProp(hostObj, "sources", sourcesObj);
    c.setProp(hostObj, "notify", notifyObj);
    c.setProp(hostObj, "plugin", pluginObj);
    c.setProp(hostObj, "crypto", cryptoObj);
    // [FIX] 子 inject 返回的 newObject 句柄必须显式 dispose,否则 host-ref 泄漏 →
    // runtime.dispose() 触发 QuickJS gc_obj_list 断言并毒化共享 WASM module。
    const fsObj = this.injectFs();
    c.setProp(hostObj, "fs", fsObj);
    fsObj.dispose();
    const commandObj = this.injectCommand();
    c.setProp(hostObj, "command", commandObj);
    commandObj.dispose();
    const netObj = this.injectNet();
    c.setProp(hostObj, "net", netObj);
    netObj.dispose();
    const wsObj = this.injectWs();
    c.setProp(hostObj, "ws", wsObj);
    wsObj.dispose();
    const jsenvObj = this.injectJsenv();
    c.setProp(hostObj, "jsenv", jsenvObj);
    jsenvObj.dispose();
    c.setProp(hostObj, "log", logFn);
    const versionStr = c.newString(this.env.version || "");
    c.setProp(hostObj, "version", versionStr);
    versionStr.dispose();
    httpFn.dispose(); storageObj.dispose(); commObj.dispose(); songsObj.dispose(); playlistsObj.dispose(); fallbackObj.dispose(); sourcesObj.dispose(); notifyObj.dispose(); pluginObj.dispose(); cryptoObj.dispose(); logFn.dispose();
    c.setProp(c.global, "__mfHost", hostObj);
    hostObj.dispose();
  }

  /** 每次调用前把 host.config 刷新为最新配置(插件里应实时读 host.config)。
   *  宿主提供 getConfigRaw 时按原始 JSON 串判变化:未变化直接跳过(省掉每次调用的
   *  JSON.parse + jsToHandle 深拷贝);变化才重新解析注入。 */
  private refreshConfig(): void {
    if (!this.ctx || this.disposed) return;
    try {
      if (this.env.getConfigRaw) {
        let raw: string | null = null;
        try { raw = this.env.getConfigRaw(); } catch { raw = null; }
        const key = raw == null ? "\u0000null" : raw;
        if (key === this.lastConfigRaw) return;
        this.lastConfigRaw = key;
        let cfg: Record<string, any> | null = null;
        try { cfg = raw ? JSON.parse(raw) : {}; } catch { cfg = null; }
        if (!cfg || typeof cfg !== "object") cfg = this.env.getConfig() || {};
        const hostHandle = this.ctx.getProp(this.ctx.global, "__mfHost");
        if (!hostHandle) return;
        const cfgHandle = this.jsToHandle(cfg);
        this.ctx.setProp(hostHandle, "config", cfgHandle);
        this.safeDispose(cfgHandle);
        hostHandle.dispose();
        return;
      }
      const hostHandle = this.ctx.getProp(this.ctx.global, "__mfHost");
      if (!hostHandle) return;
      const cfgHandle = this.jsToHandle(this.env.getConfig() || {});
      this.ctx.setProp(hostHandle, "config", cfgHandle);
      this.safeDispose(cfgHandle);
      hostHandle.dispose();
    } catch { /* ignore */ }
  }

  // ---------- 宿主事件 → VM handler 派发(net/ws 用) ----------

  /** 把 VM 函数 handle 注册到全局槽位(宿主事件到达时派发)。 */
  private registerVmHandler(globalKey: string, handlerHandle: QuickJSHandle): void {
    try { this.ctx.setProp(this.ctx.global, globalKey, handlerHandle); } catch { /* ignore */ }
  }

  /** 派发事件到 VM handler(信封调用,异常不扩散宿主)。 */
  private callVmHandler(globalKey: string, payload: any): void {
    if (this.disposed || !this.ctx || !this.runtime?.alive) return;
    try {
      const code = `(async () => { try { const h = globalThis[${JSON.stringify(globalKey)}]; if (typeof h !== "function") return { ok: true }; await h(${JSON.stringify(payload)}); return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })()`;
      const r = this.ctx.evalCode(code);
      if (r.error !== undefined) { r.error.dispose(); return; }
      const ph = this.ctx.unwrapResult(r);
      const rp = this.ctx.resolvePromise(ph);
      rp.then(() => { try { ph.dispose(); } catch { /* ignore */ } }, () => { try { ph.dispose(); } catch { /* ignore */ } });
      this.pumpJobs();
    } catch { /* ignore */ }
  }

  // ---------- host.* 高风险能力组注入(fs / command / net / ws / jsenv) ----------

  private injectFs(): QuickJSHandle {
    const c = this.ctx;
    const obj = c.newObject();
    const defs: Array<[string, (...a: any[]) => any]> = [
      ["readFile", (p: any, enc: any) => this.env.fs.readFile(String(p), enc ? String(enc) : undefined)],
      ["writeFile", (p: any, d: any, enc: any) => this.env.fs.writeFile(String(p), String(d), enc ? String(enc) : undefined)],
      ["appendFile", (p: any, d: any, enc: any) => this.env.fs.appendFile(String(p), String(d), enc ? String(enc) : undefined)],
      ["readdir", (p: any) => this.env.fs.readdir(String(p))],
      ["unlink", (p: any) => this.env.fs.unlink(String(p))],
      ["exists", (p: any) => this.env.fs.exists(String(p))],
      ["mkdir", (p: any, o: any) => this.env.fs.mkdir(String(p), o || {})],
      ["stat", (p: any) => this.env.fs.stat(String(p))],
      ["rename", (a: any, b: any) => this.env.fs.rename(String(a), String(b))],
    ];
    for (const [name, impl] of defs) {
      const fn = this.hostAsync(name, impl, "fs");
      c.setProp(obj, name, fn);
      fn.dispose();
    }
    return obj;
  }

  private injectCommand(): QuickJSHandle {
    const c = this.ctx;
    const obj = c.newObject();
    const execFn = this.hostAsync("exec", (program: any, args: any, options: any) =>
      this.env.command.exec(String(program), Array.isArray(args) ? args.map(String) : [], options || {}), "command");
    const startFn = this.hostAsync("start", (name: any, program: any, args: any) =>
      this.env.command.start(String(name), String(program), Array.isArray(args) ? args.map(String) : []), "command");
    const stopFn = this.hostAsync("stop", (name: any) => this.env.command.stop(String(name)), "command");
    const isRunningFn = this.hostAsync("isRunning", (name: any) => this.env.command.isRunning(String(name)), "command");
    c.setProp(obj, "exec", execFn);
    c.setProp(obj, "start", startFn);
    c.setProp(obj, "stop", stopFn);
    c.setProp(obj, "isRunning", isRunningFn);
    execFn.dispose(); startFn.dispose(); stopFn.dispose(); isRunningFn.dispose();
    return obj;
  }

  /** 构造 TCP socket 的 VM 对象(含 send/onData/onClose/close 方法)。 */
  private buildTcpSocketHandle(info: any): QuickJSHandle {
    const c = this.ctx;
    const socketId = String(info.socketId);
    const obj = c.newObject();
    const sendFn = this.hostAsync("send", (data: any) => this.env.net.tcpSend(socketId, String(data)), "net");
    const closeFn = this.hostAsync("close", () => this.env.net.tcpClose(socketId), "net");
    const onDataFn = c.newFunction("onData", (handlerHandle: QuickJSHandle) => {
      const key = "__mfNetTcp_" + socketId;
      this.registerVmHandler(key, handlerHandle);
      this.env.net.tcpOnData(socketId, (data: any) => this.callVmHandler(key, data));
      return c.undefined;
    });
    const onCloseFn = c.newFunction("onClose", (handlerHandle: QuickJSHandle) => {
      const key = "__mfNetTcpClose_" + socketId;
      this.registerVmHandler(key, handlerHandle);
      this.env.net.tcpOnClose(socketId, () => this.callVmHandler(key, null));
      return c.undefined;
    });
    const sidHandle = c.newString(socketId);
    c.setProp(obj, "socketId", sidHandle);
    sidHandle.dispose();
    if (info.localAddr) { const h = c.newString(String(info.localAddr)); c.setProp(obj, "localAddr", h); h.dispose(); }
    else c.setProp(obj, "localAddr", c.null);
    if (info.remoteAddr) { const h = c.newString(String(info.remoteAddr)); c.setProp(obj, "remoteAddr", h); h.dispose(); }
    else c.setProp(obj, "remoteAddr", c.null);
    c.setProp(obj, "send", sendFn);
    c.setProp(obj, "onData", onDataFn);
    c.setProp(obj, "onClose", onCloseFn);
    c.setProp(obj, "close", closeFn);
    sendFn.dispose(); closeFn.dispose(); onDataFn.dispose(); onCloseFn.dispose();
    return obj;
  }

  private injectNet(): QuickJSHandle {
    const c = this.ctx;
    const obj = c.newObject();
    const udpBind = this.hostAsync("udpBind", (options: any) => this.env.net.udpBind(options || {}), "net");
    const udpSend = this.hostAsync("udpSend", (sid: any, data: any, addr: any) => this.env.net.udpSend(String(sid), String(data), addr), "net");
    const udpClose = this.hostAsync("udpClose", (sid: any) => this.env.net.udpClose(String(sid)), "net");
    c.setProp(obj, "udpBind", udpBind);
    c.setProp(obj, "udpSend", udpSend);
    c.setProp(obj, "udpClose", udpClose);
    udpBind.dispose(); udpSend.dispose(); udpClose.dispose();

    const udpOnData = c.newFunction("onData", (sidHandle: QuickJSHandle, handlerHandle: QuickJSHandle) => {
      const sid = String(c.dump(sidHandle));
      const key = "__mfNetUdp_" + sid;
      this.registerVmHandler(key, handlerHandle);
      this.env.net.udpOnData(sid, (data: any) => this.callVmHandler(key, data));
      return c.undefined;
    });
    c.setProp(obj, "onData", udpOnData);
    udpOnData.dispose();

    const tcpConnect = this.hostAsync("tcpConnect", (host: any, port: any, options: any) =>
      this.env.net.tcpConnect(String(host), Number(port), options || {}).then((info: any) => ({ __mfRawHandle: this.buildTcpSocketHandle(info) })), "net");
    c.setProp(obj, "tcpConnect", tcpConnect);
    tcpConnect.dispose();
    return obj;
  }

  private injectWs(): QuickJSHandle {
    const c = this.ctx;
    const obj = c.newObject();
    const connect = this.hostAsync("connect", (url: any, options: any) =>
      this.env.ws.connect(String(url), options || {}).then((info: any) => {
        const socketId = String(info.socketId);
        const sockObj = c.newObject();
        const sendFn = this.hostAsync("send", (data: any) => this.env.ws.wsSend(socketId, String(data)), "websocket");
        const closeFn = this.hostAsync("close", () => this.env.ws.wsClose(socketId), "websocket");
        const onMessageFn = c.newFunction("onMessage", (handlerHandle: QuickJSHandle) => {
          const key = "__mfWsMsg_" + socketId;
          this.registerVmHandler(key, handlerHandle);
          this.env.ws.wsOnMessage(socketId, (data: any) => this.callVmHandler(key, data));
          return c.undefined;
        });
        const onCloseFn = c.newFunction("onClose", (handlerHandle: QuickJSHandle) => {
          const key = "__mfWsClose_" + socketId;
          this.registerVmHandler(key, handlerHandle);
          this.env.ws.wsOnClose(socketId, (code: number, reason: string) => this.callVmHandler(key, { code, reason }));
          return c.undefined;
        });
        const sidHandle = c.newString(socketId);
        c.setProp(sockObj, "socketId", sidHandle);
        sidHandle.dispose();
        c.setProp(sockObj, "send", sendFn);
        c.setProp(sockObj, "onMessage", onMessageFn);
        c.setProp(sockObj, "onClose", onCloseFn);
        c.setProp(sockObj, "close", closeFn);
        sendFn.dispose(); closeFn.dispose(); onMessageFn.dispose(); onCloseFn.dispose();
        return sockObj;
      }), "websocket");
    c.setProp(obj, "connect", connect);
    connect.dispose();
    return obj;
  }

  private injectJsenv(): QuickJSHandle {
    const c = this.ctx;
    const obj = c.newObject();
    const createFn = this.hostAsync("create", (name: any, initCode: any) => this.env.jsenv.create(String(name), initCode ? String(initCode) : ""), "jsenv");
    const executeFn = this.hostAsync("execute", (name: any, code: any) => this.env.jsenv.execute(String(name), String(code)), "jsenv");
    const destroyFn = this.hostAsync("destroy", (name: any) => this.env.jsenv.destroy(String(name)), "jsenv");
    c.setProp(obj, "create", createFn);
    c.setProp(obj, "execute", executeFn);
    c.setProp(obj, "destroy", destroyFn);
    createFn.dispose(); executeFn.dispose(); destroyFn.dispose();
    return obj;
  }

  // ---------- 调用 ----------

  /** 异步方法调用(搜索/推荐/上报等)。guest 永远 resolve 信封,宿主不面对 rejection。 */
  async invoke(method: string, args: any[]): Promise<any> {
    this.assertUsable();
    const t0 = Date.now();
    try {
      const r = await this.invokeTimed(method, args);
      recordPluginInvoke(this.id, method, Date.now() - t0, null);
      return r;
    } catch (e) {
      recordPluginInvoke(this.id, method, Date.now() - t0, e);
      throw e;
    }
  }

  private invokeTimed(method: string, args: any[]): Promise<any> {
    const tmo = this.timeoutForMethod(method);
    // 同插件交互调用串行(2026-12-29):非 longRunning 调用排队,一次只跑一个,
    // 避免多个交互调用在同一单线程 VM 内交错推进(共享 guest 全局状态/看门狗条目)。
    // longRunning 方法不进队列:默认已路由到独立子进程;即使 longRunningInMain 留在
    // 主线程,它也按调用各自登记看门狗,不与交互队列互相阻塞(防任务互相等锁)。
    if (tmo === this.limits.invokeTimeoutMs) {
      return this.runInteractive(() => this.invokeOnce(method, args, tmo));
    }
    return this.invokeOnce(method, args, tmo);
  }

  /** 交互调用串行队列(链式 promise):前一个失败不阻塞后一个。 */
  private runInteractive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.interactiveTail.then(fn, fn);
    this.interactiveTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async invokeOnce(method: string, args: any[], tmo: number): Promise<any> {
    this.assertUsable();
    this.refreshConfig();
    // 按调用登记看门狗:并发 invoke 各自持有配额/进度,互不覆盖(见 activeCalls 注释)。
    const callId = ++this.callSeq;
    this.activeCalls.set(callId, { isLong: tmo !== this.limits.invokeTimeoutMs, deadline: Date.now() + tmo, lastProgressAt: Date.now(), killed: false });
    // 参数传递:小参数(<1KB)沿用「字面量拼进源码」快路径(编译成本低);大参数走
    // VM 全局字符串槽(guest 侧 JSON.parse),避免把整个大 JSON 拼进源码再编译
    // ——20KB 参数实测 ~1.37ms → ~0.99ms。槽设置在同步段内完成(guest 在首个
    // await 前已读完 __mfCallArgs),并发安全。
    let argsHandle: QuickJSHandle | undefined;
    try {
      const list = (args || []).map((a) => {
        const s = JSON.stringify(a === undefined ? null : a);
        return s === undefined ? "null" : s;
      });
      const size = list.reduce((n, s) => n + s.length, 0);
      let body: string;
      if (size <= 1024) {
        body = `globalThis.__mfImpl[${JSON.stringify(method)}](${list.join(",")})`;
      } else {
        argsHandle = this.ctx.newString("[" + list.join(",") + "]");
        this.ctx.setProp(this.ctx.global, "__mfCallArgs", argsHandle);
        body = `(() => { const __a = JSON.parse(globalThis.__mfCallArgs || "[]"); return globalThis.__mfImpl[${JSON.stringify(method)}](...__a); })()`;
      }
      const code = `(async () => { try { const v = await (${body}); return { ok: true, value: v }; } catch (e) { return { ok: false, error: { name: String(e && e.name || ""), message: String(e && e.message || String(e)), stack: String(e && e.stack || "") } }; } })()`;
      return await this.evalAsync(code, method, tmo, callId);
    } finally {
      if (argsHandle) { try { argsHandle.dispose(); } catch { /* ignore */ } }
      this.activeCalls.delete(callId);
    }
  }

  /**
   * 该方法是否「放宽预算但留在主线程」:manifest.longRunningInMain 里列出,
   * 且在 longRunning 里确实声明了预算(否则没有长预算可言,仍走默认 20s)。
   */
  private isLongRunningInMain(method: string): boolean {
    try {
      const arr = this.manifest?.longRunningInMain;
      if (!Array.isArray(arr) || !arr.length) return false;
      const lr = this.manifest?.longRunning;
      const hasBudget = !!lr && typeof lr[method] === "number" && Number.isFinite(lr[method]) && lr[method] > 0;
      return hasBudget && arr.indexOf(method) >= 0;
    } catch { return false; }
  }

  /** 方法级超时:manifest.longRunning[method] 声明的长耗时预算(cap 5 分钟),否则默认 20s。 */
  private timeoutForMethod(method: string): number {
    try {
      const lr = this.manifest?.longRunning;
      const t = lr && lr[method];
      if (typeof t === "number" && Number.isFinite(t) && t > 0) return Math.min(t, this.limits.longRunningCapMs);
    } catch { /* ignore */ }
    return this.limits.invokeTimeoutMs;
  }

  /** 同步方法调用(streamUrl/lyricUrl/canHandle/canHandleFile)。插件契约:这些方法必须纯同步。 */
  invokeSync(method: string, args: any[]): any {
    this.assertUsable();
    this.refreshConfig();
    const t0 = Date.now();
    try {
      const r = this.invokeSyncOnce(method, args);
      recordPluginInvoke(this.id, method, Date.now() - t0, null);
      return r;
    } catch (e) {
      recordPluginInvoke(this.id, method, Date.now() - t0, e);
      throw e;
    }
  }

  private invokeSyncOnce(method: string, args: any[]): any {
    // 同步调用同样登记看门狗:否则并发 async invoke 期间,同步 evalCode 的执行
    // 归不进任何在途条目,且旧实现会覆盖共享 deadline(已废除)。
    const callId = ++this.callSeq;
    this.activeCalls.set(callId, { isLong: false, deadline: Date.now() + this.limits.invokeTimeoutMs, lastProgressAt: Date.now(), killed: false });
    let argsHandle: QuickJSHandle | undefined;
    try {
      const list = (args || []).map((a) => {
        const s = JSON.stringify(a === undefined ? null : a);
        return s === undefined ? "null" : s;
      });
      const size = list.reduce((n, s) => n + s.length, 0);
      let body: string;
      if (size <= 1024) {
        body = `globalThis.__mfImpl[${JSON.stringify(method)}](${list.join(",")})`;
      } else {
        argsHandle = this.ctx.newString("[" + list.join(",") + "]");
        this.ctx.setProp(this.ctx.global, "__mfCallArgs", argsHandle);
        body = `(() => { const __a = JSON.parse(globalThis.__mfCallArgs || "[]"); return globalThis.__mfImpl[${JSON.stringify(method)}](...__a); })()`;
      }
      const code = `(() => { try { const v = (${body}); return { ok: true, value: v }; } catch (e) { return { ok: false, error: { name: String(e && e.name || ""), message: String(e && e.message || String(e)) } }; } })()`;
      const result = this.ctx.evalCode(code);
      if (result.error !== undefined) {
        const e = this.ctx.dump(result.error);
        result.error.dispose();
        if (this.isOomMessage(e)) return this.handleOomSync(method);
        throw new Error(`插件 ${this.id} ${method}() 执行失败: ${e}`);
      }
      const vh = this.ctx.unwrapResult(result);
      const v = this.ctx.dump(vh);
      vh.dispose();
      if (v && v.ok === true) return v.value;
      const syncErrMsg = (v && v.error && (v.error.message || v.error.name)) || "执行失败";
      if (this.isOomMessage(syncErrMsg)) return this.handleOomSync(method);
      sandboxLog(this.id)("ERROR",`${method}() 同步调用失败`, { err: syncErrMsg });
      throw new Error(`插件 ${this.id} ${method}(): ${syncErrMsg}`);
    } finally {
      if (argsHandle) { try { argsHandle.dispose(); } catch { /* ignore */ } }
      this.activeCalls.delete(callId);
    }
  }

  private async evalAsync(code: string, method?: string, timeoutMs: number = INVOKE_TIMEOUT_MS, callId?: number): Promise<any> {
    const result = this.ctx.evalCode(code);
    if (result.error !== undefined) {
      const e = this.ctx.dump(result.error);
      result.error.dispose();
      if (this.isOomMessage(e)) return this.handleOom(method);
      throw new SandboxLimitError("SANDBOX_VM", `沙箱限制:虚拟机执行失败(${method || "eval"}),原因: ${e}`);
    }
    const promiseHandle = this.ctx.unwrapResult(result);
    const settledPromise = this.ctx.resolvePromise(promiseHandle);
    let done = false;
    settledPromise.then(() => { done = true; }, () => { done = true; });
    // 长耗时批量任务:无墙钟硬超时——循环一直推进,退出靠 done(任务完成)或
    // interrupt 软看门狗(CPU 空转 60s 杀)。等网络/DB(await 挂起)无限合法,
    // 支持任意规模歌单/封面/歌词;交互型调用维持 20s 墙钟。
    // 看门狗状态读自己的在途条目(callId);条目缺失(重建清场/上层未登记)时
    // 该调用视为已失效,不再参与空转判定,循环仅靠 done/墙钟退出。
    const isLong = timeoutMs !== this.limits.invokeTimeoutMs;
    const call = callId !== undefined ? this.activeCalls.get(callId) : undefined;
    const t0 = Date.now();
    while (!done) {
      // 沙箱正在销毁/重建:立刻放弃等待这条在途调用 —— 它的 promiseHandle 钉着
      // 旧 runtime 的 GC 对象,继续持有会让随后的 JS_FreeRuntime 断言 abort
      //(并发 leak 实测)。交给 finally 释放句柄,错误以沙箱限制抛给上层重试。
      if (this.rebuilding || this.disposed) break;
      if (call && isLong && !call.killed && Date.now() - call.lastProgressAt > cpuIdleLimitMs(this.limits.cpuIdleMs)) {
        // 兜底:guest 挂起后 CPU 空转(理论上 interrupt 已杀,此处双保险)
        call.killed = true;
      }
      if (this.runtime.hasPendingJob()) this.runtime.executePendingJobs(MAX_JOBS_PER_PUMP);
      await new Promise((r) => setImmediate(r));
      if (!isLong && Date.now() - t0 >= timeoutMs) break; // 交互:墙钟到点退出
      if (isLong && call && call.killed) break;           // 长任务:CPU 空转被杀退出
    }
    try {
      // 超时(在途未结算):明确告知是沙箱限制而非笼统"执行失败",附修复提示。
      if (!done) {
        if (this.disposed || this.rebuilding) {
          throw new SandboxLimitError(
            "SANDBOX_VM",
            `沙箱限制:插件 ${this.id} 沙箱正在重建,该调用已失效,请重试`,
          );
        }
        if (isLong) {
          const hint = "批量任务 CPU 空转超限:若插件确在拉取平台/外网数据(网络/DB 调用有进展)则属正常,不应被杀;若为死循环请修复插件";
          sandboxLog(this.id)("ERROR",`调用${method ? ` ${method}()` : ""} CPU 空转超限，已中断`, { idleMs: cpuIdleLimitMs(this.limits.cpuIdleMs) });
          throw new SandboxLimitError("SANDBOX_TIMEOUT", `沙箱限制:批量任务 CPU 空转超限(连续 ${(cpuIdleLimitMs(this.limits.cpuIdleMs) / 1000).toFixed(0)}s 无网络/DB 进展,疑似死循环)`, hint);
        }
        const hint = `该操作可能需拉取平台/外网数据。可在插件 manifest 的 longRunning 中为${method ? ` ${method}()` : "该方法"}声明更长预算(默认 ${this.limits.invokeTimeoutMs}ms,上限 ${this.limits.longRunningCapMs}ms)后更新插件`;
        sandboxLog(this.id)("ERROR",`调用${method ? ` ${method}()` : ""} 执行超时，已中断`, { timeoutMs });
        throw new SandboxLimitError("SANDBOX_TIMEOUT", `沙箱限制:单次调用超时(配额 ${timeoutMs}ms)`, hint);
      }
      let rr: any;
      try { rr = await settledPromise; } catch (e) { rr = { rejected: e }; }
      if (rr && rr.rejected) {
        const msg = String((rr.rejected && (rr.rejected as any).message) || rr.rejected);
        if (this.isOomMessage(msg)) return this.handleOom(method);
        // 长任务被 CPU 空转中断(QuickJS interrupt):归为沙箱限制而非插件内部错误。
        if (isLong && call?.killed) {
          const hint = "批量任务 CPU 空转超限:若插件确在拉取平台/外网数据则属正常,不应被杀;若为死循环请修复插件";
          sandboxLog(this.id)("ERROR",`调用${method ? ` ${method}()` : ""} CPU 空转超限，已中断`);
          throw new SandboxLimitError("SANDBOX_TIMEOUT", `沙箱限制:批量任务 CPU 空转超限(连续 ${(cpuIdleLimitMs(this.limits.cpuIdleMs) / 1000).toFixed(0)}s 无网络/DB 进展,疑似死循环)`, hint);
        }
        sandboxLog(this.id)("ERROR",`${method ? `${method}() ` : ""}内部异常`, { err: msg });
        throw new Error(`插件 ${this.id} 内部错误: ${msg}`);
      }
      const vh: any = this.ctx.unwrapResult(rr as any);
      const v = this.ctx.dump(vh);
      vh.dispose();
      if (v && v.ok === true) return v.value;
      // 长任务被软看门狗中断(QuickJS interrupt 被 guest 外层 catch 收成普通信封):
      // 归为沙箱限制(CPU 空转超限),而非插件内部错误。
      if (isLong && call?.killed) {
        const hint = "批量任务 CPU 空转超限:若插件确在拉取平台/外网数据则属正常,不应被杀;若为死循环请修复插件";
        sandboxLog(this.id)("ERROR",`调用${method ? ` ${method}()` : ""} CPU 空转超限，已中断`);
        throw new SandboxLimitError("SANDBOX_TIMEOUT", `沙箱限制:批量任务 CPU 空转超限(连续 ${(cpuIdleLimitMs(this.limits.cpuIdleMs) / 1000).toFixed(0)}s 无网络/DB 进展,疑似死循环)`, hint);
      }
      // 插件侧抛错:服务端记录完整 message + stack,便于定位真因;前端只收到精简文案。
      const errMsg = (v && v.error && (v.error.message || v.error.name)) || "执行失败";
      if (this.isOomMessage(errMsg)) return this.handleOom(method);
      if (v && v.error && v.error.stack) sandboxLog(this.id)("ERROR",`${method ? `${method}() ` : ""}调用失败: ${errMsg}`, { stack: v.error.stack });
      else sandboxLog(this.id)("ERROR",`${method ? `${method}() ` : ""}调用失败: ${errMsg}`);
      throw new Error(`插件 ${this.id}: ${errMsg}`);
    } finally {
      try { promiseHandle.dispose(); } catch { /* ignore */ }
    }
  }

  /** 生成 core 侧的 impl 门面:只暴露插件实际实现且能力要求的方法。
   *  @param worker 可选:批量 worker 代理——manifest.longRunning 声明的方法路由到
   *   worker 线程执行(插件计算不占主线程,根治同步刷新假死);同步方法与普通交互
   *   方法保持主线程执行(快路径,无 IPC 开销,同步语义不变)。 */
  makeImpl(worker?: SandboxedPluginRemote): any {
    const candidates = new Set<string>();
    for (const cap of this.manifest.capabilities) {
      for (const m of CAP_METHODS[cap] || []) candidates.add(m);
    }
    if (this.manifest.type === "source") for (const m of EXTRA_METHODS) candidates.add(m);
    const present = this.presentMethods();
    const impl: any = {};
    for (const m of candidates) {
      if (!present.has(m)) continue;
      impl[m] = (...args: any[]) => {
        const clean = STRIP_HOST_FIRST.has(m) ? args.slice(1) : args;
        // longRunningInMain:预算照拿(longRunning),但强制主线程 —— worker 下 jsenv 不可用
        if (worker && this.manifest.longRunning?.[m] && !this.isLongRunningInMain(m)) {
          // 沙箱重建后 worker 已随旧沙箱销毁:回退主线程执行(见 rebuild 注释)。
          if (worker.isDisposed()) return this.invoke(m, clean);
          return worker.invoke(m, clean, this.env.getConfig(), () => this.invoke(m, clean));
        }
        if (SYNC_METHODS.has(m)) return this.invokeSync(m, clean);
        return this.invoke(m, clean);
      };
    }
    // health() 是可选自检钩子(非能力):插件实现了就暴露,供 /v1/plugins/health 主动 ping。
    if (present.has("health")) {
      impl.health = (...args: any[]) => this.invoke("health", args);
    }
    // runtimeInfo() 同理是跨能力可选钩子(manifest.runtimeInfo=true 才挂):
    // 配置页 GET /v1/plugins/:id/runtime 调它读只读运行时信息。
    if (this.manifest.runtimeInfo && present.has("runtimeInfo")) {
      impl.runtimeInfo = (...args: any[]) => this.invoke("runtimeInfo", args);
    }
    // 插件自定义 cron 定时方法(manifest.jobs[].method,P2-1):非能力方法,但调度器经
    // runPluginJob → 批量子进程 reg.impl[method] 调用,必须暴露;未实现的方法由 discovery
    // 一致性校验拦截(此处再按 present 兜底,不暴露 undefined)。
    for (const j of Array.isArray((this.manifest as any).jobs) ? ((this.manifest as any).jobs as any[]) : []) {
      const m = typeof j?.method === "string" ? j.method.trim() : "";
      if (!m || !present.has(m)) continue;
      impl[m] = (...args: any[]) => this.invoke(m, args);
    }
    // longRunningInMain 里列出的方法:即便上面走了 worker 分支,这里再兜一次,
    // 确保它们永远在主线程(this.invoke 会读 timeoutForMethod 拿到 longRunning 预算)。
    const lrm = sandbox_manifestLongRunningInMain(this.manifest);
    for (const m of lrm) {
      if (!present.has(m)) continue;
      impl[m] = (...args: any[]) => {
        const clean = STRIP_HOST_FIRST.has(m) ? args.slice(1) : args;
        if (SYNC_METHODS.has(m)) return this.invokeSync(m, clean);
        return this.invoke(m, clean);
      };
    }
    return impl;
  }
}

/** 取 manifest.longRunningInMain(容错:非数组一律当空)。 */
function sandbox_manifestLongRunningInMain(m: any): string[] {
  const a = m && m.longRunningInMain;
  return Array.isArray(a) ? a.filter((x: any) => typeof x === "string") : [];
}

/**
 * 沙箱 helper:产出「软失败空结果」同构对象(PluginSoftEmptyResult)。
 *
 * 背景:插件内部轮切(exhausted)时本该回一个带原因与轨迹的空结果,但硬编码在插件里的
 * 对象形状会在多个插件之间漂移,核心也就无从按统一契约兜底。这里把形状收敛成一个纯
 * 函数,经 `host.fallback.makeEmptyResult()` 注入给任何沙箱插件复用:
 *
 *   const r = await host.fallback.makeEmptyResult("全部音源均无结果(2 次回退)", trace);
 *   // → { empty: true, message: "...", trace: [...], songs: [] }
 *
 * `songs: []` 一并补上:让「软失败」与「搜到了 0 首」在形状上一致,核心的
 * 「空结果 → 换下一个插件」判定只需要看 songs,不必再分辨消息文案。
 * 纯函数、无宿主依赖(除 types 的类型导入),便于单测。
 */
export function sandbox_makeEmptyResult(message: string, trace?: string[] | string): PluginSoftEmptyResult {
  const segs = Array.isArray(trace) ? trace : [String(trace ?? "")].filter(Boolean);
  return {
    empty: true,
    message: String(message ?? ""),
    trace: segs,
    songs: [],
  };
}
/** 沙箱批量子进程的宿主侧代理:持有 fork 出的独立子进程,把 longRunning 批量方法调用
 *  发到子进程执行(插件计算不占主进程事件循环,也不与主进程共享 V8 堆/QuickJS WASM),
 *  host.* 调用由子进程发回本代理用真实 env 执行后回传。与 sandboxWorker.ts 配对。
 *
 *  2026-12-22: 原为 worker_threads 线程(与主进程同地址空间,QuickJS/WASM 触发
 *  SIGABRT/OOM 仍可能带走整个服务)。现改为一次性 fork 子进程,子进程独立堆上限
 *  SANDBOX_CHILD_MAX_OLD_SPACE_MB=512MB;崩溃/超限只影响该子进程,下次调用自动重建。
 *
 *  进程采用「懒创建 + 空闲释放」:init 只记录入参不建进程,首次 longRunning 方法调用
 *  才 fork 并初始化;最后一次调用结束空闲超过 SANDBOX_WORKER_IDLE_MS(默认 5 分钟)
 *  后主动释放子进程(下次调用按需重建)。 */
export class SandboxedPluginRemote {
  readonly id: string;
  private env: SandboxHostEnv;
  private session: WorkerSession | null = null;
  private starting: Promise<WorkerSession> | null = null;
  private code = "";
  private expectedManifest?: PluginManifest;
  private seq = 0;
  private pendingInvoke = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  /** 在途调用数(含等待 worker 启动):>0 时不得空闲释放。 */
  private inflight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** 首次启动失败原因:置位后不再反复尝试拉起线程(后续 longRunning 直接回退主线程),
   *  与旧版「加载期 init 失败永久回退主线程」语义一致。 */
  private startFailedReason: string | null = null;
  /** 销毁时回调(loadSandboxedPlugin 注入:注销批量 worker 计数)。 */
  private onDispose: (() => void) | null = null;

  constructor(id: string, env: SandboxHostEnv) {
    this.id = id;
    this.env = env;
  }

  setOnDispose(fn: () => void): void { this.onDispose = fn; }

  /** 记录 worker 初始化入参。不启动线程 —— 首次 longRunning 方法调用时按需创建并初始化
   *  (插件加载本身不再为每个声明了 longRunning 的插件常驻一条线程)。 */
  async init(code: string, expectedManifest?: PluginManifest): Promise<void> {
    this.code = code;
    this.expectedManifest = expectedManifest;
  }

  /** 是否已永久销毁(用于重建后回退主线程执行)。 */
  isDisposed(): boolean { return this.disposed; }

  /** 当前是否有存活的批量 worker 线程(供诊断/测试观测;懒创建前为 false)。 */
  isWorkerRunning(): boolean { return this.session !== null; }

  /** 调用 worker 里的批量方法。config 随消息携带(worker 侧 refreshConfig 同步可读)。
   *  fallback:worker 启动失败时回退主线程执行(与旧版加载期 init 失败回退语义一致);
   *  仅启动阶段失败才回退,插件方法自身抛错不重试(避免重复执行)。 */
  async invoke(
    method: string,
    args: any[],
    config?: Record<string, any>,
    fallback?: () => Promise<any>,
  ): Promise<any> {
    if (this.disposed) throw new Error("沙箱 worker 已销毁");
    this.cancelIdle();
    this.inflight++;
    try {
      let session: WorkerSession;
      try {
        session = await this.ensureWorker();
      } catch (e: any) {
        const reason = e?.message || String(e);
        const first = this.startFailedReason === null;
        if (fallback && !this.disposed) {
          this.startFailedReason = reason;
          if (first) {
            sandboxLog(this.id)("WARN", "批量 worker 启动失败，longRunning 方法回退主线程执行", { err: reason });
          }
          return await fallback();
        }
        throw e;
      }
      if (this.disposed) throw new Error("沙箱 worker 已销毁");
      if (this.session !== session) throw new Error("沙箱 worker 已释放");
      const invokeId = ++this.seq;
      return await new Promise<any>((resolve, reject) => {
        this.pendingInvoke.set(invokeId, { resolve, reject });
        try {
          session.worker.postMessage({ type: "invoke", invokeId, method, args, config: config || {} });
        } catch (e) {
          this.pendingInvoke.delete(invokeId);
          reject(e);
        }
      });
    } finally {
      this.inflight--;
      if (this.inflight === 0) this.armIdle();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelIdle();
    this.failAll("沙箱 worker 已销毁");
    const session = this.session;
    this.session = null;
    if (session) {
      session.closing = true;
      if (session.timer) { clearTimeout(session.timer); session.timer = null; }
      try { session.worker.postMessage({ type: "dispose" }); } catch { /* ignore */ }
      const w = session.worker;
      const t = setTimeout(() => { try { w.terminate(); } catch { /* ignore */ } }, 50);
      t.unref?.();
    }
    try { this.onDispose?.(); } catch { /* ignore */ }
  }

  // ---------- 内部 ----------

  private workerIdleMs(): number {
    const v = Number(process.env.SANDBOX_WORKER_IDLE_MS);
    return Number.isFinite(v) && v > 0 ? Math.max(100, v) : 5 * 60 * 1000;
  }

  private cancelIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private armIdle(): void {
    this.cancelIdle();
    if (this.disposed || this.inflight > 0 || !this.session) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.releaseIdleWorker();
    }, this.workerIdleMs());
    this.idleTimer.unref?.();
  }

  /** 空闲释放:终止 worker 线程、释放独立 V8 堆与 QuickJS WASM;下次调用自动重建。 */
  private releaseIdleWorker(): void {
    if (this.disposed || this.inflight > 0) return;
    const session = this.session;
    if (!session) return;
    this.session = null;
    session.closing = true;
    if (session.timer) { clearTimeout(session.timer); session.timer = null; }
    sandboxLog(this.id)("INFO", `批量子进程空闲释放(闲置 ${Math.round(this.workerIdleMs() / 1000)}s，下次批量调用按需重建)`);
    try { session.worker.postMessage({ type: "dispose" }); } catch { /* ignore */ }
    const w = session.worker;
    const t = setTimeout(() => { try { w.terminate(); } catch { /* ignore */ } }, 50);
    t.unref?.();
  }

  private ensureWorker(): Promise<WorkerSession> {
    if (this.disposed) return Promise.reject(new Error("沙箱 worker 已销毁"));
    if (this.startFailedReason !== null) return Promise.reject(new Error(`沙箱 worker 启动失败: ${this.startFailedReason}`));
    if (this.session) return Promise.resolve(this.session);
    if (!this.starting) {
      this.starting = this.startWorker().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private spawnSession(): WorkerSession {
    const here = dirname(fileURLToPath(import.meta.url));
    const workerPath = existsSync(join(here, "sandboxWorker.js"))
      ? join(here, "sandboxWorker.js")
      : join(here, "sandboxWorker.ts");
    // 2026-12-22: longRunning 插件任务改为独立子进程执行(原 worker_threads 与主进程
    // 共享地址空间,QuickJS/WASM OOM 或 SIGABRT 可能带走主进程)。子进程单独 512MB
    // V8 堆预算,崩溃/超限只影响子进程本身,由 handleWorkerGone 释放后按需重建。
    const child = fork(workerPath, [], {
      env: sandboxChildEnv(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      serialization: "advanced",
    });
    const w = new ForkedSandboxProcess(child);
    // 不阻止宿主进程退出(测试/关闭时无需等待子进程);断开时子进程会自行退出。
    w.unref();
    const mkSignal = () => {
      let resolve!: () => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => { /* 由 await 方捕获;此处避免未处理 rejection 告警 */ });
      return { promise, resolve, reject };
    };
    const session: WorkerSession = {
      worker: w,
      ready: mkSignal(),
      init: mkSignal(),
      timer: null,
      closing: false,
    };
    w.onMessage((msg: any) => this.onMessage(session, msg));
    w.onError((e: Error) => this.handleWorkerGone(session, `沙箱子进程错误: ${e?.message || e}`, false));
    w.onExit((code, signal) => {
      if (session.closing) return;
      this.handleWorkerGone(
        session,
        code === 0 ? "沙箱子进程已退出" : `沙箱子进程异常退出(code=${code}${signal ? `,signal=${signal}` : ""})`,
        false,
      );
    });
    return session;
  }

  private async startWorker(): Promise<WorkerSession> {
    if (this.disposed) throw new Error("沙箱 worker 已销毁");
    if (!this.code) throw new Error("沙箱 worker 未初始化");
    const session = this.spawnSession();
    const w = session.worker;
    session.timer = setTimeout(() => {
      this.handleWorkerGone(session, "沙箱 worker 初始化超时", true);
    }, 20000);
    session.timer.unref?.();
    try {
      await session.ready.promise; // worker 线程启动就绪
      if (this.disposed) throw new Error("沙箱 worker 已销毁");
      w.postMessage({
        type: "init",
        id: this.id,
        code: this.code,
        expectedManifest: this.expectedManifest,
        permissions: this.expectedManifest?.permissions || this.env.permissions || [],
      });
      await session.init.promise; // VM init 完成
      if (this.disposed) throw new Error("沙箱 worker 已销毁");
      if (session.timer) { clearTimeout(session.timer); session.timer = null; }
      this.session = session;
      return session;
    } catch (e) {
      if (session.timer) { clearTimeout(session.timer); session.timer = null; }
      session.closing = true;
      try { w.terminate(); } catch { /* ignore */ }
      if (this.session === session) this.session = null;
      throw e;
    }
  }

  /** worker 错误/退出/初始化超时统一处理:拒绝等待中的 ready/init、结算在途调用、清空会话,
   *  下次调用会自动重建线程。 */
  private handleWorkerGone(session: WorkerSession, reason: string, terminate: boolean): void {
    if (session.closing) return;
    session.closing = true;
    const err = new Error(reason);
    session.ready.reject(err);
    session.init.reject(err);
    if (session.timer) { clearTimeout(session.timer); session.timer = null; }
    const active = this.session === session;
    if (active) {
      this.session = null;
      this.cancelIdle();
      this.failAll(reason);
    }
    if (terminate) { try { session.worker.terminate(); } catch { /* ignore */ } }
    if (active && !this.disposed) {
      sandboxLog(this.id)("WARN", `${reason}，已释放批量 worker（下次调用按需重建）`);
    }
  }

  private onMessage(session: WorkerSession, msg: any): void {
    switch (msg.type) {
      case "ready":
        session.ready.resolve();
        break;
      case "init-done":
        if (msg.ok) session.init.resolve();
        else session.init.reject(new Error(msg.error || "沙箱 worker 初始化失败"));
        break;
      case "invoke-result": {
        const p = this.pendingInvoke.get(msg.invokeId);
        if (p) {
          this.pendingInvoke.delete(msg.invokeId);
          if (msg.ok) p.resolve(msg.value);
          else {
            const e = new Error(msg.error || "执行失败");
            (e as any).sandboxCode = msg.sandboxCode;
            (e as any).hint = msg.hint;
            p.reject(e);
          }
        }
        break;
      }
      case "host-call": {
        this.dispatchHostCall(session, msg.callId, msg.name, msg.args).catch(() => { /* dispatch 内已兜底 */ });
        break;
      }
      default:
        break;
    }
  }

  private async dispatchHostCall(session: WorkerSession, callId: number, name: string, args: any[]): Promise<void> {
    const reply = (msg: any) => {
      if (session.closing) return;
      try { session.worker.postMessage(msg); } catch { /* ignore */ }
    };
    try {
      const [m, sub] = name.split(".");
      const env = this.env as any;
      let value: any;
      switch (m) {
        case "http": value = await env.http(args[0], args[1]); break;
        case "storage": value = await env.storage[sub](...args); break;
        case "comm": value = env.comm[sub](...args); break;
        case "songs": value = await env.songs[sub](...args); break;
        case "plugin": value = await env.plugin[sub](...args); break;
        case "fs": value = await env.fs[sub](...args); break;
        case "command": value = await env.command[sub](...args); break;
        case "playlists": value = await env.playlists[sub](...args); break;
        case "sources": value = await env.sources[sub](...args); break;
        case "notify": value = await env.notify[sub](...args); break;
        default: throw new Error(`未知 host 能力: ${name}`);
      }
      reply({ type: "host-result", callId, ok: true, value });
    } catch (e: any) {
      reply({ type: "host-result", callId, ok: false, error: String((e && e.message) || e) });
    }
  }

  private failAll(reason: string): void {
    for (const [, p] of this.pendingInvoke) p.reject(new Error(reason));
    this.pendingInvoke.clear();
  }
}

interface WorkerSession {
  worker: RemoteProcess;
  ready: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void };
  init: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void };
  timer: ReturnType<typeof setTimeout> | null;
  closing: boolean;
}

/** 批量子进程的 V8 堆上限（MB）。子进程独立于主进程预算；QuickJS guest 另有
 *  256MB setMemoryLimit 硬上限，此值给宿主胶水/JSON/IPC 留足余量，避免误杀正常重任务。 */
const SANDBOX_CHILD_MAX_OLD_SPACE_MB = 512;

/** 子进程 env：把继承的 --max-old-space-size 换成本地预算（保留其它 NODE_OPTIONS flag）。 */
function sandboxChildEnv(): NodeJS.ProcessEnv {
  const heap = `--max-old-space-size=${SANDBOX_CHILD_MAX_OLD_SPACE_MB}`;
  const cur = process.env.NODE_OPTIONS ?? "";
  const next = /--max-old-space-size=\d+/.test(cur)
    ? cur.replace(/--max-old-space-size=\d+/, heap)
    : `${cur} ${heap}`.trim();
  return { ...process.env, NODE_OPTIONS: next };
}

/** 把 fork 出的 ChildProcess 适配成原先 Worker 的最小接口，复用会话/消息/回收逻辑。 */
interface RemoteProcess {
  postMessage(msg: any): void;
  terminate(): void;
  unref(): void;
  onMessage(cb: (msg: any) => void): void;
  onError(cb: (e: Error) => void): void;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

class ForkedSandboxProcess implements RemoteProcess {
  private child: ChildProcess;
  constructor(child: ChildProcess) {
    this.child = child;
  }
  postMessage(msg: any): void {
    if (!this.child.connected || this.child.killed) throw new Error("沙箱子进程 IPC 已断开");
    this.child.send(msg);
  }
  terminate(): void {
    try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  unref(): void {
    try { this.child.unref(); } catch { /* ignore */ }
    try { (this.child.channel as any)?.unref?.(); } catch { /* ignore */ }
  }
  onMessage(cb: (msg: any) => void): void {
    this.child.on("message", cb);
  }
  onError(cb: (e: Error) => void): void {
    this.child.on("error", cb);
  }
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    this.child.on("exit", cb);
  }
}

// 通用常量:并行开关的 key 与 scheduleFields.BATCH_PARALLEL_FIELD.key 保持一致。
const BATCH_PARALLEL_KEY = "batchParallel";

/** 读取插件配置里的「允许并行执行」开关(默认关)。 */
function parallelEnabled(config: Record<string, any> | undefined): boolean {
  return config?.[BATCH_PARALLEL_KEY] === true;
}

/** 加载沙箱插件:返回 manifest(与 plugin.json 校验过)与 impl 门面。
 *  插件声明了 longRunning 批量方法时,额外挂接批量 worker 代理(dispose 联动),
 *  这些方法由 worker 线程执行——worker 线程是为**线程隔离**而建(主进程事件循环不卡),
 *  不因并行开关而省略;但是否把该 worker 计入全局并发上限(registerBatchWorker)由插件
 *  配置 `batchParallel` 门控:默认关 → 不提升并发,所有批量任务统一排队串行;
 *  开 → 该插件被计入并发,可与其它的并行(利用多核)。SANDBOX_WORKER_DISABLE=1 可关。
 *  worker 线程为懒创建:加载时只登记代理,首次 longRunning 方法调用才起线程;
 *  空闲超过 SANDBOX_WORKER_IDLE_MS(默认 5 分钟)自动释放线程、下次调用重建。 */
export async function loadSandboxedPlugin(
  id: string,
  code: string,
  env: SandboxHostEnv,
  expectedManifest?: PluginManifest,
): Promise<{ sandbox: SandboxedPlugin; impl: any }> {
  const sandbox = new SandboxedPlugin(id, env);
  await sandbox.init(code, expectedManifest);
  let worker: SandboxedPluginRemote | null = null;
  const lr = sandbox.manifest?.longRunning;
  // longRunningInMain 覆盖掉全部 longRunning 键时,没有任何方法真正需要 worker ——
  // 不建 worker(省一条线程 + 避免 worker 下 jsenv 不可用的隐患)。
  const lrKeys = lr ? Object.keys(lr) : [];
  const lrmArr = sandbox_manifestLongRunningInMain(sandbox.manifest);
  const needWorker = lrKeys.some((k) => lrmArr.indexOf(k) < 0);
  if (needWorker && lrKeys.length > 0 && process.env.SANDBOX_WORKER_DISABLE !== "1") {
    try {
      worker = new SandboxedPluginRemote(id, env);
      // 延迟拿批量闸(避免 sandbox.ts 顶层拉入 batchPacer→settings→db 的模块链,worker 里会重复开 DB)。
      const pacer = await import("../services/plugin/batchPacer.js");
      worker.setOnDispose(() => { try { pacer.unregisterBatchWorker(id); } catch { /* ignore */ } });
      // 只记录 init 入参,不启动线程:首次 longRunning 方法调用时才懒创建 worker 线程,
      // 空闲超时后释放(见 SandboxedPluginRemote.invoke / releaseIdleWorker)。
      await worker.init(code, expectedManifest);
      // 并发注册由配置门控:默认关 → 不提升并发上限(全部任务排队串行);
      // 开 → 该插件计入并发,可与其它的并行(幂等)。与线程是否已创建无关。
      if (parallelEnabled(env.getConfig())) pacer.registerBatchWorker(id);
      sandbox.attachWorker(worker);
    } catch (e: any) {
      sandboxLog(id)("WARN","批量 worker 初始化失败，longRunning 方法回退主线程执行", { err: e?.message || e });
      try { worker?.dispose(); } catch { /* ignore */ }
      worker = null;
    }
  }
  return { sandbox, impl: sandbox.makeImpl(worker ?? undefined) };
}
