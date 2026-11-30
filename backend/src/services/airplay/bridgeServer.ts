/** airplay 侧 bridge listener(AirPlay 桥接 Phase 2,spec §4.1/§4.2/§4.4)。
 *
 *  每连接(每设备每流一个 socket):
 *  - 首帧必须 CONFIG,校验 deviceId/sessionToken,不匹配立即断连;
 *  - AUDIO → handlers.onAudio(实现方返回当前 PCM backlog ms;> 上限触发
 *    onOverflow 由实现方裁旧保新,**不断连** —— §4.4,48k 口径 MIN-05);
 *  - BOUNDARY / HEARTBEAT → 对应回调;2s 未收到任何帧 → onStall(Phase 2 只判定
 *    与上报,复杂恢复从简);
 *  - 非法帧流(解码器抛错)立即断连,不错位续读。
 *
 *  落盘模式(Phase 2 出口判据 ④):未提供 onAudio 且 dumpPath 存在时,48k s16le
 *  PCM 按 protocol 速率重采样(raop/ap2-compat → 44.1k;48k 直通)后写 s16le 文件。
 *  可被独立进程启动:runBridgeServerMain()(scripts/bridge-soak-child.ts / 手工)。
 */

import { createWriteStream, mkdirSync, unlinkSync, type WriteStream } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createLogger } from "../../utils/logger.js";

import { isStaleFrame } from "./lateFrameGuard.js";
import { playerIsolationEnabled } from "../playerHost/isolationFlag.js";
import { nowUs } from "../../utils/hostClock.js";
import {
  FrameDecoder,
  bridgeSocketPath,
  decodeBoundaryReason,
  decodeConfigPayload,
  FRAME_FLAG_PAUSED,
  FRAME_HEADER_SIZE,
  FRAME_TYPE,
  type BridgeFrame,
} from "./bridgeChannel.js";
import { PROTOCOL_CAPS, BRIDGE_RECEIVE_OVERFLOW_MS, BRIDGE_STALL_NO_FRAME_MS, BRIDGE_STALL_FATAL_MS, SENDSPIN_RATE, type BridgeProtocol } from "./rates.js";
import { PolyphaseResampler, floatToPcmS16, pcmS16ToFloat } from "./resampler.js";

export interface BridgeServerOpts {
  deviceId: string;
  token: string;
  protocol: BridgeProtocol;
  /** 落盘模式输出文件(s16le,重采样后速率);缺省不落盘。 */
  dumpPath?: string;
  /** 「疑似断帧」告警阈值(默认 2000ms,§4.2):只告警,**不断流**。 */
  stallAfterMs?: number;
  /** 「链路死亡」阈值(默认 15000ms):超过才通知上层断流重连。
   *  两级分离的来由见 rates.ts `BRIDGE_STALL_NO_FRAME_MS` 注释(2026-11-26 曲中静音)。 */
  stallFatalMs?: number;
  /** stall 轮询周期(默认 500ms)。 */
  checkIntervalMs?: number;
  /** CONFIG 握手超时(默认 5000ms):超时未发 CONFIG 断连。 */
  configTimeoutMs?: number;
  /** 接收侧 PCM 积压上限(默认 16000ms,§4.4;2026-11-02 由 8s 抬到 16s —— 稳态积压
   *  实测就贴着 8s,旧阈值导致 overflow→换代→再 overflow 循环)。超限后由实现方
   *  「裁旧保新」,连接保留。 */
  overflowMs?: number;
}

export interface BridgeAudioEvent {
  tsUs: bigint;
  generation: number;
  sequence: number;
  /** s16le/48000/2ch 原始 PCM(48k 口径,MIN-05)。 */
  payload: Uint8Array;
}

export interface BridgeSessionEvent {
  connected: boolean;
  reason?: string;
}

