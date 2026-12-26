// ==================== 音频身份统一闸门(纯函数) ====================
//
// 2026-12-20 用户拍板:预取判官 / 换源兜底 / 导入命中门禁共用同一套「音频身份」
// 判定口径,不在各调用点各写一套:
//   - 标题:normalizeTitleStrict + strictNormEquals;并允许剥离「说明性括号后缀」
//     (如「（电视剧《XX》插曲）」),括号里含版本关键词(live/remix/伴奏/...)时保留,
//     必须两侧一致 —— 既能匹配曲库带说明的标题,又不把 Live 版和录音室版混同;
//   - 歌手:按分隔符拆 token,期望 token 全部被候选命中(相等或互为包含;合并歌手兼容);
//     2026-12-26 起可选注入「歌手别名匹配器」(判官/导入门禁/在线标签补全共用,只认
//     artist_alias.kind='alias',期望每个 token 仍必须命中);本模块自身不查表,
//     不注入时保持严格匹配(不做 member_of/近似字放宽);
//   - 字形:标题与歌手比较前统一转简体(2026-12-25 用户拍板,只做字形统一;
//     括号拆分/标题去歌手后缀等可能错配的放宽一律不做);
//   - 专辑:本模块不强制(由调用方按需决定);
//   - 时长:metadata 真值与期望的**绝对差**超过容差才判死(双向拦截,不再只拦偏短)。
//
// 「有标签才比、缺标签放行」:期望侧或标签侧缺 title/artist 时跳过该维度,只在
// 两侧都有值且矛盾时判死 —— 大量正常直链音频本来就没有内嵌标签,不能据此误杀。
//
// 2026-12-26 验证修复（1002 首平台歌曲逐首核验发现）:
//   - 多歌手:music-metadata v11 把 ID3v2 "/" 分隔的 TPE1 拆进 common.artists 而把
//     common.artist 截成第一位 ⇒ 用 fullTagArtist 合并 artists 后再比对;
//   - GBK 乱码:部分中文标签 GBK 字节被按 Latin-1 解码 ⇒ recoverGbkMojibake 保守重解;
//   - 版本词:补全 XX版/国语/粤语/翻奏 等,避免把带版本词的期望标题剥成主标题放行;
//   - 标签标题装饰:候选标题带曲目号/歌手名前缀("05_…"/"李浩丞-旧时光-原唱"/"沙娅《悲爱》")
//     时生成受控变体再比(仅剥离曲目号/歌手名/原唱等标注,内容部分仍须严格相等)。

import { normalizeTitleStrict, strictNormEquals } from "../plugin/shared.js";
import { applyVariant } from "../../utils/chineseConv.js";
import { parseBuffer } from "music-metadata";

