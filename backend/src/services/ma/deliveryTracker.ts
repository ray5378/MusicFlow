// ==================== MA 未消费投放清理 ====================
//
// 背景（2026-12-18 需求）：
//   MF 通过 `player_queues/play_media`（play / replace_next）把「当前曲 + 预灌曲」
//   推给 MA 队列。已播项会被 MA 留作历史（`delete_item` 对 <= committed 的项直接
//   忽略，见 MA player_queues/controller.py:615），未消费的预灌项在停止/切走/换歌后
//   也可能一直挂在队尾。现有 `pruneMaQueueIfNeeded` 只在总项数 > 500 时整队清空，
//   没有「单曲投放时间 / 是否被消费」的账本。
//
// 本模块做两件事（只逐项删未消费项，绝不动当前曲/已播历史/用户原生插入项）：
//   1. recordMaDeliveries：每次向 MA 成功投递后登记（queueId + 匹配键 + 投放时刻）；
//   2. sweepMaUnconsumedDeliveries：定时对账 `player_queues/get` + `player_queues/items`：
//        - 投放项已在当前曲/已播边界内 → 标消费，清账本；
//        - 投放项已不在 MA 队列（被 replace_next 顶掉/清队）→ 清账本；
//        - 仍在 `index > max(current_index, index_in_buffer)` 且投放超过 TTL（默认 30 分钟）
//          → `player_queues/delete_item` 逐项删除。
//
// 账本纯内存：MA 队列本身是事实来源，MF 重启丢失账本只会「不再清旧的」，不会误删。
import { createLogger } from "../../utils/logger.js";

const log = createLogger("MA-Delivery");

/** 默认 TTL：30 分钟未消费则清理。 */
export const MA_UNCONSUMED_DEFAULT_TTL_MS = 30 * 60_000;

/** 运行期 TTL（`MF_MA_UNCONSUMED_TTL_MS` 可调；0 = 关闭自动删除，但仍对账清账本）。 */
export function maUnconsumedTtlMs(): number {
  const raw = process.env.MF_MA_UNCONSUMED_TTL_MS;
  const n = raw === undefined ? MA_UNCONSUMED_DEFAULT_TTL_MS : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : MA_UNCONSUMED_DEFAULT_TTL_MS;
}

/** 一次投递给 MA 的曲目（keys 用于和 MA 队列项匹配：songId / provider URI / membuf URL）。 */
export interface MaDeliveryRecord {
  songId?: string;
  keys: string[];
}

export interface MaDeliverySnapshotItem {
  queueId: string;
  songId: string;
  keys: string[];
  deliveredAt: number;
}

interface DeliveryEntry {
  queueId: string;
  songId: string;
  keys: string[];
  deliveredAt: number;
}

/** queueId(MA queue/player id) → (主键 songId||keys[0] → 投放记录) */
const deliveries = new Map<string, Map<string, DeliveryEntry>>();

/** 匹配键归一：MA 把 builtin URL 包成 `builtin://track/<url>`，比对时剥掉前缀。 */
function normKey(value: unknown): string {
  const s = String(value ?? "").trim();
  if (!s) return "";
  return s.replace(/^builtin:\/\/track\//, "");
}

function primaryKey(songId: string, keys: string[]): string {
  return songId || keys[0] || "";
}

/** 登记一次投放。同曲重复投放刷新 deliveredAt（代表最新一次投递）。 */
export function recordMaDeliveries(
  queueId: string,
  items: MaDeliveryRecord[],
  now = Date.now(),
): void {
  const qid = String(queueId || "").trim();
  if (!qid || !Array.isArray(items) || items.length === 0) return;
  let map = deliveries.get(qid);
  if (!map) {
    map = new Map();
    deliveries.set(qid, map);
  }
  for (const rec of items) {
    if (!rec) continue;
    const keys = Array.from(
      new Set((rec.keys || []).map((k) => String(k ?? "").trim()).filter(Boolean)),
    );
    if (keys.length === 0) continue;
    const songId = String(rec.songId || "").trim();
    const pk = primaryKey(songId, keys);
    if (!pk) continue;
    const prev = map.get(pk);
    if (prev) {
      map.set(pk, {
        queueId: qid,
        songId: songId || prev.songId,
        keys: Array.from(new Set([...prev.keys, ...keys])),
        deliveredAt: now,
      });
    } else {
      map.set(pk, { queueId: qid, songId, keys, deliveredAt: now });
    }
  }
}

/** 清理投放账本：不传 queueId = 清空全部（测试 / MA 运行时停止用）。 */
export function clearMaDeliveries(queueId?: string): void {
  if (queueId === undefined) {
    deliveries.clear();
    return;
  }
  deliveries.delete(String(queueId || "").trim());
}

/** 当前账本快照（诊断 / 测试）。 */
export function snapshotMaDeliveries(): MaDeliverySnapshotItem[] {
  const out: MaDeliverySnapshotItem[] = [];
  for (const map of deliveries.values()) {
    for (const e of map.values()) {
      out.push({
        queueId: e.queueId,
        songId: e.songId,
        keys: [...e.keys],
        deliveredAt: e.deliveredAt,
      });
    }
  }
  return out;
}

/** 测试用：清空模块级账本（跨用例共享会串味）。 */
export function resetMaDeliveryTrackerForTest(): void {
  deliveries.clear();
}

export interface MaUnconsumedSweepSummary {
  queues: number;
  deleted: number;
  consumed: number;
  stale: number;
  errors: number;
}

export interface MaCommandClient {
  command: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** MA 队列项上的可匹配键集合（归一后）。 */
function itemKeySet(item: any): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const k = normKey(v);
    if (k) out.add(k);
  };
  const media = item?.media_item && typeof item.media_item === "object" ? item.media_item : {};
  add(media.item_id);
  add(media.uri);
  const stream = item?.streamdetails && typeof item.streamdetails === "object" ? item.streamdetails : {};
  add(stream.item_id);
  add(stream.uri);
  add(item?.uri);
  return out;
}

