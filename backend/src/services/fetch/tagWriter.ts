// ==================== 内嵌标签写入（MusicFetch M1） ====================
//
// 为什么必须走 ffmpeg：`music-metadata` 11.14.0 是**只读**解析库，没有任何写 API，
// 而 M0 Spike 已实测 ffmpeg `-c copy -metadata …` 能写 mp3/flac 全字段（含中文、
// track no/of、内嵌封面）。故本模块 = ffmpeg 参数拼装 + 进程封装，零新增依赖。
//
// 两条硬约束（M0 实测，违反会出线上问题）：
//   1. **绝不原地覆盖**：ffmpeg 不能边读边写同一个文件（会把源文件截断成 0 字节）。
//      本模块一律写 `<target>.tagtmp`，成功后再 `renameSync` 回目标路径；失败删临时
//      文件、原文件字节与 mtime 保持不动。
//   2. **mp3 必须 `-id3v2_version 3`**：缺省写 ID3v2.4，部分车机 / DLNA 读不出来。
//      flac 不能加这个参数（它是 Vorbis Comment，不是 ID3）。
//
// 实测回读能力（230，music-metadata 11.14.0 读回，见本轮实测记录）：
//   - mp3：title/artist/album/albumartist/track(no,of)/genre/year/封面 可回读；
//          **comment 与 lyrics 回读不到**（ID3v2.3 下 ffmpeg 写入但 music-metadata 未映射）
//          ⇒ 仍然写入（文件里有），但只进 warnings，不作为成功依据。
//   - flac：以上全部可回读，**外加 lyrics**（`-metadata lyrics=` → common.lyrics）。
//
// 【碟号纪律（产品定调 2026-10-17）】成品文件**不写也不留** DISCNUMBER/DISCTOTAL：
// ffmpeg 缺省继承源文件的全部 metadata，而不少源文件自带碟号（实测 240 成品曾出现
// `DISCNUMBER="18439392929"` 这类垃圾值），故本模块不但不写 disc，还要**显式清空**它
// ——`-metadata disc=`（空值）实测可同时删除 Vorbis 的 DISCNUMBER/DISCTOTAL 与
// ID3v2.3 的 TPOS（不留空帧），且不影响其余标签的继承。注意：不能改用
// `-map_metadata -1`（会破坏 tagRepair 依赖的「继承保留既有标签」语义）。
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { createLogger } from "../../utils/logger.js";
import { resolveFfmpeg } from "../transcode.js";
import { normalizeContainer } from "./probe.js";
import type { FetchErrorCode } from "./types.js";
// 中文简繁字形转换（200KB+ 的词表在 utils/chineseConv.ts，见其头部说明）。
import { applyVariant, type ChineseVariant } from "../../utils/chineseConv.js";
import { parseFile } from "music-metadata";

const log = createLogger("FETCH_TAG");

/** 待写入的标签。全部可选：缺省字段不覆盖文件里已有的值。 */
export interface SongTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  /** 轨号 */
  track?: number;
  /** 总轨数（与 track 一起写成 `n/total`） */
  trackTotal?: number;
  year?: number | string;
  genre?: string;
  comment?: string;
  /** 纯文本歌词（flac 可回读；mp3 只写不保证可读，进 warnings） */
  lyric?: string;
  /** 封面：内存 Buffer 或本地图片路径（jpg/png） */
  cover?: Buffer | string;
}

/**
 * 中文简繁字形（产品定调 2026-10-16）：就地把 tags 里**由 provider 提供**的文本字段
 * 按所选字形转换（默认简体）。覆盖 标题 / 歌手 / 专辑 / 专辑艺术家 / 风格 / 歌词 ——
 * 即写入文件的全部文本标签。`comment` 仅保留调用方显式提供的普通备注，不参与转换；
 * 取链诊断信息（来源/音质/取链时间）不再写入该标签。
 *
 * 为什么要这一层封装：下载期（orchestrator）与标签修复（tagRepair）是两条独立写入路径，
 * 把「哪些字段要转」收敛到唯一一处，避免两边漂移。同一方向重复调用是幂等的
 * （转换表的键只覆盖异形一侧），故读侧再转换也不会漂移。
 */
