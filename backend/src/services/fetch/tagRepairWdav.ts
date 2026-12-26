// ==================== WebDAV 标签修复（纯内存：下载 → 改标签 → 回传） ====================
//
// 与本地修复（tagRepair.repairSongTags）的区别只在「文件怎么进、怎么出」：
//   本地：music-metadata 读文件头 + ffmpeg 写临时文件后 rename；
//   云盘：整文件读进内存 Buffer → 用 memTags 直接重组 metadata → PUT 临时名 → MOVE 覆盖。
// 全程不落盘（临时文件也不需要），一次只持有一首歌的 Buffer。
//
// 2026-12-26 内容确定性判官全生命周期收口（M6/D8/L7）：
//   - 整文件写标签前必须 judgeBuffer(..., purpose="repair") 判官通过并拿到 realTags；
//     判官通过前不得写任何标签/DB/封面；判死/无锚点直接跳过；
//   - 只有「文件头显示标签齐全 且 DB 也无需补写」的纯读快速路径才不下载整文件；
//   - 缺失维度用 realTags 判断；已有真实标签不覆盖；DB 标题/歌手只补空，专辑只补空/占位；
//   - 在线封面/歌词候选必须带证据并通过 L1；专辑封面落盘/回写前必须判官通过。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sqlite } from "../../db/index.js";
import { getDataDir } from "../../utils/env.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("wdav-repair");
import { applyTagsVariant, type SongTags } from "./tagWriter.js";
import { containerOfName, readTags, writeTags, type Container, type MemTags } from "./memTags.js";
import { albumIsPlaceholder, isPlaceholderAlbum, needLyricByFile, writableAlbum } from "./tagTrust.js";
import {
  searchCoverWithEvidence,
  searchLyricsWithEvidence,
  searchMetadataWithEvidence,
} from "../../plugins/providers.js";
import {
  wdavCtxOfSource,
  wdavDelete,
  wdavGetRange,
  wdavGetWhole,
  wdavProbeTags,
  wdavPathParts,
  wdavReplaceFile,
  wdavPut,
  wdavSize,
  wdavTmpNameFor,
} from "./wdavIO.js";
import type { FetchConfig } from "./config.js";
import { judgeBuffer } from "../contentJudge/judge.js";
import { judgeAssetIdentity, judgeCoverAsset, judgeLyricAsset } from "../contentJudge/assetJudge.js";
import { rememberRealTags } from "../contentJudge/anchor.js";
import type { ContentJudgeRealTags } from "../contentJudge/types.js";

export interface WdavRepairRow {
  id: string;
  title: string;
  artist: string | null;
  album: string | null;
  duration: number | null;
  path: string;
  has_lyrics: number | null;
  album_id: string | null;
  source_data: string | null;
  url: string | null;
}

export interface WdavRepairOutcome {
  /** error = 写盘/上传失败（**不可当 skip**：游标不能前进，否则这首歌永久漏掉） */
  outcome: "fixed" | "unobtainable" | "skip" | "error";
  cover: boolean;
  lyric: boolean;
  album: boolean;
  meta: boolean;
  /** 供进度面板显示的说明（失败原因 / 跳过原因） */
  note?: string;
}

const none = (note?: string): WdavRepairOutcome => ({
  outcome: "skip",
  cover: false,
  lyric: false,
  album: false,
  meta: false,
  note,
});

/** DB 专辑值归一（占位/空 → 空串）。 */
function dbAlbumOf(raw: string | null | undefined): string {
  const v = String(raw ?? "").trim();
  return isPlaceholderAlbum(v) ? "" : v;
}

/** 判官通过凭证校验（专辑封面落盘/回写前必须携带）。 */
function wdavProofOk(proof: unknown): boolean {
  const p = proof as any;
  return (
    !!p &&
    p.ok === true &&
    !!p.anchor &&
    typeof p.anchor.title === "string" &&
    typeof p.anchor.artist === "string"
  );
}

/** 下载封面图（插件会给 URL），上限 8MB，失败返回 null。 */
async function fetchImageBytes(url: string): Promise<{ data: Buffer; mime: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") || 0);
    if (len > 8 * 1024 * 1024) return null;
    const data = Buffer.from(await res.arrayBuffer());
    if (!data.length || data.length > 8 * 1024 * 1024) return null;
    const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    return { data, mime: mime.startsWith("image/") ? mime : "image/jpeg" };
  } catch {
    return null;
  }
}

