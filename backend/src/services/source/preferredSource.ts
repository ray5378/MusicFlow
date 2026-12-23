// ==================== 组内跨源优选(播放优选插件) ====================
// 「播放优选(首选 Local)」插件的两个方向:
//   1. web → 核心曲库源优选:web 行出流时,若同曲多源组内有本地/SMB/WebDAV 核心
//      曲库源,按 Local > SMB > WebDAV 的顺序挑第一个可用的(无损优先)。
//   2. 核心曲库源 → web 回退:本地/SMB/WebDAV 不可用(文件缺失/探测失败)时,
//      回退组内 web 源,保证组内永远有可播源。
//
// 两个方向都必须**先检测候选源是否真的有效**再切换 —— 直接切到失效的本地源
// 会让原本能播的歌播不出来。local 用零成本 existsSync,SMB 用 stat,WebDAV 用
// HEAD(+GET Range 兜底),失败记忆 5 分钟(见 utils/localSourceProbe.ts)。
//
// C1(2026-12-21 用户拍板):同组多条 web 行先排序(有持久化 URL 优先 → 按
// `stream.sourcePriority` 的插件顺序 → createdAt),逐个探测,首个失败/空链就在
// 本次请求内换下一条同组 web 行;全失败才把原行交回外部换源链(findFallbackStream)。
//
// /rest/stream、/rest/dlna/stream/:token 与流可播性探测(ensurePlayableStream)
// 共用这一份解析,保证「探测结论」与「实际出流」始终一致 —— 否则出流会换源
// 的歌会被探测判成无可用音源,客户端照着判定就白跳一首。
import { db } from "../../db/index.js";
import { songs } from "../../db/schema.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { probeLocalSourceOk } from "../../utils/localSourceProbe.js";
import {
  playPreferenceActive,
  preferLocalEnabled,
  fallbackToWebEnabled,
} from "../plugin/core/playPreference.js";
import { getStreamSourcePriority } from "./online/streamSourcePriority.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("Source");

type SongRow = typeof songs.$inferSelect;

/** 同组多 web 行候选探测超时(轻量 Range,不能拖慢首字节)。 */
const WEB_CANDIDATE_PROBE_TIMEOUT_MS = 2500;
/** web 候选探测成功短记忆(避免 seek/重复解析对同一 URL 反复探测)。 */
const WEB_CANDIDATE_OK_TTL_MS = 30 * 1000;
const WEB_PROBE_CACHE_MAX = 1000;
const webProbeOkCache = new Map<string, { url: string; at: number }>();

/** 清空 web 候选探测短记忆(测试隔离用)。 */
export function clearPreferredWebProbeCache(): void {
  webProbeOkCache.clear();
}

function webProbeCacheKey(rowId: string, url: string): string {
  return `${rowId}\u0000${url}`;
}

function isWebProbeOkFresh(rowId: string, url: string): boolean {
  const k = webProbeCacheKey(rowId, url);
  const e = webProbeOkCache.get(k);
  if (!e) return false;
  if (e.url !== url || Date.now() - e.at >= WEB_CANDIDATE_OK_TTL_MS) {
    webProbeOkCache.delete(k);
    return false;
  }
  return true;
}

function rememberWebProbeOk(rowId: string, url: string): void {
  webProbeOkCache.set(webProbeCacheKey(rowId, url), { url, at: Date.now() });
  if (webProbeOkCache.size > WEB_PROBE_CACHE_MAX) {
    const oldest = webProbeOkCache.keys().next().value;
    if (oldest !== undefined) webProbeOkCache.delete(oldest);
  }
}

/**
 * 同组多条 web 行:排序后逐条探测,返回第一个 URL 可播的候选。
 * 排序:有持久化 URL 优先 → stream.sourcePriority 插件顺序(本尊同插件靠前) → createdAt。
 * 空链/探测失败算失败,继续下一条;全部失败返回 fallback(交给既有外部换源链)。
 */
