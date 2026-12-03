/** sendspin 侧桥成员(AirPlay 桥接 Phase 2,spec §4.1/§4.2/§4.4)。
 *
 *  职责:持有 BridgeSource(有界队列/水位/退避重连),负责 socket 会合的
 *  CONFIG 握手、心跳、generation 管理与统计。
 *  - 连接建立后发送端先发 CONFIG(§4.1),接收端校验 deviceId/sessionToken;
 *  - generation 变更(组泵 seek/track/rehost,Phase 3 由 streamEngine 通知)时
 *    清旧代次队列并发 BOUNDARY(§4.4);
 *  - 断连重连成功后本地自增 generation 并发 BOUNDARY{rehost}(§4.4「重连成功
 *    发新 generation」,airplay 侧重新锚定);
 *  - 统计 droppedFrames 恒 0 —— 禁止丢最旧帧,宁断不错位。
 *
 *  Phase 2 不接组泵:由测试/soak 脚本直接 pushAudio;Phase 3 由 streamPump 接入。
 */

import net from "node:net";

import {
  FrameSequencer,
  encodeAnchor,
  encodeAudio,
  encodeBoundary,
  encodeConfig,
  encodeHeartbeat,
  type BridgeBoundaryReason,
  type BridgeConfigPayload,
} from "../airplay/bridgeChannel.js";
import { BridgeSource, type BridgeLinkState, type BridgeSocketLike } from "../airplay/bridgeSource.js";
import {
  BRIDGE_HEARTBEAT_INTERVAL_MS,
  SENDSPIN_RATE,
  bridgePcmBytesPerSec,
  bridgePcmFormat,
  type BridgePcmFormat,
  type BridgeProtocol,
} from "../airplay/rates.js";
import { BRIDGE_TRACK_KEEP_QUEUE_ENABLED } from "./constants.js";

/** 泵空闲判定阈值:距上次 pushAudio 超过该时长视为「泵未在跑」(内容尾/过渡期)。
 *  播中桥投递最大间隔是 250ms 补投 tick,远低于该值;内容尾 teardown(rebase 等)
 *  实测可达 ~3s,故取 5s。过渡期 closed(对端终态回收)不进 5s/30s 退避、立即
 *  重连(修法②a)—— 此前切歌后最长要等 30s 退避才重连,45s 无声 worst path
 *  的主要成分即在此。 */
const BRIDGE_PUMP_IDLE_MS = 5000;

export interface BridgeMemberStats {
  state: BridgeLinkState;
  generation: number;
  queuedBytes: number;
  /** 峰值排队毫秒数(48k 口径,MIN-05)。 */
  maxQueueMs: number;
  sentFrames: number;
  /** 恒 0:禁止丢最旧帧(宁断不错位),用例钉住。 */
  droppedFrames: number;
  reconnects: number;
  /** [P1-05] 连续非 live 时长(ms;0 = live/未启动)。 */
  downMs: number;
  /** [P1-05] 是否已上报 permanent-loss(socket 文件消失,重连注定失败)。 */
  permanentLoss: boolean;
}

export interface BridgeMemberOpts {
  deviceId: string;
  socketPath: string;
  token: string;
  protocol: BridgeProtocol;
  /** 心跳间隔(默认 1s,须显著小于接收端 2s stall 阈值)。 */
  heartbeatMs?: number;
  /** 重连退避注入(测试确定性);缺省 = 5s/30s ±20% 抖动。 */
  backoffDelayMs?: (attempt: number) => number;
  /** 泵空闲判定阈值(测试注入;默认 5000ms,见 BRIDGE_PUMP_IDLE_MS):
   *  距上次 pushAudio 超过该值(或组泵暂停中)视为泵未在跑,closed 即时重连。 */
  pumpIdleMs?: number;
  /** 定时器注入(测试)。 */
  schedule?: (fn: () => void, ms: number) => () => void;
  highWaterMs?: number;
  hardCapMs?: number;
  /** PCM 载体;缺省 = `bridgePcmFormat()`(hires 开关 ⇒ s24le)。 */
  pcmFormat?: BridgePcmFormat;
  onStateChange?: (state: BridgeLinkState, info?: { reason?: string }) => void;
  onBackpressure?: (queuedMs: number) => void;
  onHardCapStall?: () => void;
  log?: (...args: unknown[]) => void;
}

