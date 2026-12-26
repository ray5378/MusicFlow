// ==================== 内容确定性判官（播放/下载/洗版/修复共用核心判定） ====================
//
// 纯判定层：不碰缓存/索引/数据库；配置由调用方决定（默认读 core-content-judge 插件配置）。
// 最高原则（2026-12-26 用户拍板）：**判官永久开启不可关闭；宁愿拿不到，不允许错误通过**。
//   - 解析不出/信息不足/无锚点/别名确认失败 ⇒ 判死，不靠弱信号放行；
//   - 唯一例外「无标签允许播放」(allowTaglessPlayback，默认开)：仅 purpose=play 且无标签时，
//     在仍通过音频头/体积/时长/码率/（有标签时的）身份等其余限制后放行本次**内存播放**；
//     不写锚点、不落盘、不落库；下载/洗版仍永久 dead:tagless（不受该开关影响）；
//     仅标签修复用途 repair 允许无标签修复，但必须至少有有效时长或有效身份字段作为锚点；
//   - 歌手比较可注入严格别名匹配器（只认 artist_alias.kind='alias'，受 allowArtistAlias 开关控制）。
// 规则：
//   1. sniff 非音频 → dead: not-audio（HTML/JSON 错误页假成功）；
//   2. 体积小于最小文件 → too-small；但小于期望时长 × 32kbps 硬地板 → too-small-hard；
//   3. metadata 解析失败 → dead: unverifiable（fail-closed）；
//   4. 标签身份矛盾 → dead: identity（标题/歌手强校验；专辑不强制）；
//      期望标题带版本标注而音频无标题标签 → 仍 dead: identity（版本无法确认）；
//      无标签音频（标题或歌手标签缺任一）→ download 永久 dead: tagless；repair 需有锚点；
//      play：默认允许播放例外（taglessPlayback=true，继续过其余限制、仅内存不落盘）；
//      关闭「无标签允许播放」后仍 dead: tagless；
//   5. 能解析出时长且 |actual - expected| > durationDeltaSec → dead: preview；
//   6. 解析不出时长但有码率 → 按 bytes*8/bitrate 推算，使用独立 bitrateDeltaSec；
//   7. 有时长基准但既无时长也无码率 → dead: unverifiable（无法核实完整性）；
//   8. 判官通过/判死都会尽量返回从音频实际 metadata 提取的 realTags（写入/修复/歌词封面锚点用）。

import { createReadStream, statSync } from "node:fs";
import { parseBuffer, parseFile, parseStream } from "music-metadata";
import { checkAudioTagIdentity, fullTagArtist, recoverGbkMojibake } from "../source/audioIdentity.js";
import { SNIFF_BYTES, readHead, sniffMagic, sniffMimeType } from "../fetch/sniff.js";
import { getContentJudgeSettings } from "./config.js";
import { makeArtistAliasMatcher } from "./alias.js";
import type {
  ContentJudgeExpectation,
  ContentJudgeJudgeOptions,
  ContentJudgePurpose,
  ContentJudgeRealTags,
  ContentJudgeSettings,
  ContentJudgeVerdict,
} from "./types.js";

/** 判官配置里的最小文件默认值（KB）与硬地板码率（bytes/sec，32kbps）。 */
export const CONTENT_JUDGE_MIN_AUDIO_BYTES = 64 * 1024;
export const CONTENT_JUDGE_HARD_MIN_BYTES_PER_SEC = 4000;

export interface ContentJudgeEvidence {
  sizeBytes: number;
  sniff: { kind: string; audio: boolean };
  /** 惰性读取 metadata；只在需要标签/时长/真实标签判定时才调用（同一份 metadata 只解析一次）。 */
  readMeta: () => Promise<any | null>;
}

function dead0(expectedSec: number): ContentJudgeVerdict {
  return expectedSec > 0 ? { dead: false, expectedSec } : { dead: false };
}

/** fail-closed：内容无法核实（解析失败/信息不足）⇒ 判死，不放行。 */
function unverifiable(expectedSec: number): ContentJudgeVerdict {
  return { ...dead0(expectedSec), dead: true, reason: "unverifiable" };
}

