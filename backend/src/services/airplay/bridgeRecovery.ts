// ==================== 桥恢复期判定(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 实证,服务端重启→恢复过程):
//   设备上线补桥时先完成 ANNOUNCE/SETUP/RECORD(全 200)并立刻重推初始音量,
//   但音频泵到 12.2s 后才接上;设备约 10s 收不到音频就关闭音频口,随后首包起
//   全是 ECONNREFUSED。旧策略「保持会话延续、等端口恢复」永远等不到端口回来。
//   对照成功那次:RECORD→首包仅 ~7s,全程 sendErr=0。
//
// 本模块只放**纯判据**(时序/限次/就绪/音量),便于单测;会话状态在 bridgeSession。
//  ① RECORD 后迟迟无首包(≥ firstPacketGapMs)⇒ 正式喂包前先做一次干净重握手;
//  ② 首包/起流初期就 ECONNREFUSED(≥ threshold)⇒ 限次 TEARDOWN+重握手,不再「保持会话延续」;
//  ③ 握手前 TCP 5000 + RTSP OPTIONS 就绪探测的放行/等待/放弃判定;
//  ④ 恢复期(设备上线补桥/数据面重建/resume 补建)不重推初始音量。
// 全部可用 env 覆盖/关闭。

export interface BridgeRecoveryConfig {
  /** ① RECORD→首包空窗阈值(ms):超过即先重握手再喂。 */
  firstPacketGapMs: number;
  /** ① 每代次(每次 RECORD)最多为此重握手几次。 */
  firstPacketMaxAttempts: number;
  /** ② 起流初期的判定窗口(ms)。 */
  earlySendErrWindowMs: number;
  /** ② 早期 ECONNREFUSED 次数阈值(对齐 dataPlaneLiveness 默认 3)。 */
  earlySendErrThreshold: number;
  /** ② 每会话最多为此重握手几次(跨代次累计,防自持循环)。 */
  earlySendErrMaxAttempts: number;
  /** ③ 是否启用握手前就绪探测。 */
  readinessGate: boolean;
  /** ③ 就绪探测最长等待(ms;0 = 只探一次,不等待)。 */
  readinessWaitMs: number;
  /** ③ 就绪探测重试间隔(ms)。 */
  readinessRetryMs: number;
}

function envInt(v: string | undefined, dflt: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function envBool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return v === "1" || v === "true";
}

/** 从环境变量解析配置(纯函数,便于单测;env 缺省读 process.env)。 */
export function bridgeRecoveryConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): BridgeRecoveryConfig {
  return {
    firstPacketGapMs: envInt(env.MF_BRIDGE_RAOP_FIRSTPACKET_GAP_MS, 6_000, 2_000, 20_000),
    firstPacketMaxAttempts: envInt(env.MF_BRIDGE_RAOP_FIRSTPACKET_MAX, 1, 1, 3),
    earlySendErrWindowMs: envInt(env.MF_BRIDGE_RAOP_EARLY_SENDERR_WINDOW_MS, 8_000, 1_000, 30_000),
    earlySendErrThreshold: envInt(env.MF_BRIDGE_RAOP_EARLY_SENDERR_THRESHOLD, 3, 1, 100),
    earlySendErrMaxAttempts: envInt(env.MF_BRIDGE_RAOP_EARLY_SENDERR_MAX, 1, 1, 3),
    readinessGate: envBool(env.MF_BRIDGE_READINESS_GATE, true),
    readinessWaitMs: envInt(env.MF_BRIDGE_READINESS_WAIT_MS, 3_000, 0, 10_000),
    readinessRetryMs: envInt(env.MF_BRIDGE_READINESS_RETRY_MS, 400, 100, 2_000),
  };
}

export interface FirstPacketGapInput {
  /** 距 RECORD 完成已过时长(ms;<0 表示未知,按 0 处理)。 */
  recordAgeMs: number;
  /** 阈值(ms)。 */
  thresholdMs: number;
  /** 首包是否已发出(actualSendAtUs 非空)。 */
  firstPacketSent: boolean;
  paused?: boolean;
  reconnecting?: boolean;
  closed?: boolean;
  /** 本代次已为此重握手次数。 */
  attempts: number;
  maxAttempts: number;
}