export interface BridgeServerHandlers {
  /** 返回当前 PCM backlog(ms);> overflowMs 时触发 onOverflow(实现方裁旧保新)。 */
  onAudio?: (audio: BridgeAudioEvent) => number | void;
  onBoundary?: (generation: number, reason: string) => void;
  /** [2026-12-01] 组时间线零点(sendspin 拥有):桥据此做纯映射,不自行定锚。 */
  onGroupBase?: (generation: number, baseTsUs: bigint) => void;
  /** paused = HEARTBEAT flags bit1(§5.4 组泵暂停指示;Phase 5)。 */
  onHeartbeat?: (generation: number, sequence: number, paused?: boolean) => void;
  onSession?: (ev: BridgeSessionEvent) => void;
  /** 断帧通知:`fatal=false` 只是「暂停观察」,实现方**不得**断流;
   *  `fatal=true` 表示超过 `stallFatalMs` 仍无帧,才允许 flush + 重连。 */
  onStall?: (ev: { fatal: boolean; silentMs: number }) => void;
  onOverflow?: (backlogMs: number) => void;
  log?: (...args: unknown[]) => void;
}

export interface BridgeServerStats {
  /** 通过 CONFIG 校验的连接数。 */
  sessionsAccepted: number;
  /** 被拒绝/协议违例断连的连接数。 */
  rejected: number;
  stalls: number;
  overflows: number;
  framesReceived: number;
  bytesReceived: number;
  /** sequence 不连续次数(诊断)。 */
  seqGaps: number;
}

interface BridgeSession {
  socket: net.Socket;
  decoder: FrameDecoder;
  configOk: boolean;
  lastFrameUs: bigint;
  stallActive: boolean;
  /** 已上报致命 stall(防每轮轮询重复通知);收帧后复位。 */
  stallFatal: boolean;
  configTimer: NodeJS.Timeout | null;
  lastSeq: number;
  lastSeqGen: number;
}

export class BridgeServer {
  readonly opts: BridgeServerOpts;
  readonly handlers: BridgeServerHandlers;

  private server: net.Server | null = null;
  private socketPath: string | null = null;
  private readonly sessions = new Set<BridgeSession>();
  private checkTimer: NodeJS.Timeout | null = null;
  private dumpStream: WriteStream | null = null;
  /** undefined = 未初始化;null = 直通(48k 协商);实例 = 44.1k 重采样。 */
  private dumpResampler: PolyphaseResampler | null | undefined = undefined;

  private stats_: BridgeServerStats = {
    sessionsAccepted: 0, rejected: 0, stalls: 0, overflows: 0,
    framesReceived: 0, bytesReceived: 0, seqGaps: 0,
  };

  constructor(opts: BridgeServerOpts, handlers: BridgeServerHandlers = {}) {
    this.opts = opts;
    this.handlers = handlers;
  }

  /** 当前监听路径(未监听为 null;测试/子进程管理用)。 */
  get listeningOn(): string | null {
    return this.socketPath;
  }

  stats(): BridgeServerStats {
    return { ...this.stats_ };
  }

