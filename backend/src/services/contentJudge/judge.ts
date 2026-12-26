// ==================== 内容确定性判官（播放/下载/洗版共用核心判定） ====================
//
// 纯判定层：不碰缓存/索引/数据库；配置由调用方决定（默认读 core-content-judge 插件配置）。
// 原则（2026-12-25 用户拍板）：**宁愿拿不到，不允许错误通过** —— 解析不出/信息不足就判死，
// 不靠「弱信号放行」赌运气；唯一放宽是标签身份比较前统一转简体（audioIdentity.ts）。
// 规则：
//   1. sniff 非音频 → dead: not-audio（HTML/JSON 错误页假成功）；
//   2. 体积小于最小文件 → too-small（同样判死，调用方不再放行）；但小于期望时长 × 32kbps
//      硬地板 → too-small-hard；中段缓冲（≥64KB）仍尝试 metadata 判 preview/identity；
//   3. 无基准时长（expectedSec <= 0）且无期望标签 → 放行（没有任何可核实的基准）；
//   4. metadata 解析失败 → dead: unverifiable（fail-closed：音频魔数只证明「像音频」，
//      不能证明是完整正确的曲目；适配器会先按嗅探 MIME 重试解析，仍失败才判死）；
//   5. 标签身份矛盾 → dead: identity（标题/歌手强校验；专辑不强制）；
//      期望标题带版本标注而音频无标题标签 → 仍 dead: identity（版本无法确认，开关也不放行）；
//      无标签音频（标题或歌手标签缺任一）默认 dead: tagless；仅当对应用途的开关
//      allowTaglessPlayback（播放）/ allowTaglessDownload（下载/洗版）打开时放行；
//   6. 能解析出时长且 |actual - expected| > durationDeltaSec → dead: preview；
//   7. 解析不出时长但有码率 → 按 bytes*8/bitrate 推算，使用独立 bitrateDeltaSec；
//   8. 有时长基准但既无时长也无码率 → dead: unverifiable（无法核实完整性）。

import { createReadStream, statSync } from "node:fs";
import { parseBuffer, parseFile, parseStream } from "music-metadata";
import { checkAudioTagIdentity, fullTagArtist, recoverGbkMojibake } from "../source/audioIdentity.js";
import { SNIFF_BYTES, readHead, sniffMagic, sniffMimeType } from "../fetch/sniff.js";
import { getContentJudgeSettings } from "./config.js";
import type {
  ContentJudgeExpectation,
  ContentJudgePurpose,
  ContentJudgeSettings,
  ContentJudgeVerdict,
} from "./types.js";

/** 判官配置里的最小文件默认值（KB）与硬地板码率（bytes/sec，32kbps）。 */
export const CONTENT_JUDGE_MIN_AUDIO_BYTES = 64 * 1024;
export const CONTENT_JUDGE_HARD_MIN_BYTES_PER_SEC = 4000;

export interface ContentJudgeEvidence {
  sizeBytes: number;
  sniff: { kind: string; audio: boolean };
  /** 惰性读取 metadata；只在需要标签/时长判定时才调用。 */
  readMeta: () => Promise<any | null>;
}

function dead0(expectedSec: number): ContentJudgeVerdict {
  return expectedSec > 0 ? { dead: false, expectedSec } : { dead: false };
}

/** fail-closed：内容无法核实（解析失败/信息不足）⇒ 判死，不放行。 */
function unverifiable(expectedSec: number): ContentJudgeVerdict {
  return { ...dead0(expectedSec), dead: true, reason: "unverifiable" };
}

/**
 * 无标签策略：音频标题或歌手标签缺任一（为空）即视为「无标签」。
 * 默认播放/下载都拒绝（dead: tagless）；对应开关打开才放行。
 * 版本标注无标题标签的 fail-closed 已在 checkAudioTagIdentity 内先判为 identity，不受本开关影响。
 */
function taglessPolicyVerdict(
  actualTitle: string,
  actualArtist: string,
  cfg: ContentJudgeSettings,
  purpose: ContentJudgePurpose,
  base: ContentJudgeVerdict,
): ContentJudgeVerdict | null {
  const hasTitle = !!actualTitle;
  const hasArtist = !!actualArtist;
  if (hasTitle && hasArtist) return null;
  const allow = purpose === "download" ? cfg.allowTaglessDownload : cfg.allowTaglessPlayback;
  if (allow) return null;
  const missing = !hasTitle && !hasArtist ? "标题与歌手" : !hasTitle ? "标题" : "歌手";
  return {
    ...base,
    dead: true,
    reason: "tagless",
    detail: `音频缺少${missing}标签（无标签音频），当前配置不允许${purpose === "download" ? "下载/洗版" : "播放"}`,
  };
}