export function applyTagsVariant(tags: SongTags, variant: ChineseVariant | undefined): void {
  if (!variant) return;
  const conv = (s: string | undefined): string | undefined => (s ? applyVariant(s, variant) : s);
  tags.title = conv(tags.title);
  tags.artist = conv(tags.artist);
  tags.album = conv(tags.album);
  tags.albumArtist = conv(tags.albumArtist);
  tags.genre = conv(tags.genre);
  tags.lyric = conv(tags.lyric);
}

/** 写入结果。warnings 非空表示「写成功了但有些诉求没满足」，不算失败。 */
export interface WriteTagsResult {
  ok: true;
  /** 最终文件路径（原地写回时为 srcPath） */
  file: string;
  bytes: number;
  mtimeMs: number;
  /** 不满足的诉求（如 mp3 歌词不可回读、容器不支持内嵌标签） */
  warnings: string[];
}

/** 标签写入失败（ffmpeg 非 0 退出 / 超时 / 产物为空）。原文件保证未被破坏。 */
export class FetchTagError extends Error {
  readonly code: FetchErrorCode;
  readonly file: string;

  constructor(code: FetchErrorCode, message: string, file: string) {
    super(message);
    this.name = "FetchTagError";
    this.code = code;
    this.file = file;
  }
}

/** 支持内嵌标签的容器；其余容器走 warnings 跳过（不报错）。 */
export const TAGGABLE_CONTAINERS = new Set(["mp3", "flac", "m4a", "mp4", "ogg", "opus"]);

/** 由路径推断归一化容器名（未识别 → undefined）。 */
export function containerOf(file: string): string | undefined {
  return normalizeContainer(file);
}

/**
 * 临时文件路径：标记插在扩展名**之前**（`a.mp3` → `a.tagtmp.mp3`）。
 *
 * 为什么不能直接 `${target}.tagtmp`：ffmpeg 按扩展名推断封装格式，`.tagtmp`
 * 它不认识 → `Unable to choose an output format`（exit 234）。保留扩展名最省事，
 * 也省掉一张 container → -f 格式名的映射表。
 */
export function tmpPathFor(target: string, marker: string): string {
  const b = basename(target);
  const ext = extname(b);
  const stem = ext ? b.slice(0, b.length - ext.length) : b;
  const dir = dirname(target);
  if (!dir) return `${stem}.${marker}${ext}`;
  // 保留输入路径的分隔符风格：纯反斜杠（Windows 原生）沿用 `\`，其余按 `/`。
  // 避免 join 在 Windows 上把 `/` 输入统一改成 `\`（纯函数单测锁定两种形态）。
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.endsWith(sep) ? `${dir}${stem}.${marker}${ext}` : `${dir}${sep}${stem}.${marker}${ext}`;
}