/** 统一简体字形后再比较（只做繁转简，幂等；不做任何别名/拆分放宽）。 */
function toSimplified(text: string | null | undefined): string {
  return applyVariant(String(text || ""), "simplified");
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const CJKISH_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

let gbkDecoder: TextDecoder | null | undefined;
function getGbkDecoder(): TextDecoder | null {
  if (gbkDecoder !== undefined) return gbkDecoder;
  try {
    gbkDecoder = new TextDecoder("gbk");
  } catch {
    gbkDecoder = null;
  }
  return gbkDecoder;
}

/**
 * 修复 GBK 字节被按 Latin-1 解码产生的乱码（ID3v2.3 ISO-8859-1 帧 / ID3v1 中文标签常见）。
 * 仅在「整串无汉字、含 Latin-1 高位字符、按 GBK 重解成功且 ≥60% 为中文/中文标点」时采用，
 * 避免误改 Björk / Café 之类正常西文标题。
 */
export function recoverGbkMojibake(text: string | null | undefined): string {
  const s = String(text || "");
  if (!s || CJK_RE.test(s) || !/[\u0080-\u00ff]/.test(s)) return s;
  const decoder = getGbkDecoder();
  if (!decoder) return s;
  let decoded: string;
  try {
    decoded = decoder.decode(Buffer.from(s, "latin1"));
  } catch {
    return s;
  }
  if (decoded.includes("\ufffd") || !CJK_RE.test(decoded)) return s;
  const chars = Array.from(decoded);
  const cjkish = chars.filter((ch) => CJKISH_RE.test(ch)).length;
  return cjkish / chars.length >= 0.6 ? decoded : s;
}

/**
 * 取标签里的完整歌手串：music-metadata v11 会把 ID3v2 以 "/" 分隔的多歌手拆进
 * common.artists，而 common.artist 只保留第一位；这里优先合并 artists（逐位修复
 * GBK 乱码），回退 common.artist。
 */
export function fullTagArtist(common: any): string {
  const artists = common?.artists;
  if (Array.isArray(artists)) {
    const list = artists
      .map((a: any) => recoverGbkMojibake(String(a || "").trim()))
      .filter(Boolean);
    if (list.length > 0) return list.join("、");
  }
  return recoverGbkMojibake(String(common?.artist || "").trim());
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 版本标识词表(2026-12-26 全库 92,918 首审计补全):
 * 括号/破折号后缀/标题尾部出现这些词 = 版本标识(必须保留并两侧一致),其余括号按说明性后缀剥离。
 * 英文用非字母数字边界(避免 \b 在「DJ版」「3D环绕」等中英连写处失效);
 * 中文/日文按子串匹配;单字符语言标记(粤/国/闽/台/英/日/韩)仅整段精确等于才算。
 */
const VERSION_EN_WORDS = [
  "live", "remix", "rmx", "dj", "acoustic", "unplugged", "instrumental", "inst", "karaoke", "cover",
  "nightcore", "speed", "slowed", "sped", "demo", "mono", "stereo", "r&b", "rnb", "version", "ver",
  "mix", "edit", "original", "extended", "remaster", "remastered", "beat", "mashup", "bootleg",
  "acapella", "a cappella", "8d", "3d", "tv size", "tvsize", "piano", "concerto", "guitar", "violin", "saxophone",
  "orchestra", "symphony", "radio", "cut", "arr", "arrange", "arranged", "arrangement", "off vocal",
  "offvocal", "slow", "stripped", "on stage", "stage", "phonk", "house", "electro", "funk", "rap", "club",
  "mandarin", "cantonese", "flipped", "remode", "pinao", "chorus", "outro", "intro", "bass", "pt", "part",
  "spatial", "reverb", "short", "full",
];
const VERSION_EN_RE = new RegExp(
  `(?<![a-z0-9])(?:${VERSION_EN_WORDS.map(escapeRe).sort((a, b) => b.length - a.length).join("|")})(?![a-z0-9])`,
  "i",
);
const VERSION_CN_WORDS = [
  "版", "现场", "演唱会", "伴奏", "纯音乐", "纯享", "翻唱", "翻奏", "翻弹", "演奏", "独奏", "消音", "加速",
  "降速", "变速", "混音", "升调", "降调", "升key", "降key", "国语", "粤语", "闽南语", "台语", "英语", "日语",
  "韩语", "方言", "对唱", "合唱", "弹唱", "独唱", "清唱", "童声", "男声", "女声", "哼吟", "哼唱", "氛围",
  "戏腔", "念白", "器乐", "串烧", "联唱", "片段", "试听", "铃声", "彩铃", "电音", "广场舞", "舞曲", "蹦迪",
  "慢摇", "热舞", "曳步舞", "烟嗓", "沙哑", "沧桑", "空灵", "纯净", "温柔", "伤感", "释怀", "深情", "治愈",
  "舒缓", "放松", "解压", "催眠", "哄睡", "助眠", "高燃", "硬曲", "超燃", "古筝", "古琴", "钢琴", "吉他",
  "二胡", "笛", "箫", "萧", "琴", "小提琴", "琵琶", "架子鼓", "贝斯", "萨克斯", "口琴", "手风琴", "尤克里里",
  "葫芦丝", "陶笛", "马头琴", "唢呐", "咚鼓", "越南鼓", "电子木鱼", "木鱼", "重低音", "低音炮", "低音", "说唱",
  "抒情", "微醺", "气氛", "纯歌", "新版", "正式版", "人声", "纯人声", "和声", "伴唱", "不插电", "粤剧", "京剧",
  "越剧", "豫剧", "黄梅戏", "打跳", "改编", "填词", "混剪", "高潮", "副歌", "慢版", "快版", "原版", "无损",
  "完整", "剪辑", "连播", "重制", "重置", "母带",
];
const VERSION_CN_RE = new RegExp(
  VERSION_CN_WORDS.map(escapeRe).sort((a, b) => b.length - a.length).join("|"),
);
const VERSION_JP_RE =
  /カバー|ライブ|ライヴ|ピアノ|弾き語り|アコースティック|インスト|リミックス|バージョン|オルゴール|アレンジ|メドレー|カット|サイズ|ジャズ|ロック|tv\s*サイズ|แจ๊ส/i;
/** 倍速(0.8x / 1.2x / 1.5倍速)与 v1/v2 版本号。 */
const VERSION_MISC_RE =
  /(?:\d+(?:\.\d+)?x\b)|(?:\d+(?:\.\d+)?倍(?:速)?)|(?:(?<![a-z0-9])v\d+(?![a-z0-9]))/i;
/** 单字符语言标记:仅在括号整段恰好等于该字符时算版本标识(避免「夏日时光」之类误伤)。 */
const SINGLE_LANG_MARKERS = new Set(["粤", "国", "國", "粵", "闽", "台", "英", "日", "韩"]);

/** camelCase / 中英连写拆词:让 "DJRemix"/"RichelloRemix"/"ピアノ弾き語りライブ" 等能命中词表。 */
function splitLatinCjk(text: string): string {
  return String(text || "")
    .replace(/([A-Z]{2,})([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Z]{2,})([a-z])/g, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(?=[\u3400-\u9fff])/g, "$1 ")
    .replace(/([\u3400-\u9fff])(?=[A-Za-z])/g, "$1 ");
}

/** 括号/片段是否含版本标识(先修 GBK 乱码,再拆 camelCase,单字符语言精确匹配)。 */
function hasVersionKeyword(text: string): boolean {
  const raw = recoverGbkMojibake(String(text || "")).trim();
  if (!raw) return false;
  if (raw.length === 1 && SINGLE_LANG_MARKERS.has(raw)) return true;
  const probe = splitLatinCjk(raw);
  return VERSION_EN_RE.test(probe) || VERSION_CN_RE.test(probe) || VERSION_JP_RE.test(probe) || VERSION_MISC_RE.test(probe);
}

/** 整标题扫描用的强版本中文词(去掉乐器/风格/情绪等易与歌名撞词的词,这些只在括号/破折号后缀里算)。 */
const VERSION_CN_TITLE_RE =
  /(?:版|伴奏|纯音乐|纯享|翻唱|翻奏|翻弹|演奏|独奏|消音|国语|粤语|闽南语|台语|方言|对唱|合唱|弹唱|独唱|清唱|童声|男声|女声|哼吟|哼唱|戏腔|念白|新版|正式版|不插电|粤剧|京剧|越剧|豫剧|黄梅戏|改编|填词|混剪|慢版|快版|原版|剪辑|连播|重制|重置|母带)/;
const TITLE_BRACKET_RE = /[(（\[【「『]([^()（）\[\]【】「」『』]*)[)）\]】」』]/g;
const TITLE_DASH_SPLIT_RE = /\s+[-–—]+\s+|--+|—/;
const TITLE_TAIL_EN_RE =
  /(?:[\s\-_/]+)(?:demo|remix|edit|version|ver|slowed|sped|speed|nightcore|remaster|remastered|extended|instrumental|inst|karaoke|cover|acapella|bootleg|mashup|flipped|remode|stripped|slow|stage|radio|cut|chorus|outro|intro|dj|live)\.?\s*$/i;
const TITLE_TAIL_CJK_RE =
  /\s+(降调|升调|加速|降速|变速|混音|伴奏|现场|演唱会|纯音乐|翻唱|翻奏|片段|试听|串烧|慢摇|电音|烟嗓|女声|男声|童声|对唱|合唱|戏腔|器乐|人声|和声|伴唱|不插电)\s*$/;

/**
 * 期望标题是否带版本标注(Live/Remix/伴奏/DJ版/0.8x/钢琴版/破折号后缀 Remix 等)。
 * 用于「无标签音频」的 fail-closed:期望标题带版本标注而音频没有标题标签时无法确认版本,不能放行。
 * 口径与 stripDecorativeTitleBrackets 一致:括号内全量词表、破折号后缀全量英文/强中文/日文词表、
 * 括号外整标题只扫强版本中文词+倍速(避免「加速度」「夜的钢琴曲四」「Radio」等歌名误伤)。
 */
export function titleHasVersionMarker(title: string | null | undefined): boolean {
  const raw = recoverGbkMojibake(title);
  if (!raw.trim()) return false;
  let marked = false;
  const bracketRe = new RegExp(TITLE_BRACKET_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(raw)) !== null) {
    if (hasVersionKeyword(m[1])) {
      marked = true;
      break;
    }
  }
  const outside = raw.replace(TITLE_BRACKET_RE, " ");
  const segs = outside.split(TITLE_DASH_SPLIT_RE);
  if (!marked) {
    const probeOutside = splitLatinCjk(outside);
    if (VERSION_CN_TITLE_RE.test(probeOutside) || VERSION_MISC_RE.test(probeOutside)) marked = true;
  }
  for (let i = 1; i < segs.length && !marked; i++) {
    const probe = splitLatinCjk(segs[i]);
    if (VERSION_EN_RE.test(probe) || VERSION_CN_TITLE_RE.test(probe) || VERSION_JP_RE.test(probe) || VERSION_MISC_RE.test(probe)) {
      marked = true;
    }
  }
  for (const seg of [outside, ...segs.slice(1)]) {
    if (marked) break;
    const s = String(seg || "").trim();
    if (!s) continue;
    if (TITLE_TAIL_EN_RE.test(s) || TITLE_TAIL_CJK_RE.test(s)) marked = true;
  }
  return marked;
}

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

/** 剥离说明性括号后缀;含版本关键词的括号原样保留。整个标题被括号包住时取括号内文本。 */
export function stripDecorativeTitleBrackets(title: string): string {
  const raw = String(title || "");
  if (!raw) return raw;
  const re = /[(（\[【「『]([^()（）\[\]【】「」『』]*)[)）\]】」』]/g;
  let changed = false;
  const inners: string[] = [];
  const replaced = raw.replace(re, (m, inner) => {
    if (hasVersionKeyword(String(inner || ""))) return m;
    changed = true;
    inners.push(String(inner || "").trim());
    return "";
  });
  if (!changed) return raw;
  const trimmed = replaced.trim();
  if (!trimmed && inners.some(Boolean)) return inners.filter(Boolean).join(" ");
  return trimmed;
}

/** 标题宽松等价:严格规范化相等,或剥离说明性括号后缀后规范化相等。 */
export function titlesLooseEqual(wantTitle: string | null | undefined, candTitle: string | null | undefined): boolean {
  const a = toSimplified(recoverGbkMojibake(wantTitle));
  const b = toSimplified(recoverGbkMojibake(candTitle));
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
  return toSimplified(recoverGbkMojibake(artist))
    .split(/[/、&,；;，.&]|feat\.|ft\./i)
    .map((s) => normalizeTitleStrict(s) || String(s || "").replace(/\s+/g, "").trim().toLowerCase())
    .filter(Boolean);
}

const TAG_TITLE_SEGMENT_SPLIT = /\s*[-–—_]\s*/;
const TRACK_NUMBER_RE = /^(?:\d{1,3}[.、]?|0\d)$/;
const TAG_TITLE_LABELS = /^(?:原唱|原曲|完整版|官方版|正版|高清|无损|高音质|试听版?|片段版?|音频|视频)$/;

/** 剥离标题前导曲目号："05_标题" / "08-标题" / "1. 标题" / "02 标题" / "Track 05 标题"。 */
function stripLeadingTrackNumber(title: string): string {
  return String(title || "")
    .replace(/^\s*(?:track\s*)?\d{1,3}\s*[-_.、:：]\s*/i, "")
    .replace(/^\s*(?:track\s*)?0\d\s+/i, "")
    .trim();
}

/** token 宽松匹配：相等，或两侧长度都 ≥2 时互为包含（单字符 token 只允许精确相等，
 *  避免 "G.E.M." 按点拆出的 g/e/m 匹配任意含该字母的歌手，绕过严格多歌手校验）。 */
function artistTokenMatches(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 2 || b.length < 2) return false;
  return a.includes(b) || b.includes(a);
}

