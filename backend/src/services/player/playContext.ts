// ==================== 播放上下文 v2(阶段 5.3) ====================
//
// 背景:playMedia 曾是 6 个位置参数(item, baseUrl, startMs?, bridge?, opts?),
// 其中协议私有提示只有各协议自己消费,新协议只能"忽略"。阶段 5.3 把这些提示收进
// 一个上下文对象,协议实现按需取用,**核心不读 hints**。
//
// v1 → v2 兼容策略(**只增不删**):
//   - v1 调用方仍可传 `playMedia(item, baseUrl, startMs, opts)`(字符串);
//   - v2 调用方可传 `playMedia(item, ctx)`(PlayContext);
//   - 本文件的 normalizePlayContext 即 v1 适配器,两者都归一成同一份三元组,
//     协议实现体无需感知调用方用的是哪一版。
//
// 2026-12-11(MA-Only 收尾):native 时代的 `bridge`(桥接 socket 规格,原
// services/sendspin/bridgeAttach.ts 的 BridgeSocketSpec)整链删除 —— 它没有任何
// 生产者(唯一调用点显式传 undefined),归一后也没有任何协议实现读取,
// MA 模式下桥由 MA 自己建立,本进程不参与。

import type { QueueItem } from "./types.js";

export const PLAYER_CONTRACT_VERSION = 2;

/** v1 的 opts 形状(保留,并作为 v2 flags/hints 的落地形态)。 */
export interface PlayMediaOptions {
  /** 仅用户手动 next/prev(切歌来源提示)。 */
  manual?: boolean;
  /** 队列下一首 songId(仅提示)。 */
  nextSongId?: string;
  /** 主进程已裁决的可播源行 id(协议实现可跳过二次探测)。 */
  resolvedRowId?: string;
  /** 倍速(0.75~2)。缺省 = 各协议读自己的注册表。 */
  speed?: number;
  /**
   * MA 预灌：紧随当前曲之后、要垫在 MA 队列里的后续曲目（**仅 MA 协议消费**，
   * 其它协议忽略）。
   *
   * 目的：让 MA 的队列永不空 —— MA 的 queue 空了就会 `End of queue reached` 并
   * 销毁 AirPlay 桥，新歌投进去只能走冷启动 `Bridge protocol started`；队列里只要
   * 还有未播的歌，flow 就活着、桥就活着，MF 再投歌时是 `Bridge protocol resumed`。
   * 240 实测（2026-12-10，同组内）：队列有垫底 → 切歌 RTP 静默 **291ms**；
   * 队列空 → **11.2~11.9s**（40 倍）。见 docs/切歌静默-修复方案.md §4.6。
   *
   * 只传**当前曲之后**的项（不含当前曲）：MA 侧用 `REPLACE_NEXT` 把它们插到
   * `cur_index + 1` 之后并清掉旧尾部，当前曲与正在播的桥都不受影响。
   */
  preloadItems?: QueueItem[];
  /**
   * 当前曲起播前裁决为「未知即放行 / 宽容尾巴」时置真（**仅 MA 协议消费**）：
   * 不预灌后续曲目，并用 REPLACE 清空 MA 队列尾部，只留当前曲。
   *
   * 为什么：当前曲实际可能出流失败（membuf 404 / MA 判不可播），若同一条
   * play_media 里还垫着下一首，MA 会自己跳到下一首继续播，而 MF 的队列游标/前端
   * 仍停在当前曲 ⇒ 「显示 A、出声 B」（2026-12-22 240 全屋《黄梅戏》/《喜欢你》）。
   */
  isolateCurrent?: boolean;
  /**
   * 整队切换（用户点了新歌单 / 新队列）时置真（**仅 MA 协议消费**）：
   * MA 侧在起播前先清空旧队列与音频缓存（`player_queues/clear skip_stop`），
   * 再 `play_media` 在空队列上从第 0 项起播。
   *
   * 为什么：MA 的 `play` 语义是插到 `committed_index + 1` 并播放新项，不会动旧队列项；
   * 旧队列项及其 PCM 缓冲 / 旧 flow 会话仍留在 MF-MA 里，切换队列时可能继续出旧歌
   * （2026-12-22 240 全屋：显示新队列首曲、出声旧曲，第一首播完切歌后才恢复）。
   * 只在 `QueueController.playFrom` 首次起播传；自动续播 / 上一首 / 下一首 / 跳播
   * 不传（那些必须保留 MA 队列里的预灌项与正在播的流）。
   */
  queueSwitch?: boolean;
}

/** 播放上下文 v2。除 `baseUrl` 外全部可选;`hints` 仅供**协议插件自己**读取,
 *  核心不得读取(避免变成协议私有逃生门的垃圾桶)。 */
export interface PlayContext {
  baseUrl?: string;
  /** 起播起点(毫秒)。 */
  startMs?: number;
  /** 本次显式倍速(优先于协议注册表)。 */
  speed?: number;
  flags?: { manual?: boolean };
  /** 协议私有提示:键名由协议自定义。 */
  hints?: Record<string, unknown>;
  /** v1 兼容位:老调用方把协议私有参数装在这里一起传。 */
  opts?: PlayMediaOptions;
}

export interface NormalizedPlayArgs {
  baseUrl: string;
  startMs: number;
  speed?: number;
  opts?: PlayMediaOptions;
}

/**
 * v1 适配器:把「字符串 baseUrl + 位置参数」或「PlayContext」统一归一成
 * 实现侧使用的三元组。协议实现只需在 playMedia 顶部调用一次。
 */
export function normalizePlayContext(
  baseUrlOrCtx: string | PlayContext | undefined,
  startMs?: number,
  opts?: PlayMediaOptions,
): NormalizedPlayArgs {
  const ctx = typeof baseUrlOrCtx === "string" ? undefined : baseUrlOrCtx;
  const baseUrl = typeof baseUrlOrCtx === "string" ? baseUrlOrCtx : (ctx?.baseUrl ?? "");
  const merged: PlayMediaOptions = { ...(ctx?.opts ?? {}), ...(opts ?? {}) };
  if (ctx?.flags?.manual !== undefined) merged.manual = ctx.flags.manual;
  const speed = ctx?.speed ?? merged.speed;
  return {
    baseUrl,
    startMs: ctx?.startMs ?? startMs ?? 0,
    ...(speed !== undefined ? { speed } : {}),
    ...(Object.keys(merged).length ? { opts: merged } : {}),
  };
}