/** 默认值：单次 ffmpeg 标签写入的超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 60_000;

/** 拼装 ffmpeg 标签写入参数（纯函数，便于单测锁定命令形态）。 */
export function buildTagArgs(opts: {
  src: string;
  out: string;
  container?: string;
  tags: SongTags;
  coverPath?: string;
  /** 未提供新封面时是否保留源文件里已有的封面（默认 false=丢弃，见下方映射注释）。 */
  keepSourceCover?: boolean;
  /** ogg/opus 专用：随命令附带的 ffmetadata 输入文件（承载 METADATA_BLOCK_PICTURE 与全部标签）。
   *  为什么不能走 `-metadata`：ogg 的封面必须写成 Vorbis Comment 里的 METADATA_BLOCK_PICTURE，
   *  且 base64 后常超过 Linux 单个 argv 参数上限（128KB）会 E2BIG；ffmetadata 文件没有该限制。
   *  同时 ogg muxer 不接受图像流（`Unsupported codec id in stream 1` exit=234），故只映射音频流。 */
  oggMetaPath?: string;
}): string[] {
  const args: string[] = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", opts.src,
  ];
  const isOgg = opts.container === "ogg" || opts.container === "opus";
  if (!isOgg && opts.coverPath) args.push("-i", opts.coverPath);
  if (isOgg && opts.oggMetaPath) args.push("-f", "ffmetadata", "-i", opts.oggMetaPath);

  if (isOgg) {
    // ogg/opus muxer 只支持 vorbis/opus 音频（+ theora 视频），映射图像流必失败：
    // 2026-12-15 生产实测下载/修复 .ogg 报 `[ogg] Unsupported codec id in stream 1`
    // exit=234（TAG_FAILED），即 -map 0:v?/-map 1:v 带入了 mjpeg 封面流。
    // 封面改由 ffmetadata 的 METADATA_BLOCK_PICTURE 写入（见 buildOggFfmetadata）。
    args.push("-map", "0:a:0");
    if (opts.oggMetaPath) args.push("-map_metadata:s:a:0", "1");
    args.push("-c:a", "copy");
  } else {
    // 只取源文件的音频流（源里若已有封面，不重复带过去，避免双封面）。
    args.push("-map", "0:a");
    if (opts.coverPath) {
      args.push("-map", "1:v");
    } else if (opts.keepSourceCover) {
      // 不给新封面但要求保留源图：带上源的图像流（`?` = 可选映射，源无图像流也不报错）。
      // 🔴 2026-10-17 240 真实链路实测教训：只映射 `0:a` 会让**已有的内嵌封面被静默丢弃**
      // （音乐库里的成品文件因缺 genre 被修复重写时封面一并丢失）。故修复/下载两条写入路径
      // 在「本次不换封面」时必须显式保留源封面。
      args.push("-map", "0:v?");
    }
    // 封面必须**真的**落成 attached picture：flac muxer 对「没有已知 mimetype」的图像流会
    // 静默丢弃 —— 2026-11-15 实测：go-music-dl 返回的封面是 webp（被存成 .jpg），ffmpeg 只打
    // 一行 `[flac] No mimetype is known for stream 1, cannot write an attached picture.`
    // 就 exit=0，产物大小与源文件逐字节一致、无图，而链路照报「+封面」→ 这些歌每轮被预筛重选，
    // 永远修不完（实测 5 首反复「修复成功」但文件始终无图）。
    // 有新封面时只把这条封面视频流转 mjpeg（image/jpeg 是 flac/mp3 的 muxer 与 DLNA/车机都认的
    // 格式，webp/png/avif 一律可转），音频始终 -c copy，绝不重新编码。
    if (opts.coverPath) {
      args.push("-c:a", "copy", "-c:v", "mjpeg");
    } else {
      args.push("-c", "copy");
    }
  }
  // mp3 专属：写 ID3v2.3（车机/DLNA 兼容）。flac 是 Vorbis Comment，不加。
  if (opts.container === "mp3") args.push("-id3v2_version", "3");

  // ogg/opus 的标签随 ffmetadata 文件一起给（stream metadata 整份替换为文件内容），
  // 命令行 `-metadata` 不再重复给，避免与文件里的键冲突/继承碟号。
  if (!(isOgg && opts.oggMetaPath)) {
    const t = opts.tags;
    const put = (key: string, val: string | undefined): void => {
      if (val === undefined || val === null || val === "") return;
      args.push("-metadata", `${key}=${String(val)}`);
    };
    put("title", t.title);
    put("artist", t.artist);
    put("album", t.album);
    put("album_artist", t.albumArtist);
    if (t.track !== undefined && t.track > 0) {
      put("track", t.trackTotal && t.trackTotal > 0 ? `${t.track}/${t.trackTotal}` : String(t.track));
    }
    // 碟号纪律：**永不写**，且显式清空继承来的碟号（见文件头【碟号纪律】）。
    args.push("-metadata", "disc=");
    // ffmpeg 认 `date`（ID3v2.3 下自动落成 TYER/TDAT，music-metadata 回读为 common.year）。
    put("date", t.year === undefined || t.year === null ? undefined : String(t.year));
    put("genre", t.genre);
    put("comment", t.comment);
    put("lyrics", t.lyric);
  }

  if (!isOgg && opts.coverPath) args.push("-disposition:v:0", "attached_pic");
  args.push(opts.out);
  return args;
}