/** 片段是否只是歌手名标注（如 "李浩丞" / "7Revive" / "Runyu and Trinidad"）。
 *  片段里除歌手名外还带版本词（如 "文武贝钢琴版"）⇒ 不算纯歌手标注，不能整段剥离。 */
function segmentLooksLikeArtist(segment: string, artistTexts: string[]): boolean {
  const seg = normalizeTitleStrict(segment) || String(segment || "").replace(/\s+/g, "").trim().toLowerCase();
  if (!seg) return false;
  const tokens = artistTexts.flatMap((a) => artistTokens(a));
  let residual = String(segment || "").toLowerCase();
  for (const t of tokens) {
    if (t.length >= 2) residual = residual.split(t).join("");
  }
  if (hasVersionKeyword(residual)) return false;
  if (tokens.some((t) => artistTokenMatches(t, seg))) return true;
  const words = String(segment || "")
    .toLowerCase()
    .split(/\s+/)
    .map((w) => normalizeTitleStrict(w))
    .filter((w) => w && !/^(?:and|feat|ft|with|x)$/.test(w));
  return words.length > 0 && words.every((w) => tokens.some((t) => artistTokenMatches(w, t)));
}

/**
 * 候选标签标题的受控变体：只剥离曲目号 / 歌手名标注 / "原唱"等标签 / "歌手《标题》"外壳；
 * 内容部分不做任何放宽（仍由 titlesLooseEqual 严格比较），避免把别的歌放过。
 */
