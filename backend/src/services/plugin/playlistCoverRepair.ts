// ==================== 内置插件:歌单封面修复 ====================
//
// 背景:2026-12-26 的清理把歌单封面字段与 pl-* 封面文件全部清掉(240 实测 3311 个歌单
// 有 3290 个缺封面),而歌单封面本身是可重建的派生数据:
//   1) 先按原导入来源重新获取:内置导入插件(QQ/网易云)走轻量 fetchCover;
//      通过 go-music-dl 等 playlistSearch 插件导入的伪链接(gmdl://keyword|recommend|
//      mine|chart、go-music-dl://...)按「平台 + 歌单 id」反查原平台链接或调用
//      playlistSearch 按歌单名搜索并精确匹配 id,命中后下载官方封面;
//   2) 源里确实取不到(或平台不提供封面)时,从歌单内可播且封面文件真实存在的歌曲
//      里随机抽一张,复制成歌单专属封面文件 pl-<id>.<ext> 落库。
//
// 运维约束(数据回填):手动触发、单飞(jobRunner 同插件串行锁)、幂等可重跑
// (默认只修缺失/文件失效的封面)、并发可配(默认 3)、逐条容错不中断整批、
// 每 50 条打进度日志;不删歌单、不动曲目,只写 playlists.cover_art 与 pl-* 文件。

import { db, sqlite } from "../../db/index.js";
import { playlists } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { createLogger } from "../../utils/logger.js";
import { getEnabledByCapability, getPluginConfig } from "../../plugins/registry.js";
import type { PluginManifest } from "../../plugins/types.js";
import { cacheRemoteCover, copyOnlineCoverToRef, listPlayableCoverRefs, resolveCoverFile } from "../playlistCover.js";
import { findUrlImporter } from "./playlistImport.js";

const log = createLogger("PLAYLIST-COVER-REPAIR");

export const PLAYLIST_COVER_REPAIR_PLUGIN_ID = "playlist-cover-repair";

/** 从歌单记录解析出的「原导入来源」引用。 */
export interface PlaylistSourceRef {
  /** url=真实分享链接(走 importer);platform=伪链接/平台+id(走 importer 反查或 playlistSearch)。 */
  kind: "url" | "platform" | "none";
  url?: string;
  platform?: string;
  id?: string;
  /** 是否榜单类(gmdl://chart/...,QQ 榜单需用 toplist 接口)。 */
  chart?: boolean;
}

/**
 * 解析歌单的原导入来源。兼容:
 *   - http(s) 真实分享链接
 *   - gmdl://keyword|mine|chart/<platform>/<id>
 *   - gmdl://recommend/<id> + source_platform(推荐歌单)
 *   - go-music-dl://<platform>/<id>
 *   - apple-music://<platform>/<id> / huawei-chart://<platform>/<id>
 *   - 兜底:有 source_platform + external_id 时按平台歌单处理
 */