  /** 启动监听(unix socket / 命名管道;先清理残留文件,§4.1)。 */
  async listen(socketPath: string): Promise<void> {
    if (this.server) throw new Error("bridge server already listening");
    if (process.platform !== "win32") {
      mkdirSync(path.dirname(socketPath), { recursive: true });
      try { unlinkSync(socketPath); } catch { /* 不存在即可 */ }
    }
    if (this.opts.dumpPath) {
      const ds = createWriteStream(this.opts.dumpPath, { flags: "w" });
      ds.on("error", (err) => this.log(`bridge dump write error: ${err.message}`));
      this.dumpStream = ds;
    }
    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer((sock) => this.onConnection(sock));
      srv.once("error", reject);
      srv.listen(socketPath, () => {
        this.server = srv;
        this.socketPath = socketPath;
        resolve();
      });
    });
    this.checkTimer = setInterval(() => this.checkStalls(), this.opts.checkIntervalMs ?? 500);
    this.checkTimer.unref?.();
    this.log(`listening on ${socketPath} (protocol=${this.opts.protocol}, dump=${this.opts.dumpPath ?? "-"})`);
  }

  /** 停止:断开全部会话、关监听、清 socket 文件、排空落盘流。 */
  async close(): Promise<void> {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    for (const s of [...this.sessions]) {
      s.configTimer !== null && clearTimeout(s.configTimer);
      s.socket.destroy();
    }
    this.sessions.clear();
    const srv = this.server;
    this.server = null;
    if (srv) await new Promise<void>((res) => srv.close(() => res()));
    const p = this.socketPath;
    this.socketPath = null;
    if (p && process.platform !== "win32") {
      try { unlinkSync(p); } catch { /* 已被并发清理 */ }
    }
    const ds = this.dumpStream;
    this.dumpStream = null;
    this.dumpResampler = undefined;
    if (ds) await new Promise<void>((res) => ds.end(() => res()));
  }

  /** 强制断开全部会话(测试/soak:模拟对端被 kill 由本端观察重连)。 */
  destroySessions(): void {
    for (const s of [...this.sessions]) s.socket.destroy();
  }

  // -------------------------------------------------------------------------

  private log(...args: unknown[]): void {
    this.handlers.log?.(`[bridge-server]`, ...args);
  }

  private onConnection(sock: net.Socket): void {
    const session: BridgeSession = {
      socket: sock,
      decoder: new FrameDecoder(),
      configOk: false,
      lastFrameUs: nowUs(),
      stallActive: false,
      stallFatal: false,
      configTimer: null,
      lastSeq: 0,
      lastSeqGen: 0,
    };
    this.sessions.add(session);
    session.configTimer = setTimeout(() => {
      if (!session.configOk) this.rejectSession(session, "config timeout");
    }, this.opts.configTimeoutMs ?? 5000);
    session.configTimer.unref?.();
    sock.on("data", (chunk: Buffer) => this.onData(session, chunk));
    sock.on("error", (err: Error) => this.log(`session error: ${err.message}`));
    sock.on("close", () => this.onSessionClose(session));
  }

  private onData(session: BridgeSession, chunk: Buffer): void {
    let frames: BridgeFrame[];
    try {
      frames = session.decoder.push(chunk);
    } catch (err) {
      this.rejectSession(session, `protocol: ${(err as Error).message}`);
      return;
    }
    for (const f of frames) this.handleFrame(session, f);
  }

  private handleFrame(session: BridgeSession, frame: BridgeFrame): void {
    this.stats_.framesReceived++;
    this.stats_.bytesReceived += FRAME_HEADER_SIZE + frame.payload.byteLength;
    session.lastFrameUs = nowUs();
    session.stallActive = false;
    session.stallFatal = false;

    if (!session.configOk) {
      if (frame.type !== FRAME_TYPE.CONFIG) {
        this.rejectSession(session, "first frame not CONFIG");
        return;
      }
      let cfg;
      try {
        cfg = decodeConfigPayload(frame);
      } catch (err) {
        this.rejectSession(session, `config invalid: ${(err as Error).message}`);
        return;
      }
      if (cfg.deviceId !== this.opts.deviceId) {
        this.rejectSession(session, "deviceId mismatch");
        return;
      }
      if (cfg.sessionToken !== this.opts.token) {
        this.rejectSession(session, "sessionToken mismatch");
        return;
      }
      if (session.configTimer !== null) {
        clearTimeout(session.configTimer);
        session.configTimer = null;
      }
      session.configOk = true;
      this.stats_.sessionsAccepted++;
      this.log(`session accepted (deviceId=${cfg.deviceId}, protocol=${cfg.protocol})`);
      this.handlers.onSession?.({ connected: true });
      return;
    }

    // sequence 连续性诊断(同 generation 内应逐帧 +1)
    if (frame.generation === session.lastSeqGen && session.lastSeq > 0 &&
        frame.sequence !== ((session.lastSeq + 1) >>> 0)) {
      this.stats_.seqGaps++;
      this.log(`seq gap: gen=${frame.generation} ${session.lastSeq} -> ${frame.sequence}`);
    }
    session.lastSeq = frame.sequence;
    session.lastSeqGen = frame.generation;

    switch (frame.type) {
      case FRAME_TYPE.AUDIO: {
        const backlog = this.dispatchAudio(frame);
        if (typeof backlog === "number" && backlog > (this.opts.overflowMs ?? BRIDGE_RECEIVE_OVERFLOW_MS)) {
          // §4.4:接收侧 PCM 积压超上限 → 交给实现方「裁旧保新」,**不断连**。
          // 2026-11-03(240 实证):旧行为 socket.destroy() ⇒ 换代 rehost ⇒ 新流重锚 +
          // 另一轮积压,反而把一次换曲抖动放大成 16s 断连;积压本质是「发得慢」,
          // 丢最旧的一段即可追上,断链没有收益。
          this.stats_.overflows++;
          this.log(`overflow: backlog=${Math.round(backlog)}ms (trim oldest, keep session)`);
          this.handlers.onOverflow?.(backlog);
        }
        return;
      }
      case FRAME_TYPE.ANCHOR: {
        this.handlers.onGroupBase?.(frame.generation, frame.tsUs);
        return;
      }
      case FRAME_TYPE.BOUNDARY: {
        let reason: string;
        try {
          reason = decodeBoundaryReason(frame);
        } catch (err) {
          this.rejectSession(session, `boundary invalid: ${(err as Error).message}`);
          return;
        }
        this.handlers.onBoundary?.(frame.generation, reason);
        return;
      }
      case FRAME_TYPE.HEARTBEAT:
        this.handlers.onHeartbeat?.(frame.generation, frame.sequence, (frame.flags & FRAME_FLAG_PAUSED) !== 0);
        return;
      case FRAME_TYPE.STATS:
        return; // Phase 2 只透传计数,不解析
      default:
        this.rejectSession(session, `unknown frame type ${frame.type}`);
    }
  }

  /** AUDIO 分发:优先外部 onAudio;否则落盘模式;两者皆无则计数丢弃。 */
  /** 过期帧：落后墙钟超过该值就不再往设备喂（只丢自己，不影响其他设备）。 */
  private lateDropped = 0;
  private lateLogAtUs = 0n;

  private dispatchAudio(frame: BridgeFrame): number | void {
    // 播放器侧护栏（2026-11-23 隔离改造 S5a）：绝不把「过去的内容」投给设备。
    // 父侧广播/水位一旦漂移，这里会把过期帧拦在自己这一台，避免
    // 「喂过去的内容 ⇒ 设备全判 late ⇒ 队列 0 ⇒ 静音垫片」的连锁（真机实测 19 分钟无声）。
    const nowT = nowUs();
    // 只在隔离模式启用（开关关闭时与改造前完全一致；旧路径/单测不受影响）
    if (playerIsolationEnabled() && isStaleFrame(frame.tsUs, nowT)) {
      this.lateDropped += 1;
      if (nowT - this.lateLogAtUs > 2_000_000n) {
        this.lateLogAtUs = nowT;
        this.log(
          `late-drop dev=${this.opts.deviceId} gen=${frame.generation} 落后墙钟 ${Number(nowT - frame.tsUs) / 1000}ms（累计 ${this.lateDropped} 帧）`,
        );
      }
      return 0;
    }
    if (this.handlers.onAudio) {
      return this.handlers.onAudio({
        tsUs: frame.tsUs,
        generation: frame.generation,
        sequence: frame.sequence,
        payload: frame.payload,
      });
    }
    if (this.dumpStream) return this.dumpPipeline(frame);
    return 0;
  }

  /** 落盘模式:48k s16le →(按协议速率)重采样 → s16le 追加写文件。 */
  private dumpPipeline(frame: BridgeFrame): number {
    if (this.dumpResampler === undefined) {
      const outRate = PROTOCOL_CAPS[this.opts.protocol].rate;
      this.dumpResampler = outRate === SENDSPIN_RATE
        ? null
        : new PolyphaseResampler(SENDSPIN_RATE, outRate, 2);
    }
    const s16 = new Int16Array(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength >> 1);
    const f32 = pcmS16ToFloat(s16);
    const out = this.dumpResampler ? this.dumpResampler.process(f32) : f32;
    const outS16 = floatToPcmS16(out);
    if (outS16.length > 0) {
      this.dumpStream?.write(Buffer.from(outS16.buffer, outS16.byteOffset, outS16.byteLength));
    }
    return 0; // 落盘不积压
  }

  /** 两级断帧检测(2026-11-26,对齐 MA「断帧 != 传输死亡」)。
   *
   *  一级 `stallAfterMs`(2s):只告警 + 通知 `fatal:false`。此刻设备侧缓冲还够播,
   *  上游通常马上补帧 —— 断流重连反而制造 2~5s 真空。
   *  二级 `stallFatalMs`(15s):真的死了,通知 `fatal:true` 让上层重建会话。
   *  收帧即复位两级标志(handleFrame),所以「抖动→恢复→再抖」每次都重新计时。 */
  private checkStalls(): void {
    const warnUs = BigInt(this.opts.stallAfterMs ?? BRIDGE_STALL_NO_FRAME_MS) * 1000n;
    const fatalUs = BigInt(this.opts.stallFatalMs ?? BRIDGE_STALL_FATAL_MS) * 1000n;
    const now = nowUs();
    for (const s of this.sessions) {
      if (!s.configOk || s.stallFatal) continue;
      const silentUs = now - s.lastFrameUs;
      if (silentUs <= warnUs) {
        s.stallActive = false;
        continue;
      }
      if (!s.stallActive) {
        s.stallActive = true;
        this.stats_.stalls++;
        this.log(`stall: no frame for ${Number(warnUs / 1000n)}ms(保持链路,等数据回来)`);
        this.handlers.onStall?.({ fatal: false, silentMs: Number(silentUs / 1000n) });
      }
      if (silentUs > fatalUs) {
        s.stallFatal = true;
        this.log(`stall fatal: no frame for ${Number(silentUs / 1000n)}ms ⇒ 判链路死亡`);
        this.handlers.onStall?.({ fatal: true, silentMs: Number(silentUs / 1000n) });
      }
    }
  }

  private rejectSession(session: BridgeSession, reason: string): void {
    this.stats_.rejected++;
    this.log(`session rejected: ${reason}`);
    this.handlers.onSession?.({ connected: false, reason });
    if (session.configTimer !== null) {
      clearTimeout(session.configTimer);
      session.configTimer = null;
    }
    session.socket.destroy();
  }

  private onSessionClose(session: BridgeSession): void {
    if (session.configTimer !== null) {
      clearTimeout(session.configTimer);
      session.configTimer = null;
    }
    this.sessions.delete(session);
    if (session.configOk) this.handlers.onSession?.({ connected: false, reason: "closed" });
  }
}

