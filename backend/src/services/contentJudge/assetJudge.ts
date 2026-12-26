// ==================== 内容确定性判官：歌词/封面辅助资产判定（L1） ====================
//
// 以判官音频通过后的真实标签（realTags）为锚点，对候选歌词/封面做确定性归属校验：
//   - 候选必须带元数据证据（标题/歌手/时长；封面还需专辑对齐）；
//   - 标题：严格/装饰变体规则（版本标注不放松）；歌手：严格 + 别名开关规则（期望全部 token 命中）；
//   - 时长：锚点有时长时，候选证据时长必须存在且 |差| ≤ durationDeltaSec（默认 3s）；
//   - 歌词内容：非空行数/时间戳数下限、占位文本拒绝、[ti:]/[ar:] 头信息核对、最大时间戳上界；
//   - 缺锚点/缺证据/任何一项无法确认 → 拒绝（fail-closed：宁愿拿不到，不允许错误通过）。
import type { ContentJudgeRealTags, ContentJudgeSettings } from "./types.js";
import { getContentJudgeSettings } from "./config.js";
import { makeArtistAliasMatcher } from "./alias.js";
import {
  artistsLooseMatch,
  recoverGbkMojibake,
  tagTitleVariants,
  titlesLooseEqual,
} from "../source/audioIdentity.js";
import { strictNormEquals } from "../plugin/shared.js";
import { MIN_LYRIC_LINES } from "../lyricsMatch.js";
import { isPlaceholderAlbum } from "../fetch/tagTrust.js";

/** 候选元数据证据（由 provider 随命中结果返回；外置插件不返回按未验证处理）。 */
export interface AssetCandidateEvidence {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  durationSec?: number | null;
  platform?: string | null;
  score?: number | null;
  url?: string | null;
}

export interface AssetJudgeResult {
  ok: boolean;
  reason?: string;
  detail?: string;
}

const ok = (): AssetJudgeResult => ({ ok: true });
const reject = (reason: string, detail?: string): AssetJudgeResult => ({ ok: false, reason, detail });

const PLACEHOLDER_ARTIST_RE = /^(未知|未知歌手|未知艺术家|群星|华语群星|网络歌手|佚名|unknown|unknown artist|various|various artists|va)$/i;
const PLACEHOLDER_LYRIC_RE =
  /^(?:暂无歌词|暂无|无歌词|歌词加载失败|纯音乐[，,。\s]*请欣赏|此歌曲为没有填词的纯音乐.*|该歌曲为纯音乐.*|本歌曲暂无歌词.*|歌词正在加载.*)$/;

/** 锚点身份是否足够（标题与歌手都非空；否则无法确认任何候选）。 */
function anchorIdentityOk(anchor: ContentJudgeRealTags | null | undefined): boolean {
  return !!anchor && !!String(anchor.title || "").trim() && !!String(anchor.artist || "").trim();
}

/** 候选证据是否齐全（标题/歌手必填；缺任一 → 未验证）。 */
function candidateIdentityOk(cand: AssetCandidateEvidence | null | undefined): boolean {
  return !!cand && !!String(cand.title || "").trim() && !!String(cand.artist || "").trim();
}

/**
 * 候选元数据对锚点的确定性身份判定（歌词/封面/在线标签共用）。
 * kind 决定附加规则：cover 需要专辑对齐；lyric 不需要。
 */