/** 把封面落到 data/covers（与本地修复同款命名），返回文件引用。 */
function saveAlbumCover(albumId: string, cover: { data: Buffer; mime: string }): string | null {
  try {
    const ext = cover.mime === "image/png" ? "png" : cover.mime === "image/gif" ? "gif" : "jpg";
    const dir = join(getDataDir(), "covers");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${albumId}.${ext}`), cover.data);
    return `${albumId}.${ext}`;
  } catch (e) {
    log.warn(`[wdav-repair] 封面落盘失败 album=${albumId}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * 修复一首 WebDAV 歌曲。调用方保证该曲 path 以 `w:` 开头。
 * 全程内存；上传用「临时名 + MOVE 覆盖」保证原文件直到最后一步才变。
 */
export async function repairWebdavSongTags(
  row: WdavRepairRow,
  cfg: FetchConfig,
): Promise<WdavRepairOutcome> {
  const parts = wdavPathParts(row.path);
  if (!parts) return none("路径不是 WebDAV 形态");
  const container = containerOfName(parts.filePath);
  if (!container) return none(`容器不支持内嵌标签(${parts.filePath.slice(-6)})`);

  const ctx = wdavCtxOfSource(parts.sourceId);
  if (!ctx) return none("找不到音乐源配置");

  // 1) 快速路径：只读头部；只有「文件头已齐 且 DB 无需补写」才允许不下载整文件直接跳过。
  //    任何会写标签/DB/封面的路径都必须整文件下载并过判官（见下方）。
  let headTags: MemTags;
  try {
    headTags = readTags(await wdavProbeTags(ctx, parts.filePath, container), container);
  } catch (e) {
    return none(`读文件头失败: ${e instanceof Error ? e.message : e}`);
  }
  const dbAlbum = dbAlbumOf(row.album);
  const dbAlbumIsPlaceholder = albumIsPlaceholder(dbAlbum, row.title);
  let albumCoverPresent = false;
  if (row.album_id) {
    try {
      const cur = sqlite.prepare("SELECT cover_art FROM albums WHERE id = ?").get(row.album_id) as
        | { cover_art: string | null }
        | undefined;
      albumCoverPresent = !!String(cur?.cover_art ?? "").trim();
    } catch {
      albumCoverPresent = false;
    }
  }
  const headAllPresent =
    !!headTags.cover &&
    !needLyricByFile(headTags.lyric) &&
    !!headTags.album &&
    !!headTags.title &&
    !!headTags.artist;
  const dbNoWriteNeeded = !!row.has_lyrics && (!row.album_id || albumCoverPresent);
  if (headAllPresent && dbNoWriteNeeded) {
    return none("标签已齐（只读了文件头，未下载整文件）");
  }

  // 2) 整文件进内存 → 判官（repair 用途）通过并拿到 realTags 之前，不得写任何标签/DB/封面。
  let buf: Buffer;
  try {
    buf = await wdavGetWhole(ctx, parts.filePath);
  } catch (e) {
    return none(`下载失败: ${e instanceof Error ? e.message : e}`);
  }
  const jv = await judgeBuffer(
    buf,
    Number(row.duration) || 0,
    { title: row.title, artist: row.artist, album: row.album },
    undefined,
    "repair",
  );
  if (jv.dead || !jv.realTags) {
    return none(`判官未通过(${jv.reason || "no-real-tags"})`);
  }
  const real = jv.realTags;
  rememberRealTags(row.id, real, "repair");
  const proof = { ok: true as const, anchor: real };

  let embedded: MemTags;
  try {
    embedded = readTags(buf, container);
  } catch (e) {
    return none(`解析标签失败: ${e instanceof Error ? e.message : e}`);
  }

  let needCover = !real.hasCover;
  let needLyric = needLyricByFile(!!real.lyric);
  let needAlbum = !real.album && Boolean(dbAlbum) && !dbAlbumIsPlaceholder;
  let needTitle = !real.title;
  let needArtist = !real.artist;
  let needMeta = needTitle || needArtist;

  if (!needCover && !needLyric && !needAlbum && !needMeta) {
    // 判官通过且文件标签齐：只补 DB 的 has_lyrics / 专辑封面（不重写文件）。
    try {
      const now = new Date().toISOString();
      if (!row.has_lyrics && real.lyric) {
        sqlite.prepare("UPDATE songs SET has_lyrics = 1, updated_at = ? WHERE id = ?").run(now, row.id);
      }
      if (row.album_id && real.hasCover && embedded.cover) {
        const cur = sqlite.prepare("SELECT cover_art FROM albums WHERE id = ?").get(row.album_id) as
          | { cover_art: string | null }
          | undefined;
        if (cur && !String(cur.cover_art ?? "").trim() && wdavProofOk(proof)) {
          const ref = saveAlbumCover(row.album_id, { data: embedded.cover.data, mime: embedded.cover.mime });
          if (ref) {
            sqlite
              .prepare("UPDATE albums SET cover_art = ?, updated_at = ? WHERE id = ?")
              .run(ref, now, row.album_id);
          }
        }
      }
    } catch (e) {
      log.warn(`[wdav-repair] DB 回写失败 song=${row.id}: ${e instanceof Error ? e.message : e}`);
    }
    return none("标签已齐（判官通过，无需写标签）");
  }

  let sd: { source?: string; provider?: string } = {};
  try {
    sd = row.source_data ? JSON.parse(row.source_data) : {};
  } catch {
    /* 旧数据无 source_data */
  }
  // 修复锚点：真实标签优先；无标签修复时用 DB 身份/时长作为允许的锚点（D2/D8）。
  const repairAnchor: ContentJudgeRealTags = {
    ...real,
    title: real.title || String(row.title || "").trim(),
    artist: real.artist || String(row.artist || "").trim(),
    album: real.album || dbAlbum,
    durationSec: real.durationSec ?? (Number(row.duration) > 0 ? Number(row.duration) : null),
  };
  const songInput = {
    title: repairAnchor.title,
    artist: repairAnchor.artist || null,
    album: repairAnchor.album || null,
    duration: repairAnchor.durationSec ?? row.duration,
    url: row.url,
    source: sd.source ?? sd.provider ?? null,
  };

  const tags: SongTags = {};
  let gotCover: { data: Buffer; mime: string } | null = null;

  // 元数据：候选证据必须对锚点通过 L1；只取缺失的 title/artist（专辑见下方）。
  let meta: { title?: string; artist?: string; album?: string } | null = null;
  if (needCover || needAlbum || needMeta) {
    try {
      const hit = await searchMetadataWithEvidence(songInput as any, {
        validateMetadata: (_m, ev) => judgeAssetIdentity(repairAnchor, ev, "metadata").ok,
      });
      const m = hit?.metadata;
      if (m && hit && judgeAssetIdentity(repairAnchor, hit.match, "metadata").ok) {
        meta = { title: m.title, artist: m.artist, album: m.album };
      }
    } catch (e) {
      log.warn(`[wdav-repair] 取元数据失败 song=${row.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  const metaAlbum = String(meta?.album ?? "").trim();

  if (needCover) {
    try {
      const hit = await searchCoverWithEvidence(songInput as any, {
        validateCover: (_url, evidence) => judgeCoverAsset(repairAnchor, evidence).ok,
      });
      if (hit && judgeCoverAsset(repairAnchor, hit.match).ok) {
        gotCover = await fetchImageBytes(hit.url);
        if (gotCover) tags.cover = gotCover.data;
      } else if (hit) {
        log.warn(`[wdav-repair] 封面未通过判官，跳过 song=${row.id} title=${row.title}`);
      }
    } catch (e) {
      log.warn(`[wdav-repair] 取封面失败 song=${row.id}: ${e instanceof Error ? e.message : e}`);
    }
  }

  if (needLyric) {
    try {
      const hit = await searchLyricsWithEvidence(songInput as any, {
        validateLyrics: (text, evidence) => judgeLyricAsset(repairAnchor, evidence, text).ok,
      });
      if (hit && judgeLyricAsset(repairAnchor, hit.match, hit.text).ok) {
        tags.lyric = hit.text;
      } else if (hit) {
        log.warn(`[wdav-repair] 歌词未通过判官，不写入 song=${row.id} title=${row.title}`);
      }
    } catch (e) {
      log.warn(`[wdav-repair] 取歌词失败 song=${row.id}: ${e instanceof Error ? e.message : e}`);
    }
  }

  // 专辑：DB 值可信就用 DB 值，否则用通过 L1 的元数据专辑；「专辑=歌名」一律不写（占位值）。
  if (needAlbum) {
    const target = writableAlbum({ dbAlbum, metaAlbum, title: row.title });
    if (target) tags.album = target;
  }
  if (needTitle && meta?.title) tags.title = meta.title;
  if (needArtist && meta?.artist) tags.artist = meta.artist;

  applyTagsVariant(tags, cfg.chineseVariant);

  const patch: MemTags = {
    title: tags.title,
    artist: tags.artist,
    album: tags.album,
    lyric: tags.lyric,
    cover: gotCover ? { data: gotCover.data, mime: gotCover.mime } : undefined,
  };
  const anything =
    patch.title !== undefined ||
    patch.artist !== undefined ||
    patch.album !== undefined ||
    patch.lyric !== undefined ||
    patch.cover !== undefined;
  if (!anything) {
    return { outcome: "unobtainable", cover: false, lyric: false, album: false, meta: false, note: "各来源均未取到" };
  }

  // 5) 内存改标签（判官已通过）
  let out: Buffer;
  try {
    out = writeTags(buf, container as Container, patch);
  } catch (e) {
    return none(`写标签失败: ${e instanceof Error ? e.message : e}`);
  }
  buf = Buffer.alloc(0); // 尽早释放原 Buffer

  // 6) 上传：临时名 → 校验 → MOVE 覆盖
  const tmpPath = wdavTmpNameFor(parts.filePath, row.id);
  try {
    await wdavPut(ctx, tmpPath, out);
  } catch (e) {
    await wdavDelete(ctx, tmpPath);
    return { ...none(`上传失败: ${e instanceof Error ? e.message : e}`), outcome: "error" };
  }

  // 校验上传内容（PUT 到临时名后读回头部解析，确认标签真的在）
  try {
    const remoteSize = await wdavSize(ctx, tmpPath);
    if (remoteSize !== null && remoteSize !== out.length) {
      await wdavDelete(ctx, tmpPath);
      return { ...none(`上传字节数不符(远端 ${remoteSize} / 本地 ${out.length})`), outcome: "error" };
    }
    const head = await wdavGetRange(ctx, tmpPath, Math.min(out.length - 1, 256 * 1024));
    const check = readTags(head, container);
    const wantLyric = patch.lyric !== undefined && patch.lyric !== "";
    const wantCover = patch.cover !== undefined;
    const wantAlbum = patch.album !== undefined;
    if ((wantLyric && !check.lyric) || (wantCover && !check.cover) || (wantAlbum && !check.album)) {
      await wdavDelete(ctx, tmpPath);
      return { ...none("上传后回读校验未通过（标签没写进去）"), outcome: "error" };
    }
  } catch (e) {
    await wdavDelete(ctx, tmpPath);
    return { ...none(`上传校验失败: ${e instanceof Error ? e.message : e}`), outcome: "error" };
  }

  try {
    // 该网关 MOVE 到已存在的目标会 500 ⇒ 交给 wdavReplaceFile 处理（删后改名 + PUT 兜底）
    await wdavReplaceFile(ctx, tmpPath, parts.filePath, out);
  } catch (e) {
    await wdavDelete(ctx, tmpPath);
    return { ...none(`替换失败: ${e instanceof Error ? e.message : e}`), outcome: "error" };
  }

  // 7) 回写 DB（判官已通过；只补空白维度，不覆盖既有值）
  try {
    const now = new Date().toISOString();
    if (patch.lyric) {
      sqlite.prepare("UPDATE songs SET has_lyrics = 1, updated_at = ? WHERE id = ?").run(now, row.id);
    }
    // D8：专辑只补空/占位。
    if (patch.album && (!String(row.album ?? "").trim() || dbAlbumIsPlaceholder)) {
      sqlite
        .prepare("UPDATE songs SET album = ?, updated_at = ? WHERE id = ?")
        .run(String(patch.album), now, row.id);
    }
    if (gotCover && row.album_id && wdavProofOk(proof)) {
      const ref = saveAlbumCover(row.album_id, gotCover);
      if (ref) {
        const cur = sqlite.prepare("SELECT cover_art FROM albums WHERE id = ?").get(row.album_id) as
          | { cover_art: string | null }
          | undefined;
        if (cur && !String(cur.cover_art ?? "").trim()) {
          sqlite
            .prepare("UPDATE albums SET cover_art = ?, updated_at = ? WHERE id = ?")
            .run(ref, now, row.album_id);
        }
      }
    }
    // D8：标题/歌手只补空。
    if (patch.title || patch.artist) {
      sqlite
        .prepare(
          "UPDATE songs SET title = COALESCE(NULLIF(title, ''), ?), artist = COALESCE(NULLIF(artist, ''), ?), updated_at = ? WHERE id = ?",
        )
        .run(patch.title ?? "", patch.artist ?? "", now, row.id);
    }
  } catch (e) {
    log.warn(`[wdav-repair] DB 回写失败 song=${row.id}: ${e instanceof Error ? e.message : e}`);
  }

  log.info(
    `[wdav-repair] 已修复 song=${row.id} ${row.title} | cover=${Boolean(patch.cover)} lyric=${Boolean(patch.lyric)} album=${Boolean(patch.album)} meta=${Boolean(patch.title || patch.artist)}`,
  );
  return {
    outcome: "fixed",
    cover: Boolean(patch.cover),
    lyric: Boolean(patch.lyric),
    album: Boolean(patch.album),
    meta: Boolean(patch.title || patch.artist),
  };
}
