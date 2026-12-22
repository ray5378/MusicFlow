// ==================== 播放触发的歌单自动匹配 + 队列补齐 ====================
//
// 背景(2026-09-25 收敛):
//   歌单里存在「未匹配行」(playable=0 / song_id 为空,常见原因:加导入门禁前误匹配到本地、
//   或在线源后来下架)。用户在歌单页点「播放全部」/ 投屏起播时,这些行**不进队列**,
//   歌就永远播不到。
//
// 服务端已有的 matchPlaylistInBackground(services/plugin/shared.ts)负责「怎么匹配」
// (能力挑选 → 每歌单锁 → 全局批量闸 → 并发搜索 → 门禁导入 → WS 播进度),这里只负责
//  ① 何时触发(起播之后,而不是之前 —— 绝不阻塞播放)
//  ② 节流(同一歌单 24h 内只自动跑一轮)
//  ③ **精确**判断「这条队列还是刚才那个歌单吗」,再把新匹配到的曲目补到队尾
//
// 关于 ③ 为什么必须靠内存标记:三张队列表都没有来源字段,只能靠「队列长度 + 首曲 id」
// 快照去猜——用户中途加一首就对不上、两个同长度歌单会撞车。QueueData.contentContext
// 由起播入口写入,精确且进程重启即失效(失效 = 放弃补齐,安全语义)。

import { getQueueController } from "../player/index.js";
import { resolveContentSongs, songsToQueueItems } from "../content.js";
import { matchPlaylistInBackground, type AutoMatchStats } from "../plugin/shared.js";
import { resolvePlaylistForActor } from "../smartShuffle/userPlaylists.js";
import { enqueueAutoMatchJob } from "../smartShuffle/autoMatchQueue.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PlaylistAutoMatch");

/** 同一歌单自动匹配的节流窗口。**播放触发的**自动匹配不需要每次都真跑在线搜索:
 *  反复点「播放全部」会连续打在线源(实测 71 条约 91s,连点即 429)。手动「批量匹配」
 *  按钮走 force=true,不受此窗口限制。 */
const AUTO_MATCH_TTL_MS = 24 * 60 * 60 * 1000;
const lastAutoMatchAt = new Map<string, number>();

/** 排队等待全局批量闸的上限。播放早已起播,没必要为补几首歌无限排队(闸门可能被
 *  全库扫描占住几十分钟),超时即放弃本轮——下播时再试,不影响已经在听的歌。 */
const LOCK_WAIT_MS = 5 * 60 * 1000;

/** 节流表上限,防止长时间运行后 Map 慢增长(只留最近跑过的歌单)。 */
const THROTTLE_MAP_MAX = 2000;

function markAutoMatch(playlistId: string): void {
  if (lastAutoMatchAt.size >= THROTTLE_MAP_MAX) {
    const now = Date.now();
    for (const [k, t] of lastAutoMatchAt) if (now - t >= AUTO_MATCH_TTL_MS) lastAutoMatchAt.delete(k);
    if (lastAutoMatchAt.size >= THROTTLE_MAP_MAX) lastAutoMatchAt.clear();
  }
  lastAutoMatchAt.set(playlistId, Date.now());
}

export interface AutoMatchOnPlaybackOptions {
  /** 要补齐的队列 playerId(裸 id 或带 `dlna:` / `group:` 前缀均可) */
  playerId?: string;
  /** 该队列的内容来源标记(形如 `playlist:<playlistId>`);
   *  与队列实际的标记不符 => 视为「用户已经切到别的内容」,放弃补齐。 */
  contentContext?: string;
  /** QueueController.enqueue 用的 baseUrl(取流前缀)。 */
  baseUrl?: string;
  /** 起播时记录的队列版本号(阶段 5 精确补齐):补齐前校验 queue_rev 未变,
   *  等待批量闸期间用户若增增删/跳播过队列则放弃补齐,避免补错位置。 */
  expectedRev?: number;
  /** 忽略节流窗口强制执行(手动按钮 / 需要重跑时用)。 */
  force?: boolean;
  /** 排队等批量闸的超时(ms),默认 LOCK_WAIT_MS。 */
  lockWaitMs?: number;
  /** 阶段 4B:发起播放/详情的用户 id。逻辑 id 会按该 actor 解析到本人物理副本,
   *  匹配只作用在本人副本上(不碰别人/共享行)。 */
  actorUserId?: string | null;
  /** 阶段 4B:匹配优先级。播放/详情即时触发传高值(如 10),让主进程 worker
   *  优先消费该副本的待匹配项。默认 0。 */
  priority?: number;
}

