// 短时「设备停读/零窗口」事件埋点（2026-11-30 现场驱动）。
//
// 背景：14:47:30 与 14:49:22 ESP32 各出现一次 1.4~1.7s 的 TCP 零窗口
// （抓包：设备持续回 win=0，服务端发不出去，窗口恢复后一次性补发 ~300 包/s）。
// 既有 sinkHealth 只看 10s 窗、连续 3 窗（30s）才判 stalled，抓不到这种短事件。
//
// 只读 `ws.bufferedAmount`（发送侧排队字节），不做任何流操作：
//   - >= ENTER_BYTES 开始一次；持续 >= MIN_MS 才记事件（更短的过冲不算）；
//   - 回落到 <= EXIT_BYTES 结束，记录时长与峰值；
//   - 采样 200ms，时长精度 ±200ms。
// 起播预填充/建连宽限由调用方通过 isArmed 抑制（见 server.ts sampleSinkHealth 同款条件），
// 否则正常灌水位会被误记为停读。

export const SEND_STALL_ENTER_BYTES = 32_000;
export const SEND_STALL_EXIT_BYTES = 16_000;
export const SEND_STALL_MIN_MS = 400;
export const SEND_STALL_SAMPLE_MS = 200;

export interface SendStallEpisode {
  durMs: number;
  peakBytes: number;
}

export interface SendStallOptions {
  sampleMs?: number;
  now?: () => number;
  isArmed?: () => boolean;
}

export class SendStallMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sinceMs = -1; // -1 = 不在事件中（0 是合法时刻，不能当哨兵）
  private peak = 0;
  private readonly sampleMs: number;
  private readonly now: () => number;
  private readonly isArmed: () => boolean;

  constructor(
    private readonly readBuffered: () => number,
    private readonly onEpisode: (e: SendStallEpisode) => void,
    opts: SendStallOptions = {},
  ) {
    this.sampleMs = opts.sampleMs ?? SEND_STALL_SAMPLE_MS;
    this.now = opts.now ?? Date.now;
    this.isArmed = opts.isArmed ?? (() => true);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample(), this.sampleMs);
    this.timer.unref?.();
  }

  /** 停采集；未收口的事件直接丢弃（断连场景，时长无意义）。 */
  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.sinceMs = -1;
    this.peak = 0;
  }

  /** 纯采样入口（测试直接调用，不依赖定时器）。 */
  sample(): void {
    if (!this.isArmed()) { this.sinceMs = -1; this.peak = 0; return; }
    const b = Number(this.readBuffered()) || 0;
    const t = this.now();
    if (this.sinceMs < 0) {
      if (b >= SEND_STALL_ENTER_BYTES) { this.sinceMs = t; this.peak = b; }
      return;
    }
    if (b > this.peak) this.peak = b;
    if (b <= SEND_STALL_EXIT_BYTES) {
      const durMs = Math.max(0, t - this.sinceMs);
      const peakBytes = this.peak;
      this.sinceMs = -1;
      this.peak = 0;
      if (durMs >= SEND_STALL_MIN_MS) this.onEpisode({ durMs, peakBytes });
    }
  }
}
