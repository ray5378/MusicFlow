// ==================== 智能随机排序算法(纯函数 + 只读历史查询) ====================
//
// 输入:当前可播放候选池(每项带稳定 entryKey)、now、生效窗口 W、可选锚点 entryKey。
// 0. 同组多源归一:候选池内同 group_id 的不同 songId 只留一个代表源(local>smb>webdav>web);
//    播放历史按 group_id 聚合 lastPlayedAt,同一首歌的不同源不会各算一次。
// 1. 分层:按用户全局 play_history 计算 lastPlayedAt;
//    head:未播放或 now-lastPlayedAt >= W;tail:now-lastPlayedAt < W。
// 2. head:随机打乱;打乱后的首元素即整列随机起播曲 order[0]。
// 3. tail:按 lastPlayedAt 升序;块大小 blockSize=clamp(ceil(tailLen/10),1,8);
//    块间保持最久未播在前,块内随机。
// 4. 同歌手间隔 8 首:严格分层优先(head 永远在 tail 前),层内/块内降级不跨层;
//    锚点固定 order[0] 且豁免分层,歌手算作已出现 1 次。
// 5. 输出自校验:不漏、不重、不越界;不合法抛 SmartShuffleOrderError 由消费方降级。

import { sqlite } from "../../db/index.js";
import { getEffectiveWindowDays } from "./config.js";
import { toLogicalPlaylistId } from "./identity.js";

export const ARTIST_SPACING = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

export class SmartShuffleOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmartShuffleOrderError";
  }
}

export interface SmartShuffleItem {
  entryKey?: string;
  key?: string;
  songId?: string | null;
  artist?: string | null;
  artistId?: string | null;
  [k: string]: any;
}

export interface BuildOrderInput {
  userId: string;
  playlistId: string;
  items: SmartShuffleItem[];
  /** shuffle(整列随机) / anchor(当前曲或指定曲锚点)。传锚点参数时自动按锚点处理。 */
  mode?: "shuffle" | "anchor" | "current" | "entry";
  anchorEntryKey?: string | null;
  /** 兼容旧调用:无 entryKey 时按 songId 匹配首个条目作为锚点。 */
  anchorSongId?: string | null;
  seed?: number | string | null;
  /** 测试注入当前时间(毫秒)。 */
  now?: number;
}

export interface BuildOrderResult {
  order: string[];
  startPos: number;
  windowDays: number;
  headCount: number;
  tailCount: number;
  anchorEntryKey: string | null;
}

export interface ApplyIncrementalInput {
  beforeKeys: string[];
  afterKeys: string[];
  order: string[];
  pos: number;
  /** after-pos(默认):新条目插当前游标之后;append:追加末尾。 */
  insertMode?: "after-pos" | "append";
}

export interface ApplyIncrementalResult {
  order: string[];
  pos: number;
  added: string[];
  removed: string[];
}

function entryKeyOf(item: SmartShuffleItem): string {
  const k = item?.entryKey ?? item?.key;
  return typeof k === "string" ? k : "";
}

/** 歌手身份:artistId 非空按 id;否则 trim+小写 artist;空则无身份(不与任何冲突)。 */
export function artistIdentityOf(item: SmartShuffleItem): string | null {
  const id = typeof item?.artistId === "string" ? item.artistId.trim() : "";
  if (id) return `id:${id}`;
  const name = typeof item?.artist === "string" ? item.artist.trim().toLowerCase() : "";
  if (name) return `name:${name}`;
  return null;
}