const PLACEHOLDER_ALBUM_RE = /^(?:unknown(?:\s+album)?|未知(?:专辑)?|n\/a|none|null|various(?:\s+artists)?|va|\[unknown\]|\(unknown\))$/i;

/** 清洗占位专辑/纯符号专辑（空串表示无有效专辑）。 */
function cleanAlbumValue(raw: unknown): string {
  const v = recoverGbkMojibake(String(raw ?? "")).trim();
  if (!v) return "";
  if (PLACEHOLDER_ALBUM_RE.test(v)) return "";
  if (!/[\p{L}\p{N}]/u.test(v)) return "";
  return v;
}

/** 清洗占位歌手（专辑艺术家用；空串表示无有效值）。 */
function cleanArtistValue(raw: unknown): string {
  const v = recoverGbkMojibake(String(raw ?? "")).trim();
  if (!v) return "";
  if (/^(?:unknown(?:\s+artist)?|未知(?:歌手|艺术家)?|n\/a|none|null|various(?:\s+artists)?|va)$/i.test(v)) return "";
  return v;
}

function cleanPositiveInt(raw: unknown, max: number): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const i = Math.trunc(n);
  if (i <= 0 || i > max) return null;
  return i;
}

function cleanYear(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const y = Math.trunc(n);
  const nowYear = new Date().getFullYear();
  if (y < 1900 || y > nowYear + 1) return null;
  return y;
}

function lyricPartText(item: any): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text.trim()) return item.text;
  if (typeof item.syncText === "string" && item.syncText.trim()) return item.syncText;
  if (Array.isArray(item.syncText)) {
    const joined = item.syncText
      .map((s: any) => (typeof s === "string" ? s : String(s?.text ?? "")))
      .filter(Boolean)
      .join("\n");
    if (joined.trim()) return joined;
  }
  return "";
}

/** 从 music-metadata 的 common.lyrics 提取歌词文本（兼容 v11 对象数组 / 纯字符串）。 */
function extractLyricText(common: any): string {
  const raw = common?.lyrics;
  if (!raw) return "";
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const t = recoverGbkMojibake(lyricPartText(item)).trim();
      if (t && !parts.includes(t)) parts.push(t);
    }
  } else {
    const t = recoverGbkMojibake(lyricPartText(raw)).trim();
    if (t) parts.push(t);
  }
  return parts.join("\n").trim();
}

/** 从一份 metadata 提取真实标签（同一份 metadata 只解析一次）。 */
export function extractRealTags(meta: any): ContentJudgeRealTags {
  const common = meta?.common || {};
  const format = meta?.format || {};
  const title = String(recoverGbkMojibake(common?.title) || "").trim();
  const artist = String(fullTagArtist(common) || "").trim();
  const album = cleanAlbumValue(common?.album);
  const albumArtistRaw = Array.isArray(common?.albumartist)
    ? common.albumartist.map((x: any) => cleanArtistValue(x)).filter(Boolean).join("、")
    : cleanArtistValue(common?.albumartist || common?.albumArtist);
  let trackNo = cleanPositiveInt(common?.track?.no, 999);
  let trackTotal = cleanPositiveInt(common?.track?.of, 999);
  if (trackNo !== null && trackTotal !== null && trackNo > trackTotal) trackTotal = null;
  const year = cleanYear(common?.year);
  const genreRaw = Array.isArray(common?.genre) ? common.genre : common?.genre ? [common.genre] : [];
  const genre = String(
    genreRaw.map((g: any) => recoverGbkMojibake(String(g ?? "")).trim()).find(Boolean) || "",
  ).slice(0, 60);
  const lyric = extractLyricText(common);
  const hasCover = Array.isArray(common?.picture) ? common.picture.length > 0 : !!common?.picture;
  const d = Number(format?.duration);
  const durationSec = Number.isFinite(d) && d > 0 ? d : null;
  return {
    title,
    artist,
    album,
    albumArtist: albumArtistRaw,
    trackNo,
    trackTotal,
    year,
    genre,
    lyric,
    hasCover,
    durationSec,
  };
}