/** ① 泵就绪(首帧到达、即将起流)时:RECORD 已过久且从未发出首包 ⇒ 先干净重握手。 */
export function shouldRehandshakeBeforeFirstPacket(i: FirstPacketGapInput): boolean {
  if (i.closed || i.paused || i.reconnecting || i.firstPacketSent) return false;
  if (i.attempts >= i.maxAttempts) return false;
  return Math.max(0, i.recordAgeMs) >= i.thresholdMs;
}

export interface EarlySendErrorInput {
  /** 起流已过时长(ms;0 = 尚未起流)。 */
  streamAgeMs: number;
  /** 早期窗口(ms)。 */
  windowMs: number;
  /** 首包是否已发出。 */
  firstPacketSent: boolean;
  /** 近 30s 发送不可达次数。 */
  sendErrors30s: number;
  /** 次数阈值。 */
  threshold: number;
  /** 本会话已为此重握手次数。 */
  attempts: number;
  maxAttempts: number;
  paused?: boolean;
  reconnecting?: boolean;
  closed?: boolean;
}

/** ② 首包/起流初期即被 ECONNREFUSED ⇒ 一次限次 TEARDOWN+重握手(禁止「保持会话延续」)。
 *  「初期」判据 = 首包还没发出,或起流后仍在早期窗口内(设备尚未稳定吃流)。 */
export function shouldEarlyRehandshakeOnSendErrors(i: EarlySendErrorInput): boolean {
  if (i.closed || i.paused || i.reconnecting) return false;
  if (i.attempts >= i.maxAttempts) return false;
  if (!Number.isFinite(i.sendErrors30s) || i.sendErrors30s < i.threshold) return false;
  const early = !i.firstPacketSent || (i.streamAgeMs >= 0 && i.streamAgeMs <= i.windowMs);
  return early;
}

export type ReadinessVerdict = "ready" | "wait" | "give-up";

/** TCP 探测结果(区分「确定端口关闭」与「网络不可达/超时」)。 */
export type TcpReadiness = "open" | "refused" | "unreachable";

export interface ReadinessVerdictInput {
  tcp: TcpReadiness;
  optionsReachable: boolean;
  /** 已等待时长(ms)。 */
  waitedMs: number;
  /** 最长等待(ms;0 = 不等待)。 */
  waitMs: number;
}

/** ③ 握手前就绪判定(**硬门槛只看 TCP**):
 *  - TCP 明确拒连(refused)⇒ 设备音频/RTSP 端口确定关闭:等待窗内重试,超时放弃本次握手;
 *  - TCP 通(open)⇒ 就绪(OPTIONS 仅作诊断:RAOP 握手自身的第一条就是 OPTIONS,
 *    再在这里用一次独立探测阻断会误伤「空闲期不应答 OPTIONS」的设备);
 *  - TCP 不可达/超时(unreachable)⇒ 无法证明设备栈已死,放行交完整握手判定。 */
export function readinessVerdict(i: ReadinessVerdictInput): ReadinessVerdict {
  if (i.tcp !== "refused") return "ready";
  return i.waitedMs < i.waitMs ? "wait" : "give-up";
}

/** ④ 恢复期(设备上线补桥/数据面重建/resume 补建)不重推初始音量。
 *  正常起播/用户播中加入仍按旧行为推组音量。 */
export function shouldSuppressInitialVolumeOnRecovery(recovery: boolean | undefined): boolean {
  return recovery === true;
}

/** ①(推迟变体)是否把 RAOP 握手推迟到「首帧 AUDIO」再 ANNOUNCE/SETUP/RECORD。
 *  仅恢复期请求且非 AP2 时生效:GGMM 实证泵预填 9~12s 才出首帧,提前 RECORD 会让
 *  设备 10s 收不到音频就关音频口;推迟后 RECORD→首包≈0。 */
export function shouldDeferHandshakeUntilFirstAudio(
  deferRequested: boolean | undefined,
  protocol: string,
): boolean {
  return deferRequested === true && !protocol.startsWith("ap2-");
}