/** 确定性 PRNG(mulberry32);seed 为字符串时做简易哈希。 */
function makeRng(seed?: number | string | null): () => number {
  if (seed === null || seed === undefined || seed === "") return Math.random;
  let s: number;
  if (typeof seed === "number" && Number.isFinite(seed)) {
    s = seed >>> 0;
  } else {
    const str = String(seed);
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    s = h >>> 0;
  }
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(arr: T[], rng: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/** 组内代表源优先级:local > smb > webdav > web(与播放优选/展示合并同口径)。 */
const SOURCE_RANK: Record<string, number> = { local: 0, smb: 1, webdav: 2, web: 3 };

/** 读用户同曲多源组的最近播放时间(按 group_id 归一,无组兜底 song_id)。 */
export function loadLastPlayedMap(userId: string): Map<string, number> {
  const map = new Map<string, number>();
  const uid = String(userId || "").trim();
  if (!uid) return map;
  try {
    const rows = sqlite
      .prepare(`SELECT COALESCE(s.group_id, h.song_id) AS identity, MAX(h.played_at) AS last
        FROM play_history h LEFT JOIN songs s ON s.id = h.song_id
        WHERE h.user_id = ? GROUP BY identity`)
      .all(uid) as Array<{ identity: string | null; last: string | null }>;
    for (const r of rows) {
      if (!r?.identity || !r?.last) continue;
      const t = Date.parse(r.last);
      if (Number.isFinite(t)) map.set(r.identity, t);
    }
  } catch {
    /* 表不存在(极简单测):按无历史处理 */
  }
  return map;
}

/** 批量读歌曲的组号与源类型,用于候选池按组归一与代表源优选。 */
function loadSongMetaMap(songIds: string[]): Map<string, { groupId: string | null; type: string | null }> {
  const map = new Map<string, { groupId: string | null; type: string | null }>();
  const clean = Array.from(new Set(songIds.filter((x): x is string => !!x)));
  for (let i = 0; i < clean.length; i += 500) {
    const chunk = clean.slice(i, i + 500);
    const rows = sqlite
      .prepare(`SELECT id, group_id, type FROM songs WHERE id IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as Array<{ id: string; group_id: string | null; type: string | null }>;
    for (const r of rows) map.set(r.id, { groupId: r.group_id, type: r.type });
  }
  return map;
}

/** 同组多源去重:仅当组内存在多个不同 songId 时只留一个代表源;同一源的显式重复条目全部保留。 */
function dedupeSongGroups(
  items: Array<SmartShuffleItem & { entryKey: string }>,
  meta: Map<string, { groupId: string | null; type: string | null }>,
): { items: Array<SmartShuffleItem & { entryKey: string }>; identityOf: (it: SmartShuffleItem) => string } {
  const identityOf = (it: SmartShuffleItem): string => {
    const sid = typeof it.songId === "string" ? it.songId : "";
    return (sid && meta.get(sid)?.groupId) || sid || entryKeyOf(it);
  };
  const buckets = new Map<string, Array<SmartShuffleItem & { entryKey: string }>>();
  for (const it of items) {
    const id = identityOf(it);
    let list = buckets.get(id);
    if (!list) { list = []; buckets.set(id, list); }
    list.push(it);
  }
  const out: Array<SmartShuffleItem & { entryKey: string }> = [];
  for (const list of buckets.values()) {
    const distinct = Array.from(new Set(list.map((it) => it.songId).filter((x): x is string => !!x)));
    if (distinct.length <= 1) {
      out.push(...list);
      continue;
    }
    let best = distinct[0];
    let bestRank = Infinity;
    for (const sid of distinct) {
      const rank = SOURCE_RANK[meta.get(sid)?.type || ""] ?? 4;
      if (rank < bestRank || (rank === bestRank && sid < best)) { bestRank = rank; best = sid; }
    }
    for (const it of list) if (it.songId === best) out.push(it);
  }
  return { items: out, identityOf };
}

/** 自适应 tail 块大小:clamp(ceil(tailLen/10),1,8)。 */
export function adaptiveBlockSize(tailLen: number): number {
  if (tailLen <= 0) return 0;
  return Math.min(8, Math.max(1, Math.ceil(tailLen / 10)));
}

export function buildOrder(input: BuildOrderInput): BuildOrderResult {
  if (!input || typeof input !== "object") throw new SmartShuffleOrderError("invalid input");
  const items = Array.isArray(input.items) ? input.items : null;
  if (!items) throw new SmartShuffleOrderError("items must be an array");

  // ---- 输入校验:entryKey 必填且唯一 ----
  const seenKeys = new Set<string>();
  const normalized: Array<SmartShuffleItem & { entryKey: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || ({} as SmartShuffleItem);
    const key = entryKeyOf(it);
    if (!key) throw new SmartShuffleOrderError(`item[${i}] missing entryKey`);
    if (seenKeys.has(key)) throw new SmartShuffleOrderError(`duplicate entryKey: ${key}`);
    seenKeys.add(key);
    normalized.push({ ...it, entryKey: key });
  }

  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const logicalId = toLogicalPlaylistId(input.playlistId);
  const windowDays = getEffectiveWindowDays(logicalId);
  const windowMs = windowDays * DAY_MS;
  const songMeta = loadSongMetaMap(normalized.map((it) => it.songId || ""));
  const { items: deduped, identityOf } = dedupeSongGroups(normalized, songMeta);
  const lastPlayed = loadLastPlayedMap(input.userId);

  if (deduped.length === 0) {
    return { order: [], startPos: 0, windowDays, headCount: 0, tailCount: 0, anchorEntryKey: null };
  }

  // ---- 锚点解析(entryKey 优先;兼容 anchorSongId 取首个;被去重源改挂同组代表) ----
  const wantsAnchor =
    input.mode === "anchor" ||
    input.mode === "current" ||
    input.mode === "entry" ||
    !!input.anchorEntryKey ||
    !!input.anchorSongId;
  let anchor: (SmartShuffleItem & { entryKey: string }) | null = null;
  if (wantsAnchor) {
    const requested = input.anchorEntryKey
      ? normalized.find((it) => it.entryKey === input.anchorEntryKey)
      : input.anchorSongId
        ? normalized.find((it) => it.songId === input.anchorSongId)
        : null;
    if (requested) {
      anchor = deduped.find((it) => it.entryKey === requested!.entryKey)
        || deduped.find((it) => identityOf(it) === identityOf(requested))
        || null;
    }
    // 锚点不在候选池内 → 回退整列随机(不抛错,保证可播)。
  }

  const rest = anchor ? deduped.filter((it) => it.entryKey !== anchor!.entryKey) : deduped.slice();

  // ---- 分层 ----
  const head: Array<SmartShuffleItem & { entryKey: string }> = [];
  const tail: Array<{ item: SmartShuffleItem & { entryKey: string }; last: number; idx: number }> = [];
  rest.forEach((it, idx) => {
    const last = lastPlayed.get(identityOf(it));
    if (last !== undefined && now - last < windowMs) {
      tail.push({ item: it, last, idx });
    } else {
      head.push(it);
    }
  });

  const rng = makeRng(input.seed);

  // ---- head:随机打乱(打乱后首元素即起播曲) ----
  shuffleInPlace(head, rng);

  // ---- tail:按 lastPlayedAt 升序 -> 自适应分块 -> 块内随机 ----
  tail.sort((a, b) => (a.last === b.last ? a.idx - b.idx : a.last - b.last));
  const tailItems = tail.map((t) => t.item);
  const blockSize = adaptiveBlockSize(tailItems.length);
  const blocks: Array<Array<SmartShuffleItem & { entryKey: string }>> = [];
  for (let i = 0; i < tailItems.length; i += blockSize) {
    const block = tailItems.slice(i, i + blockSize);
    shuffleInPlace(block, rng);
    blocks.push(block);
  }

  // ---- 贪心构造:严格分层优先,层内/块内降级 ----
  const result: Array<SmartShuffleItem & { entryKey: string }> = [];
  const recentArtists: Array<string | null> = [];
  const canPlace = (it: SmartShuffleItem): boolean => {
    const a = artistIdentityOf(it);
    if (!a) return true;
    const from = Math.max(0, recentArtists.length - ARTIST_SPACING);
    for (let i = from; i < recentArtists.length; i++) {
      if (recentArtists[i] === a) return false;
    }
    return true;
  };
  const pushItem = (it: SmartShuffleItem & { entryKey: string }) => {
    result.push(it);
    recentArtists.push(artistIdentityOf(it));
  };

  if (anchor) pushItem(anchor);

  const headQueue = head.slice();
  while (headQueue.length > 0) {
    let idx = headQueue.findIndex(canPlace);
    if (idx < 0) idx = 0; // 层内降级:不提前取 tail
    pushItem(headQueue.splice(idx, 1)[0]);
  }

  for (const block of blocks) {
    const q = block.slice();
    while (q.length > 0) {
      let idx = q.findIndex(canPlace);
      if (idx < 0) idx = 0; // 块内降级:不跨块
      pushItem(q.splice(idx, 1)[0]);
    }
  }

  // ---- 输出自校验:去重后不漏、不重、不越界 ----
  const order = result.map((it) => it.entryKey);
  if (order.length !== deduped.length) {
    throw new SmartShuffleOrderError(`order length mismatch: ${order.length} != ${deduped.length}`);
  }
  const outSet = new Set(order);
  if (outSet.size !== deduped.length) throw new SmartShuffleOrderError("order contains duplicates");
  for (const k of deduped) {
    if (!outSet.has(k.entryKey)) throw new SmartShuffleOrderError(`order missing entryKey: ${k.entryKey}`);
  }

  return {
    order,
    startPos: 0,
    windowDays,
    headCount: head.length,
    tailCount: tailItems.length,
    anchorEntryKey: anchor ? anchor.entryKey : null,
  };
}

/**
 * 按条目 entryKey 的增量映射(纯函数):
 *  - 删除:从 order 移除已不存在条目并重映射游标;
 *  - 新增:插入当前游标之后(下一首即播;insertMode=append 追加末尾);
 *  - 其余顺序保持不变(不整体重排)。
 */
export function applyIncremental(input: ApplyIncrementalInput): ApplyIncrementalResult {
  const beforeKeys = Array.isArray(input?.beforeKeys) ? input.beforeKeys.filter((k) => typeof k === "string") : [];
  const afterKeys = Array.isArray(input?.afterKeys) ? input.afterKeys.filter((k) => typeof k === "string") : [];
  const orderIn = Array.isArray(input?.order) ? input.order.filter((k) => typeof k === "string") : [];
  const posIn = Number.isFinite(input?.pos) ? Math.trunc(Number(input.pos)) : 0;
  const beforeSet = new Set(beforeKeys);
  const afterSet = new Set(afterKeys);

  const removed = beforeKeys.filter((k) => !afterSet.has(k));
  const added = afterKeys.filter((k) => !beforeSet.has(k));
  const currentKey = posIn >= 0 && posIn < orderIn.length ? orderIn[posIn] : null;

  // 保留仍存在条目(去重),按原 sequence 顺序。
  const seen = new Set<string>();
  let order = orderIn.filter((k) => {
    if (!afterSet.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // afterKeys 中存在但 order 里没有的「旧条目」(例如 order 不完整)按 afterKeys 顺序补齐?
  // 保守处理:只追加真正的 added,不臆造未跟踪条目的位置。
  let insertAt: number;
  if (order.length === 0 && orderIn.length === 0) {
    insertAt = 0;
    order = [];
  } else if (!added.length) {
    insertAt = order.length;
  } else if (input?.insertMode === "append") {
    insertAt = order.length;
  } else if (currentKey && order.includes(currentKey)) {
    insertAt = order.indexOf(currentKey) + 1;
  } else if (currentKey && !order.includes(currentKey)) {
    // 当前曲被删:游标落到原位置(下一首),新歌插在它之后。
    insertAt = Math.min(Math.max(posIn, 0), order.length);
  } else {
    insertAt = Math.min(Math.max(posIn + 1, 0), order.length);
  }
  if (added.length) {
    const toInsert = added.filter((k) => !order.includes(k));
    if (toInsert.length) {
      if (order.length === 0 && orderIn.length === 0) {
        order = toInsert.slice();
        insertAt = 0;
      } else {
        order = [...order.slice(0, insertAt), ...toInsert, ...order.slice(insertAt)];
      }
    }
  }

  // 游标重映射:当前曲仍在 → 取其新下标;被删 → 落到原位置(下一首,末位则最后一项)。
  let pos: number;
  if (order.length === 0) {
    pos = 0;
  } else if (currentKey && order.includes(currentKey)) {
    pos = order.indexOf(currentKey);
  } else {
    pos = Math.min(Math.max(posIn, 0), order.length - 1);
  }

  return { order, pos, added, removed };
}