/**
 * 无标签策略（2026-12-26 用户修正：恢复唯一例外「无标签允许播放」，默认打开）：
 *   - 播放（purpose=play）：默认放行无标签音频，但**不是完全确定性内容** —— 只是已通过
 *     音频头/体积/硬地板/时长或码率推算/（存在标签时的）身份等其余判官限制，缺少标题或
 *     歌手内嵌标签时无法最终确认音频与曲库曲目完全一致；调用方必须按 taglessPlayback=true
 *     只做内存播放，不写锚点、不落盘、不落库。关闭「无标签允许播放」后恢复 dead:tagless；
 *   - 下载/洗版（purpose=download）：标题或歌手标签缺任一仍永久硬判死，不受播放开关影响；
 *   - repair（标签修复）：允许无标签，但必须有有效锚点（由调用方在解析后检查时长/身份字段）。
 * 版本标注无标题标签的 fail-closed 已在 checkAudioTagIdentity 内先判为 identity（即使打开
 * 无标签播放，带 Live/Remix 等版本标注的期望标题缺标题仍拒绝）。
 */
function taglessPolicyVerdict(
  actualTitle: string,
  actualArtist: string,
  purpose: ContentJudgePurpose,
  base: ContentJudgeVerdict,
  realTags: ContentJudgeRealTags,
  cfg: ContentJudgeSettings,
  opts?: ContentJudgeJudgeOptions,
): ContentJudgeVerdict | null {
  const hasTitle = !!actualTitle;
  const hasArtist = !!actualArtist;
  if (hasTitle && hasArtist) return null;
  if (purpose === "repair") return null;
  const missing = !hasTitle && !hasArtist ? "标题与歌手" : !hasTitle ? "标题" : "歌手";
  const allowTaglessPlay = purpose === "play" && (opts?.allowTaglessPlayback ?? cfg.allowTaglessPlayback);
  if (allowTaglessPlay) {
    return {
      ...base,
      dead: false,
      taglessPlayback: true,
      realTags,
      detail:
        `无标签播放例外（缺少${missing}标签）：已通过音频头/体积/时长/码率/身份等其余限制，` +
        `但缺少内嵌标签无法保证与曲目完全一致；仅允许本次内存播放，不写锚点、不落盘、不写库`,
    };
  }
  const scopeLabel = purpose === "download" ? "下载/洗版" : "播放";
  const reasonHint =
    purpose === "download"
      ? "下载/洗版永久拒绝无标签（不受「无标签允许播放」开关影响）"
      : "「无标签允许播放」已关闭";
  return {
    ...base,
    dead: true,
    reason: "tagless",
    realTags,
    detail: `音频缺少${missing}标签（无标签音频），判官拒绝${scopeLabel}（${reasonHint}）`,
  };
}

/**
 * 对一份内容证据做判定（纯判定；Buffer/文件适配器共用）。
 * settings 缺省时读 core-content-judge 插件配置；purpose 决定用途（play/download/repair）。
 */
