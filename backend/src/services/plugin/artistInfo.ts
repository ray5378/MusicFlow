// ==================== 内置插件:歌手资料抓取(artist-info) ====================
//
// 能力:artistInfo —— 核心(scraper/artist.ts)按能力遍历调用 fetchArtistInfo(name)。
// 数据源:QQ 音乐 → 网易云 → 酷狗 → 酷我(依次兜底);只负责「抓取并返回数据」,
// 封面落盘与数据库持久化由核心完成(那是核心职责,不属于平台耦合)。

import type { PluginManifest } from "../../plugins/types.js";
import { getPluginConfig } from "../../plugins/registry.js";

export const ARTIST_INFO_PLUGIN_ID = "artist-info";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** QQ 搜索口 2026-12-27 在 240 实测 24/24 恒 HTTP 500、平均 3.2s(p95 5.1s)：
 *  只给 800ms 快速机会，连续 5 次 5xx/异常后熔断 5 分钟，避免每首白等。 */
const QQ_TIMEOUT_MS = 800;
const QQ_CIRCUIT_FAIL_THRESHOLD = 5;
const QQ_CIRCUIT_OPEN_MS = 5 * 60 * 1000;
/** 竞速分支的平台超时：实测网易云 ~0.26s、酷狗 ~0.8s、酷我 ~0.2s，1.5s 足够且不拖长尾。 */
const RACE_TIMEOUT_MS = 1500;
/** 多个平台在最早命中后 150ms 内都返回时，按 QQ > 网易 > 酷狗 > 酷我 优先级选优。 */
const RACE_PRIORITY_WINDOW_MS = 150;

let qqFailStreak = 0;
let qqOpenUntil = 0;

function isQqCircuitOpen(): boolean {
  return Date.now() < qqOpenUntil;
}
function noteQqOutcome(status: number | string): void {
  const bad = typeof status !== "number" || status >= 500;
  if (!bad) {
    qqFailStreak = 0;
    return;
  }
  qqFailStreak++;
  if (qqFailStreak >= QQ_CIRCUIT_FAIL_THRESHOLD) {
    qqOpenUntil = Date.now() + QQ_CIRCUIT_OPEN_MS;
    qqFailStreak = 0;
  }
}
/** 单测隔离用：重置熔断状态。 */
export function resetArtistInfoCircuitForTest(): void {
  qqFailStreak = 0;
  qqOpenUntil = 0;
}