async function pickUsableWebRow(rows: SongRow[], fallback: SongRow): Promise<SongRow> {
  const priority = getStreamSourcePriority();
  // 严格按播放来源优先级列表筛选:列表非空时,列表外插件的历史 web 行不得作为回退候选。
  const candidates = priority.length > 0
    ? rows.filter((row) => priority.includes(String(row.pluginEntry || "")))
    : rows;
  if (candidates.length === 0) return fallback;
  if (candidates.length === 1) return candidates[0];

  const pluginRank = (row: SongRow): number => {
    const pe = String(row.pluginEntry || "");
    const idx = pe ? priority.indexOf(pe) : -1;
    return idx === -1 ? 99 : idx;
  };
  const sorted = [...candidates].sort((a, b) => {
    const ah = String(a.url || "").trim() ? 0 : 1;
    const bh = String(b.url || "").trim() ? 0 : 1;
    if (ah !== bh) return ah - bh; // 有持久化 URL 优先
    const ar = pluginRank(a);
    const br = pluginRank(b);
    if (ar !== br) return ar - br; // 按 stream.sourcePriority 插件顺序
    const aOrig = a.id === fallback.id && a.pluginEntry === fallback.pluginEntry ? 0 : 1;
    const bOrig = b.id === fallback.id && b.pluginEntry === fallback.pluginEntry ? 0 : 1;
    if (aOrig !== bOrig) return aOrig - bOrig; // 本尊同插件靠前
    const at = String(a.createdAt || "");
    const bt = String(b.createdAt || "");
    if (at !== bt) return at < bt ? -1 : 1; // createdAt 早者优先
    return String(a.id || "") < String(b.id || "") ? -1 : 1;
  });

  const sf = await import("./online/streamFallback.js");
  for (const row of sorted) {
    const url = String(row.url || "").trim();
    if (!url) continue; // 空链算失败,本次请求内换下一条同组 web 行
    if (isWebProbeOkFresh(row.id, url)) return row;
    let outcome = "gone";
    try {
      outcome = await sf.probeStream(url, WEB_CANDIDATE_PROBE_TIMEOUT_MS);
    } catch {
      outcome = "transient";
    }
    if (outcome === "ok") {
      rememberWebProbeOk(row.id, url);
      return row;
    }
    log.info("播放优选:web 候选不可用,继续下一个", {
      candidateId: row.id,
      pluginEntry: row.pluginEntry || "",
      outcome,
    });
  }
  return fallback;
}

/**
 * 解析实际出流应使用的行。返回的可能是同一行(无需换源),也可能是组内兄弟行。
 * 插件总开关关闭时原样返回 —— 「插件关闭 = 按原源播放」。
 */
export async function resolvePreferredSong(song: SongRow): Promise<SongRow> {
  const songType = song.type || "local";

  // ---------- web 行:方向 1(优先核心源) + C1(同组多 web 行优选) ----------
  if (songType === "web") {
    if (!song.groupId) return song;

    // 方向 1:web → 组内核心曲库源优选(优先级 Local > SMB > WebDAV)。
    if (playPreferenceActive() && preferLocalEnabled()) {
      try {
        const alts = db
          .select()
          .from(songs)
          .where(
            and(eq(songs.groupId, song.groupId), inArray(songs.type, ["local", "smb", "webdav"])),
          )
          .orderBy(sql`CASE ${songs.type} WHEN 'local' THEN 0 WHEN 'smb' THEN 1 ELSE 2 END`)
          .all();
        for (const alt of alts) {
          // 必须先验证候选源真实有效:本地文件不存在 / SMB 不可达 / WebDAV 不可达时继续试下一个。
          if (!(await probeLocalSourceOk(alt))) {
            log.info("播放优选:候选源不可用,继续下一个", {
              webId: song.id,
              altId: alt.id,
              type: alt.type,
            });
            continue;
          }
          log.info("播放优选:web 歌曲切换到核心曲库源", {
            webId: song.id,
            localId: alt.id,
            type: alt.type,
          });
          return alt;
        }
      } catch (e) {
        log.warn("播放优选查询失败,按原源播放", {
          id: song.id,
          err: (e as Error)?.message || e,
        });
        return song;
      }
    }

    // C1:核心源都不可用/没有 → 组内多条 web 行排序迭代(单条时原样返回)。
    if (playPreferenceActive()) {
      try {
        const webRows = db
          .select()
          .from(songs)
          .where(and(eq(songs.groupId, song.groupId), eq(songs.type, "web")))
          .orderBy(songs.createdAt)
          .all();
        if (webRows.length > 1) {
          const pick = await pickUsableWebRow(webRows, song);
          if (pick && pick.id !== song.id) {
            log.info("播放优选:同组 web 源切换", {
              fromId: song.id,
              toId: pick.id,
              pluginEntry: pick.pluginEntry || "",
            });
            return pick;
          }
        }
      } catch (e) {
        log.warn("播放优选查询失败,按原源播放", {
          id: song.id,
          err: (e as Error)?.message || e,
        });
      }
    }
    return song;
  }

  // ---------- 核心曲库源:方向 2(不可用 → 组内 web 回退) ----------
  if (
    songType !== "web" &&
    song.groupId &&
    playPreferenceActive() &&
    fallbackToWebEnabled()
  ) {
    if (!(await probeLocalSourceOk(song))) {
      try {
        const webRows = db
          .select()
          .from(songs)
          .where(and(eq(songs.groupId, song.groupId), eq(songs.type, "web")))
          .orderBy(songs.createdAt)
          .all();
        if (webRows.length) {
          const alt = await pickUsableWebRow(webRows, song);
          if (alt && alt.id !== song.id) {
            log.info("流回退:核心曲库源不可用,切组内 web 源", {
              localId: song.id,
              webId: alt.id,
              title: alt.title || "",
            });
            return alt;
          }
        }
      } catch (e) {
        log.warn("流回退查询失败,按原源播放", {
          id: song.id,
          err: (e as Error)?.message || e,
        });
      }
    }
  }
  return song;
}