export interface AutoMatchOnPlaybackResult {
  /** 被跳过的原因(不补队列、不算失败);undefined 表示真的跑了一轮。 */
  skipped?: "throttled" | "context-mismatch" | "no-queue" | "rev-changed";
  /** 本轮有多少条目被尝试匹配(0 = 已全部匹配)。 */
  total: number;
  /** 其中成功导入并链接到歌单的条数。 */
  matched: number;
  /** 实际追加到队尾的曲目数。 */
  appended: number;
  /** 因排队超时放弃(不影响播放)。 */
  lockTimeout?: boolean;
  /** D19:后台匹配器本身失败(抛错)时的失败原因。与 lockTimeout 互斥 ——
   *  只有真的等超时才置 lockTimeout,底层 reject 一律走这里并留 warn 日志。 */
  failed?: string;
}

/**
 * 起播之后对歌单做一次「自动匹配 + 补齐」。
 *
 * **约定:调用方必须 fire-and-forget,绝不 await 住起播流程** —— 本函数会走全局批量闸,
 * 可能排队数分钟,期间用户已经在听歌了。
 */
export async function runPlaylistAutoMatch(
  playlistId: string,
  opts: AutoMatchOnPlaybackOptions = {},
): Promise<AutoMatchOnPlaybackResult> {
  const result: AutoMatchOnPlaybackResult = { total: 0, matched: 0, appended: 0 };

  // 阶段 4B:逻辑 id 按 actor 解析到本人物理副本,匹配只作用于本人副本。
  // 解析失败(普通歌单/无 actor/DB 未就绪)保持原 id,向后兼容既有调用方与单测。
  let matchId = playlistId;
  if (opts.actorUserId) {
    try {
      const resolved = await resolvePlaylistForActor(playlistId, opts.actorUserId);
      if (resolved.ok && resolved.row?.id) {
        matchId = resolved.row.id as string;
        // 播放/详情路径即时异步触发本人副本匹配:写高 priority job,让主进程
        // worker 优先消费(进程重启/24h 节流跳过时的兜底)。实际匹配由下方
        // matchPlaylistInBackground 立即发起,二者对同一副本幂等(只处理 stub)。
        enqueueAutoMatchJob(matchId, { priority: opts.priority ?? 10 });
      }
    } catch { /* 解析异常回退原 id */ }
  }

  if (!opts.force) {
    const last = lastAutoMatchAt.get(matchId);
    if (last && Date.now() - last < AUTO_MATCH_TTL_MS) {
      result.skipped = "throttled";
      return result;
    }
  }

  // ① 等批量闸(带超时)。matchPlaylistInBackground 内部会 await acquireBatchLock(),
  //    这里只做「超时就走人」的兜底,防止本 Promise 被永久挂住。
  //    注意超时后那个匹配仍会在后台跑完(并释放锁),只是我们不再等它。
  const waitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
  // 「匹配跑完」与「等太久」两条 Promise 竞速,谁先到走谁 —— 不再像旧实现那样
  // 无论 2 秒跑完还是卡满闸门都一律死等 waitMs(默认 5 分钟)才去做补齐。
  // onFinished 由 matchPlaylistInBackground 在释放每歌单锁与全局批量闸**之后**触发。
  // 战果必须用对象成员承载:TS 的控制流分析不追踪回调内的赋值,裸 let 会被窄化到
  // null/never,取 .total/.matched 会直接编译报错。
  const box: { value: AutoMatchStats | null; error?: unknown } = { value: null };
  const finished = new Promise<void>((resolve) => {
    void matchPlaylistInBackground(matchId, (r) => { box.value = r; resolve(); })
      // D19 修复:底层 reject 也把原因收进 box,让「匹配失败」与「等闸超时」分成两条路。
      .catch((e) => { box.error = e; resolve(); });
  });
  const timeout = new Promise<void>((resolve) => { const h = setTimeout(resolve, waitMs); h.unref?.(); });
  await Promise.race([finished, timeout]);
  const stats = box.value;
  if (stats === null) {
    if (box.error !== undefined) {
      // 后台匹配器 reject(不是排队超时):据实回报失败原因并留一条 warn,不再谎报
      // 「等批量闸超时」,也不再只打 info。
      result.failed = (box.error as any)?.message || String(box.error);
      log.warn(`[auto-match] ${playlistId}: 后台匹配失败: ${result.failed}`);
      return result;
    }
    // 闸门被全库扫描之类占着 —— 放弃本轮等待(后台那轮跑完会自行释放闸)。
    result.lockTimeout = true;
    log.info(`[auto-match] ${playlistId}: 等批量闸超时(${waitMs}ms)放弃本轮,不影响播放`);
    // 后台那轮的拒绝不要变成 unhandled rejection。
    void finished.catch(() => {});
    return result;
  }
  result.total = stats.total;
  result.matched = stats.matched;
  // 只有**真的拿到锁跑完**才记节流:
  //  ·超时分支——已在上面提前返回,不吃额度;
  //  ·被并发锁挡下的空跑(concurrencySkipped)——一次什么都没做的调用,也不该占额度。
  if (!stats.concurrencySkipped) markAutoMatch(matchId);

  // ② 补齐:只有明确给了 playerId + contentContext 才做,且必须**标记一致**。
  if (!opts.playerId || !opts.contentContext) return result;
  const isLocalPeer = String(opts.playerId).startsWith("local:");
  const qc = getQueueController();
  if (!isLocalPeer && qc.getContentContext(opts.playerId) !== opts.contentContext) {
    // 用户中途切了内容(单曲点播 / 换歌单 / 队列已重建)——宁可不补,也不补错队列。
    result.skipped = "context-mismatch";
    return result;
  }

  let extra: any[] = [];
  try {
    const resolved = await resolveContentSongs("playlist", matchId, opts.actorUserId ?? null);
    if (resolved?.rows?.length) {
      const items = songsToQueueItems(resolved.rows) as any[];
      let have: Set<string>;
      if (isLocalPeer) {
        // 本机队列由 PeerManager 持有(local_queues),不走投屏 QueueController。
        const { getPeerManager } = await import("../peer.js");
        const snap = getPeerManager().getQueueSnapshot(opts.playerId);
        if (!snap) {
          result.skipped = "no-queue";
          return result;
        }
        have = new Set(snap.items.map((i: any) => String(i.songId)));
      } else {
        have = new Set(qc.snapshot(opts.playerId).items.map((i: any) => String(i.songId)));
      }
      extra = items.filter((it) => !have.has(String(it.songId)));
    }
  } catch (e: any) {
    log.warn(`[auto-match] ${playlistId}: 解析歌单失败,跳过补齐: ${e.message}`);
    return result;
  }

  if (extra.length > 0) {
    try {
      if (isLocalPeer) {
        // 本机晚到补齐:校验 sourcePlaylistId/queueRev 后追加到 local_queues,不重排已播段。
        const { getPeerManager } = await import("../peer.js");
        const r = getPeerManager().localAppendMatchedItems(opts.playerId, extra, {
          contentContext: opts.contentContext,
          expectedRev: opts.expectedRev,
        });
        if (r?.skipped) {
          result.skipped = r.skipped === "rev-changed" ? "rev-changed" : r.skipped === "no-queue" ? "no-queue" : "context-mismatch";
          log.info(`[auto-match] ${playlistId}: 本机补齐跳过(${r.skipped}),队列已变,不补错位置`);
        } else {
          result.appended = r?.appended ?? 0;
          log.info(`[auto-match] ${playlistId}: 已把 ${result.appended} 首新匹配曲目精确补齐到本机队列`);
        }
      } else if (typeof (qc as any).appendMatchedItems === "function") {
        // 阶段 5 精确入队:优先用新接口(按游标位置+queue_rev 判定);老 mock/旧控制器
        // 无该方法时回退 enqueue 追加队尾,保持向后兼容。
        const r = (qc as any).appendMatchedItems(opts.playerId, extra, {
          contentContext: opts.contentContext,
          expectedRev: opts.expectedRev,
          baseUrl: opts.baseUrl ?? "",
        });
        if (r?.skipped) {
          result.skipped = r.skipped === "rev-changed" ? "rev-changed" : "context-mismatch";
          log.info(`[auto-match] ${playlistId}: 补齐跳过(${r.skipped}),队列已变,不补错位置`);
        } else {
          result.appended = r?.appended ?? 0;
          log.info(`[auto-match] ${playlistId}: 已把 ${result.appended} 首新匹配曲目精确补齐到队列`);
        }
      } else {
        await qc.enqueue(opts.playerId, extra, opts.baseUrl ?? "");
        result.appended = extra.length;
        log.info(`[auto-match] ${playlistId}: 已把 ${extra.length} 首新匹配曲目补齐到队尾`);
      }
    } catch (e: any) {
      log.warn(`[auto-match] ${playlistId}: 补齐队列失败: ${e.message}`);
    }
  }

  // ③ 回执:只要本轮有新绑定的曲目就广播。WEB 歌单页据此刷新列表并对用户给出
  //    「已补齐 N 首」提示 —— 投屏路径下补齐改由服务端做,这里保持与原前端自建队
  //    补齐**同等的可见反馈**(appended=0 时只刷新不弹提示)。动态 import 解环。
  if (result.matched > 0) {
    try {
      const { broadcastToClients } = await import("../ws/index.js");
      broadcastToClients({
        type: "playlist_appended",
        playlistId,
        peerId: opts.playerId,
        count: result.appended,
        matched: result.matched,
      });
    } catch { /* WS 不可用不影响补齐结果 */ }
  }
  return result;
}
