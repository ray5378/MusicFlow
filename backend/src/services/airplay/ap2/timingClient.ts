// ==================== event/timing 通道保活 + NTP 请求（Phase 6b 批 3）====================
//
// 对端 ap2/connections/event.py EventGeneric：TCP accept 后**纯排水**（收到即丢）。
// sender 职责：
//   - SETUP（session）响应 eventPort、SETUP（stream）响应含 timingPort（NTP 模式）
//     —— 两条 TCP 连接必须建立并保活（bed accept() 只收一个连接，断开不重收）。
//   - timing 连接上周期写 NTP 请求报文（32B RAOP timing 形态），并解析对端应答：
//     [8..15]=origin（回显我方发送时刻）、[16..23]=receive、[24..31]=transmit。
//     offset=((T2−T1)+(T3−T4))/2、rtt=(T4−T1)−(T3−T2)；超过 AP2_CLOCK_STALL_MS
//     没有任何应答（从 startNtp 或最后一次回包起算）⇒ clockStalled（对齐 cliairplay
//     AP2_CLOCK_STALL_MS=5000 的「时钟停滞」语义）。
//
// NTP 请求包（32B，经典 RAOP timing 形态，大端）：
//   [0]=0x80 [1]=0xd3 [2..3]=seq [4..7]=0
//   [8..15]  = 上次应答时间（首包 0）
//   [16..23] = 本端发送时刻（NTP 64bit：1900 纪元秒 ++ 分数）
//   [24..31] = 0（保留）
import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";

const NTP_EPOCH_OFFSET_S = 2208988800; // 1900→1970
/** 无任何时钟交换（回包）超过该时长 ⇒ 判定时钟停滞（与 cliairplay 同值）。 */
export const AP2_CLOCK_STALL_MS = 5000;

/** NTP 64bit（秒.分数）→ Unix 毫秒。 */
export function ntpToUnixMs(buf: Buffer, offset: number): number {
  const sec = buf.readUInt32BE(offset);
  const frac = buf.readUInt32BE(offset + 4);
  return (sec - NTP_EPOCH_OFFSET_S) * 1000 + (frac * 1000) / 2 ** 32;
}

export class TimingNtpError extends Error {}

/** NTP 64bit 时间戳（秒.分数）→ 8B 大端。 */
export function ntpTimestamp(nowMs: number): Buffer {
  const buf = Buffer.alloc(8);
  const sec = Math.floor(nowMs / 1000) + NTP_EPOCH_OFFSET_S;
  const frac = Math.round(((nowMs % 1000) / 1000) * 2 ** 32);
  buf.writeUInt32BE(sec >>> 0, 0);
  buf.writeUInt32BE(frac >>> 0, 4);
  return buf;
}

/** 构造 32B NTP timing 请求。 */
export function buildNtpRequest(seq: number, lastReplyTs: Buffer, nowMs: number): Buffer {
  if (lastReplyTs.length !== 8) throw new TimingNtpError("lastReplyTs 必须 8B");
  const pkt = Buffer.alloc(32);
  pkt[0] = 0x80;
  pkt[1] = 0xd3; // timing 请求（经典 RAOP 形态）
  pkt.writeUInt16BE(seq & 0xffff, 2);
  lastReplyTs.copy(pkt, 8);
  ntpTimestamp(nowMs).copy(pkt, 16);
  return pkt;
}

/** 单条 TCP 通道：连接、保活、断线重连（指数退避封顶 2s）。
 *  `onData` 缺省 = 纯排水（event 通道）；timing 通道注入解析回调。 */
class DrainChannel extends EventEmitter {
  constructor(private readonly onData?: (chunk: Buffer) => void) {
    super();
  }

  private socket: Socket | null = null;
  /** 在途 dial 的 socket（connect 回调未到之前）。destroy() 必须一并销毁，
   *  否则会漏一条 TCP，且回调随后把 socket 落成 ⇒ connected 被置回 true。 */
  private pending: Socket | null = null;
  private host = "";
  private port = 0;
  private closed = false;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  async connect(host: string, port: number): Promise<void> {
    this.host = host;
    this.port = port;
    this.closed = false;
    await this.dial();
  }

