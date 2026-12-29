// HAOS 自动保存队列(纯逻辑):300ms 防抖、单飞行请求、再次变更自动补发、
// 冲突(409)后阻塞自动保存直到重新加载、失败保留 pending 可手动重试。
import type { HaosDashboard } from "./types";

export interface SavePayload {
  version: number;
  dashboard: HaosDashboard;
}

export type SaveOutcome =
  | { ok: true; version: number }
  | { ok: false; conflict: true; currentVersion?: number }
  | { ok: false; conflict?: false; error: string };

export type SaveState = "idle" | "saving" | "saved" | "error";

export interface SaveQueueOptions {
  /** 防抖毫秒数,默认 300 */
  delayMs?: number;
  getVersion: () => number;
  getDashboard: () => HaosDashboard;
  /** 真正执行保存(由调用方注入 HTTP;队列不关心实现) */
  save: (payload: SavePayload) => Promise<SaveOutcome>;
  onState?: (state: SaveState, info?: { conflict?: boolean; currentVersion?: number; error?: string }) => void;
  onVersion?: (version: number) => void;
}

export class SaveQueue {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private running: Promise<void> | null = null;
  private blocked = false;
  private delayMs: number;

  constructor(private opts: SaveQueueOptions) {
    this.delayMs = opts.delayMs ?? 300;
  }

  /** 标记有改动 → 防抖后触发保存。冲突阻塞期间忽略。 */
  schedule(): void {
    if (this.blocked) return;
    this.pending = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  /** 立即落盘(等待当前/后续保存完成)。 */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.blocked) return;
    if (this.running) {
      await this.running;
      if (this.pending && !this.blocked) return this.flush();
      return;
    }
    if (!this.pending) return;
    const run = (async () => {
      while (this.pending && !this.blocked) {
        this.pending = false;
        this.opts.onState?.("saving");
        let outcome: SaveOutcome;
        try {
          outcome = await this.opts.save({ version: this.opts.getVersion(), dashboard: this.opts.getDashboard() });
        } catch (e: any) {
          outcome = { ok: false, error: String(e?.message || e) };
        }
        if (outcome.ok) {
          this.opts.onVersion?.(outcome.version);
          this.opts.onState?.("saved");
        } else if (outcome.conflict) {
          this.blocked = true;
          this.pending = false;
          this.opts.onState?.("error", { conflict: true, currentVersion: outcome.currentVersion });
          return;
        } else {
          this.pending = false;
          this.opts.onState?.("error", { error: outcome.error });
          return;
        }
      }
    })();
    this.running = run;
    try {
      await run;
    } finally {
      this.running = null;
    }
  }

  /** 保存失败后手动重试。 */
  retry(): Promise<void> {
    if (this.blocked) return Promise.resolve();
    this.pending = true;
    return this.flush();
  }

  /** 重新加载仪表板后解除冲突阻塞并丢弃排队中的保存。 */
  reset(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = false;
    this.blocked = false;
  }

  /** 仅解除冲突阻塞(不自动重发)。 */
  unblock(): void {
    this.blocked = false;
  }

  isBlocked(): boolean {
    return this.blocked;
  }

  hasPending(): boolean {
    return this.pending || !!this.timer || !!this.running;
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = false;
  }
}
