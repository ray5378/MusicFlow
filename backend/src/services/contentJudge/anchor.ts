// ==================== 内容确定性判官：真实标签锚点缓存（L2/L9/L11） ====================
//
// 在线歌词/封面生命周期只认「判官通过后的真实标签锚点」：
//   - 本地/WebDAV/下载文件：调用方直接 judgeFile/judgeBuffer 拿 realTags（无需本缓存）；
//   - web 在线歌曲：播放/预取/换源/远程即播判官通过后登记 realTags，按 songId 缓存并带 TTL；
//   - 持久化到 DB 表 content_judge_anchors，保证批量子进程（backfill）也能读到主进程判过的锚点；
//   - 保存/重置判官配置时清空全部锚点；没有锚点时写盘/持久化/回填一律跳过。
// 另存「待验证的在线导入封面候选」（D15/L9）：导入时不落盘不写库，首次音频判官通过后再用候选元数据过 L1。
import { sqlite } from "../../db/index.js";
import type { ContentJudgeRealTags, ContentJudgeVerdict } from "./types.js";

export type ContentJudgeAnchorSource =
  | "play"
  | "prefetch"
  | "fallback"
  | "remote"
  | "download"
  | "repair"
  | "file";

export interface ContentJudgeAnchor {
  realTags: ContentJudgeRealTags;
  source: ContentJudgeAnchorSource;
  updatedAt: number;
}