export function tagTitleVariants(
  rawTitle: string | null | undefined,
  wantArtist?: string | null,
  candArtist?: string | null,
): string[] {
  const base = recoverGbkMojibake(rawTitle);
  const out: string[] = [];
  const add = (v: string) => {
    const t = String(v || "").trim();
    if (t && t !== base && !out.includes(t)) out.push(t);
  };
  if (!base) return out;
  const strippedTrack = stripLeadingTrackNumber(base);
  if (strippedTrack && strippedTrack !== base) add(strippedTrack);

  const artistTexts = [wantArtist, candArtist]
    .map((s) => recoverGbkMojibake(String(s || "")))
    .filter(Boolean);
  const segments = base.split(TAG_TITLE_SEGMENT_SPLIT).map((s) => s.trim()).filter(Boolean);
  if (segments.length >= 2 && artistTexts.length > 0) {
    const content = segments.filter(
      (seg) =>
        !TRACK_NUMBER_RE.test(seg) &&
        !TAG_TITLE_LABELS.test(seg) &&
        !segmentLooksLikeArtist(seg, artistTexts),
    );
    if (content.length > 0 && content.length < segments.length) {
      const joined = content.join(" - ");
      add(joined);
      if (content.length === 1) add(content[0]);
      add(stripLeadingTrackNumber(joined));
    }
  }

  // "歌手《标题》" / "《标题》歌手"：仅当《》外剩余部分只是歌手名/曲目号/标签时取书名号内文本。
  const bookRe = /[《【]([^《》【】]+)[》】]/g;
  let m: RegExpExecArray | null;
  while ((m = bookRe.exec(base)) !== null) {
    const inner = String(m[1] || "").trim();
    if (!inner) continue;
    const outside = (base.slice(0, m.index) + " " + base.slice(m.index + m[0].length)).trim();
    if (
      !outside ||
      segmentLooksLikeArtist(outside, artistTexts) ||
      TRACK_NUMBER_RE.test(outside) ||
      TAG_TITLE_LABELS.test(outside)
    ) {
      add(inner);
    }
  }
  return out;
}