/**
 * 对一份内容证据做判定（纯判定；Buffer/文件适配器共用）。
 * settings 缺省时读 core-content-judge 插件配置；purpose 决定无标签策略读哪个开关（默认播放）。
 */
export async function judgeContentEvidence(
  evidence: ContentJudgeEvidence,
  expectedSec: number,
  want?: ContentJudgeExpectation,
  settings?: ContentJudgeSettings,
  purpose: ContentJudgePurpose = "play",
): Promise<ContentJudgeVerdict> {
  const cfg = settings ?? getContentJudgeSettings();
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
    if (!m || !tagExpected) return null;
    const actualTitle = String(recoverGbkMojibake(m?.common?.title) || "").trim();
    const actualArtist = String(fullTagArtist(m?.common) || "").trim();
    const r = checkAudioTagIdentity(want || {}, { title: actualTitle, artist: actualArtist });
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
      };
    }
    // 身份校验通过后再看无标签策略（缺任一身份标签即 tagless，按用途读对应开关）。
    return taglessPolicyVerdict(actualTitle, actualArtist, cfg, purpose, base);
  };
  if (sizeBytes < minBytes) {
    // 硬算术下界：期望时长连 32kbps 地板都装不下 ⇒ 必然残缺，直接判死。
    if (expectedSec > 0 && sizeBytes < expectedSec * CONTENT_JUDGE_HARD_MIN_BYTES_PER_SEC) {
      return { ...base, dead: true, reason: "too-small-hard" };
    }
    // 中段缓冲兜底：≥64KB 的缓冲 metadata 解析可靠；标签矛盾或实际时长与基准
    // 绝对差超过判死线 ⇒ 照 preview/identity 档判死；解析失败才按弱信号放行。
    if (sizeBytes >= CONTENT_JUDGE_MIN_AUDIO_BYTES && (expectedSec > 0 || tagExpected)) {
      const m = await readMeta();
      const tv = tagVerdict(m);
      if (tv) return tv;
      const d = m?.format?.duration;
      if (
        expectedSec > 0 &&
        typeof d === "number" && Number.isFinite(d) && d > 0 &&
        Math.abs(d - expectedSec) > cfg.durationDeltaSec
      ) {
        return { ...base, dead: true, reason: "preview", actualSec: d, via: "metadata" };
      }
    }
    return { ...base, dead: true, reason: "too-small" };
  }
  if (!(expectedSec > 0) && !tagExpected) return base;
  const m = await readMeta();
  // fail-closed（2026-12-25）：解析失败不再盲目放行 —— 有基准/期望标签却核不了 ⇒ 判死。
  if (!m) return unverifiable(expectedSec);
  const tv = tagVerdict(m);
  if (tv) return tv;
  if (!(expectedSec > 0)) return base;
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
  if (actualSec === undefined) return unverifiable(expectedSec);
  const deltaSec = via === "bitrate" ? cfg.bitrateDeltaSec : cfg.durationDeltaSec;
  if (Math.abs(actualSec - expectedSec) > deltaSec) {
    return { ...base, dead: true, reason: "preview", actualSec, via };
  }
  return via ? { ...base, via } : base;
}

/** 对预取/播放拿到的完整 Buffer 做内容判定。 */
export async function judgeBuffer(
  buf: Buffer,
  expectedSec: number,
  want?: ContentJudgeExpectation,
  settings?: ContentJudgeSettings,
  purpose: ContentJudgePurpose = "play",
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
): Promise<ContentJudgeVerdict> {
  let sizeBytes = 0;
  let sniff = { kind: "unknown", audio: false };
  try {
    sizeBytes = statSync(filePath).size;
    sniff = sniffMagic(readHead(filePath, SNIFF_BYTES));
  } catch {
    // fail-closed（2026-12-25）：文件不可读/不存在就无法证明内容正确 ⇒ 判死。
    // （下载/洗版调用方 verifyIntegrity 在更前面已有 statSync 失败判定，这里不改变其语义。）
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
  );
}