  private dial(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const s = createConnection({ host: this.host, port: this.port }, () => {
        // destroy() 可能抢在 connect 回调之前发生：此时不得落成 socket，
        // 也不得注册 close ⇒ 不重连；更不得把 connected 置回 true。
        if (this.closed || this.pending !== s) {
          s.destroy();
          settle(); // 已收敛，resolve 以免调用方 await 挂死
          return;
        }
        this.pending = null;
        this.retry = 0;
        this.socket = s;
        s.on("data", (chunk: Buffer) => {
          this.onData?.(chunk);
        });
        s.on("close", () => this.scheduleReconnect());
        s.on("error", () => {
          /* close 会跟随触发 */
        });
        settle();
      });
      this.pending = s;
      s.once("error", (e: Error) => {
        if (this.pending === s) this.pending = null;
        // 已 destroy：收敛（不上抛，也不重连）
        if (this.closed) settle();
        else {
          settled = true;
          reject(e);
        }
      });
      s.once("close", () => {
        // destroy() 在途时：socket 既不触发 connect 也不报错，只触发 close
        // ⇒ 必须在这里兜底，否则 dial() 的 promise 永不 settle（调用方 await 挂死）。
        if (this.closed) settle();
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.socket = null;
    const delay = Math.min(2000, 100 * 2 ** this.retry++);
    this.timer = setTimeout(() => {
      this.dial().catch(() => this.scheduleReconnect());
    }, delay);
  }

  /** 写报文（未连接则丢弃本包，重连在后台进行）。 */
  write(pkt: Buffer): void {
    this.socket?.write(pkt);
  }

  destroy(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.destroy();
    this.socket = null;
    this.pending?.destroy(); // 在途 dial：一并销毁，杜绝漏一条 TCP
    this.pending = null;
  }

  get connected(): boolean {
    return this.socket !== null;
  }
}

/** event + timing 双通道管理：SETUP 后 connect()，之后 startNtp() 周期发请求。 */
export class EventTimingChannels {
  private readonly event = new DrainChannel();
  private readonly timing = new DrainChannel((chunk) => this.onTimingData(chunk));
  private ntpTimer: ReturnType<typeof setInterval> | null = null;
  private ntpSeq = 0;
  private readonly lastReply = Buffer.alloc(8);
  /** timing 通道残留的半个 NTP 报文（TCP 可能拆包/粘包）。 */
  private rxBuf: Buffer = Buffer.alloc(0);
  /** 最近一次发出 NTP 请求的本端时刻（offset/rtt 的 T1）。 */
  private lastSentAtMs = 0;
  /** 最近一次收到 NTP 回包的本端时刻（0 = 从未收到）。 */
  private lastReplyAtMs = 0;
  /** 时钟偏移估计（ms；正 = 对端时钟领先）。 */
  private offsetMs: number | null = null;
  /** 最近一次往返时延（ms）。 */
  private rttMs: number | null = null;
  /** startNtp 起始时刻（从未收到回包时，停滞窗口从这里起算）。 */
  private ntpStartedAtMs = 0;

  /** 建立两条 TCP（eventPort 来自 session SETUP 响应、timingPort 为我们声明的 NTP 端口）。 */
  async connect(host: string, opts: { eventPort: number; timingPort: number }): Promise<void> {
    await Promise.all([
      this.event.connect(host, opts.eventPort),
      this.timing.connect(host, opts.timingPort),
    ]);
  }

  /** 周期发 NTP 请求（默认 1s，与 cliairplay 节奏同量级）。 */
  startNtp(intervalMs = 1000): void {
    if (this.ntpTimer) return;
    if (this.ntpStartedAtMs === 0) this.ntpStartedAtMs = Date.now();
    this.ntpTimer = setInterval(() => {
      this.lastSentAtMs = Date.now();
      this.timing.write(buildNtpRequest(this.ntpSeq++, this.lastReply, this.lastSentAtMs));
    }, intervalMs);
    this.ntpTimer.unref?.();
  }

  stopNtp(): void {
    if (this.ntpTimer) clearInterval(this.ntpTimer);
    this.ntpTimer = null;
  }

  destroy(): void {
    this.stopNtp();
    this.event.destroy();
    this.timing.destroy();
  }

  get ntpConnected(): boolean {
    return this.timing.connected;
  }

  /** 最近一次 NTP 回包的本端时刻（0 = 尚未收到）。 */
  get lastNtpReplyAtMs(): number {
    return this.lastReplyAtMs;
  }

  /** 时钟偏移（ms；null = 尚无有效回包）。 */
  get clockOffsetMs(): number | null {
    return this.offsetMs;
  }

  /** 最近往返时延（ms；null = 尚无有效回包）。 */
  get clockRttMs(): number | null {
    return this.rttMs;
  }

  /** 是否开启过 NTP 轮询。 */
  get ntpActive(): boolean {
    return this.ntpStartedAtMs > 0;
  }

  /** 时钟停滞：NTP 已启动，且距最近回包（无回包则从启动时刻起）超过 5s。 */
  get clockStalled(): boolean {
    if (!this.ntpActive) return false;
    const since = this.lastReplyAtMs > 0 ? this.lastReplyAtMs : this.ntpStartedAtMs;
    return Date.now() - since > AP2_CLOCK_STALL_MS;
  }

  /** timing 通道原始字节 → 按 32B 切包解析（残留留到下次补齐）。 */
  private onTimingData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 32) {
      const pkt = Buffer.from(this.rxBuf.subarray(0, 32));
      this.rxBuf = this.rxBuf.subarray(32);
      this.consumeNtpReply(pkt);
    }
  }

  /** 解析一条 NTP 应答：记录 offset/rtt/最近回包时间，并缓存 origin 供下一包回显。 */
  private consumeNtpReply(pkt: Buffer): void {
    const nowMs = Date.now();
    const receiveMs = ntpToUnixMs(pkt, 16);
    const transmitMs = ntpToUnixMs(pkt, 24);
    // 全零 / 明显无效（1900 纪元附近）视为噪声，不刷新「最近回包」。
    if (receiveMs <= 0 || transmitMs <= 0) return;
    if (this.lastSentAtMs > 0) {
      this.offsetMs = ((receiveMs - this.lastSentAtMs) + (transmitMs - nowMs)) / 2;
      this.rttMs = (nowMs - this.lastSentAtMs) - (transmitMs - receiveMs);
    }
    this.lastReplyAtMs = nowMs;
    pkt.copy(this.lastReply, 8, 24, 32); // 下一包 origin 回显对端 transmit
  }
}