/** 歌手 token 别名匹配器(可选注入;只认严格别名表,返回 true 表示该对 token 视为同一歌手)。 */
export type ArtistTokenMatcher = (wantToken: string, candToken: string) => boolean;

/** 歌手宽松匹配:期望 token 全部能在候选 token 中命中(相等或互为包含;可选别名匹配器)。 */
export function artistsLooseMatch(
  wantArtist: string | null | undefined,
  candArtist: string | null | undefined,
  aliasMatcher?: ArtistTokenMatcher,
): boolean {
  const wantTokens = artistTokens(wantArtist);
  if (wantTokens.length === 0) return true;
  const candTokens = artistTokens(candArtist);
  if (candTokens.length === 0) return false;
  return wantTokens.every((a) =>
    candTokens.some((ca) => artistTokenMatches(a, ca) || (aliasMatcher ? aliasMatcher(a, ca) : false)),
  );
}

/**
 * 标签身份判定:标题 + 歌手强校验(两侧都有值才比;缺失维度放行);专辑不强制。
 * 返回 ok=false 时给出首个矛盾维度及期望/实际值(日志与判官 verdict 复用)。
 * opts.artistMatcher:可选严格别名匹配器(判官/门禁注入;不传保持严格)。
 */
export function checkAudioTagIdentity(
  want: AudioTagWant,
  actual: AudioTagActual,
  opts?: { artistMatcher?: ArtistTokenMatcher },
): AudioTagIdentityResult {
  const wTitle = String(want?.title || "").trim();
  const aTitle = String(actual?.title || "").trim();
  // 期望标题带版本标注(Live/Remix/DJ版/伴奏/0.8x/…),而音频没有标题标签 ⇒ 无法确认版本,不能放行。
  // (标题标签存在时仍走下方严格比对;期望标题无版本标注时维持「缺标签放行」策略。)
  if (wTitle && !aTitle && titleHasVersionMarker(wTitle)) {
    return {
      ok: false,
      reason: "title",
      expected: wTitle,
      actual: "",
      detail: `期望标题带版本标注但音频缺少标题标签,无法确认版本 want="${wTitle}"`,
    };
  }
  if (wTitle && aTitle) {
    const titleOk =
      titlesLooseEqual(wTitle, aTitle) ||
      tagTitleVariants(aTitle, want?.artist, actual?.artist).some((v) => titlesLooseEqual(wTitle, v));
    if (!titleOk) {
      return {
        ok: false,
        reason: "title",
        expected: wTitle,
        actual: aTitle,
        detail: `标题标签不一致 want="${wTitle}" tag="${aTitle}"`,
      };
    }
  }
  const wArtist = String(want?.artist || "").trim();
  const aArtist = String(actual?.artist || "").trim();
  if (wArtist && aArtist && !artistsLooseMatch(wArtist, aArtist, opts?.artistMatcher)) {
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
    title: recoverGbkMojibake(meta?.common?.title),
    artist: fullTagArtist(meta?.common),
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