/** 返回 `{ data, status }`；status 为 number(HTTP 码) 或字符串(异常/超时类型)。 */
async function fetchJson(url: string, headers: Record<string, string> = {}, timeoutMs = 15000): Promise<{ data: any; status: number | string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: controller.signal });
    if (!res.ok) return { data: null, status: res.status };
    return { data: await res.json(), status: res.status };
  } catch (e: any) {
    return { data: null, status: e?.name || "FETCH_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}

/** 取纯文本(酷我歌手搜索是**单引号 JSON**,不是标准 JSON)。 */
async function fetchText(url: string, headers: Record<string, string> = {}, timeoutMs = 15000): Promise<{ text: string | null; status: number | string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: controller.signal });
    if (!res.ok) return { text: null, status: res.status };
    return { text: await res.text(), status: res.status };
  } catch (e: any) {
    return { text: null, status: e?.name || "FETCH_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}

/** 插件对外返回的抓取结果(纯数据,核心负责落盘)。 */
export interface ArtistInfoResult {
  name: string;
  platform: string;
  coverArtUrl?: string;
  bio?: string;
}

// ---- QQ 音乐:搜歌找 singer mid → 拼 CDN 头像 URL ----
// 【2026-10-17 换接口】原 `soso/fcgi-bin/client_search_cp` 在 240 生产实测**恒 HTTP 500、
// 响应体 0 字节**(代理/直连/Referer/Cookie 四种变体全 500),导致 QQ 歌手头像恒抓不到、
// 只能退网易云。同家族的 `soso/fcgi-bin/search_for_qq_cp` 200,且 **`singer[].mid` 仍然存在**
// (实测「周杰伦」→ mid=0025NhlN2yWrP4),故此处同样换用该端点。返回结构一致(仍读 singer[])。
async function scrapeFromQQ(name: string, timeoutMs = QQ_TIMEOUT_MS): Promise<ArtistInfoResult | null> {
  if (isQqCircuitOpen()) return null;
  const q = encodeURIComponent(name);
  const { data, status } = await fetchJson(
    `https://c.y.qq.com/soso/fcgi-bin/search_for_qq_cp?p=1&n=5&w=${q}&format=json`,
    { Referer: "https://y.qq.com/" },
    timeoutMs,
  );
  noteQqOutcome(status);
  const songList = data?.data?.song?.list || [];
  for (const song of songList) {
    const singers = song.singer || [];
    const match = singers.find((s: any) => (s.name || "").toLowerCase() === name.toLowerCase());
    const singer = match || singers[0];
    if (singer?.mid) {
      const picUrl = `https://y.gtimg.cn/music/photo_new/T001R300x300M000${singer.mid}.jpg`;
      return { name: singer.name || name, platform: "qq", coverArtUrl: picUrl };
    }
  }
  return null;
}

// ---- 网易云:搜索歌手 → 头像 + 简介 ----
async function scrapeFromNetease(name: string, timeoutMs = 15000): Promise<ArtistInfoResult | null> {
  const q = encodeURIComponent(name);
  const { data } = await fetchJson(`https://music.163.com/api/search/get?s=${q}&type=100&limit=3`, {}, timeoutMs);
  const artistsList = data?.result?.artists || [];
  const match = artistsList.find((a: any) => (a.name || "").toLowerCase() === name.toLowerCase())
    || artistsList[0];
  if (!match?.id) return null;
  const result: ArtistInfoResult = { name: match.name || name, platform: "netease" };
  if (match.picUrl) result.coverArtUrl = match.picUrl;
  const { data: detail } = await fetchJson(`https://music.163.com/api/artist/${match.id}`, {}, timeoutMs);
  const brief = detail?.artist?.briefDesc || "";
  if (brief) result.bio = brief;
  return result;
}

// ---- 酷狗:搜歌手(singername/singerid)→ 歌手详情(imgurl + profile) ----
// 【2026-11-12 实测 240】`mobilecdn.kugou.com/api/v3/search/singer` 与
// `/api/v3/singer/info` 均直连 200(www.kuwo/yy 的 singer 搜索恒 "Access Deny",勿用);
// imgurl 形如 `http://singerimg.kugou.com/uploadpic/softhead/{size}/...`,把 {size} 换成 480。
async function scrapeFromKugou(name: string, timeoutMs = 15000): Promise<ArtistInfoResult | null> {
  const { data } = await fetchJson(
    `http://mobilecdn.kugou.com/api/v3/search/singer?keyword=${encodeURIComponent(name)}&page=1&pagesize=5`,
    {},
    timeoutMs,
  );
  const list = Array.isArray(data?.data) ? data.data : [];
  const match =
    list.find((s: any) => String(s?.singername ?? "").toLowerCase() === name.toLowerCase()) || list[0];
  if (!match?.singerid) return null;
  const { data: info } = await fetchJson(
    `http://mobilecdn.kugou.com/api/v3/singer/info?singerid=${encodeURIComponent(String(match.singerid))}`,
    {},
    timeoutMs,
  );
  const d = info?.data;
  const result: ArtistInfoResult = {
    name: String(d?.singername || match.singername || name),
    platform: "kugou",
  };
  const img = String(d?.imgurl ?? "").trim();
  if (img) result.coverArtUrl = img.replace("{size}", "480");
  const bio = String(d?.profile ?? d?.intro ?? "").trim();
  if (bio) result.bio = bio;
  return result.coverArtUrl || result.bio ? result : null;
}

/** 酷我响应是单引号 JSON + `&nbsp;` 实体:去实体并压空白。 */
function cleanKuwoText(v: unknown): string {
  return String(v ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 酷我搜索响应是**单引号 JSON**(非标准),做引号感知的转换后 JSON.parse:
 * 单引号字符串 → 双引号(内部 `"` 转义、`\'` 还原为 `'`);已带双引号的段落原样保留。
 * (与内置标签插件同一套解析口径;插件之间不互相 import,故此处自带一份。)
 */
function singleQuoteToJson(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'") {
      out += '"';
      i++;
      while (i < text.length) {
        const c = text[i]!;
        if (c === "\\") {
          const n = text[i + 1];
          if (n === "'") { out += "'"; i += 2; continue; }
          out += c + (n ?? "");
          i += 2;
          continue;
        }
        if (c === "'") { out += '"'; i++; break; }
        if (c === '"') { out += '\\"'; i++; continue; }
        out += c;
        i++;
      }
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i]!;
        out += c;
        i++;
        if (c === "\\") {
          if (i < text.length) { out += text[i]!; i++; }
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// ---- 酷我:搜歌手(ARTIST/ARTISTID/PICPATH/desc) ----
// 【2026-11-12 实测 240】`search.kuwo.cn/r.s?ft=artist` 直连 200,响应直接用
// `BASEPICPATH + PICPATH` 拼头像(实测 `http://img1.kuwo.cn/star/starheads/240/...` 200 image/jpeg);
// `desc` 即简介(服务端可能已截断,不再二次请求详情)。
async function scrapeFromKuwo(name: string, timeoutMs = 15000): Promise<ArtistInfoResult | null> {
  const { text } = await fetchText(
    `http://search.kuwo.cn/r.s?all=${encodeURIComponent(name)}&ft=artist&itemset=web_2013`
      + "&client=kt&pn=0&rn=5&rformat=json&encoding=utf8",
    {},
    timeoutMs,
  );
  if (!text) return null;
  let data: any = null;
  try {
    data = JSON.parse(singleQuoteToJson(text));
  } catch {
    return null;
  }
  const list = Array.isArray(data?.abslist) ? data.abslist : [];
  const match =
    list.find((a: any) => cleanKuwoText(a?.ARTIST).toLowerCase() === name.toLowerCase()) || list[0];
  if (!match?.ARTISTID) return null;
  const result: ArtistInfoResult = {
    name: cleanKuwoText(match.ARTIST) || name,
    platform: "kuwo",
  };
  const pic = cleanKuwoText(match.PICPATH).replace(/^\/+/, "");
  if (pic) {
    const base = cleanKuwoText(data?.BASEPICPATH) || "http://img1.kuwo.cn/star/starheads/";
    result.coverArtUrl = base.replace(/\/?$/, "/") + pic;
  }
  const bio = cleanKuwoText(match.desc);
  if (bio) result.bio = bio;
  return result.coverArtUrl || result.bio ? result : null;
}

export const artistInfoManifest: PluginManifest = {
  id: ARTIST_INFO_PLUGIN_ID,
  name: "歌手资料抓取",
  version: "1.1.0",
  type: "artist",
  description: "从 QQ 音乐 / 网易云 / 酷狗 / 酷我获取歌手头像与简介(QQ 快速放弃 + 多平台并行竞速)",
  capabilities: ["artistInfo"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "racePlatforms",
      label: "多平台并行竞速",
      type: "switch",
      default: true,
      help: "QQ 快速失败后，同时向网易云/酷狗/酷我发起查询，取最快有效结果(150ms 内按优先级选优)；关闭则恢复逐个平台顺序兜底。",
    },
  ],
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "Artist Info Scraper",
      description:
        "Scrape artist avatars and bios from QQ Music, NetEase Cloud Music, Kugou Music and Kuwo Music (in that order)",
      documentation: `## Features
Enriches artists in your library with avatar and bio (triggered from Settings → Fetch Artist Info).

## How it works
1. The core walks enabled plugins with the \`artistInfo\` capability and calls \`fetchArtistInfo(artist name)\`;
2. This plugin queries QQ Music (search songs to find the singer mid → CDN avatar), then falls back to NetEase Cloud (artist search + detail bio), then Kugou Music (singer search + singer info) and finally Kuwo Music (artist search: avatar path + description);
3. Returns pure data (\`name/platform/coverArtUrl/bio\`); cover download and database persistence are handled by the core;
4. Returns null when all four platforms have no result; the core then falls back to the local album cover and marks the artist as "pending".`,
      fields: {
        scheduleEnabled: {
          label: "Participate in daily scheduled sync",
          help: "When off, the scheduled daily sync skips this plugin (manual refresh still works).",
        },
        runOnBoot: {
          label: "Run once on container startup",
          help: "When on, MusicFlow runs this plugin's playlist once on every startup/restart to keep it fresh.",
        },
        batchParallel: {
          label: "Allow parallel execution",
          help: "Off (default): this plugin's scheduled/batch jobs always run serially in the global queue; On: allowed to run in parallel with other plugins that enable this switch (uses more CPU but is faster).",
        },
        racePlatforms: {
          label: "Parallel platform race",
          help: "After QQ fails fast, query NetEase/Kugou/Kuwo in parallel and take the fastest valid result (150ms priority window). Off falls back to sequential platform lookup.",
        },
      },
    },
  },
  documentation: `## 功能介绍\n为曲库歌手补充头像与简介(「设置 → 歌手信息抓取」触发)。\n\n## 处理逻辑\n1. 核心按 \`artistInfo\` 能力遍历启用插件,调 \`fetchArtistInfo(歌手名)\`;\n2. 先给 QQ 音乐 800ms 快速机会(搜歌找 singer mid → CDN 头像),连续 5 次 5xx/超时后熔断 5 分钟;\n3. QQ 未命中时,默认并行查网易云/酷狗/酷我,取最快有效结果(最早命中后 150ms 内按优先级选优);关闭「多平台并行竞速」则恢复逐个顺序兜底;\n4. 返回纯数据(\`name/platform/coverArtUrl/bio\`),封面下载与数据库持久化由核心完成;\n5. 四个平台都无结果时返回 null,核心回退到本地专辑封面并标记「待补充」。`,
};

/** QQ 未命中时并行竞速：网易云 / 酷狗 / 酷我同时发，按优先级窗口选最优结果。 */
async function fetchArtistInfoParallel(name: string): Promise<ArtistInfoResult | null> {
  const tasks: { priority: number; run: () => Promise<ArtistInfoResult | null> }[] = [
    { priority: 1, run: () => scrapeFromNetease(name, RACE_TIMEOUT_MS) },
    { priority: 2, run: () => scrapeFromKugou(name, RACE_TIMEOUT_MS) },
    { priority: 3, run: () => scrapeFromKuwo(name, RACE_TIMEOUT_MS) },
  ];
  const t0 = Date.now();
  const settled: { priority: number; result: ArtistInfoResult | null; at: number }[] = [];
  await Promise.all(tasks.map(async ({ priority, run }) => {
    try {
      const result = await run();
      settled.push({ priority, result, at: Date.now() - t0 });
    } catch {
      settled.push({ priority, result: null, at: Date.now() - t0 });
    }
  }));
  const hits = settled.filter((x) => x.result);
  if (hits.length === 0) return null;
  const earliest = Math.min(...hits.map((x) => x.at));
  return hits
    .filter((x) => x.at <= earliest + RACE_PRIORITY_WINDOW_MS)
    .sort((a, b) => a.priority - b.priority)[0]!.result;
}

function isRaceEnabled(): boolean {
  try {
    return getPluginConfig(ARTIST_INFO_PLUGIN_ID)?.racePlatforms !== false;
  } catch {
    return true;
  }
}

export const artistInfoPlugin = {
  manifest: artistInfoManifest,
  /** 抓取歌手资料:QQ 800ms 快速机会 → 多平台并行竞速(或顺序兜底)。返回纯数据或 null。 */
  async fetchArtistInfo(name: string): Promise<ArtistInfoResult | null> {
    const qq = await scrapeFromQQ(name);
    if (qq) return qq;
    if (isRaceEnabled()) return fetchArtistInfoParallel(name);
    const ns = await scrapeFromNetease(name);
    if (ns) return ns;
    const kg = await scrapeFromKugou(name);
    if (kg) return kg;
    return scrapeFromKuwo(name);
  },
};
