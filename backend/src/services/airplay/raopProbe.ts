// ==================== RAOP TEARDOWN 探测(S1/S3) ====================
//
// 背景(2026-10-30 全屋 HiVi 无声事故):容器重建后,MUZO 固件保留对旧容器的
// 半开 RTSP 会话;新容器对同一设备的 ANNOUNCE/SETUP 直接 `read ECONNRESET`。
// 旧行为:prepareBridgeRoute 失败 → 该设备回落 solo cast(同一条握手必挂)→
// 「在组里但无声且状态正常」,唯一救法是人工 stop→等 10s→play(现场实证一次成功)。
//
// 本模块把该人工步骤自动化:
//  - S1:握手失败 → 先发一次显式 TEARDOWN 探测(新 RTSP 连接,无 session 也发,
//    设备回 454 无害)→ 退避 5s/15s 两档重试完整握手;probe 不可达(设备真离线)
//    立即放弃,不空耗 20s。
//  - S3:容器启动 12s 后对每台**已有可路由地址**的 AirPlay 设备各发一次 blind
//    TEARDOWN 探测,把僵死态在用户起播前清掉;45s 兜底轮补探 mDNS 迟到的设备。
//
// 分层:RTSP 探测的本体(raopTeardownProbe)在 raop.ts(纯协议,子进程执行,
// 无状态可单测);本文件是主进程编排(RPC + 重试梯 + boot 挂钩)。
import { airplaySupervisor } from "./supervisor.js";
import { getAirPlayDevice, getAirPlayDevices, type AirPlayDevice } from "./discovery.js";
import { ensureAirplayHost, hasActiveSession, isBridgeOwned } from "./control.js";
import { isAirPlayForkMode } from "./mode.js";
import { bridgeRecoveryConfigFromEnv, readinessVerdict, type TcpReadiness } from "./bridgeRecovery.js";
import { createLogger } from "../../utils/logger.js";
import net from "node:net";

const log = createLogger("airplay-raopProbe");

/** 探测结果。reachable=false 时 optionsStatus/teardownStatus 恒 null。 */
export interface RaopProbeResult {
  reachable: boolean;
  /** OPTIONS 响应状态码(null = 无响应/连接失败)。 */
  optionsStatus: number | null;
  /** TEARDOWN 响应状态码(454 = 设备无此会话,无害;null = 未答,可能直接断开)。 */
  teardownStatus: number | null;
  detail: string;
}

/** S1 退避梯:两档,单位 ms。导出供测试钉值。
 *  2026-11-04:probe 可达说明 TEARDOWN 已把僵死会话清掉(240 实测 options=200/teardown=200),
 *  首档 5s 纯属保守等待 —— 容器重启后两台桥各等 5s(串行)使 resume 拖到 11.9s。
 *  首档降到 1.5s,第二档 5s 兜底;probe 不可达仍立即放弃,不白等。 */
export const BRIDGE_PREPARE_RETRY_BACKOFF_MS = [1_500, 5_000] as const;

/** 握手阶段「设备类」失败判据:ECONNRESET(半开会话最典型)/拒连/超时/RTSP 步骤被掐。
 *  有意排除语义性错误(AP2 凭据缺失 `ap2-` 前缀、设备不存在)——那些重试必复现。 */
const HANDSHAKE_DEVICE_ERROR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|EPIPE|socket hang up|RTSP connect timeout|connect 总超时|bridge-prepare-not-ready|RTSP (ANNOUNCE|SETUP|RECORD) failed/i;

export function isBridgeHandshakeDeviceError(msg: string): boolean {
  return HANDSHAKE_DEVICE_ERROR_RE.test(msg);
}

/** 对一台设备发 TEARDOWN 探测(子进程执行;子进程没跑/设备不存在都按不可达回落)。
 *  ⚠️ host/port 必须主进程查好随载荷下发 —— 子进程的 discovery 注册表恒空,
 *  不能按 deviceId 反查(与 bridgePrepareDevice 同一契约)。 */