/** ogg/opus 支持的两种容器。 */
function isOggContainer(container: string | undefined): boolean {
  return container === "ogg" || container === "opus";
}

/** 按图片魔数推断 MIME（ogg 的 METADATA_BLOCK_PICTURE 必须带准确 mimetype，否则播放器/解析器不认）。 */
function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  return "image/jpeg";
}

/**
 * 把封面图编码成 FLAC PICTURE 元数据块（base64），即 Vorbis Comment 的
 * METADATA_BLOCK_PICTURE 值（ogg/opus 内嵌封面的标准形态）。宽高/色深填 0 表示未知，
 * ffmpeg/ffprobe/music-metadata 均能正常读回图片（2026-12-16 实测）。
 */
export function buildFlacPictureBlockBase64(data: Buffer, mime: string): string {
  const mimeBuf = Buffer.from(mime, "utf8");
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0, 0);
    return b;
  };
  // 结构：type(4)=3(封面正面) | mime_len(4) | mime | desc_len(4)=0 | width,height,depth,colors(各4)=0 | data_len(4) | data
  const parts = [
    u32(3),
    u32(mimeBuf.length),
    mimeBuf,
    u32(0),
    u32(0), u32(0), u32(0), u32(0),
    u32(data.length),
    data,
  ];
  return Buffer.concat(parts).toString("base64");
}

/** ffmetadata 值转义：`=` `;` `#` `\` 与换行（换行按 FFmpeg 约定写成反斜杠 + 真实换行）。 */
function escapeFfmetadataValue(v: string): string {
  return v
    .replace(/\\/g, "\\\\")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n/g, "\\\n")
    .replace(/;/g, "\\;")
    .replace(/#/g, "\\#")
    .replace(/=/g, "\\=");
}

/** music-metadata 的 native 键（Vorbis Comment 大写 id）→ ffmetadata/ffmpeg 规范键名。 */
const OGG_KEY_MAP: Record<string, string> = {
  TITLE: "title",
  ARTIST: "artist",
  ALBUM: "album",
  ALBUMARTIST: "album_artist",
  ALBUM_ARTIST: "album_artist",
  TRACKNUMBER: "track",
  TRACKTOTAL: "totaltracks",
  TOTALTRACKS: "totaltracks",
  DATE: "date",
  YEAR: "date",
  GENRE: "genre",
  COMMENT: "comment",
  DESCRIPTION: "description",
  LYRICS: "lyrics",
  UNSYNCEDLYRICS: "lyrics",
};

const OGG_DROP_KEYS = new Set(["disc", "discnumber", "disctotal", "totaldiscs", "tpos"]);

/**
 * 生成 ogg/opus 写标签用的 ffmetadata 文本：保留源文件既有标签 + 覆盖本次 SongTags +
 * 清空碟号 + 写入封面（新封面优先；无新封面且 keepSourceCover 时保留源内嵌封面）。
 */