export class BridgeMember {
  readonly source: BridgeSource;
  private readonly opts: BridgeMemberOpts;
  private readonly seq = new FrameSequencer();
  private readonly heartbeatMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private gen = 0;
  private everConnected = false;
  /** 最近一次 pushAudio 时刻(Date.now 口径);泵空闲判定用。 */
  private lastPushAtMs = 0;
  private readonly pumpIdleMs: number;
  /** PCM 载体(与 CONFIG/接收端一致;影响 queuedMs 的 B/s 口径)。 */
  readonly pcmFormat: BridgePcmFormat;
  /** 组泵暂停指示(Phase 5 §5.4):经 HEARTBEAT flags bit1 下发,airplay 侧据此
   *  冻结推流(不写静音/不计 latePackets),区别于链路死亡 stalled。 */
  private pausedForBridge = false;
  /** [P1-05 死成员淘汰] 首次离开 live 的时刻(0 = 当前 live/未启动);主进程
   *  watchdog 据此判定「连续非 live 超时」。 */
  private downSinceMs = 0;
  /** [P1-05] 是否已上报 permanent-loss(ENOENT 连败,socket 文件消失,重连注定失败)。 */
  private permanentLossFlag = false;

  constructor(opts: BridgeMemberOpts) {
    this.opts = opts;
    this.heartbeatMs = opts.heartbeatMs ?? BRIDGE_HEARTBEAT_INTERVAL_MS;
    this.pumpIdleMs = opts.pumpIdleMs ?? BRIDGE_PUMP_IDLE_MS;
    this.pcmFormat = opts.pcmFormat ?? bridgePcmFormat();
    this.source = new BridgeSource({
      // 修法②a:泵未在跑(组泵暂停中 / 距上次 pushAudio 超阈值)的过渡期 closed
      // 是终态回收而非故障 → 本次重连 0ms,不进 5s/30s 退避。
      immediateReconnectOnClosed: () =>
        this.pausedForBridge || Date.now() - this.lastPushAtMs > this.pumpIdleMs,
      connect: () => this.connectTcp(),
      onConnected: (sock) => this.onConnected(sock),
      // [P1-05] 在主进程可观测的健康度上包一层:记录「连续非 live 起点」与
      // permanent-loss 标记,供 watchdog 淘汰死成员;不改变原有回调语义。
      onStateChange: (state, info) => {
        if (state === "live" || state === "idle") {
          this.downSinceMs = 0;
          this.permanentLossFlag = false;
        } else {
          if (this.downSinceMs === 0) this.downSinceMs = Date.now();
          if (info?.reason?.startsWith("permanent-loss")) this.permanentLossFlag = true;
        }
        this.opts.onStateChange?.(state, info);
      },
      onBackpressure: opts.onBackpressure,
      onHardCap: opts.onHardCapStall,
      backoffDelayMs: opts.backoffDelayMs,
      schedule: opts.schedule,
      highWaterMs: opts.highWaterMs,
      hardCapMs: opts.hardCapMs,
      bytesPerSec: bridgePcmBytesPerSec(this.pcmFormat),
      log: opts.log,
    });
  }

  get deviceId(): string {
    return this.opts.deviceId;
  }

  get generation(): number {
    return this.gen;
  }

