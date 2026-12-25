// ==================== 音频身份统一闸门(纯函数) ====================
//
// 2026-12-20 用户拍板:预取判官 / 换源兜底 / 导入命中门禁共用同一套「音频身份」
// 判定口径,不在各调用点各写一套:
//   - 标题:normalizeTitleStrict + strictNormEquals;并允许剥离「说明性括号后缀」
//     (如「（电视剧《XX》插曲）」),括号里含版本关键词(live/remix/伴奏/...)时保留,
//     必须两侧一致 —— 既能匹配曲库带说明的标题,又不把 Live 版和录音室版混同;
//   - 歌手:按分隔符拆 token,期望 token 全部被候选命中(相等或互为包含;合并歌手兼容);
//   - 字形:标题与歌手比较前统一转简体(2026-12-25 用户拍板,只做字形统一;
//     别名/括号拆分/标题去歌手后缀等可能错配的放宽一律不做);
//   - 专辑:本模块不强制(由调用方按需决定);
//   - 时长:metadata 真值与期望的**绝对差**超过容差才判死(双向拦截,不再只拦偏短)。
//
// 「有标签才比、缺标签放行」:期望侧或标签侧缺 title/artist 时跳过该维度,只在
// 两侧都有值且矛盾时判死 —— 大量正常直链音频本来就没有内嵌标签,不能据此误杀。

import { normalizeTitleStrict, strictNormEquals } from "../plugin/shared.js";
import { applyVariant } from "../../utils/chineseConv.js";
import { parseBuffer } from "music-metadata";

/** 统一简体字形后再比较（只做繁转简，幂等；不做任何别名/拆分放宽）。 */
function toSimplified(text: string | null | undefined): string {
  return applyVariant(String(text || ""), "simplified");
}

/** 括号内出现这些词 = 版本标识(必须保留并一致),其余括号按说明性后缀剥离。 */
const VERSION_BRACKET_KEYWORDS =
  /(?:\b(?:live|remix|rmx|dj|acoustic|unplugged|instrumental|inst|karaoke|cover|nightcore|speed|slowed|sped|demo|mono|stereo)\b)|(?:现场|演唱会|伴奏|纯音乐|纯享|翻唱|消音|加速|降速|变速|混音|dj版|吉他版|钢琴版|女声版|男声版)/i;

export interface AudioTagWant {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
}

export interface AudioTagActual {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
}

export interface AudioTagIdentityResult {
  ok: boolean;
  reason?: "title" | "artist";
  expected?: string;
  actual?: string;
  detail?: string;
}

/** 剥离说明性括号后缀;含版本关键词的括号原样保留。 */
export function stripDecorativeTitleBrackets(title: string): string {
  const raw = String(title || "");
  if (!raw) return raw;
  const re = /[(（\[【]([^()（）\[\]【】]*)[)）\]】]/g;
  let changed = false;
  const replaced = raw.replace(re, (m, inner) => {
    if (VERSION_BRACKET_KEYWORDS.test(String(inner || ""))) return m;
    changed = true;
    return "";
  });
  return changed ? replaced.trim() : raw;
}

/** 标题宽松等价:严格规范化相等,或剥离说明性括号后缀后规范化相等。 */
export function titlesLooseEqual(wantTitle: string | null | undefined, candTitle: string | null | undefined): boolean {
  const a = toSimplified(wantTitle);
  const b = toSimplified(candTitle);
  if (!a.trim() || !b.trim()) return false;
  if (strictNormEquals(a, b)) return true;
  const sa = stripDecorativeTitleBrackets(a);
  const sb = stripDecorativeTitleBrackets(b);
  if (sa === a && sb === b) return false;
  return strictNormEquals(sa, sb);
}

/** 歌手 token 化:合并歌手「A、B」拆分为规范化 token 集合(与 match.ts / importGate 同口径)。
 *  纯假名/谚文 token 规范化为空串,回退保留原文(trim+lowercase),避免假名歌手 token 被静默丢弃。 */
export function artistTokens(artist: string | null | undefined): string[] {
  return toSimplified(artist)
    .split(/[/、&,；;，.&]|feat\.|ft\./i)
    .map((s) => normalizeTitleStrict(s) || String(s || "").replace(/\s+/g, "").trim().toLowerCase())
    .filter(Boolean);
}

/** 歌手宽松匹配:期望 token 全部能在候选 token 中命中(相等或互为包含)。 */
export function artistsLooseMatch(wantArtist: string | null | undefined, candArtist: string | null | undefined): boolean {
  const wantTokens = artistTokens(wantArtist);
  if (wantTokens.length === 0) return true;
  const candTokens = artistTokens(candArtist);
  if (candTokens.length === 0) return false;
  return wantTokens.every((a) => candTokens.some((ca) => a === ca || a.includes(ca) || ca.includes(a)));
}