async function buildOggFfmetadata(opts: {
  src: string;
  tags: SongTags;
  newCover?: Buffer;
  keepSourceCover?: boolean;
}): Promise<string> {
  const entries = new Map<string, string>();
  let existingPic: { data: Uint8Array; format?: string } | undefined;
  try {
    const mm = await parseFile(opts.src, { duration: false });
    for (const list of Object.values(mm.native ?? {})) {
      for (const item of list ?? []) {
        const rawId = String(item?.id ?? "");
        const id = rawId.toUpperCase();
        if (!id || id === "METADATA_BLOCK_PICTURE") continue;
        const key = OGG_KEY_MAP[id] ?? rawId.toLowerCase();
        if (OGG_DROP_KEYS.has(key)) continue;
        const v: unknown = item?.value;
        let val: string | undefined;
        if (typeof v === "string" || typeof v === "number") val = String(v);
        else if (Array.isArray(v)) val = v.map((x) => String(x)).join(" / ");
        if (val !== undefined && val !== "") entries.set(key, val);
      }
    }
    const pics = mm.common?.picture;
    if (Array.isArray(pics) && pics.length > 0 && pics[0]) {
      existingPic = { data: pics[0].data, format: pics[0].format };
    }
  } catch {
    /* 源文件不可解析：尽力只写本次提供的标签 */
  }

  const t = opts.tags;
  const set = (key: string, val: string | undefined): void => {
    if (val === undefined || val === null || val === "") return;
    entries.set(key, String(val));
  };
  set("title", t.title);
  set("artist", t.artist);
  set("album", t.album);
  set("album_artist", t.albumArtist);
  if (t.track !== undefined && t.track > 0) {
    set("track", t.trackTotal && t.trackTotal > 0 ? `${t.track}/${t.trackTotal}` : String(t.track));
  }
  if (t.year !== undefined && t.year !== null && String(t.year) !== "") set("date", String(t.year));
  set("genre", t.genre);
  set("comment", t.comment);
  set("lyrics", t.lyric);

  let picB64: string | undefined;
  if (opts.newCover && opts.newCover.length > 0) {
    picB64 = buildFlacPictureBlockBase64(opts.newCover, sniffImageMime(opts.newCover));
  } else if (opts.keepSourceCover && existingPic && existingPic.data?.length) {
    const buf = Buffer.from(existingPic.data);
    const mime = existingPic.format && existingPic.format.includes("/")
      ? existingPic.format
      : sniffImageMime(buf);
    picB64 = buildFlacPictureBlockBase64(buf, mime);
  }

  const lines = [";FFMETADATA1"];
  for (const [k, v] of entries) lines.push(`${k}=${escapeFfmetadataValue(v)}`);
  if (picB64) lines.push(`METADATA_BLOCK_PICTURE=${picB64}`);
  return lines.join("\n") + "\n";
}

interface RunResult {
  code: number | null;
  stderr: string;
  timedOut: boolean;
}

/** 拉起 ffmpeg 并等待结束；超时即 kill，绝不无限等待。 */
function runFfmpeg(args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolveFfmpeg(), args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (e) {
      reject(new FetchTagError("TAG_FAILED", `无法启动 ffmpeg: ${String(e)}`, ""));
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      resolve({ code: null, stderr, timedOut: true });
    }, timeoutMs);
    child.stderr?.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    child.on("error", (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new FetchTagError("TAG_FAILED", `ffmpeg 启动失败: ${e.message}`, ""));
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr, timedOut: false });
    });
  });
}

/** 封面 Buffer 落临时文件（ffmpeg 只能从文件路径读封面）；返回路径或 undefined。 */
function materializeCover(cover: Buffer | string | undefined, tag: string): string | undefined {
  if (!cover) return undefined;
  if (typeof cover === "string") return existsSync(cover) ? cover : undefined;
  if (!cover.length) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "mf-tag-"));
  const isPng = cover.length > 8 && cover[0] === 0x89 && cover[1] === 0x50 && cover[2] === 0x4e && cover[3] === 0x47;
  const file = join(dir, `cover.${isPng ? "png" : "jpg"}`);
  writeFileSync(file, cover);
  return file;
}

/**
 * 把标签写回 `srcPath`（原地），或写到 `opts.dstPath`。
 *
 * 安全性：ffmpeg 输出到 `<target>.tagtmp`，成功后 `renameSync`。任何失败都会删除
 * 临时文件并保持原文件不变（字节数、mtime 均不动），调用方可安全重试。
 *
 * @throws FetchTagError  TAG_FAILED（ffmpeg 失败 / 产物为空）| TIMEOUT（超时）
 */