  /** 启动连接(带退避重连)与心跳。 */
  start(): void {
    this.source.start();
    if (this.heartbeatTimer === null && this.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
  }

  /** 停止心跳与连接。 */
  stop(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.source.stop();
  }

  /** 组泵/测试入口:入队一帧 48k PCM(载体见 `pcmFormat`;立即返回,不阻塞泵)。 */
  pushAudio(pcm: Uint8Array, tsUs: bigint): void {
    this.lastPushAtMs = Date.now();
    this.source.enqueue(encodeAudio(this.seq.generation, this.seq.take(), tsUs, pcm));
  }

  /** streamEngine 通知流代次(§4.3,Phase 3 接入):清旧代次队列并发 BOUNDARY。
   *  同值幂等(重锚分支可能对同一 generation 多次触发)。
   *  ★ S2/P2(2026-11-02):`reason==="track"` 且保留队列开关开着时**不清**发送侧队列 ——
   *  自然换歌的旧曲尾还在队列里(airplay 侧 onBoundary 同样保留 inQueue/不 FLUSH),
   *  清了就等于把旧曲尾巴砍掉(真机 `track-keep-queue keptFrames=0`)。 */
  notifyGeneration(generation: number, reason: BridgeBoundaryReason): void {
    const gen = generation >>> 0;
    if (gen === this.gen) return;
    this.gen = gen;
    this.seq.reset(gen);
    if (!(reason === "track" && BRIDGE_TRACK_KEEP_QUEUE_ENABLED)) this.source.clearQueue();
    this.source.enqueue(encodeBoundary(gen, this.seq.take(), reason));
  }

  /** [2026-12-01 MA join] 组时间线零点(内容域 µs):由组泵在锚定新时间线时广播。
   *  桥侧据此做纯映射,不再自行选择组参考。 */
  notifyGroupBase(baseTsUs: bigint): void {
    if (baseTsUs <= 0n) return;
    this.source.enqueue(encodeAnchor(this.seq.generation, this.seq.take(), baseTsUs));
  }

  /** 不换代只发 BOUNDARY(clearPlayback → track / finishPlayback → stop,§6.2)。
   *  「BOUNDARY 不拆会话,一次 seek 发两次无害」(§4.3)—— 与 notifyGeneration 并存。 */
  sendBoundary(reason: BridgeBoundaryReason): void {
    this.source.enqueue(encodeBoundary(this.seq.generation, this.seq.take(), reason));
  }

  stats(): BridgeMemberStats {
    const s = this.source.stats();
    return {
      state: s.state,
      generation: this.gen,
      queuedBytes: s.queuedBytes,
      maxQueueMs: s.maxQueueMs,
      sentFrames: s.sentFrames,
      droppedFrames: 0, // 禁止丢最旧帧:实现里不存在丢弃路径,用例钉住
      reconnects: s.reconnects,
      downMs: this.downSinceMs > 0 ? Date.now() - this.downSinceMs : 0,
      permanentLoss: this.permanentLossFlag,
    };
  }

  // -------------------------------------------------------------------------

  /** TCP/unix 会合连接(§4.1:airplay listen,sendspin connect)。 */
  private connectTcp(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.opts.socketPath);
      let settled = false;
      // error 监听全程在位:connect 成功前 reject,成功后交给 BridgeSource 处理
      // (保留监听避免"connect 与 destroy 竞态窗口内 error 无监听"炸进程)。
      sock.on("error", (err: Error) => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(err);
        }
      });
      sock.once("connect", () => {
        settled = true;
        resolve(sock);
      });
    });
  }

  /** 连接就绪:先发 CONFIG(§4.1);重连则发新 generation 的 BOUNDARY{rehost}。 */
  private onConnected(sock: BridgeSocketLike): void {
    const cfg: BridgeConfigPayload = {
      deviceId: this.opts.deviceId,
      protocol: this.opts.protocol,
      rate: SENDSPIN_RATE,
      channels: 2,
      format: this.pcmFormat,
      sessionToken: this.opts.token,
    };
    try {
      sock.write(encodeConfig(cfg));
    } catch (err) {
      this.opts.log?.(`bridge config write failed: ${(err as Error).message}`);
      return;
    }
    if (this.everConnected) {
      // §4.4:重连成功发新 generation,airplay 侧重新锚定;断连前的旧帧一并清掉。
      this.gen = (this.gen + 1) >>> 0;
      this.seq.reset(this.gen);
      this.source.clearQueue();
      this.source.enqueue(encodeBoundary(this.gen, this.seq.take(), "rehost"));
      this.opts.log?.(`bridge reconnected, new generation=${this.gen}`);
    }
    this.everConnected = true;
  }

  /** 组泵暂停/恢复(Phase 5 §5.4):状态变化立即直发一条带 pause 标志的心跳
   *  (不等下个 1s 周期,让 airplay 侧尽快冻结/恢复),此后周期心跳持续携带该标志。 */
  setPaused(paused: boolean): void {
    if (this.pausedForBridge === paused) return;
    this.pausedForBridge = paused;
    this.opts.log?.(`bridge pump ${paused ? "paused" : "resumed"} (generation=${this.gen})`);
    this.sendHeartbeat();
  }

  /** 待发队列深度（ms）：桥消费越快该值越小，供低缓冲自愈判断「系统无料」。 */
  get queuedMs(): number {
    return this.source.queuedMs;
  }

  get paused(): boolean {
    return this.pausedForBridge;
  }

  private sendHeartbeat(): void {
    if (this.source.state !== "live") return;
    this.source.sendNow(encodeHeartbeat(this.seq.generation, this.seq.take(), this.pausedForBridge));
  }
}