export function judgeAssetIdentity(
  anchor: ContentJudgeRealTags | null | undefined,
  cand: AssetCandidateEvidence | null | undefined,
  kind: "lyric" | "cover" | "metadata",
  settings?: ContentJudgeSettings,
): AssetJudgeResult {
  if (!anchor) return reject("anchor-missing", "锚点缺失");
  if (!candidateIdentityOk(cand)) return reject("evidence-missing", "候选缺少标题/歌手证据");
  const cfg = settings ?? getContentJudgeSettings();
  const anchorTitle = String(anchor.title || "").trim();
  const anchorArtist = String(anchor.artist || "").trim();
  const candTitle = recoverGbkMojibake(String(cand!.title || "")).trim();
  const candArtist = recoverGbkMojibake(String(cand!.artist || "")).trim();

  // 锚点只有时长没有身份（repair 无标签修复，D2 允许的「有效时长锚点」）：
  // 候选仍必须带标题/歌手证据，且时长必须存在并在 ±durationDeltaSec 内；其余维度无可比对象。
  if (!anchorIdentityOk(anchor)) {
    const anchorDurOnly = Number(anchor.durationSec || 0);
    if (!(anchorDurOnly > 0)) return reject("anchor-missing", "锚点缺少标题/歌手与时长");
    const candDurOnly = Number(cand!.durationSec || 0);
    if (!(candDurOnly > 0)) return reject("duration-missing", "候选缺少时长证据，无法核实");
    if (Math.abs(candDurOnly - anchorDurOnly) > cfg.durationDeltaSec) {
      return reject("duration", `时长超差 anchor=${anchorDurOnly}s cand=${candDurOnly}s`);
    }
    return ok();
  }

  // 1) 标题：严格等价或受控装饰变体（版本标注仍须一致，不放松）
  const titleOk =
    titlesLooseEqual(anchorTitle, candTitle) ||
    tagTitleVariants(candTitle, anchorArtist, candArtist).some((v) => titlesLooseEqual(anchorTitle, v));
  if (!titleOk) {
    return reject("title", `标题不一致 anchor="${anchorTitle}" cand="${candTitle}"`);
  }

  // 2) 歌手：严格 token 全部命中，或别名开关开启时走严格别名表（仍要求锚点每个 token 命中）
  const matcher = makeArtistAliasMatcher(cfg.allowArtistAlias);
  if (!artistsLooseMatch(anchorArtist, candArtist, matcher)) {
    return reject("artist", `歌手不一致 anchor="${anchorArtist}" cand="${candArtist}"`);
  }

  // 3) 时长：锚点有时长时，候选证据必须有时长且 ±durationDeltaSec 内
  const anchorDur = Number(anchor!.durationSec || 0);
  if (anchorDur > 0) {
    const candDur = Number(cand!.durationSec || 0);
    if (!(candDur > 0)) {
      return reject("duration-missing", "候选缺少时长证据，无法核实");
    }
    if (Math.abs(candDur - anchorDur) > cfg.durationDeltaSec) {
      return reject(
        "duration",
        `时长超差 anchor=${anchorDur}s cand=${candDur}s tolerance=${cfg.durationDeltaSec}s`,
      );
    }
  }

  // 4) 封面专辑对齐：锚点专辑有效时，候选专辑必须存在且规范化相等
  if (kind === "cover") {
    const anchorAlbum = recoverGbkMojibake(String(anchor!.album || "")).trim();
    if (anchorAlbum && !isPlaceholderAlbum(anchorAlbum)) {
      const candAlbum = recoverGbkMojibake(String(cand!.album || "")).trim();
      if (!candAlbum || isPlaceholderAlbum(candAlbum)) {
        return reject("album-missing", "候选缺少专辑证据，无法核实封面归属");
      }
      if (!strictNormEquals(anchorAlbum, candAlbum)) {
        return reject("album", `专辑不一致 anchor="${anchorAlbum}" cand="${candAlbum}"`);
      }
    }
  }

  return ok();
}

/**
 * 歌词内容判定：在身份/证据通过后检查文本本身是否可用（占位拒绝、行数下限、
 * [ti:]/[ar:] 头信息核对、最大时间戳上界）。
 */