/** 锚点 TTL（默认 6 小时；可用 CONTENT_JUDGE_ANCHOR_TTL_MS 覆盖）。 */
const ANCHOR_TTL_MS = (() => {
  const n = Number(process.env.CONTENT_JUDGE_ANCHOR_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 6 * 3600_000;
})();

export interface PendingCoverCandidate {
  url: string;
  evidence: {
    title?: string | null;
    artist?: string | null;
    album?: string | null;
    durationSec?: number | null;
    platform?: string | null;
    score?: number | null;
  };
  updatedAt: number;
}

const memAnchors = new Map<string, ContentJudgeAnchor>();
const memPendingCovers = new Map<string, PendingCoverCandidate>();

let tablesReady = false;
let tablesFailed = false;
function ensureTables(): boolean {
  if (tablesReady) return true;
  if (tablesFailed) return false;
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS content_judge_anchors (
        song_id TEXT PRIMARY KEY,
        real_tags TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'play',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS content_judge_pending_covers (
        song_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );
    `);
    tablesReady = true;
    return true;
  } catch {
    tablesFailed = true;
    return false;
  }
}

function keyOf(songId: string | number | null | undefined): string {
  return songId === null || songId === undefined ? "" : String(songId).trim();
}

function validRealTags(rt: unknown): rt is ContentJudgeRealTags {
  if (!rt || typeof rt !== "object") return false;
  const r = rt as ContentJudgeRealTags;
  return typeof r.title === "string" && typeof r.artist === "string";
}

/**
 * 登记判官通过后的真实标签锚点（仅 dead=false 且带 realTags 时生效）。
 * 写入内存 + DB；失败不抛错（内存仍生效）。
 */
export function rememberRealTags(
  songId: string | number | null | undefined,
  realTags: ContentJudgeRealTags | undefined | null,
  source: ContentJudgeAnchorSource = "play",
): void {
  const key = keyOf(songId);
  if (!key || !validRealTags(realTags)) return;
  const entry: ContentJudgeAnchor = { realTags, source, updatedAt: Date.now() };
  memAnchors.set(key, entry);
  if (ensureTables()) {
    try {
      sqlite
        .prepare(
          `INSERT INTO content_judge_anchors (song_id, real_tags, source, updated_at) VALUES (?,?,?,?)
           ON CONFLICT(song_id) DO UPDATE SET real_tags=excluded.real_tags, source=excluded.source, updated_at=excluded.updated_at`,
        )
        .run(key, JSON.stringify(realTags), source, entry.updatedAt);
    } catch {
      /* 持久化失败时仅保留内存缓存 */
    }
  }
  // 首次判官通过后：若该歌有导入期待验证封面候选，异步用候选元数据过 L1 再缓存/写库。
  if (getPendingCover(key)) {
    void import("../covers.js")
      .then((m) => m.consumePendingCover(key))
      .catch(() => { /* 封面候选消费失败不影响主链路 */ });
  }
}

/** 从判官结果登记锚点（仅通过时）。 */
export function rememberVerdictAnchor(
  songId: string | number | null | undefined,
  verdict: ContentJudgeVerdict | null | undefined,
  source: ContentJudgeAnchorSource = "play",
): void {
  if (!verdict || verdict.dead) return;
  if (!verdict.realTags) return;
  rememberRealTags(songId, verdict.realTags, source);
}

/** 读取歌曲的真实标签锚点（内存 → DB；过期即视为无锚点）。 */
export function getRealTagsAnchor(songId: string | number | null | undefined): ContentJudgeRealTags | null {
  const entry = getAnchorEntry(songId);
  return entry ? entry.realTags : null;
}

export function getAnchorEntry(songId: string | number | null | undefined): ContentJudgeAnchor | null {
  const key = keyOf(songId);
  if (!key) return null;
  const now = Date.now();
  const hit = memAnchors.get(key);
  if (hit) {
    if (now - hit.updatedAt <= ANCHOR_TTL_MS) return hit;
    memAnchors.delete(key);
  }
  if (ensureTables()) {
    try {
      const row = sqlite
        .prepare("SELECT real_tags, source, updated_at FROM content_judge_anchors WHERE song_id = ?")
        .get(key) as { real_tags: string; source: string; updated_at: number } | undefined;
      if (row && now - Number(row.updated_at || 0) <= ANCHOR_TTL_MS) {
        const parsed = JSON.parse(row.real_tags);
        if (validRealTags(parsed)) {
          const entry: ContentJudgeAnchor = {
            realTags: parsed,
            source: (row.source as ContentJudgeAnchorSource) || "play",
            updatedAt: Number(row.updated_at),
          };
          memAnchors.set(key, entry);
          return entry;
        }
      }
    } catch {
      /* 读失败按无锚点处理（fail-closed） */
    }
  }
  return null;
}

/** 清空全部锚点缓存（内存 + DB；保存/重置判官配置时调用）。 */
export function clearContentJudgeAnchorCache(): void {
  memAnchors.clear();
  if (ensureTables()) {
    try {
      sqlite.prepare("DELETE FROM content_judge_anchors").run();
    } catch {
      /* ignore */
    }
  }
}

// ==================== 待验证的在线导入封面候选（L9） ====================

export function rememberPendingCover(
  songId: string | number | null | undefined,
  url: string | null | undefined,
  evidence: PendingCoverCandidate["evidence"],
): void {
  const key = keyOf(songId);
  const u = String(url || "").trim();
  if (!key || !u) return;
  const entry: PendingCoverCandidate = { url: u, evidence: { ...evidence }, updatedAt: Date.now() };
  memPendingCovers.set(key, entry);
  if (ensureTables()) {
    try {
      sqlite
        .prepare(
          `INSERT INTO content_judge_pending_covers (song_id, url, evidence, updated_at) VALUES (?,?,?,?)
           ON CONFLICT(song_id) DO UPDATE SET url=excluded.url, evidence=excluded.evidence, updated_at=excluded.updated_at`,
        )
        .run(key, u, JSON.stringify(entry.evidence), entry.updatedAt);
    } catch {
      /* ignore */
    }
  }
}

export function getPendingCover(songId: string | number | null | undefined): PendingCoverCandidate | null {
  const key = keyOf(songId);
  if (!key) return null;
  const hit = memPendingCovers.get(key);
  if (hit) return hit;
  if (ensureTables()) {
    try {
      const row = sqlite
        .prepare("SELECT url, evidence, updated_at FROM content_judge_pending_covers WHERE song_id = ?")
        .get(key) as { url: string; evidence: string; updated_at: number } | undefined;
      if (row && row.url) {
        let evidence: PendingCoverCandidate["evidence"] = {};
        try {
          evidence = JSON.parse(row.evidence || "{}");
        } catch {
          evidence = {};
        }
        const entry: PendingCoverCandidate = { url: row.url, evidence, updatedAt: Number(row.updated_at || 0) };
        memPendingCovers.set(key, entry);
        return entry;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function clearPendingCover(songId: string | number | null | undefined): void {
  const key = keyOf(songId);
  if (!key) return;
  memPendingCovers.delete(key);
  if (ensureTables()) {
    try {
      sqlite.prepare("DELETE FROM content_judge_pending_covers WHERE song_id = ?").run(key);
    } catch {
      /* ignore */
    }
  }
}
