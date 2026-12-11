// ==================== 播放上下文 v2(阶段 5.3) ====================
//
// 背景:playMedia 曾是 6 个位置参数(item, baseUrl, startMs?, bridge?, opts?),
// 其中 bridge.sockets / opts.manual / opts.nextSongId / opts.resolvedRowId 只有
// sendspin / AirPlay 消费,新协议只能"忽略"。阶段 5.3 把这些协议私有提示收进
// 一个上下文对象,协议实现按需取用,**核心不读 hints**。
//
// 兼容策略(契约 v1 → v2,**只增不删**):
//   - v1 调用方仍可传 `playMedia(item, baseUrl, startMs, bridge, opts)`(字符串);
//   - v2 调用方可传 `playMedia(item, ctx)`(PlayContext);
//   - 本文件的 normalizePlayContext 即 v1 适配器,两者都归一成同一份四元组,
//     协议实现体无需感知调用方用的是哪一版。

import type { QueueItem } from "./types.js";

export const PLAYER_CONTRACT_VERSION = 2;

/** 桥接 socket 规格(结构同 native 时代的 BridgeSocketSpec(v5.1.0 前位于
 *  services/sendspin/bridgeAttach.ts),
 *  这里用 string 协议以保持播放器契约与协议实现解耦)。 */
export interface PlayBridgeSocket {
  deviceId: string;
  socketPath: string;
  token: string;
  protocol: string;
}

export interface PlayBridge {
  sockets: PlayBridgeSocket[];
}

/** v1 的 opts 形状(保留,并作为 v2 flags/hints 的落地形态)。 */
export interface PlayMediaOptions {
  /** 仅用户手动 next/prev(airplay 桥用)。 */
  manual?: boolean;
  /** 队列下一首 songId(仅提示,sendspin 泵曲末预解码用)。 */
  nextSongId?: string;
  /** 主进程已裁决的可播源行 id(sendspin 泵跳过二次探测)。 */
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
}

/** 播放上下文 v2。除 `baseUrl` 外全部可选;`hints` 仅供**协议插件自己**读取,
 *  核心不得读取(避免变成协议私有逃生门的垃圾桶)。 */
export interface PlayContext {
  baseUrl?: string;
  /** 起播起点(毫秒)。 */
  startMs?: number;
  /** 本次显式倍速(优先于协议注册表)。 */
  speed?: number;
  bridge?: PlayBridge;
  flags?: { manual?: boolean };
  /** 协议私有提示:键名由协议自定义(如 `{ sendspin: { nextSongId } }`)。 */
  hints?: Record<string, unknown>;
  /** v1 兼容位:老调用方把协议私有参数装在这里一起传。 */
  opts?: PlayMediaOptions;
}

export interface NormalizedPlayArgs {
  baseUrl: string;
  startMs: number;
  speed?: number;
  bridge?: PlayBridge;
  opts?: PlayMediaOptions;
}

/**
 * v1 适配器:把「字符串 baseUrl + 位置参数」或「PlayContext」统一归一成
 * 实现侧使用的四元组。协议实现只需在 playMedia 顶部调用一次。
 */
export function normalizePlayContext(
  baseUrlOrCtx: string | PlayContext | undefined,
  startMs?: number,
  bridge?: PlayBridge,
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
    bridge: ctx?.bridge ?? bridge,
    ...(Object.keys(merged).length ? { opts: merged } : {}),
  };
}