export async function raopProbeDevice(deviceId: string, timeoutMs = 6_000): Promise<RaopProbeResult> {
  const dev = getAirPlayDevice(deviceId);
  if (!dev) return { reachable: false, optionsStatus: null, teardownStatus: null, detail: `设备不存在: ${deviceId}` };
  // 2026-11-11:开机预热已去掉,但 S3 清理探测是**真实工作**(要在子进程里跑 RTSP
  // TEARDOWN) —— 这里按需把子进程拉起来;探测完它照常空闲 3 分钟后被回收。
  // 探不到就按「未运行」回落,不阻断启动流程。
  if (isAirPlayForkMode() && !airplaySupervisor.isRunning()) {
    try {
      await ensureAirplayHost();
    } catch (e) {
      log.warn(`probe 懒启动 airplay 子进程失败(按未运行回落): ${(e as Error)?.message || e}`);
    }
  }
  if (!airplaySupervisor.isRunning()) {
    return { reachable: false, optionsStatus: null, teardownStatus: null, detail: "airplay 子进程未运行" };
  }
  try {
    return await airplaySupervisor.rpc<RaopProbeResult>("raopProbe", { host: dev.host, port: dev.port, timeoutMs });
  } catch (e) {
    return { reachable: false, optionsStatus: null, teardownStatus: null, detail: `probe rpc 失败: ${(e as Error)?.message || e}` };
  }
}

/** 组起播在线判定用:只读 OPTIONS 探测(1.2s 默认)。绝不 TEARDOWN。
 *  背景:HiVi/MUZO 空闲期停止应答 mDNS,lastSeen 超 10min 会被误判离线而整场静默;
 *  有缓存 host 的设备在此做一次轻量探活,应答即纳入路由。 */
export async function probeAirplayAlive(deviceId: string, timeoutMs = 1_200): Promise<boolean> {
  const dev = getAirPlayDevice(deviceId);
  if (!dev || !dev.host || !dev.port) return false;
  if (isAirPlayForkMode() && !airplaySupervisor.isRunning()) {
    try {
      await ensureAirplayHost();
    } catch {
      return false;
    }
  }
  if (!airplaySupervisor.isRunning()) return false;
  try {
    const r = await airplaySupervisor.rpc<{ reachable: boolean; status: number | null }>(
      "raopOptionsProbe", { host: dev.host, port: dev.port, timeoutMs },
    );
    return !!r?.reachable;
  } catch {
    return false;
  }
}

/** TCP 端口连通探测(只建 TCP,不发任何 RTSP 请求;用于握手前就绪判定)。
 *  区分三种结果:open / refused(明确 RST,端口确定关闭)/ unreachable(超时/路由不可达)。 */
export function tcpProbe(host: string, port: number, timeoutMs = 400): Promise<TcpReadiness> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: TcpReadiness): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    const sock = net.connect({ host, port });
    sock.setTimeout(timeoutMs, () => done("unreachable"));
    sock.once("connect", () => done("open"));
    sock.once("error", (e: NodeJS.ErrnoException) => {
      done(e?.code === "ECONNREFUSED" ? "refused" : "unreachable");
    });
  });
}

/** 最小 RTSP OPTIONS 探测(TCP 直连,不经 airplay 子进程)。
 *  只用于握手前的就绪诊断;不解析 Session,不发送 TEARDOWN —— 无副作用。
 *  返回 true = 收到 `RTSP/1.0 <status>` 应答。 */
export function rtspOptionsProbe(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    const sock = net.connect({ host, port });
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("error", () => done(false));
    sock.once("connect", () => {
      sock.write("OPTIONS * RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: MusicFlow/1.0\r\n\r\n");
    });
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      if (/\r\n\r\n/.test(buf)) done(/^RTSP\/1\.0\s+\d{3}/i.test(buf));
    });
  });
}

export interface BridgeReadinessResult {
  ready: boolean;
  tcp: boolean;
  options: boolean;
  waitedMs: number;
  detail: string;
}

/** ③ [2026-12-04] 握手前真实就绪探测:TCP 5000 + RTSP OPTIONS 都通才放行。
 *
 *  boot-probe 在「正被会话占用」时**必须**跳过(新 RTSP 连接会被 GGMM 当接管,
 *  ~100ms 后 FIN 掉在播会话);而握手前此刻还没有本设备的桥会话 ⇒ 新建 OPTIONS
 *  连接安全,是唯一能覆盖「服务端重启→设备刚上线、Audioserver 还没起好」的探测点。
 *  - 端口明确拒连 ⇒ 在 waitMs 内轮询(设备刚上电端口可能还在起),超时放弃;
 *  - TCP 不可达/超时 ⇒ 无法证明设备栈已死,**放行**交完整握手判定(不误杀跨网段);
 *  - TCP 通但 OPTIONS 无应答 ⇒ 同上轮询,超时放弃。
 *  env:MF_BRIDGE_READINESS_GATE=0 关闭;等待/间隔见 bridgeRecoveryConfigFromEnv。 */
