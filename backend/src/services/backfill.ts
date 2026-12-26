// 歌词/封面批量补全任务(C 手动按钮)。
// 节流:顺序执行 + 每首 120ms 延迟,避免打满 provider 与沙箱 in-flight 限流。
// job 状态存主进程内存,供前端轮询进度;同一种任务同时只允许一个在跑。
//
// 方案3(v1.7.75+):实际补全循环(候选查询 + 逐首调用)迁移到一次性批量子进程
// (`runBatchJob("backfill", { kind })`),峰值内存随子进程退出归还;主进程只保留
// 计数查询(SELECT COUNT)与状态转发(子进程 progress 经 IPC 落回 jobs[kind])。
// 前端契约不变:POST /v1/{lyrics,covers}/backfill 立即返回 {accepted,total,running},
// GET /v1/{lyrics,covers}/backfill/status 轮询进度。
import { sqlite } from "../db/index.js";
import fs from "fs";
import { searchLyricsWithEvidence } from "../plugins/providers.js";
import { fetchCoverForSong, runCoverBackfill } from "./covers.js";
import { saveLyricFile, saveLyricFileForOwnedSource } from "./lyricsStore.js";
import { runBatchJob } from "../batch/runner.js";
import { applyVariant } from "../utils/chineseConv.js";
import { currentFetchConfig } from "./fetch/configStore.js";
import { resolveSongRealTagsAnchor } from "./contentJudge/anchorResolve.js";
import { judgeLyricAsset, judgeLyricContent } from "./contentJudge/assetJudge.js";
import { isOnlineJudgeSong } from "./contentJudge/scope.js";

export type BackfillKind = "lyrics" | "covers" | "covers-batch";

export interface BackfillJob {
  kind: BackfillKind;
  running: boolean;
  total: number;
  done: number;
  ok: number;
  fail: number;
  skipped: number;
  currentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error?: string;
}

const idle = (kind: BackfillKind): BackfillJob => ({
  kind, running: false, total: 0, done: 0, ok: 0, fail: 0, skipped: 0,
  currentId: null, startedAt: null, finishedAt: null,
});

const jobs: Record<BackfillKind, BackfillJob> = {
  lyrics: idle("lyrics"),
  covers: idle("covers"),
  "covers-batch": idle("covers-batch"),
};