export function parsePlaylistSource(input: {
  sourceUrl?: string | null;
  sourcePlatform?: string | null;
  externalId?: string | null;
}): PlaylistSourceRef {
  const url = String(input.sourceUrl || "").trim();
  const plat = String(input.sourcePlatform || "").trim().toLowerCase();
  const ext = String(input.externalId || "").trim();

  if (/^https?:\/\//i.test(url)) return { kind: "url", url };

  let m: RegExpMatchArray | null;
  if ((m = url.match(/^gmdl:\/\/recommend\/([^/?#]+)/i))) {
    const id = ext || m[1];
    return plat && id ? { kind: "platform", platform: plat, id } : { kind: "none" };
  }
  if ((m = url.match(/^gmdl:\/\/(keyword|mine|chart)\/([^/?#]+)\/([^/?#]+)/i))) {
    return {
      kind: "platform",
      platform: m[2].toLowerCase(),
      id: m[3],
      chart: m[1].toLowerCase() === "chart",
    };
  }
  if ((m = url.match(/^(?:go-music-dl|apple-music|huawei-chart):\/\/([^/?#]+)\/([^/?#]+)/i))) {
    return { kind: "platform", platform: m[1].toLowerCase(), id: m[2] };
  }
  if (plat && ext) return { kind: "platform", platform: plat, id: ext };
  return { kind: "none" };
}

/** 平台歌单 id → 内置导入插件可识别的标准链接(仅 QQ/网易云有内置导入插件)。 */
function buildPlatformImporterUrl(ref: PlaylistSourceRef): string | null {
  if (ref.kind !== "platform" || !ref.platform || !ref.id) return null;
  const id = encodeURIComponent(ref.id);
  if (ref.platform === "netease") return `https://music.163.com/playlist?id=${id}`;
  if (ref.platform === "qq") {
    return ref.chart
      ? `https://y.qq.com/n/ryqq/toplist/${id}`
      : `https://y.qq.com/n/ryqq/playlist/${id}`;
  }
  return null;
}

/** 把搜索结果里的封面地址归一化为可下载的 http(s) 绝对地址(相对路径用插件 baseUrl 补全)。 */
function normalizeCoverUrl(raw: unknown, config?: Record<string, any>): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("//")) return "https:" + s;
  if (s.startsWith("/")) {
    const base = String(config?.baseUrl || "").replace(/\/+$/, "");
    return base ? base + s : null;
  }
  return null;
}

/** 经已启用导入插件的轻量 fetchCover 取封面(不拉整份曲目)。 */
async function tryImporterCover(url: string): Promise<string | null> {
  const imp = findUrlImporter(url) as any;
  if (typeof imp?.fetchCover !== "function") return null;
  try {
    const cover = await imp.fetchCover(url);
    return normalizeCoverUrl(cover);
  } catch {
    return null;
  }
}

/**
 * 经 playlistSearch 能力插件(如 go-music-dl)按歌单名搜索,精确匹配「平台 + id」后取封面。
 * 搜索结果字段:id/source/name/cover;必须 id 与 source 同时匹配,避免同名错配。
 */
async function trySearchProviderCover(name: string, platform: string, id: string): Promise<string | null> {
  if (!name || !platform || !id) return null;
  const providers = getEnabledByCapability("playlistSearch").filter(
    (p) => typeof p.impl?.searchPlaylists === "function",
  );
  for (const p of providers) {
    const plats = p.manifest.platforms || [];
    if (plats.length > 0 && !plats.includes(platform)) continue;
    const cfg = getPluginConfig(p.manifest.id) || {};
    try {
      const res = await p.impl.searchPlaylists(cfg, { query: name, sources: [platform] });
      const list: any[] = Array.isArray(res?.playlists) ? res.playlists : [];
      const hit = list.find(
        (x) => String(x?.id ?? "") === String(id) && String(x?.source ?? "") === platform,
      );
      const cover = hit ? normalizeCoverUrl(hit.cover, cfg) : null;
      if (cover) return cover;
    } catch (e: any) {
      log.debug(`playlistSearch 插件查询失败(${p.manifest.id})`, { err: String(e?.message || e) });
    }
  }
  return null;
}

/** 按原导入来源找官方封面 URL;找不到返回 null(调用方走随机兜底)。 */
export async function findSourceCoverUrl(
  playlist: { name?: string | null },
  ref: PlaylistSourceRef,
): Promise<string | null> {
  if (ref.kind === "url" && ref.url) {
    return tryImporterCover(ref.url);
  }
  if (ref.kind === "platform" && ref.platform && ref.id) {
    const built = buildPlatformImporterUrl(ref);
    if (built) {
      const viaImporter = await tryImporterCover(built);
      if (viaImporter) return viaImporter;
    }
    return trySearchProviderCover(String(playlist.name || "").trim(), ref.platform, ref.id);
  }
  return null;
}

export type RepairOutcome = "source" | "random" | "failed";

function writePlaylistCover(playlistId: string, coverRef: string): boolean {
  try {
    db.update(playlists).set({ coverArt: coverRef }).where(eq(playlists.id, playlistId)).run();
    return true;
  } catch (e: any) {
    log.warn("写入歌单封面失败", { playlistId, err: String(e?.message || e) });
    return false;
  }
}

/**
 * 随机兜底候选:先用 listPlayableCoverRefs(快速,仅扫前 50 条可播曲目);
 * 若前 50 条都没有可用封面,再全量扫描整张歌单的带封面字段条目(避免长歌单的封面
 * 落在第 50 条之后被漏掉,如部分 90+ 首歌单只有后段曲目有封面)。
 */
function collectRandomCoverCandidates(playlistId: string): string[] {
  const fast = listPlayableCoverRefs(playlistId);
  if (fast.length > 0) return fast;
  const rows = sqlite
    .prepare(
      `SELECT s.cover_art AS songCover, a.cover_art AS albumCover
       FROM playlist_songs ps
       JOIN songs s ON ps.song_id = s.id
       LEFT JOIN albums a ON a.id = s.album_id
       WHERE ps.playlist_id = ? AND ps.playable = 1 AND ps.song_id IS NOT NULL
         AND ((s.cover_art IS NOT NULL AND s.cover_art <> '')
           OR (a.cover_art IS NOT NULL AND a.cover_art <> ''))
       ORDER BY ps.position ASC`,
    )
    .all(playlistId) as { songCover: string | null; albumCover: string | null }[];
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const c = r.songCover && r.songCover.trim() ? r.songCover : r.albumCover || null;
    if (!c || seen.has(c)) continue;
    seen.add(c);
    if (resolveCoverFile(c)) refs.push(c);
  }
  return refs;
}

/** 修复单个歌单:先原来源,取不到再随机抽歌单内一张可用歌曲封面(复制为 pl-<id>.<ext>)。 */
export async function repairOnePlaylist(playlist: {
  id: string;
  name?: string | null;
  sourceUrl?: string | null;
  sourcePlatform?: string | null;
  externalId?: string | null;
}): Promise<RepairOutcome> {
  const pid = playlist.id;
  const ref = parsePlaylistSource(playlist);

  let coverUrl: string | null = null;
  try {
    coverUrl = await findSourceCoverUrl(playlist, ref);
  } catch (e: any) {
    log.debug("原来源取封面异常", { playlistId: pid, err: String(e?.message || e) });
  }
  if (coverUrl) {
    const cached = await cacheRemoteCover(coverUrl, `pl-${pid}`, true);
    if (cached && writePlaylistCover(pid, cached)) return "source";
  }

  // 兜底:从歌单内可播且有真实封面文件的歌曲/专辑里随机抽一张,复制为歌单专属文件。
  try {
    const refs = collectRandomCoverCandidates(pid);
    if (refs.length > 0) {
      const pick = refs[Math.floor(Math.random() * refs.length)];
      const copied = copyOnlineCoverToRef(pick, `pl-${pid}`);
      if (copied && writePlaylistCover(pid, copied)) return "random";
    }
  } catch (e: any) {
    log.warn("随机封面兜底失败", { playlistId: pid, err: String(e?.message || e) });
  }
  return "failed";
}

export interface RepairPlaylistCoversOptions {
  /** 默认 false:只修「cover_art 为空或指向文件不存在」的歌单;true:全部重刷。 */
  overwriteExisting?: boolean;
  /** 并发数(默认 3,限制 1-8)。 */
  concurrency?: number;
  /** 可选中止信号(批量子进程 abort / 测试用)。 */
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface RepairPlaylistCoversStats {
  scanned: number;
  candidates: number;
  skippedExisting: number;
  sourceRestored: number;
  randomFallback: number;
  failed: number;
  aborted: boolean;
  durationMs: number;
}

/** 批量修复歌单封面(幂等:默认跳过已有有效封面的歌单)。 */
export async function repairPlaylistCovers(
  opts: RepairPlaylistCoversOptions = {},
): Promise<RepairPlaylistCoversStats> {
  const t0 = Date.now();
  const rows = db
    .select({
      id: playlists.id,
      name: playlists.name,
      coverArt: playlists.coverArt,
      sourceUrl: playlists.sourceUrl,
      sourcePlatform: playlists.sourcePlatform,
      externalId: playlists.externalId,
    })
    .from(playlists)
    .all();

  const candidates = opts.overwriteExisting
    ? rows
    : rows.filter((r) => !r.coverArt || !resolveCoverFile(r.coverArt));

  const stats: RepairPlaylistCoversStats = {
    scanned: rows.length,
    candidates: candidates.length,
    skippedExisting: rows.length - candidates.length,
    sourceRestored: 0,
    randomFallback: 0,
    failed: 0,
    aborted: false,
    durationMs: 0,
  };

  const rawConc = Math.floor(Number(opts.concurrency) || 3);
  const concurrency = Math.max(1, Math.min(8, rawConc));
  let next = 0;
  let done = 0;

  const worker = async () => {
    for (;;) {
      if (opts.signal?.aborted) {
        stats.aborted = true;
        return;
      }
      const i = next++;
      if (i >= candidates.length) return;
      const row = candidates[i];
      let outcome: RepairOutcome = "failed";
      try {
        outcome = await repairOnePlaylist(row);
      } catch (e: any) {
        log.warn("修复歌单封面异常", { playlistId: row.id, err: String(e?.message || e) });
      }
      if (outcome === "source") stats.sourceRestored++;
      else if (outcome === "random") stats.randomFallback++;
      else stats.failed++;
      done++;
      if (done % 50 === 0 || done === candidates.length) {
        log.info(`进度 ${done}/${candidates.length}`, {
          source: stats.sourceRestored,
          random: stats.randomFallback,
          failed: stats.failed,
        });
        opts.onProgress?.(done, candidates.length);
      }
    }
  };

  const workers = Math.min(concurrency, candidates.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  stats.durationMs = Date.now() - t0;
  log.info("歌单封面修复完成", { ...stats });
  return stats;
}

export const playlistCoverRepairManifest: PluginManifest = {
  id: PLAYLIST_COVER_REPAIR_PLUGIN_ID,
  name: "歌单封面修复",
  version: "1.0.0",
  type: "sync",
  description: "按原导入来源重新获取被清理的歌单封面，取不到时从歌单内随机抽取一张歌曲封面兜底",
  capabilities: ["playlistCoverRepair"],
  defaultEnabled: true,
  // 纯手动触发(插件详情页「立即修复封面」),不参与每日定时/启动补拉。
  schedules: false,
  configSchema: [
    {
      key: "overwriteExisting",
      label: "覆盖已有有效封面",
      type: "switch",
      default: false,
      help: "关闭(默认):只修复没有封面或封面文件已丢失的歌单;开启:对所有歌单重新获取并覆盖。",
    },
    {
      key: "concurrency",
      label: "并发数",
      type: "number",
      default: 3,
      help: "同时向在线来源查询的歌单数(1-8)。越大越快，但更容易触发上游限流。",
    },
  ],
  i18n: {
    en: {
      name: "Playlist Cover Repair",
      description:
        "Restores cleaned playlist covers from their original import source, falling back to a random song cover inside the playlist",
      documentation: `### Features
Restores playlist covers that are missing or whose cover files no longer exist.

### How it works
1. Scans all playlists; by default only those without a cover or whose cover file is missing are processed;
2. First tries the original import source:
   - Built-in QQ / NetEase importers fetch the official cover with a lightweight cover-only request;
   - Plugin pseudo-links (gmdl://..., go-music-dl://...) are matched through enabled playlist-search plugins (e.g. go-music-dl) by playlist name + platform + playlist id;
3. If no source cover is available (or the original playlist truly has none), copies a random cover from a playable song inside the playlist to \`pl-<id>.<ext>\`;
4. Safe to run repeatedly: playlists with a valid cover are skipped unless "Overwrite existing covers" is enabled.`,
      fields: {
        overwriteExisting: {
          label: "Overwrite existing valid covers",
          help: "Off (default): only repair playlists without a cover or whose cover file is missing; On: re-fetch and overwrite every playlist cover.",
        },
        concurrency: {
          label: "Concurrency",
          help: "How many playlists to query from online sources at once (1-8). Higher is faster but more likely to hit upstream rate limits.",
        },
      },
    },
  },
  documentation: `### 功能介绍
修复被清理后缺失的歌单封面（封面字段为空或封面文件已丢失）。

### 处理逻辑
1. 扫描全部歌单；默认只处理没有封面或封面文件不存在的歌单（可在配置里打开「覆盖已有有效封面」强制重刷）；
2. 先按原导入来源重新获取：
   - 内置 QQ / 网易云导入插件走轻量「只取封面」接口（不拉整份曲目）；
   - 通过 go-music-dl 等歌单搜索插件导入的伪链接（\`gmdl://keyword|recommend|mine|chart\`、\`go-music-dl://...\`）按「平台 + 歌单 id」调用歌单搜索，按歌单名搜索并精确匹配 id 后取官方封面；
3. 原来源取不到（或原歌单本身没有封面）时，从歌单内可播且封面文件真实存在的歌曲里随机抽一张，复制成歌单专属封面 \`pl-<id>.<ext>\`；
4. 幂等可重复执行：已有有效封面的歌单默认跳过，只写 \`playlists.cover_art\` 与封面文件，不动歌单曲目。

### 使用方式
在插件详情页点击「立即修复封面」，后台执行完成后显示统计摘要（原来源恢复 / 随机兜底 / 失败 / 跳过数量）。`,
};

export const playlistCoverRepairPlugin = {
  async runDailyJob(): Promise<string> {
    const cfg = getPluginConfig(PLAYLIST_COVER_REPAIR_PLUGIN_ID) || {};
    const overwriteExisting = cfg.overwriteExisting === true;
    const concurrency = Number(cfg.concurrency) || 3;
    const s = await repairPlaylistCovers({ overwriteExisting, concurrency });
    return `封面修复完成：扫描 ${s.scanned} 个歌单，缺封面 ${s.candidates} 个；原来源恢复 ${s.sourceRestored}，随机兜底 ${s.randomFallback}，失败 ${s.failed}，已有封面跳过 ${s.skippedExisting}（耗时 ${(s.durationMs / 1000).toFixed(1)}s）`;
  },
};