export async function probeBridgeDeviceReadiness(
  _deviceId: string,
  host: string,
  port: number,
  opts?: { waitMs?: number; retryMs?: number },
): Promise<BridgeReadinessResult> {
  const cfg = bridgeRecoveryConfigFromEnv();
  if (!cfg.readinessGate) {
    return { ready: true, tcp: true, options: true, waitedMs: 0, detail: "readiness gate disabled" };
  }
  const waitMs = opts?.waitMs ?? cfg.readinessWaitMs;
  const retryMs = opts?.retryMs ?? cfg.readinessRetryMs;
  const t0 = Date.now();
  let tcp: TcpReadiness = "unreachable";
  let options = false;
  let detail = "";
  for (;;) {
    tcp = await tcpProbe(host, port, 400);
    if (tcp === "open") {
      options = await rtspOptionsProbe(host, port, 800);
      detail = options ? "tcp+options ok" : "tcp ok / options 无应答(照常握手:OPTIONS 由 RAOP 握手自身判定)";
    } else if (tcp === "refused") {
      options = false;
      detail = `tcp ${port} 拒连(设备音频口关闭)`;
    } else {
      options = false;
      detail = `tcp ${port} 不可达/超时(按放行,交握手判定)`;
    }
    const waitedMs = Date.now() - t0;
    const verdict = readinessVerdict({ tcp, optionsReachable: options, waitedMs, waitMs });
    if (verdict !== "wait") {
      return { ready: verdict === "ready", tcp: tcp === "open", options, waitedMs, detail };
    }
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

export interface BridgePrepareRetryDeps {
  /** 首次失败的错误消息(判据入口;非设备类失败时调用方应直接跳过本函数)。 */
  reason: string;
  /** TEARDOWN 探测(每次重试前各发一次)。 */
  probe: () => Promise<RaopProbeResult>;
  /** 完整握手(= 原 bridgePrepareDevice 调用闭包)。 */
  attempt: () => Promise<unknown>;
  onRetry?: (n: number, probe: RaopProbeResult, backoffMs: number) => void;
  onGiveUp?: (n: number, probe: RaopProbeResult) => void;
  onFail?: (n: number, err: unknown) => void;
  onRecovered?: (n: number) => void;
  backoffMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

/** 测试钩子:替换重试梯的退避睡眠(与 setBridgeRoutesForTest 同风格)。
 *  生产路径不设置 → 走真实 setTimeout;置 null 恢复。 */
let sleepForTest: ((ms: number) => Promise<void>) | null = null;
export function setBridgePrepareRetrySleepForTest(fn: ((ms: number) => Promise<void>) | null): void {
  sleepForTest = fn;
}

/** S1 重试梯:probe → 退避 → 重试握手;probe 不可达立即放弃。
 *  返回是否救回。n 从 1 计(日志口径 retry#1/retry#2)。 */
export async function retryBridgePrepareWithProbe(deps: BridgePrepareRetryDeps): Promise<boolean> {
  if (!isBridgeHandshakeDeviceError(deps.reason)) return false;
  const backoff = deps.backoffMs ?? BRIDGE_PREPARE_RETRY_BACKOFF_MS;
  const sleep = deps.sleep ?? sleepForTest ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let n = 1; n <= backoff.length; n++) {
    const probe = await deps.probe();
    if (!probe.reachable) {
      deps.onGiveUp?.(n, probe);
      return false;
    }
    deps.onRetry?.(n, probe, backoff[n - 1]);
    await sleep(backoff[n - 1]);
    try {
      await deps.attempt();
      deps.onRecovered?.(n);
      return true;
    } catch (err) {
      deps.onFail?.(n, err);
    }
  }
  return false;
}

/** 首轮已确认处理完的设备(成功 probe / 被占用检查跳过):兜底轮绝不再碰。
 *  ⚠️ blind TEARDOWN 无 session 也**真杀会话**(HiVi 实测回 200)—— 用户 12s 后
 *  立刻起播建立的合法桥会话,绝不能被 45s 兜底轮清掉。 */
const bootProbedDevices = new Set<string>();

/** 可探测 = mDNS 已把可路由 host/port 回填进来。
 *  持久化行恒为 `host:"" port:0`(airplay_devices 不存地址),拿它盲发 TEARDOWN
 *  只会连 `:0` 失败 —— 2026-11 实测 72h 里 89 次失败、仅 8 次真正拿到地址。
 *  这类设备既不探测 **也不拉起子进程**(见 runBootClearProbes)。 */
function probeable(d: AirPlayDevice): boolean {
  return !!d.host && d.port > 0;
}

/** S3:对已知 AirPlay 设备发 blind TEARDOWN 探测(幂等,454 无害)。
 *  @param onlyUnprobed true = 只探测首轮没确认过的设备(兜底轮语义)。
 *  四类设备一律跳过:
 *  ① 无可用地址(host/port 未回填)—— 连不上,且不该为它拉起子进程;
 *  ② isBridgeOwned / hasActiveSession(正被合法会话占用 —— blind TEARDOWN 会杀掉它);
 *  ③ 兜底轮里首轮已确认过的设备;
 *  ④ 设备清单为空(mDNS 发现未完成)时整轮跳过。
 *  无地址的设备**不写入** bootProbedDevices,留待兜底轮(mDNS 回填后再探)。 */
export async function runBootClearProbes(onlyUnprobed = false): Promise<void> {
  const all = getAirPlayDevices();
  if (all.length === 0) {
    log.info("[boot-probe] 设备清单为空(发现未完成),跳过本轮");
    return;
  }
  const devices = all.filter(probeable);
  if (devices.length === 0) {
    // 只记一行:否则每次开机 5~N 条噪声,且这里绝不能触发子进程懒启动。
    log.info(`[boot-probe] ${all.length} 台设备均无可用地址(mDNS 未回填),本轮不探测、不拉起子进程${onlyUnprobed ? "(兜底轮)" : ""}`);
    return;
  }
  log.info(`[boot-probe] 启动后清理探测:${devices.length} 台 AirPlay 设备(跳过 ${all.length - devices.length} 台无地址)${onlyUnprobed ? "(兜底轮,只补首轮未确认的)" : ""}`);
  for (const d of devices) {
    if (isBridgeOwned(d.id) || hasActiveSession(d.id)) {
      bootProbedDevices.add(d.id);
      log.info(`[boot-probe] device=${d.id} 正被会话占用(用户已起播)→ 跳过`);
      continue;
    }
    if (onlyUnprobed && bootProbedDevices.has(d.id)) continue;
    bootProbedDevices.add(d.id);
    const r = await raopProbeDevice(d.id);
    log.info(`[boot-probe] device=${d.id} host=${d.host}:${d.port} reachable=${r.reachable} options=${r.optionsStatus ?? "-"} teardown=${r.teardownStatus ?? "-"} ${r.detail}`);
    // 逐台间隔 300ms:探测是低风险操作,但别对同网段固件瞬间连开多连接。
    await new Promise((r2) => setTimeout(r2, 300));
  }
}

/** S3 boot 挂钩:12s 首轮 + 45s 兜底轮(只补首轮未确认的设备)。
 *  提前依据:loadPersistedAirPlayDevices() 启动即恢复持久化清单,不等 mDNS;
 *  子进程 fork + 握手 ~3s。12s 首轮赶在用户起播前;45s 兜底覆盖 mDNS 迟到的
 *  设备 —— 首轮无地址的设备不会被标记,45s 时若地址已回填就补探一轮。
 *  已确认过 / 正被会话占用的设备绝不重复探测(blind TEARDOWN 会真杀会话)。
 *  两轮都没有可用地址时**不拉起子进程**(2026-11-11:开机零常驻)。 */
export function scheduleBootClearProbes(): void {
  const t1 = setTimeout(() => { void runBootClearProbes(false).catch((e) => log.error(`[boot-probe] 首轮失败: ${(e as Error)?.message || e}`)); }, 12_000);
  t1.unref?.();
  const t2 = setTimeout(() => { void runBootClearProbes(true).catch((e) => log.error(`[boot-probe] 兜底轮失败: ${(e as Error)?.message || e}`)); }, 45_000);
  t2.unref?.();
}

/** 测试钩子:清空 bootProbedDevices(模块级状态,跨用例必须重置)。 */
export function resetBootProbeStateForTest(): void {
  bootProbedDevices.clear();
}