export function backfillStatus(kind: BackfillKind): BackfillJob {
  return jobs[kind];
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function localSidecarPath(path: string): string | null {
  try {
    const colon1 = path.indexOf(":");
    if (colon1 < 0) return null;
    const prefix = path.slice(0, colon1);
    if (prefix !== "l") return null;
    const rest = path.slice(colon1 + 1);
    const colon2 = rest.indexOf(":");
    if (colon2 < 0) return null;
    const filePath = rest.slice(colon2 + 1);
    return filePath.replace(/\.[^.]+$/, "") + ".lrc";
  } catch {
    return null;
  }
}

function isLocalWithSidecar(path: string): boolean {
  const p = localSidecarPath(path);
  return !!p && fs.existsSync(p);
}

/** 读取本地旁挂 .lrc 文本（UTF-8 → GB18030 兜底），失败返回 null。 */
function readLocalSidecarText(path: string): string | null {
  const p = localSidecarPath(path);
  if (!p) return null;
  try {
    if (!fs.existsSync(p)) return null;
    const buf = fs.readFileSync(p);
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
  } catch {
    return null;
  }
}

// ---- 子进程侧 worker(纯函数,child 可 import;不做任何父进程状态) ----

function whereClause(kind: BackfillKind): string {
  // 歌词只补「库里确实没有歌词」的歌:lyrics 存在线歌词文件引用,has_lyrics 是扫描/
  // 回填写入的存在性标注(1 = 文件里自带内嵌歌词)。任一为真都视为已有歌词,
  // 不再重复在线搜索 —— 这就是「区分有和没有」的用途。
  // 学习音频(kind='study')永远不走在线歌词:课程名容易被音乐库误匹配(曾整批
  // 落成韩文歌词)。学习行只认同目录 sidecar .lrc,故批量歌词补全直接排除。
  if (kind === "lyrics") return "(lyrics IS NULL OR lyrics = '') AND COALESCE(has_lyrics, 0) = 0 AND COALESCE(kind, 'music') <> 'study'";
  // 封面候选必须与执行期的守卫同口径,否则「可匹配」数量会被整座本地库撑大:
  // 本地(WebDAV)歌的封面按设计存在**专辑行**(songs.cover_art 恒为空),而
  // covers.ts 的专辑守卫命中后「只返回引用、不写库,保持本地歌数据原样」——
  // 这批歌因此永远不会离开候选集,界面数字点了不降,还会让整表 select 白跑一遍
  // (实测 49174 个候选里 48968 首属此类,真正要搜在线的只有 ~206 首)。
  // 故把同一守卫条件下沉到这里:自持源歌(本地/SMB/WebDAV) + 有专辑 + 专辑已有封面
  // → 不算候选。口径必须与 covers.ts 的 JS 守卫一致(那里是 `!== "web"`)。
  // 局限:SQL 判不了封面文件是否真的存在(那是 resolveCoverFile 的活);JS 侧守卫
  // 保留作第二道网,万一专辑封面断链也不会误写在线图。
  return `(cover_art IS NULL OR cover_art = '')
    AND NOT (
      COALESCE(NULLIF(type, ''), 'local') IN ('local', 'smb', 'webdav')
      AND album_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM albums a
        WHERE a.id = songs.album_id
          AND a.cover_art IS NOT NULL AND a.cover_art <> ''
      )
    )`;
}

/** 候选总数(轻量 COUNT,主进程同步返回给 startBackfill 契约)。 */
export function countCandidates(kind: BackfillKind): number {
  const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM songs WHERE ${whereClause(kind)}`).get() as any;
  return Number(row?.c ?? 0);
}

/** 候选全量(SELECT,子进程内跑;内存随子进程退出归还)。 */
export function collectCandidates(kind: BackfillKind): any[] {
  if (kind === "lyrics") {
    return sqlite.prepare(
      `SELECT id, title, artist, album, duration, path, type, url, plugin_entry, source_data
         FROM songs WHERE ${whereClause(kind)}`,
    ).all() as any[];
  }
  // cover_art 之外必须带上 type / album_id:fetchCoverForSong 依据它们执行
  // 「本地歌曲已有专辑封面则跳过」守卫(否则批量补全会给数万首本地歌写入
  // 在线搜来的封面,覆盖原有专辑封面兜底)。
  return sqlite.prepare(
    `SELECT id, title, artist, album, duration, cover_art, type, album_id
       FROM songs WHERE ${whereClause(kind)}`,
  ).all() as any[];
}

export interface BackfillWorkerResult {
  total: number;
  done: number;
  ok: number;
  fail: number;
  skipped: number;
}

export interface BackfillWorkerProgress {
  done: number;
  ok: number;
  fail: number;
  skipped: number;
  currentId: string | null;
}

/** 顺序补全(lyrics / covers):逐首调用 provider,每首 120ms 节流。 */
export async function runBackfillLoop(
  kind: "lyrics" | "covers",
  rows: any[],
  onProgress?: (p: BackfillWorkerProgress) => void,
  signal?: AbortSignal,
): Promise<BackfillWorkerResult> {
  let done = 0, ok = 0, fail = 0, skipped = 0;
  for (const song of rows) {
    if (signal?.aborted) break;
    try {
      let found = false;
      if (kind === "lyrics") {
        // 作用域：在线 web 走判官锚点与 L1；本地/SMB/WebDAV 自有音源完全跳过 L1。
        const online = isOnlineJudgeSong(song);
        let anchor: Awaited<ReturnType<typeof resolveSongRealTagsAnchor>> = null;
        if (online) {
          // L8：逐首先拿判官真实标签锚点（web 仅用已验锚点缓存，否则跳过）。
          anchor = await resolveSongRealTagsAnchor(song, { purpose: "play", waitMs: 0 });
          if (!anchor) {
            skipped++;
            done++;
            onProgress?.({ done, ok, fail, skipped, currentId: song.id });
            continue;
          }
        }
        const proof = anchor ? { ok: true as const, anchor } : null;
        const metaTitle = anchor?.title ?? song.title;
        const metaArtist = anchor?.artist ?? song.artist ?? "";
        const metaAlbum = anchor?.album || song.album || "";
        const metaDuration = anchor?.durationSec ?? song.duration ?? 0;
        // 本地歌曲已有 sidecar .lrc：在线 web 需锚点 + L1；自有音源直接标记。
        if (isLocalWithSidecar(song.path)) {
          const sideText = readLocalSidecarText(song.path);
          const sideOk = !!sideText && (!online || (!!anchor && judgeLyricContent(anchor, sideText).ok));
          if (sideOk) {
            try { sqlite.prepare("UPDATE songs SET has_lyrics = 1 WHERE id = ?").run(song.id); } catch { /* ignore */ }
            skipped++; done++; onProgress?.({ done, ok, fail, skipped, currentId: song.id }); continue;
          }
          // 在线 web 旁挂未通过判官 → 不标 has_lyrics，继续在线补全。
        }
        let sourceData: any = null;
        try { sourceData = JSON.parse(song.source_data || "{}"); } catch {}
        const hit = await searchLyricsWithEvidence(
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
                validateLyrics: (text, evidence) => judgeLyricAsset(anchor, evidence, text).ok,
              }
            : undefined,
        );
        const hitOk = !!hit && (!online || (!!anchor && judgeLyricAsset(anchor, hit.match, hit.text).ok));
        if (hit && hitOk) {
          // C 批量补全总是落库:写 online-lyrics/<id>.lrc 文件 + songs.lyrics 存引用
          // (与封面同构;其目的就是建离线歌词库)。在线 web 必须携带判官通过凭证；
          // 自有音源直接落盘，不经过判官/L1。
          // 中文字形(产品定调 2026-10-16):落库前按用户所选字形转换(默认简体)。
          const ref = online && proof
            ? saveLyricFile(song.id, applyVariant(hit.text, currentFetchConfig().chineseVariant), proof)
            : saveLyricFileForOwnedSource(song.id, applyVariant(hit.text, currentFetchConfig().chineseVariant));
          // has_lyrics=1 与 lyrics 引用同步写入:此后再跑批量回填,该曲会被
          // whereClause 直接排除,不会重复在线搜索。
          if (ref) {
            sqlite.prepare("UPDATE songs SET lyrics = ?, has_lyrics = 1 WHERE id = ?").run(ref, song.id);
            found = true;
          }
        }
      } else {
        // force=true:绕过"已尝试"门控,由本循环节流
        const ref = await fetchCoverForSong(song, true);
        found = !!ref;
      }
      if (found) ok++; else fail++;
    } catch {
      fail++;
    }
    done++;
    onProgress?.({ done, ok, fail, skipped, currentId: song.id });
    await delay(120);
  }
  onProgress?.({ done, ok, fail, skipped, currentId: null });
  return { total: rows.length, done, ok, fail, skipped };
}

/**
 * covers-batch:并发批量补封面。复用 runCoverBackfill(内部 ≤2 并发 + 全局限流),
 * 按 200 首/块顺序推进,避免一次性载入全库。
 */
export async function runBackfillChunked(
  ids: string[],
  onProgress?: (p: BackfillWorkerProgress) => void,
  signal?: AbortSignal,
): Promise<BackfillWorkerResult> {
  const CHUNK = 200;
  let done = 0, ok = 0, fail = 0;
  for (let off = 0; off < ids.length; off += CHUNK) {
    if (signal?.aborted) break;
    const chunk = ids.slice(off, off + CHUNK);
    try {
      const r = await runCoverBackfill(chunk);
      ok += r.ok;
      fail += r.fail;
      done += r.ok + r.fail;
    } catch {
      fail += chunk.length;
      done += chunk.length;
    }
    onProgress?.({ done, ok, fail, skipped: 0, currentId: null });
  }
  onProgress?.({ done, ok, fail, skipped: 0, currentId: null });
  return { total: ids.length, done, ok, fail, skipped: 0 };
}

// ---- 主进程侧编排 ----

// 实际执行器:默认 fork 一次性批量子进程(方案3);测试可注入进程内直调,避免真实 fork。
type BackfillRunner = (
  kind: BackfillKind,
  onProgress: (p: any) => void,
) => Promise<BackfillWorkerResult>;

let runBackfillExec: BackfillRunner = (kind, onProgress) =>
  runBatchJob("backfill", { kind }, { onProgress }).then(r => r.result);

/** 测试钩子:替换批量子进程运行实现(仅供测试,生产禁止)。 */
export function _setBackfillRunnerForTest(fn: BackfillRunner | null): void {
  runBackfillExec = fn ?? ((kind, onProgress) =>
    runBatchJob("backfill", { kind }, { onProgress }).then(r => r.result));
}

/** 测试专用:清空补全任务状态(避免用例间共享模块级 Map 串扰)。 */
export function _resetBackfillJobsForTest(): void {
  for (const k of Object.keys(jobs) as BackfillKind[]) jobs[k] = idle(k);
}

/** 把子进程 progress 落回主进程状态。 */
function applyProgress(kind: BackfillKind, p: any): void {
  const job = jobs[kind];
  if (!job) return;
  if (p && typeof p.total === "number") job.total = p.total;
  if (p && typeof p.done === "number") job.done = p.done;
  if (p && typeof p.ok === "number") job.ok = p.ok;
  if (p && typeof p.fail === "number") job.fail = p.fail;
  if (p && typeof p.skipped === "number") job.skipped = p.skipped;
  if (p && p.currentId !== undefined) job.currentId = p.currentId;
}

/**
 * 启动批量补全。同种任务已在跑则直接返回当前状态(running=true)。
 * 候选总数走轻量 COUNT 同步返回(契约不变);全量查询 + 逐首补全在一次性子进程内跑。
 */
export function startBackfill(kind: BackfillKind): { accepted: boolean; total: number; running: boolean } {
  const job = jobs[kind];
  if (job.running) return { accepted: false, total: job.total, running: true };
  const total = countCandidates(kind);
  jobs[kind] = {
    kind, running: true, total, done: 0, ok: 0, fail: 0, skipped: 0,
    currentId: null, startedAt: new Date().toISOString(), finishedAt: null, error: undefined,
  };
  (async () => {
    try {
      const result = await runBackfillExec(kind, (p) => applyProgress(kind, p));
      const j = jobs[kind];
      if (j) {
        if (typeof result?.total === "number") j.total = result.total;
        if (typeof result?.done === "number") j.done = result.done;
        if (typeof result?.ok === "number") j.ok = result.ok;
        if (typeof result?.fail === "number") j.fail = result.fail;
        if (typeof result?.skipped === "number") j.skipped = result.skipped;
        j.running = false;
        j.currentId = null;
        j.finishedAt = new Date().toISOString();
      }
    } catch (e: any) {
      const j = jobs[kind];
      if (j) {
        j.running = false;
        j.currentId = null;
        j.finishedAt = new Date().toISOString();
        j.error = String((e && e.message) || e);
      }
    }
  })();
  return { accepted: true, total, running: true };
}