// ---------------------------------------------------------------------------
// 独立进程入口(手工/soak;env 见 scripts/bridge-soak-child.ts)
// ---------------------------------------------------------------------------

/** 以环境变量启动 bridge server:MFAB_DEVICE_ID / MFAB_TOKEN / MFAB_SOCKET_PATH /
 *  MFAB_PROTOCOL / MFAB_DUMP_PATH。SIGINT/SIGTERM 优雅退出。 */
const log = createLogger("bridge-server");
export async function runBridgeServerMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const deviceId = env.MFAB_DEVICE_ID ?? "";
  const token = env.MFAB_TOKEN ?? "";
  const protocol = (env.MFAB_PROTOCOL ?? "raop") as BridgeProtocol;
  const socketPath = env.MFAB_SOCKET_PATH || bridgeSocketPath(deviceId, token);
  const server = new BridgeServer(
    { deviceId, token, protocol, dumpPath: env.MFAB_DUMP_PATH || undefined },
    {
      log: (...args: unknown[]) => log.info(args.map((a) => String(a)).join(" ")),
      onSession: (ev) => log.info("会话连接状态变化", { connected: ev.connected, reason: ev.reason || undefined }),
      onStall: () => log.warn("2s 未收到帧，判定停滞"),
      onOverflow: (ms) => log.warn("接收缓冲溢出，裁旧保新", { ms: Math.round(ms) }),
    },
  );
  await server.listen(socketPath);
  log.info("桥服务就绪", { socket: socketPath, protocol, dump: env.MFAB_DUMP_PATH ?? "-" });
  const stop = (): void => {
    void server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