/**
 * 标签身份判定:标题 + 歌手强校验(两侧都有值才比;缺失维度放行);专辑不强制。
 * 返回 ok=false 时给出首个矛盾维度及期望/实际值(日志与判官 verdict 复用)。
 */
export function checkAudioTagIdentity(want: AudioTagWant, actual: AudioTagActual): AudioTagIdentityResult {
  const wTitle = String(want?.title || "").trim();
  const aTitle = String(actual?.title || "").trim();
  if (wTitle && aTitle && !titlesLooseEqual(wTitle, aTitle)) {
    return {
      ok: false,
      reason: "title",
      expected: wTitle,
      actual: aTitle,
      detail: `标题标签不一致 want="${wTitle}" tag="${aTitle}"`,
    };
  }
  const wArtist = String(want?.artist || "").trim();
  const aArtist = String(actual?.artist || "").trim();
  if (wArtist && aArtist && !artistsLooseMatch(wArtist, aArtist)) {
    return {
      ok: false,
      reason: "artist",
      expected: wArtist,
      actual: aArtist,
      detail: `歌手标签不一致 want="${wArtist}" tag="${aArtist}"`,
    };
  }
  return { ok: true };
}

/** 统一内容身份闸门的默认时长容差(秒):用户 2026-12-20 确认 ±3 秒、可配置。 */
export const AUDIO_IDENTITY_DURATION_TOLERANCE_SEC = 3;

/** 时长绝对差是否超过容差(双向拦截;任一侧无有效时长 = 不可判 → false)。 */
export function durationBeyondTolerance(
  actualSec: number | null | undefined,
  expectedSec: number | null | undefined,
  toleranceSec: number,
): boolean {
  const a = Number(actualSec);
  const e = Number(expectedSec);
  if (!Number.isFinite(a) || a <= 0) return false;
  if (!Number.isFinite(e) || e <= 0) return false;
  const tol = Number.isFinite(toleranceSec) && toleranceSec >= 0 ? toleranceSec : AUDIO_IDENTITY_DURATION_TOLERANCE_SEC;
  return Math.abs(a - e) > tol;
}

export interface AudioBufferIdentityWant {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  durationSec?: number | null;
}

export interface AudioBufferIdentityResult {
  ok: boolean;
  /** 解析不出 metadata(music-metadata 抛错/冷门容器) ⇒ 无法核实,保守放行。 */
  unknown?: boolean;
  reason?: "title" | "artist" | "duration";
  expected?: string;
  actual?: string;
  expectedSec?: number;
  actualSec?: number;
  detail?: string;
}

/**
 * 对完整字节跑统一身份检查(换源兜底内容闸门等调用方使用):
 *   - 标签:标题+歌手矛盾 ⇒ ok=false;
 *   - 时长:metadata 真值与期望绝对差 > toleranceSec ⇒ ok=false;
 *   - 解析失败/缺字段 ⇒ ok=true(unknown,不误杀)。
 */
export async function inspectAudioIdentityBuffer(
  buf: Buffer,
  want: AudioBufferIdentityWant,
  opts?: { durationToleranceSec?: number },
): Promise<AudioBufferIdentityResult> {
  let meta: any;
  try {
    meta = await parseBuffer(buf, { duration: true } as any);
  } catch {
    return { ok: true, unknown: true };
  }
  const tag = checkAudioTagIdentity(want, {
    title: meta?.common?.title,
    artist: meta?.common?.artist,
  });
  if (!tag.ok) {
    return {
      ok: false,
      reason: tag.reason,
      expected: tag.expected,
      actual: tag.actual,
      detail: tag.detail,
    };
  }
  const rawDur = meta?.format?.duration;
  const actualSec = typeof rawDur === "number" && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
  const expSec = Number(want?.durationSec || 0);
  if (actualSec > 0 && expSec > 0) {
    const tol =
      typeof opts?.durationToleranceSec === "number" && opts.durationToleranceSec >= 0
        ? opts.durationToleranceSec
        : AUDIO_IDENTITY_DURATION_TOLERANCE_SEC;
    if (Math.abs(actualSec - expSec) > tol) {
      return {
        ok: false,
        reason: "duration",
        expectedSec: expSec,
        actualSec,
        detail: `时长超容差 expected=${expSec}s actual=${actualSec.toFixed(2)}s tolerance=${tol}s`,
      };
    }
  }
  return { ok: true, actualSec: actualSec > 0 ? actualSec : undefined };
}