function entryMatches(entry: DeliveryEntry, keys: Set<string>): boolean {
  for (const k of entry.keys) {
    const nk = normKey(k);
    if (nk && keys.has(nk)) return true;
  }
  return false;
}

const ITEM_PAGE_LIMIT = 500;
const ITEM_SCAN_CAP = 2000;

/** 拉取队列全部项（分页，最多 ITEM_SCAN_CAP 项；正常队列远小于该值）。 */
async function fetchQueueItems(
  client: MaCommandClient,
  queueId: string,
  total: number,
): Promise<any[]> {
  const cap = total > 0 ? Math.min(total, ITEM_SCAN_CAP) : ITEM_SCAN_CAP;
  const out: any[] = [];
  let offset = 0;
  while (offset < cap) {
    const page = await client.command("player_queues/items", {
      queue_id: queueId,
      limit: ITEM_PAGE_LIMIT,
      offset,
    });
    if (!Array.isArray(page) || page.length === 0) break;
    out.push(...page);
    offset += page.length;
    if (page.length < ITEM_PAGE_LIMIT) break;
  }
  return out;
}

/**
 * 对账并清理未消费投放项。
 *
 * 判定边界：`boundary = max(current_index, index_in_buffer)`（MA 已提交/已缓冲到的位置）；
 * 只有 `index > boundary` 的匹配项才算「未消费」，才可能被删。MA 自己的 `delete_item`
 * 也会拒绝删除已缓冲项，这里再加一道前置校验，既避免无效命令也避免误判。
 */
export async function sweepMaUnconsumedDeliveries(
  client: MaCommandClient,
  opts: { now?: number; ttlMs?: number } = {},
): Promise<MaUnconsumedSweepSummary> {
  const now = opts.now ?? Date.now();
  const ttl = opts.ttlMs ?? maUnconsumedTtlMs();
  const summary: MaUnconsumedSweepSummary = { queues: 0, deleted: 0, consumed: 0, stale: 0, errors: 0 };
  if (deliveries.size === 0) return summary;

  for (const [queueId, entries] of Array.from(deliveries.entries())) {
    if (entries.size === 0) {
      deliveries.delete(queueId);
      continue;
    }
    summary.queues += 1;

    let queue: any;
    try {
      queue = await client.command("player_queues/get", { queue_id: queueId });
    } catch (err) {
      summary.errors += 1;
      log.debug("读取 MA 队列失败，跳过本轮清理", { queueId, err: String(err) });
      continue;
    }
    // 队列已不存在（MA 重建/清空）→ 该队列账本作废。
    if (!queue || typeof queue !== "object") {
      deliveries.delete(queueId);
      continue;
    }

    const total = Math.max(0, Number(queue.items) || 0);
    let items: any[];
    try {
      items = await fetchQueueItems(client, queueId, total);
    } catch (err) {
      summary.errors += 1;
      log.debug("读取 MA 队列项失败，跳过本轮清理", { queueId, err: String(err) });
      continue;
    }

    // 已消费/已缓冲边界：index <= boundary 的项不可删（MA delete_item 也会忽略）。
    const curIdx = Number(queue.current_index);
    const bufIdx = Number(queue.index_in_buffer);
    const boundary = Math.max(
      Number.isFinite(curIdx) ? curIdx : -1,
      Number.isFinite(bufIdx) ? bufIdx : -1,
    );

    for (const [pk, entry] of Array.from(entries.entries())) {
      const matched = items.filter((it) => entryMatches(entry, itemKeySet(it)));
      if (matched.length === 0) {
        // 已不在 MA 队列（被 preload 的 replace_next 顶掉 / clear / 自然消失）
        entries.delete(pk);
        summary.stale += 1;
        continue;
      }
      const unconsumed = matched.filter((it, i) => {
        const raw = Number(it?.index);
        const idx = Number.isFinite(raw) ? raw : items.indexOf(it);
        return idx > boundary;
      });
      if (unconsumed.length === 0) {
        // 匹配到的都是当前/已播项 → 已消费
        entries.delete(pk);
        summary.consumed += 1;
        continue;
      }
      if (ttl <= 0) continue; // 自动删除关闭：只对账，不删
      const age = now - entry.deliveredAt;
      if (age < ttl) continue;

      let allDeleted = true;
      for (const it of unconsumed) {
        const target =
          typeof it?.queue_item_id === "string" && it.queue_item_id
            ? it.queue_item_id
            : Number.isFinite(Number(it?.index))
              ? Number(it.index)
              : null;
        if (target === null) {
          allDeleted = false;
          summary.errors += 1;
          continue;
        }
        try {
          await client.command("player_queues/delete_item", {
            queue_id: queueId,
            item_id_or_index: target,
          });
          summary.deleted += 1;
        } catch (err) {
          allDeleted = false;
          summary.errors += 1;
          log.debug("删除 MA 未消费项失败（下轮重试）", {
            queueId,
            songId: entry.songId,
            target,
            err: String(err),
          });
        }
      }
      if (allDeleted) {
        entries.delete(pk);
        log.info("MA 未消费投放超时清理", {
          queueId,
          songId: entry.songId || pk,
          ageMin: Math.round(age / 60_000),
          items: unconsumed.length,
        });
      }
    }
    if (entries.size === 0) deliveries.delete(queueId);
  }
  return summary;
}
