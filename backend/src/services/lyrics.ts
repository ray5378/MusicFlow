import { db, sqlite } from "../db/index.js";
import { songs, mediaSources } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { getPluginImpl, getPluginConfig } from "../plugins/registry.js";
import { hasLyricProvider, searchLyricsWithEvidence } from "../plugins/providers.js";
import { getSettingBool } from "./settings.js";
import { saveLyricFile, saveLyricFileForOwnedSource, resolveLyricContent, deleteSongLyric } from "./lyricsStore.js";
import { createLogger } from "../utils/logger.js";
import { applyVariant } from "../utils/chineseConv.js";
import { lrcBelongsToSong, MIN_LYRIC_LINES } from "./lyricsMatch.js";
import { resolveSongRealTagsAnchor } from "./contentJudge/anchorResolve.js";
import { judgeLyricAsset, judgeLyricContent } from "./contentJudge/assetJudge.js";
import { isOnlineJudgeSong } from "./contentJudge/scope.js";
export { lrcBelongsToSong } from "./lyricsMatch.js";
export { MIN_LYRIC_LINES };
import { currentFetchConfig } from "./fetch/configStore.js";

const log = createLogger("lyrics");

export interface LrcLine {
  time: number; // seconds
  text: string;
}

// Parse standard LRC content into timed lines
// Handles metadata tags ([ti:...], [ar:...], [al:...], [by:...], [offset:...]) and
// multiple timestamps per line, e.g. [00:10.00][00:20.00]text
//
// 两种"一行里多个时间戳"必须区分对待 —— 这是 2026-09-26 修复歌词整体重复的核心:
//   ① 分组式(标准写法,真·多行): `[00:10.00][00:20.00]副歌`
//      时间戳挤在一起、彼此之间没有文字 ⇒ 这句歌词确实要在 10s、20s 各出现一次,展开成多条。
//   ② 交错式(逐字 / 卡拉OK 歌词): `[00:00.63]天[00:00.89]地[00:01.35]龙`
//      时间戳把文字切成一个个字 ⇒ 整行只是**一句歌词**,那些时间戳是字级进度信息。
//      旧实现无差别地对每个时间戳都推入"整行文本",一行 20 个字就吐出 20 条完全相同的
//      歌词 ⇒ 所有消费端(Web / HA 卡片 / 客户端)都看到成片重复。逐字行必须**折叠成一条**,
//      起点取该行首个时间戳。
export function parseLrc(content: string): LrcLine[] {
  const lines: LrcLine[] = [];
  // 同 (time, text) 只保留一条:逐字折叠后、以及源里 `[ts][ts]同词` 这类写法都不会再吐重复行。
  const seen = new Set<string>();
  const timeRegex = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const metaRegex = /^\[(ti|ar|al|by|offset|length|re|ve|au|la):/i;
  // LRC `[offset:N]`(毫秒):正值让歌词提前 N ms(等价于所有时间戳减去 N)。
  // 旧实现只把它当元数据跳过,导致带 offset 的歌词整体偏移;这里统一在解析时应用。
  const offsetMatch = content.match(/\[offset:\s*([+-]?\d+)\s*\]/i);
  const offsetSec = offsetMatch ? Number(offsetMatch[1]) / 1000 : 0;
  // enhanced LRC 的行内逐字标签 `<mm:ss.xx>`:不是行级时间戳,只作进度信息,渲染前剥掉,
  // 否则端上会直接显示 "<00:10.50>" 这种原始标签。
  const wordTagRegex = /<\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?>/g;
  const toSeconds = (m: RegExpMatchArray): number => {
    const min = parseInt(m[1]);
    const sec = parseInt(m[2]);
    const frac = m[3] ? parseInt(m[3].padEnd(3, "0")) / 1000 : 0;
    return Math.max(0, min * 60 + sec + frac - offsetSec);
  };
  const push = (time: number, text: string) => {
    const key = `${time}\u0000${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.push({ time, text });
  };
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const matches = [...trimmed.matchAll(timeRegex)];
    if (matches.length === 0) {
      // Metadata line without timestamps -> skip
      if (metaRegex.test(trimmed)) continue;
      continue;
    }
    // Text = line with all [mm:ss.xx] / <mm:ss.xx> timestamps removed
    const text = trimmed.replace(timeRegex, "").replace(wordTagRegex, "").trim();
    if (!text) continue;
    if (matches.length === 1) {
      push(toSeconds(matches[0]), text);
      continue;
    }
    // 判定分组式 vs 交错式:首个时间戳结束到最后一个时间戳开始之间有没有文字。
    const first = matches[0];
    const last = matches[matches.length - 1];
    const between = trimmed.slice((first.index ?? 0) + first[0].length, last.index ?? 0);
    if (between.trim() === "") {
      // 分组式:标准多时间戳写法,该文本在多处出现,逐条展开。
      for (const m of matches) push(toSeconds(m), text);
    } else {
      // 交错式(逐字歌词):整行折叠成一条,起点取该行首个时间戳。
      push(toSeconds(first), text);
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

// Build OpenSubsonic structuredLyrics from LRC lines
// OpenSubsonic spec: Line.start is in MILLISECONDS (integer)
export function lrcToStructured(lines: LrcLine[], lang: string = "und") {
  return {
    lang,
    synced: true,
    line: lines.map(l => ({ start: Math.round(l.time * 1000), value: l.text })),
  };
}

interface SongRow {
  id: string;
  path: string;
  title: string;
  artist: string | null;
  album?: string | null;
  url?: string | null;
  type?: string | null;
  duration?: number | null;
  pluginEntry?: string | null;
  sourceData?: string | null;
}

const lrcCache = new Map<string, { content: string | null; at: number }>();
const CACHE_TTL = 10 * 60 * 1000; // 10 min

// [2026-12-08 15min 采样] UI 侧按需歌词搜索的超时护栏。
// 证据：240 采样 15min 内 3 次 GET /getLyricsBySongId 慢请求 5821/8875/5998ms
// (budget=1000)，根因是内置 tag-provider 的 host.http=proxyFetch 无超时，
// firstAvailable 串行遍历四平台候选，任一平台挂起即累计到 6~9s。
// 与 fetch/orchestrator.ts 同款 withTimeout 模式（其预算 10s）；8s 是 UI 交互硬上限（用户定调，
// 正常搜索 ms 级，挂起的 provider 8s 后按无歌词兜底，不让前端无限等）。
// [2026-12-15 性能体检] 超时从 8s 收紧到 1.5s:
// 240 生产 9 小时采样里 /getLyricsBySongId 出现 8 条 3.3~6.6s 长尾(UA 为 Python
// aiohttp 的客户端),fast-anything profile 显示歌词路径几乎不占 CPU —— 时间全花在
// 等待挂起的 provider(内置 tag-provider 串行遍历多平台,单个代理请求可挂数秒)。
// 正常有歌词的响应是 ms 级;让整条请求为坏源等 8s 会占住连接并拖慢前端歌词展示。
// 同时 providers.ts 增加连续失败熔断(3 次失败冷却 2 分钟),坏源不会被反复等待。
const ONDEMAND_LYRIC_TIMEOUT_MS = 1_500;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lyric on-demand timeout after ${ms}ms`)), ms);
  });
  return Promise.race([p, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Periodically evict expired entries so the in-memory cache doesn't grow
// unbounded (the TTL above is otherwise only enforced lazily on read).
const lrcCacheSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of lrcCache) {
    if (now - v.at >= CACHE_TTL) lrcCache.delete(k);
  }
}, 5 * 60 * 1000);
// Don't keep the process alive just for cache sweeping.
(lrcCacheSweep as any).unref?.();