export async function writeTags(
  srcPath: string,
  tags: SongTags,
  opts: { dstPath?: string; timeoutMs?: number; keepSourceCover?: boolean } = {},
): Promise<WriteTagsResult> {
  const target = opts.dstPath || srcPath;
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const warnings: string[] = [];

  if (!existsSync(srcPath)) {
    throw new FetchTagError("TAG_FAILED", `源文件不存在: ${srcPath}`, srcPath);
  }

  const container = containerOf(target) || containerOf(srcPath);
  // 不支持内嵌标签的容器（如 wav/aiff）：不跑 ffmpeg，按「跳过」处理并留 warnings。
  if (!container || !TAGGABLE_CONTAINERS.has(container)) {
    warnings.push(`容器 ${container || "未知"} 不支持内嵌标签，已跳过标签写入`);
    log.info("容器不支持内嵌标签，跳过", { srcPath, container });
    if (opts.dstPath && opts.dstPath !== srcPath) copyFileSync(srcPath, opts.dstPath);
    const st = statSync(target);
    return { ok: true, file: target, bytes: st.size, mtimeMs: st.mtimeMs, warnings };
  }

  // mp3 的歌词：照写（文件里有 USLT），但 music-metadata 读不回来 ⇒ 明确告知调用方。
  if (container === "mp3" && tags.lyric) {
    warnings.push("MP3 不保证内嵌歌词可被解析回读，歌词建议另存 .lrc 侧车文件");
  }
  if (container !== "flac" && container !== "mp3" && tags.lyric) {
    warnings.push(`容器 ${container} 的歌词回读未做实测验证，仅尽力写入`);
  }

  const isOgg = isOggContainer(container);
  const coverPath = isOgg ? undefined : materializeCover(tags.cover, container);
  const tmp = tmpPathFor(target, "tagtmp");
  let coverDir: string | undefined;
  if (coverPath && coverPath.includes("mf-tag-")) coverDir = join(coverPath, "..");
  let oggMetaPath: string | undefined;
  let oggMetaDir: string | undefined;

  try {
    if (isOgg) {
      // ogg/opus：封面与标签全部走 ffmetadata（见 buildTagArgs 的 oggMetaPath 注释）。
      let newCover: Buffer | undefined;
      if (tags.cover) {
        if (typeof tags.cover === "string") {
          if (existsSync(tags.cover)) newCover = readFileSync(tags.cover);
        } else if (tags.cover.length > 0) {
          newCover = tags.cover;
        }
      }
      oggMetaDir = mkdtempSync(join(tmpdir(), "mf-oggmeta-"));
      oggMetaPath = join(oggMetaDir, "meta.txt");
      writeFileSync(
        oggMetaPath,
        await buildOggFfmetadata({ src: srcPath, tags, newCover, keepSourceCover: opts.keepSourceCover }),
        "utf8",
      );
    }
    const args = buildTagArgs({
      src: srcPath,
      out: tmp,
      container,
      tags,
      coverPath,
      keepSourceCover: opts.keepSourceCover,
      oggMetaPath,
    });
    log.info("写标签", { srcPath, target, container, hasCover: !!coverPath });
    const r = await runFfmpeg(args, timeoutMs);
    if (r.timedOut) {
      throw new FetchTagError("TIMEOUT", `ffmpeg 写标签超时(${timeoutMs}ms): ${srcPath}`, srcPath);
    }
    if (r.code !== 0 || !existsSync(tmp) || statSync(tmp).size === 0) {
      throw new FetchTagError(
        "TAG_FAILED",
        `ffmpeg 写标签失败(exit=${r.code}): ${srcPath} ${r.stderr.slice(0, 300)}`,
        srcPath,
      );
    }
    renameSync(tmp, target);
    const st = statSync(target);
    return { ok: true, file: target, bytes: st.size, mtimeMs: st.mtimeMs, warnings };
  } finally {
    if (existsSync(tmp)) {
      try { rmSync(tmp, { force: true }); } catch { /* 清理失败不影响主流程 */ }
    }
    if (coverDir) {
      try { rmSync(coverDir, { recursive: true, force: true }); } catch { /* 同上 */ }
    }
    if (oggMetaDir) {
      try { rmSync(oggMetaDir, { recursive: true, force: true }); } catch { /* 同上 */ }
    }
  }
}

/** 设计稿 §3.4 的三参形态：srcFile → dstFile（另存，不改动源文件）。 */
export async function writeTagsTo(
  srcFile: string,
  dstFile: string,
  tags: SongTags,
  opts: { timeoutMs?: number } = {},
): Promise<WriteTagsResult> {
  return writeTags(srcFile, tags, { dstPath: dstFile, timeoutMs: opts.timeoutMs });
}