export function judgeLyricContent(
  anchor: ContentJudgeRealTags | null | undefined,
  text: string | null | undefined,
  settings?: ContentJudgeSettings,
): AssetJudgeResult {
  const content = String(text || "").trim();
  if (!content) return reject("lyric-empty", "歌词为空");
  if (!anchorIdentityOk(anchor)) return reject("anchor-missing", "锚点缺少标题/歌手");

  const cfg = settings ?? getContentJudgeSettings();

  // 占位文本拒绝（纯音乐请欣赏 / 暂无歌词 等）
  const rawLines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length > 0) {
    const firstPlain = rawLines[0].replace(/^\[[^\]]*\]/g, "").replace(/<\d{1,2}:\d{1,2}[^>]*>/g, "").trim();
    if (PLACEHOLDER_LYRIC_RE.test(firstPlain)) {
      return reject("lyric-placeholder", `占位歌词: ${firstPlain.slice(0, 40)}`);
    }
  }

  // 内容量下限：非空文本行数 / 时间戳个数取较大者（逐字歌词一行多时间戳）
  const contentLines = rawLines
    .map((l) => l.replace(/\[[^\]]*\]/g, "").replace(/<\d{1,2}:\d{1,2}[^>]*>/g, "").trim())
    .filter(Boolean);
  const tsMatches = [...content.matchAll(/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
  const contentUnits = Math.max(contentLines.length, tsMatches.length);
  if (contentUnits < MIN_LYRIC_LINES) {
    return reject("lyric-too-short", `歌词内容量不足(${contentUnits} < ${MIN_LYRIC_LINES})`);
  }

  // 头部 [ti:]/[ar:] 核对：存在且非占位时必须与锚点一致（歌手走严格+别名开关）
  const ti = content.match(/\[ti:\s*([^\]]+)\]/i);
  if (ti) {
    const v = recoverGbkMojibake(String(ti[1] || "")).trim();
    if (v && !PLACEHOLDER_ARTIST_RE.test(v)) {
      const tOk =
        titlesLooseEqual(anchor!.title, v) ||
        tagTitleVariants(v, anchor!.artist, v).some((x) => titlesLooseEqual(anchor!.title, x));
      if (!tOk) return reject("lyric-title", `歌词标题头不一致 [ti:${v}] anchor="${anchor!.title}"`);
    }
  }
  const ar = content.match(/\[ar:\s*([^\]]+)\]/i);
  if (ar) {
    const v = recoverGbkMojibake(String(ar[1] || "")).trim();
    if (v && !PLACEHOLDER_ARTIST_RE.test(v)) {
      const matcher = makeArtistAliasMatcher(cfg.allowArtistAlias);
      if (!artistsLooseMatch(anchor!.artist, v, matcher)) {
        return reject("lyric-artist", `歌词歌手头不一致 [ar:${v}] anchor="${anchor!.artist}"`);
      }
    }
  }

  // 最大时间戳上界：锚点有时长 → 末时间戳不得超过时长 + 60s；无时长 → 不得超过 1800s
  if (tsMatches.length > 0) {
    let maxTs = 0;
    for (const m of tsMatches) {
      const sec = Number(m[1]) * 60 + Number(m[2]);
      if (Number.isFinite(sec) && sec > maxTs) maxTs = sec;
    }
    const anchorDur = Number(anchor!.durationSec || 0);
    const maxAllowed = anchorDur > 0 ? anchorDur + 60 : 1800;
    if (maxTs > maxAllowed) {
      return reject("lyric-timestamp", `歌词时间戳超出上界 max=${maxTs}s limit=${maxAllowed}s`);
    }
  }

  return ok();
}

/** 歌词候选完整判定：证据身份 + 内容。 */
export function judgeLyricAsset(
  anchor: ContentJudgeRealTags | null | undefined,
  cand: AssetCandidateEvidence | null | undefined,
  text: string | null | undefined,
  settings?: ContentJudgeSettings,
): AssetJudgeResult {
  const id = judgeAssetIdentity(anchor, cand, "lyric", settings);
  if (!id.ok) return id;
  return judgeLyricContent(anchor, text, settings);
}

/** 封面候选完整判定：证据身份（含专辑对齐）。 */
export function judgeCoverAsset(
  anchor: ContentJudgeRealTags | null | undefined,
  cand: AssetCandidateEvidence | null | undefined,
  settings?: ContentJudgeSettings,
): AssetJudgeResult {
  return judgeAssetIdentity(anchor, cand, "cover", settings);
}