export async function judgeContentEvidence(
  evidence: ContentJudgeEvidence,
  expectedSec: number,
  want?: ContentJudgeExpectation,
  settings?: ContentJudgeSettings,
  purpose: ContentJudgePurpose = "play",
  opts?: ContentJudgeJudgeOptions,
): Promise<ContentJudgeVerdict> {
  const cfg = settings ?? getContentJudgeSettings();
  // 无标签播放例外仅本次判定内生效；调用方看到 taglessPlayback=true 必须只做内存播放、不落盘。
  let taglessException = false;
  const withTaglessFlag = (v: ContentJudgeVerdict): ContentJudgeVerdict =>
    taglessException
      ? {
          ...v,
          taglessPlayback: true,
          detail:
            "无标签播放例外（仅播放、不落盘）：已通过音频头/体积/时长/码率/身份等其余限制，" +
            "但缺少内嵌标签无法保证与曲目完全一致",
        }
      : v;
  const base = dead0(expectedSec);
  const { sizeBytes, sniff } = evidence;
  if (!sniff.audio) {
    return { ...base, dead: true, reason: "not-audio" };
  }
  const minBytes = cfg.minAudioKB * 1024;
  let metaParsed = false;
  let meta: any = null;
  const readMeta = async (): Promise<any> => {
    if (metaParsed) return meta;
    metaParsed = true;
    try {
      meta = await evidence.readMeta();
    } catch {
      meta = null;
    }
    return meta;
  };
  const tagExpected = !!(String(want?.title || "").trim() || String(want?.artist || "").trim());
  const tagVerdict = (m: any): ContentJudgeVerdict | null => {
    if (!m) return null;
    const realTags = extractRealTags(m);
    const actualTitle = realTags.title;
    const actualArtist = realTags.artist;
    if (tagExpected) {
      const r = checkAudioTagIdentity(
        want || {},
        { title: actualTitle, artist: actualArtist },
        { artistMatcher: makeArtistAliasMatcher(cfg.allowArtistAlias) },
      );
      if (!r.ok) {
        return {
          ...base,
          dead: true,
          reason: "identity",
          identity: {
            field: r.reason === "artist" ? "artist" : "title",
            expected: r.expected || "",
            actual: r.actual || "",
          },
          detail: r.detail,
          realTags,
        };
      }
    }
    // 身份校验通过后看无标签策略：
    //   play 且开关打开 ⇒ 标记例外但继续走时长/码率等其余限制（不在此提前放行）；
    //   download ⇒ 永久 dead:tagless；repair 允许但需锚点。
    const tv = taglessPolicyVerdict(actualTitle, actualArtist, purpose, base, realTags, cfg, opts);
    if (tv) {
      if (!tv.dead && tv.taglessPlayback) {
        taglessException = true;
        return null;
      }
      return tv;
    }
    return null;
  };
  /** repair 用途的无标签锚点校验：至少要有有效时长或有效身份字段，全无锚点按无法核实拒绝。 */
  const repairAnchorVerdict = (m: any): ContentJudgeVerdict | null => {
    if (purpose !== "repair") return null;
    const realTags = extractRealTags(m);
    const hasTags = !!realTags.title || !!realTags.artist;
    const d = m?.format?.duration;
    const hasDuration = typeof d === "number" && Number.isFinite(d) && d > 0;
    if (!hasTags && !hasDuration) {
      return { ...base, dead: true, reason: "unverifiable", detail: "修复用途缺少有效锚点（无标签且无有效时长）", realTags };
    }
    return null;
  };

  if (sizeBytes < minBytes) {
    // 硬算术下界：期望时长连 32kbps 地板都装不下 ⇒ 必然残缺，直接判死。
    if (expectedSec > 0 && sizeBytes < expectedSec * CONTENT_JUDGE_HARD_MIN_BYTES_PER_SEC) {
      return { ...base, dead: true, reason: "too-small-hard" };
    }
    // 中段缓冲兜底：≥64KB 的缓冲 metadata 解析可靠；标签矛盾或实际时长与基准
    // 绝对差超过判死线 ⇒ 照 preview/identity/tagless 档判死；解析失败仍按 too-small。
    if (sizeBytes >= CONTENT_JUDGE_MIN_AUDIO_BYTES && (expectedSec > 0 || tagExpected || purpose === "repair")) {
      const m = await readMeta();
      const tv = tagVerdict(m);
      if (tv) return tv;
      const rv = repairAnchorVerdict(m);
      if (rv) return rv;
      const d = m?.format?.duration;
      if (
        expectedSec > 0 &&
        typeof d === "number" && Number.isFinite(d) && d > 0 &&
        Math.abs(d - expectedSec) > cfg.durationDeltaSec
      ) {
        return { ...base, dead: true, reason: "preview", actualSec: d, via: "metadata", realTags: m ? extractRealTags(m) : undefined };
      }
    }
    return { ...base, dead: true, reason: "too-small" };
  }

  const m = await readMeta();
  // fail-closed（最高原则）：解析失败不再放行 —— 无法核实就判死。
  if (!m) return unverifiable(expectedSec);
  const realTags = extractRealTags(m);
  const tv = tagVerdict(m);
  if (tv) return tv;
  const rv = repairAnchorVerdict(m);
  if (rv) return rv;
  if (!(expectedSec > 0)) return withTaglessFlag({ ...base, realTags });
  const f: any = m?.format;
  let actualSec: number | undefined;
  let via: "metadata" | "bitrate" | undefined;
  const d = f?.duration;
  if (typeof d === "number" && Number.isFinite(d) && d > 0) {
    actualSec = d;
    via = "metadata";
  } else if (typeof f?.bitrate === "number" && f.bitrate > 0) {
    actualSec = (sizeBytes * 8) / f.bitrate;
    via = "bitrate";
  }
  // fail-closed：有时长基准却既拿不到时长也没有码率可推算 ⇒ 无法核实，判死。
  if (actualSec === undefined) return { ...unverifiable(expectedSec), realTags };
  const deltaSec = via === "bitrate" ? cfg.bitrateDeltaSec : cfg.durationDeltaSec;
  if (Math.abs(actualSec - expectedSec) > deltaSec) {
    return { ...base, dead: true, reason: "preview", actualSec, via, realTags };
  }
  return withTaglessFlag({ ...base, ...(via ? { via } : {}), realTags });
}