/** 清空歌词内存缓存(供空闲内存回收;下次请求自动重建)。 */
export function clearLyricsCache(): void {
  lrcCache.clear();
}

/** 歌词内存缓存条目数(观测)。 */
export function getLyricsCacheEntries(): number {
  return lrcCache.size;
}

/** 学习音频的 sidecar .lrc 大量是 GBK/GB18030(中文课程光盘拷贝),按 UTF-8 → GB18030 顺序探测解码。 */
function decodeLrcBytes(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

// 读取 sidecar .lrc(本地文件 / WebDAV 同目录 URL / SMB 同目录文件)。离线优先、最准;
// web 歌曲 path 不是 w:/l:/s: 前缀,直接返回 null。

async function readSidecarLrc(song: SongRow): Promise<string | null> {
  try {
    const colon1 = song.path.indexOf(":");
    if (colon1 < 0) return null;
    const prefix = song.path.slice(0, colon1);
    if (prefix !== "w" && prefix !== "l" && prefix !== "s") return null;
    const rest = song.path.slice(colon1 + 1);
    const colon2 = rest.indexOf(":");
    if (colon2 < 0) return null;
    const sourceId = rest.slice(0, colon2);
    const filePath = rest.slice(colon2 + 1);
    const lrcPath = filePath.replace(/\.[^.]+$/, "") + ".lrc";

    const source = db.select().from(mediaSources).where(eq(mediaSources.id, sourceId)).get();
    if (!source) {
      // D21 修复:源不存在也补一条日志,避免「取不到 sidecar」时现场一片空白。
      log.warn(`readSidecarLrc: 媒体源不存在(id=${sourceId}),跳过 sidecar`);
      return null;
    }
    const config = JSON.parse(source.config || "{}");

    if (prefix === "w") {
      const rawBase = config.url?.replace(/\/+$/, "");
      if (!rawBase) {
        // D21 修复:WebDAV 源没配 url ⇒ 无法拼地址,补日志便于排障(此前静默返回 null)。
        log.warn(`readSidecarLrc: WebDAV 源缺少 url 配置(source=${sourceId}),跳过 sidecar`);
        return null;
      }
      // ⚠️ 2026-11-21 修:源配置的 url 常带子目录(如 http://host:5444/dav),而 song.path 里的
      //   filePath **也**从 /dav 开始(出流侧 getWebDAVUrl 用的是 origin + filePath)。旧实现
      //   `base + lrcPath` 拼成 http://host:5444/dav/dav/... ⇒ 恒 404,WebDAV 同目录 .lrc
      //   一次都读不到。这里与服务端其它地方对齐:filePath 已包含 base 的路径段 ⇒ 只用 origin。
      let base = rawBase;
      try {
        const u = new URL(rawBase);
        const basePath = u.pathname.replace(/\/+$/, "");
        if (basePath && basePath !== "/" && (lrcPath === basePath || lrcPath.startsWith(basePath + "/"))) {
          base = u.origin;
        }
      } catch { /* 非法 URL 就按原样拼接 */ }
      const url = base + (lrcPath.startsWith("/") ? "" : "/") + lrcPath;
      const headers: Record<string, string> = { Range: "bytes=0-65535" };
      if (config.username && config.password) {
        headers["Authorization"] = "Basic " + Buffer.from(`${config.username}:${config.password}`).toString("base64");
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (res.ok || res.status === 206) return await res.text();
        // D21 修复:非 2xx/206(如 404)→ 记一条 debug,方便区分「没配到源」与「源上没有文件」。
        log.debug(`readSidecarLrc: sidecar 抓取未命中(status=${res.status} url=${url})`);
      } finally { clearTimeout(timeout); }
    } else if (prefix === "l") {
      const fs = await import("fs");
      if (fs.existsSync(lrcPath)) return decodeLrcBytes(fs.readFileSync(lrcPath));
      // D21 修复:本地 l: 分支同目录没有 .lrc 也补一条 debug。
      log.debug(`readSidecarLrc: 本地 sidecar 文件不存在(${lrcPath})`);
    } else if (prefix === "s") {
      // SMB 侧车歌词:学习音频全在 SMB 学习源上,旧实现只认 w:/l:,sidecar 被跳过 →
      // 落到在线歌词按课程名乱匹配(中文课程匹配出韩文歌词)。按同目录同名 .lrc 直接读回。
      const { loadSmbConfig, smbStat, smbReadRange } = await import("./source/smbClient.js");
      const cfg = loadSmbConfig(sourceId);
      if (!cfg) { log.warn(`readSidecarLrc: SMB 源配置不可用(source=${sourceId}),跳过 sidecar`); return null; }
      let size = 0;
      try {
        size = (await smbStat(sourceId, cfg, lrcPath)).size;
      } catch {
        log.debug(`readSidecarLrc: SMB sidecar 不存在(${lrcPath})`);
        return null;
      }
      if (size <= 0) return null;
      const buf = await smbReadRange(sourceId, cfg, lrcPath, 0, Math.min(size, 512 * 1024) - 1);
      return decodeLrcBytes(buf);
    }
  } catch (e) { log.warn("readSidecarLrc: 读取 sidecar 歌词异常,按无 sidecar 处理", { err: e }); }
  return null;
}

// Fetch lyrics for a song, unified across ALL song types:
//   ① 已落库歌词(songs.lyrics 存文件引用或旧文本,离线可用)
//   ② sidecar .lrc(本地 / WebDAV)
//   ③ 在线按需(A 开关,默认开):lyricProvider 插件,命中且 B(persist) 开则落库为文件
//   ④ web 歌曲 legacy 源插件 lyricUrl
// 同一首歌的并发歌词请求去重(单飞):播放页切歌/多端同时拉同一首时,只发起一次
// 在线搜索,其余请求复用同一个 promise,避免 N 个挂起的 provider 请求互相叠加。
const inflightLrc = new Map<string, Promise<string | null>>();

export async function fetchLrcForSong(song: SongRow): Promise<string | null> {
  const key = song?.id ? String(song.id) : "";
  if (!key) return fetchLrcForSongCore(song);
  const existing = inflightLrc.get(key);
  if (existing) return existing;
  let p: Promise<string | null>;
  p = fetchLrcForSongCore(song).finally(() => {
    if (inflightLrc.get(key) === p) inflightLrc.delete(key);
  });
  inflightLrc.set(key, p);
  return p;
}

async function fetchLrcForSongCore(song: SongRow): Promise<string | null> {
  // 中文字形（产品定调 2026-10-16）：**所有 provider 提供的文本**按用户所选字形输出，
  // 歌词是其中量最大的一类。转换点在**出口**（下面两处 return）—— 这样连「本功能上线前
  // 就已落库 / 内嵌的繁体歌词」也会按当前设置显示；同方向重复转换是幂等的，故生产侧
  // （③ 命中时）转换与出口转换不会互相干扰。
  const variant = currentFetchConfig().chineseVariant;
  const cached = lrcCache.get(song.id);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    return cached.content ? applyVariant(cached.content, variant) : cached.content;
  }

  // 作用域：仅在线平台（web）走判官锚点与 L1 核对；本地/SMB/WebDAV 自有音源完全跳过 L1。
  const online = isOnlineJudgeSong(song);
  let anchor: Awaited<ReturnType<typeof resolveSongRealTagsAnchor>> = null;
  if (online) {
    // L2/L4：先拿判官真实标签锚点；无锚点 → 不取不写不返回（也不缓存 null，待判官通过后可重试）。
    anchor = await resolveSongRealTagsAnchor(song as any, {
      purpose: "play",
      waitMs: song.type === "web" ? 800 : 0,
    });
    if (!anchor) {
      log.debug(`[lyrics] 无判官真实标签锚点，跳过歌词 song=${song.id}`);
      return null;
    }
  }
  const proof = anchor ? { ok: true as const, anchor } : null;
  const metaTitle = anchor?.title ?? song.title;
  const metaArtist = anchor?.artist ?? song.artist ?? "";
  const metaAlbum = anchor?.album || song.album || "";
  const metaDuration = anchor?.durationSec ?? song.duration ?? 0;

  let content: string | null = null;
  // 学习音频:只能用同目录 sidecar .lrc。旧版本没有 SMB sidecar 分支,已把在线
  // 歌词(按课程名误匹配到的韩文歌)落库成 39 条脏缓存;在线 provider 对课程
  // 音频也只会继续误匹配。故学习行跳过 ①落库缓存 与 ③在线检索。
  const isStudy = (song as any).kind === "study";

  // ① 已落库的歌词:在线 web 必须通过 L1；自有音源直接返回，不核对。
  if (!isStudy) {
    try {
      const row = sqlite.prepare("SELECT lyrics FROM songs WHERE id = ?").get(song.id) as any;
      if (row?.lyrics) {
        const cachedText = resolveLyricContent(row.lyrics);
        if (cachedText && !online) {
          content = cachedText;
        } else if (online && anchor) {
          const verdict = cachedText ? judgeLyricContent(anchor, cachedText) : { ok: false, reason: "empty" };
          if (cachedText && verdict.ok) {
            content = cachedText;
          } else {
            // 错词/未验证缓存自愈:丢弃并清掉 DB 引用与缓存文件。
            log.warn(
              `[lyrics] 落库歌词未通过判官(${verdict.reason || "empty"})，已清理 song=${song.id} ` +
                `title=${song.title ?? "-"} artist=${song.artist ?? "-"}`,
            );
            try { deleteSongLyric(song.id); } catch { /* ignore */ }
            try { sqlite.prepare("UPDATE songs SET lyrics = NULL WHERE id = ?").run(song.id); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }
  }

  // ② sidecar .lrc(离线优先、最准)：在线 web 过 L1；自有音源直接采用。
  if (!content) {
    const side = await readSidecarLrc(song);
    if (side) {
      if (!online) content = side;
      else if (anchor) {
        const sv = judgeLyricContent(anchor, side);
        if (sv.ok) content = side;
        else {
          log.warn(
            `[lyrics] sidecar 歌词未通过判官(${sv.reason || "reject"})，已忽略 song=${song.id} title=${song.title ?? "-"}`,
          );
        }
      }
    }
  }

  // ③ 在线按需(A 开关):sidecar/落库都没有时,问 lyricProvider 插件（必须带候选证据 + 通过 L1）
  if (!content && !isStudy && getSettingBool("lyrics.onDemand", true) && hasLyricProvider()) {
    // 把 source/album/extra 一并传给 lyric provider:插件据此优先同平台回退
    // (go-music-dl 的搜索回退需要 source 判断"本平台优先",否则只能盲目多平台搜索)。
    let sourceData: any = null;
    try { sourceData = JSON.parse((song as any).sourceData || "{}"); } catch {}
    let providerHit: Awaited<ReturnType<typeof searchLyricsWithEvidence>> = null;
    try {
      providerHit = await withTimeout(
        searchLyricsWithEvidence(
          {
            url: song.url,
            duration: metaDuration,
            title: metaTitle,
            artist: metaArtist,
            album: metaAlbum,
            source: sourceData?.source || undefined,
            extra: sourceData?.extra || null,
          },
          online && anchor
            ? {
                // 判官 L1 统一判定：校验不通过则 provider 链继续尝试下一个源。
                validateLyrics: (text, evidence) => judgeLyricAsset(anchor, evidence, text).ok,
              }
            : undefined,
        ),
        ONDEMAND_LYRIC_TIMEOUT_MS,
      );
    } catch {
      // 超时按「无歌词」兜底，避免前端卡 6~9s；原搜索 promise 在后台自然结束。
      log.warn(`[lyrics] 在线歌词搜索超时(>${ONDEMAND_LYRIC_TIMEOUT_MS}ms),按无歌词处理 song=${song.id}`);
      providerHit = null;
    }
    const providerAccepted =
      !!providerHit && (!online || (!!anchor && judgeLyricAsset(anchor, providerHit.match, providerHit.text).ok));
    if (providerHit && providerAccepted) {
      // 生产侧先转一次：B 落库会把这个字符串写成 online-lyrics/<id>.lrc 文件，
      // 让**落盘产物**也随设置字形（否则文件里是繁体、界面显示简体，两处不一致）。
      content = applyVariant(providerHit.text, variant);
      // B 落库(默认关):在线 web 命中且判官通过才写；自有音源直接写，不走判官凭证。
      if (getSettingBool("lyrics.persist", false)) {
        const ref = online && proof
          ? saveLyricFile(song.id, content, proof)
          : saveLyricFileForOwnedSource(song.id, content);
        if (ref) {
          try { sqlite.prepare("UPDATE songs SET lyrics = ? WHERE id = ?").run(ref, song.id); } catch { /* ignore */ }
        }
      }
    } else if (providerHit) {
      log.warn(
        `[lyrics] 在线歌词未通过判官，已丢弃 song=${song.id} title=${song.title ?? "-"} artist=${song.artist ?? "-"}`,
      );
    }
  }

  // ④ web 歌曲 legacy 源插件 lyricUrl(仅当上面都没有):必须有锚点 + 通过 L1 内容判定。
  if (!content && online && song.type === "web" && song.pluginEntry && anchor) {
    try {
      const impl = getPluginImpl(song.pluginEntry);
      if (impl?.lyricUrl) {
        const cfg = getPluginConfig(song.pluginEntry) || {};
        const lrcUrl = impl.lyricUrl(cfg, {
          url: song.url,
          duration: metaDuration,
          title: metaTitle,
          artist: metaArtist,
        });
        if (lrcUrl) {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8000);
          try {
            const res = await fetch(lrcUrl, { signal: controller.signal });
            if (res.ok) {
              const text = await res.text();
              if (text && !text.startsWith("Lyric not found")) {
                const lv = judgeLyricContent(anchor, text);
                if (lv.ok) content = text;
                else log.warn(`[lyrics] legacy lyricUrl 歌词未通过判官(${lv.reason}) song=${song.id}`);
              }
            }
          } catch (e: any) {
            log.debug(`fetchLrcForSong: ④ 抓取 legacy 歌词失败,按无歌词处理: ${e?.message || e}`);
            content = null;
          } finally {
            clearTimeout(timeout);
          }
        }
      }
    } catch (e) {
      log.warn("fetchLrcForSong: ④ 源插件 lyricUrl 失败,按无歌词处理", { err: e });
    }
  }

  lrcCache.set(song.id, { content, at: Date.now() });
  return content ? applyVariant(content, variant) : content;
}

// Get parsed lyrics for a song id (null if none)
export async function getLyricsForSongId(songId: string): Promise<LrcLine[] | null> {
  const song = db.select().from(songs).where(eq(songs.id, songId)).get();
  if (!song) return null;
  return getLyricsForSong(song);
}

// Get parsed lyrics for an arbitrary song row / virtual song shape (null if none).
// 供远程未入库歌曲(web 端 remote: 直放)复用同一条在线歌词管线:fetchLrcForSong 只需
// id/url/type/pluginEntry/sourceData 等字段,不要求行真的存在于 DB。
export async function getLyricsForSong(song: any): Promise<LrcLine[] | null> {
  const content = await fetchLrcForSong(song as SongRow);
  if (!content) return null;
  const lines = parseLrc(content);
  return lines.length > 0 ? lines : null;
}