/** 对预取/播放拿到的完整 Buffer 做内容判定。 */
export async function judgeBuffer(
  buf: Buffer,
  expectedSec: number,
  want?: ContentJudgeExpectation,
  settings?: ContentJudgeSettings,
  purpose: ContentJudgePurpose = "play",
  opts?: ContentJudgeJudgeOptions,
): Promise<ContentJudgeVerdict> {
  const sniff = sniffMagic(buf);
  const mimeType = sniffMimeType(sniff.kind);
  return judgeContentEvidence(
    {
      sizeBytes: buf.length,
      sniff,
      // 按嗅探出的容器显式指定解析器（与文件适配器同一口径），避免内容本可解析却因
      // 无扩展名/猜错解析器而落到 unverifiable。
      readMeta: () =>
        mimeType
          ? parseBuffer(buf, mimeType, { duration: true })
          : parseBuffer(buf, undefined, { duration: true }),
    },
    expectedSec,
    want,
    settings,
    purpose,
    opts,
  );
}

/**
 * 对已落盘文件做内容判定（下载/洗版使用，默认 purpose=download）。
 * 只读文件头 + stat + metadata，不把整曲加载进内存。
 */
export async function judgeFile(
  filePath: string,
  expectedSec: number,
  want?: ContentJudgeExpectation,
  settings?: ContentJudgeSettings,
  purpose: ContentJudgePurpose = "download",
  opts?: ContentJudgeJudgeOptions,
): Promise<ContentJudgeVerdict> {
  let sizeBytes = 0;
  let sniff = { kind: "unknown", audio: false };
  try {
    sizeBytes = statSync(filePath).size;
    sniff = sniffMagic(readHead(filePath, SNIFF_BYTES));
  } catch {
    // fail-closed：文件不可读/不存在就无法证明内容正确 ⇒ 判死。
    return unverifiable(expectedSec);
  }
  const mimeType = sniffMimeType(sniff.kind);
  return judgeContentEvidence(
    {
      sizeBytes,
      sniff,
      readMeta: async () => {
        try {
          return await parseFile(filePath, { duration: true });
        } catch {
          if (!mimeType) return null;
          // 扩展名与真实容器不一致时，按嗅探出的 MIME 再解析一次。
          const stream = createReadStream(filePath);
          // 防止解析器未挂 error 监听（或被提前 destroy）时 ENOENT 变成未捕获异常。
          stream.on("error", () => { /* 由外层 try/catch → unverifiable 统一收口 */ });
          try {
            return await parseStream(stream, { mimeType, size: sizeBytes }, { duration: true });
          } finally {
            stream.destroy();
          }
        }
      },
    },
    expectedSec,
    want,
    settings,
    purpose,
    opts,
  );
}
