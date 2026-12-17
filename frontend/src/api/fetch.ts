// MusicFetch(网络音源自动下载入库)前端 API 封装。
//
// 所有路径前缀 /rest/api/v1,均需管理员权限(沿用 src/api/index.ts 的 axios 实例,
// 拦截器会自动带上 Authorization / x-mf-lang / x-mf-client-id)。
// 后端契约见任务书,这里只做薄封装 + 类型标注,不改路径、不做业务拼装。
import api from "@/api";

export interface FetchTargetInput {
  title: string;
  artist?: string;
  album?: string;
  durationSec?: number;
}

export interface FetchJobCounts {
  total: number;
  done: number;
  failed: number;
  skipped: number;
  added: number;
  updated: number;
  bytes: number;
}

export interface FetchJobSummary {
  id: string;
  kind: string;
  status: string;
  sourceId?: string;
  counts: FetchJobCounts;
  createdAt?: string | number;
  startedAt?: string | number;
  finishedAt?: string | number;
}

export interface FetchChosen {
  pluginId: string;
  platform?: string;
  declared?: any;
  probed?: any;
}

export interface FetchJobItem {
  id: string;
  targetId?: string;
  title: string;
  artist?: string;
  status: string;
  attempts?: number;
  chosen?: FetchChosen;
  rejected?: Array<{ candidateId: string; reason: string }>;
  bytes?: number;
  finalPath?: string;
  errorCode?: string;
  errorMsg?: string;
}

export interface FetchJobDetail extends FetchJobSummary {
  items: FetchJobItem[];
  error?: string;
}

export interface FetchSourceInfo {
  pluginId: string;
  platform: string;
  capabilities: string[];
}

export interface FetchConfig {
  enabled?: boolean;
  downloadRoot?: string;
  cacheRoot?: string;
  qualityFloor?: string;
  minBitrateKbps?: number;
  /** 时长容差（秒）：候选与库内行时长偏差超过此值判不匹配。默认 10 */
  durationToleranceSec?: number;
  minSampleRateHz?: number;
  preferLossless?: boolean;
  skipIfInLibrary?: boolean;
  strictBestTier?: boolean;
  /** 下载尝试冷却天数：最近 N 天试过的歌直接跳过（0 = 关闭）。默认 7 */
  downloadCooldownDays?: number;
  /** 死链清理阈值：连续 N 次「资源不存在类」失败即移出曲库（0 = 关闭）。默认 2 */
  deadSongPurgeThreshold?: number;
  transcodeEnabled?: boolean;
  transcodeTarget?: string;
  transcodeSampleRateHz?: number;
  transcodeBitDepth?: 16 | 24 | "auto";
  transcodeKeepOriginal?: boolean;
  maxConcurrentDownloads?: number;
  maxConcurrentJobs?: number;
  /** 单任务内同时推进的歌曲数（目标级并行）。全库下载/洗版都是单任务，此值就是它们真正的并发上限。 */
  maxConcurrentTargets?: number;
  /** PATCH22 转码总闸：同一时刻最多 N 首歌在跑 ffmpeg 转码（1..16，默认 4），超出排队。 */
  maxConcurrentTranscodes?: number;
  maxConcurrentPerHost?: number;
  perHostMinIntervalMs?: number;
  rateLimitKBps?: number;
  fileConflictPolicy?: string;
  sourcePriority?: string[];
  ssrfTrustedHosts?: string[];
  jobRetentionDays?: number;
  libraryAutoContinue?: boolean;
  /** 全库下载冷却天数（失败尝试 N 天内不再自动选中）。默认 30 */
  libraryCooldownDays?: number;
  /** 定时自动全库下载总开关。默认 false */
  libraryAutoEnabled?: boolean;
  /** 定时自动全库下载间隔天数。默认 1 */
  libraryAutoIntervalDays?: number;
  /** 定时自动全库下载时刻（HH:mm）。默认 "03:00" */
  libraryAutoTimeOfDay?: string;
  /** 标签缺失修复（歌词/封面/专辑）开关。默认 true */
  tagRepairEnabled?: boolean;
  /** 洗版目标门槛：压缩无损（flac/alac/ape）有效码率下限（kbps，64-8192）。默认 700 */
  upgradeCompressedMinKbps?: number;
  /** 洗版目标门槛：未压缩无损（wav/aiff）有效码率下限（kbps，64-8192）。默认 1400 */
  upgradeUncompressedMinKbps?: number;
  /** 标签常规修复扫描间隔（小时）。默认 168 */
  tagRepairIntervalHours?: number;
  /** 标签修复扫描目录范围：download=仅流媒体下载目录 / lossless=仅无损目录 / both=两者。默认 both */
  tagRepairScope?: TagRepairScope;
  /**
   * 中文文本字形：**所有由 provider 提供的文本**（歌词 + 写入文件的全部标签：标题/歌手/
   * 专辑/专辑艺术家/风格）按该字形输出。simplified=简体中文（默认）/ traditional=繁體中文。
   */
  chineseVariant?: ChineseTextVariant;
}

const BASE = "/rest/api/v1/fetch";

export async function getFetchConfig(): Promise<Partial<FetchConfig>> {
  const res = await api.get(`${BASE}/config`);
  return (res.data?.config ?? {}) as Partial<FetchConfig>;
}

export async function updateFetchConfig(cfg: Partial<FetchConfig>): Promise<void> {
  await api.put(`${BASE}/config`, cfg);
}

export async function getFetchSources(): Promise<FetchSourceInfo[]> {
  const res = await api.get(`${BASE}/sources`);
  return (res.data?.sources ?? []) as FetchSourceInfo[];
}

export async function createFetchTask(targets: FetchTargetInput[]): Promise<string> {
  const res = await api.post(`${BASE}/tasks`, { targets });
  return res.data?.jobId as string;
}

export async function listFetchJobs(params?: {
  limit?: number;
  status?: string;
  /** 任务类型白名单（后端 kind IN 过滤）。「下载任务」面板一次拉全部非洗版 kind。 */
  kinds?: string[];
}): Promise<FetchJobSummary[]> {
  // ⚠️ kinds 必须**手动 join 成逗号串**再传：axios 对数组的默认序列化是 `kinds[]=a&kinds[]=b`，
  // 后端按 `kinds` 取值会读不到 → 过滤条件被静默丢掉 → 「下载任务 / 洗版任务」两个 tab
  // 都退化成「不过滤」，两边显示同一份混合列表（真实线上事故，2026-10-11 修复）。
  const { kinds, ...rest } = params ?? {};
  const res = await api.get(`${BASE}/jobs`, {
    params: kinds && kinds.length > 0 ? { ...rest, kinds: kinds.join(",") } : rest,
  });
  return (res.data?.jobs ?? []) as FetchJobSummary[];
}

export async function getFetchJob(id: string): Promise<FetchJobDetail | null> {
  const res = await api.get(`${BASE}/jobs/${encodeURIComponent(id)}`);
  return (res.data?.job ?? null) as FetchJobDetail | null;
}

/** 取消（排空式停止）：停止准入新条目，在途下载与缓存待转码的歌走完并落地，未开始条目落 cancelled。 */
export async function drainJob(id: string): Promise<void> {
  await api.post(`${BASE}/jobs/${encodeURIComponent(id)}/cancel`);
}

/** 完全停止（硬终止）：立刻中断在途下载与转码（含排队中的），未完成条目不落地。 */
export async function forceStopJob(id: string): Promise<void> {
  await api.post(`${BASE}/jobs/${encodeURIComponent(id)}/force-stop`);
}

/** 删除单条任务记录（仅终态任务，运行中会被后端拒绝）。 */
export async function deleteFetchJob(id: string): Promise<void> {
  await api.delete(`${BASE}/jobs/${encodeURIComponent(id)}`);
}

/** 一键清空任务记录（只清终态）。返回删除条数。 */
export async function clearFetchJobs(): Promise<{ cleared: number }> {
  const r = await api.post(`${BASE}/jobs/clear`);
  return (r as any)?.data ?? r;
}

export interface FetchRetryOptions {
  /** 只重试失败项(顶部「重试全部失败项」用)。 */
  onlyFailed?: boolean;
  /** 只重试指定曲目(targetId 列表,逐行「重试」用)。 */
  targetIds?: string[];
}

/**
 * 重试失败/指定项：后端新建一个续跑任务并返回其 id；**无可重试条目时返回 null**
 * （2026-10-16 修正返回类型，调用方需判空，别把 null 当成功）。
 */
export async function retryFetchJob(
  id: string,
  opts: FetchRetryOptions = { onlyFailed: true },
): Promise<string | null> {
  const res = await api.post(`${BASE}/jobs/${encodeURIComponent(id)}/retry`, opts);
  return (res.data?.jobId as string | undefined) ?? null;
}

// ---------- 洗版(无损替换低码率) ----------
export interface UpgradePlanItem {
  songId: string;
  title: string;
  artist?: string;
  album?: string;
  suffix?: string;
  bitrateKbps?: number;
  durationSec?: number;
  path?: string;
  reason?: string;
}

export interface UpgradePlan {
  sourceIds: string[];
  sourceNames: string[];
  total: number;
  /** 范围内任何时间在册的已尝试数（对齐全库下载 attempted 口径）。 */
  attempted: number;
  /**
   * 本轮可洗数 = total - cooled（口径与后端 belowBar 一致，2026-11-11 修正）。
   * 建批预记冷却后立刻下降、冷却过期后自然回升；total 才是「目标目录全量」。
   */
  belowBar: number;
  /** 当前处于冷却窗口内的行数(N 天内已尝试过洗版,无论成败)。 */
  cooled: number;
  truncated: boolean;
  items: UpgradePlanItem[];
}

export interface UpgradeConfig {
  sourceIds?: string[];
  batchLimit?: number;
  losslessRoot?: string;
  /** 洗版**目标门槛**（kbps，64-8192，可编辑）：压缩无损（flac/alac/ape）有效码率下限。默认 700。 */
  compressedMinKbps?: number;
  /** 洗版**目标门槛**（kbps，64-8192，可编辑）：未压缩无损（wav/aiff）有效码率下限。默认 1400。 */
  uncompressedMinKbps?: number;
  /** 洗版冷却天数(1-365,默认 30):N 天内尝试过(无论成败)就跳过。 */
  upgradeCooldownDays?: number;
  /** 定时自动洗版开关(默认关闭)。 */
  upgradeAutoEnabled?: boolean;
  /** 自动洗版间隔天数(1-365,默认 30)。 */
  upgradeAutoIntervalDays?: number;
  /** 每日触发时刻("HH:mm" 24 小时制,服务器本地时区,默认 "03:00")。 */
  upgradeAutoTimeOfDay?: string;
  /** 自动续批:一批完成后自动开下一批直到全部洗完(取消不续;重启容器也会接上)。默认 true */
  upgradeAutoContinue?: boolean;
}

export async function getUpgradePlan(params?: {
  sourceId?: string;
  limit?: number;
  offset?: number;
}): Promise<UpgradePlan> {
  const res = await api.get(`${BASE}/upgrade/plan`, { params });
  return (res.data?.plan ?? {
    sourceIds: [],
    sourceNames: [],
    total: 0,
    attempted: 0,
    belowBar: 0,
    cooled: 0,
    truncated: false,
    items: [],
  }) as UpgradePlan;
}

export async function getUpgradeConfig(): Promise<Partial<UpgradeConfig>> {
  const res = await api.get(`${BASE}/upgrade/config`);
  return (res.data?.config ?? {}) as Partial<UpgradeConfig>;
}

export async function updateUpgradeConfig(patch: Partial<UpgradeConfig>): Promise<void> {
  await api.put(`${BASE}/upgrade/config`, patch);
}

export async function startUpgradeTask(body: {
  sourceId?: string;
  songIds?: string[];
  limit?: number;
}): Promise<FetchJobSummary | null> {
  const res = await api.post(`${BASE}/upgrade/tasks`, body);
  return (res.data?.job ?? null) as FetchJobSummary | null;
}

// ---------- 全库平台音乐下载 ----------
export interface LibraryPlanItem {
  songId: string;
  title: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  suffix?: string;
  bitRate?: number;
}

export interface LibraryPlan {
  total: number;
  attempted: number;
  pending: number;
  willEnqueue: number;
  truncated: boolean;
  items: LibraryPlanItem[];
}

export interface LibraryTaskResult {
  job: FetchJobSummary | null;
  enqueued: number;
  remaining: number;
}

export async function getLibraryPlan(limit = 0): Promise<LibraryPlan> {
  const res = await api.get(`${BASE}/library/plan`, { params: { limit } });
  return (res.data?.plan ?? {
    total: 0,
    attempted: 0,
    pending: 0,
    willEnqueue: 0,
    truncated: false,
    items: [],
  }) as LibraryPlan;
}

export async function startLibraryTask(limit: number): Promise<LibraryTaskResult> {
  const res = await api.post(`${BASE}/library/tasks`, { limit });
  return {
    job: (res.data?.job ?? null) as FetchJobSummary | null,
    enqueued: Number(res.data?.enqueued ?? 0),
    remaining: Number(res.data?.remaining ?? 0),
  };
}

export async function resetLibraryAttempts(): Promise<number> {
  const res = await api.post(`${BASE}/library/reset`);
  return Number(res.data?.cleared ?? 0);
}

/** 清空洗版冷却记录(下一次所有歌都可重新触发洗版)。 */
export async function resetUpgradeAttempts(): Promise<number> {
  const res = await api.post(`${BASE}/upgrade/reset`);
  return Number(res.data?.cleared ?? 0);
}

// ==================== 标签缺失修复（歌词/封面/专辑，2026-10-11） ====================

export interface TagRepairResult {
  checked: number;
  coverFixed: number;
  lyricFixed: number;
  albumFixed: number;
  metaFixed: number;
  unobtainable: number;
  skipped: number;
  fixed: number;
  at?: number;
  mode?: string;
}

/** 修复挡位：queue=只清到期待修队列；media=常规（只查缺标签的歌并补齐全部缺失标签）；all=全量（逐首精探文件头）。 */
export type TagRepairMode = "queue" | "media" | "all";

/** 修复扫描目录范围：download=仅流媒体下载目录；lossless=仅无损目录；both=两者。 */
export type TagRepairScope = "download" | "lossless" | "both";

/** 中文文本字形：简体中文（默认）/ 繁體中文。 */
export type ChineseTextVariant = "simplified" | "traditional";

/** 实时统计：repaired=已修复歌数（= 后端完成标记行数，实时、跨重启保留）；pending=当前待修候选数；total=两根内本地歌总数；unobtainableTotal=终态不可得（已标记跳过、不再重扫）。 */
export interface TagRepairStats {
  total: number;
  pending: number;
  repaired: number;
  /** 终态不可得总数（真缺标签但各来源都拿不到、已标记跳过不再重扫的歌数；带 30 天 TTL）。 */
  unobtainableTotal: number;
  /** 标签来源分布（按完成标记行的 platform 分组聚合）：platform="qq"/"netease"，
   *  空串 "" 表示历史（未记录来源）。后端 DB 聚合，不含实时探测；排除终态不可得行。 */
  platforms: Array<{ platform: string; count: number }>;
}

/** 运行中进度（空闲为 null）：phase=scan 精探阶段 / repair 修复阶段。 */
export interface TagRepairProgress {
  mode: TagRepairMode;
  phase: "scan" | "repair";
  total: number;
  /** 当前阶段已处理数；repair 阶段恒等于 fixed + skipped + unobtainable。 */
  checked: number;
  /** 本轮实际写文件的歌数。 */
  fixed: number;
  /** 本轮跳过（无需修 / 命中下载期完成标记）的歌数；仅用于本轮进度文案，不参与「已修复」计数。 */
  skipped: number;
  /** 本轮真缺标签但**拿不到**（含探测/写入异常）的歌数；仅用于本轮进度文案。 */
  unobtainable: number;
  startedAt: number;
}

/** 当前一轮修复的活动快照（进度快照，进程重启后可续跑）：phase=scan 精探 / repair 修复。 */
export interface TagRepairActiveRun {
  version: number;
  mode: TagRepairMode;
  dirScope: TagRepairScope;
  phase: "scan" | "repair";
  startedAt: number;
  updatedAt: number;
  checked: number;
  fixed: number;
  skipped: number;
  unobtainable: number;
  pendingIds: string[];
  candidateIds: string[];
  currentFsPath: string | null;
  stopped: boolean;
}

export interface TagRepairStatus {
  enabled: boolean;
  intervalHours: number;
  /** 扫描目录范围。 */
  scope: TagRepairScope;
  queueSize: number;
  running: boolean;
  lastResult: TagRepairResult | null;
  /** 分挡位的上次结果（queue/media/all）。 */
  lastResults: Partial<Record<TagRepairMode, TagRepairResult>>;
  /** 实时统计（已修复/待修复/全部）。 */
  stats: TagRepairStats;
  /** 运行中进度；空闲为 null。 */
  progress: TagRepairProgress | null;
  /** 正在运行且已收到停止请求（协作式停止：当前这首跑完后不再开始下一首）。 */
  stopping?: boolean;
  /** 存在被主动停止的遗留快照。 */
  stopped?: boolean;
  /** 存在可续跑的进行中快照（进程重启后 60s 内由 boot 自动续跑）。 */
  resumable?: boolean;
  /** 当前一轮活动快照；空闲/无快照为 null。 */
  activeRun?: TagRepairActiveRun | null;
}

const EMPTY_TAG_REPAIR_STATUS: TagRepairStatus = {
  enabled: false,
  intervalHours: 168,
  scope: "both",
  queueSize: 0,
  running: false,
  lastResult: null,
  lastResults: {},
  stats: { total: 0, pending: 0, repaired: 0, unobtainableTotal: 0, platforms: [] },
  progress: null,
  stopping: false,
  stopped: false,
  resumable: false,
  activeRun: null,
};

export async function getTagRepairStatus(): Promise<TagRepairStatus> {
  const res = await api.get(`${BASE}/tag-repair`);
  return (res.data ?? EMPTY_TAG_REPAIR_STATUS) as TagRepairStatus;
}

/** 触发一轮修复：mode=queue 只清到期待修队列，media=常规（补缺标签歌的全部缺失标签，快），all=全量（逐首精探文件头，慢，可能数分钟）。scope=本次扫描目录范围（缺省沿用已保存的设置）。异步执行，结果轮询状态。已有修复在跑时后端返回 409。 */
export async function runTagRepair(
  mode: TagRepairMode,
  scope?: TagRepairScope,
  /** 强制重试：忽略「终态不可得」标记（已判死的歌也重新探一遍）。 */
  force?: boolean,
): Promise<{ success: boolean; busy?: boolean; mode?: string; scope?: TagRepairScope; force?: boolean }> {
  const res = await api.post(`${BASE}/tag-repair/run`, {
    mode,
    ...(scope ? { scope } : {}),
    ...(force ? { force: true } : {}),
  });
  return res.data ?? { success: false };
}

/** 立刻停止当前一轮标签修复（协作式：当前这首跑完后不再开始下一首，可重启续跑）。 */
export async function stopTagRepair(): Promise<{ stopped: boolean; running: boolean }> {
  const res = await api.post(`${BASE}/tag-repair/stop`);
  return { stopped: Boolean(res.data?.stopped), running: Boolean(res.data?.running) };
}

// ==================== 云盘（WebDAV）标签修复（2026-11-22） ====================
// 与本地修复完全独立：整文件进内存 → 改标签 → PUT 临时名 → 替换；一首一首串行，可续跑。

export interface WdavTarget {
  sourceId: string;
  /** 与 songs.path 前缀一致的目录（含源 base 路径段，如 /dav/共享/...） */
  dir: string;
}

export interface WdavSourceItem {
  id: string;
  name: string;
  songCount: number;
  rootUrl?: string;
}

export interface WdavEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
}

export interface WdavRepairState {
  running: boolean;
  dryRun: boolean;
  stopping: boolean;
  targets: WdavTarget[];
  total: number;
  done: number;
  fixed: number;
  skipped: number;
  failed: number;
  current: { songId: string; title: string } | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  lastError: string | null;
}

export async function getWdavSources(): Promise<WdavSourceItem[]> {
  const res = await api.get(`${BASE}/tag-repair/wdav/sources`);
  return (res.data?.items ?? []) as WdavSourceItem[];
}

export async function browseWdav(sourceId: string, dir: string): Promise<WdavEntry[]> {
  const res = await api.get(`${BASE}/tag-repair/wdav/browse`, { params: { sourceId, dir } });
  return (res.data?.entries ?? []) as WdavEntry[];
}

export async function previewWdav(targets: WdavTarget[]): Promise<{ candidates: number; estSeconds: number }> {
  const res = await api.post(`${BASE}/tag-repair/wdav/preview`, { targets });
  return { candidates: Number(res.data?.candidates ?? 0), estSeconds: Number(res.data?.estSeconds ?? 0) };
}

export async function runWdavRepair(targets: WdavTarget[]): Promise<WdavRepairState | null> {
  const res = await api.post(`${BASE}/tag-repair/wdav/run`, { targets });
  return (res.data?.state ?? null) as WdavRepairState | null;
}

export async function getWdavStatus(): Promise<WdavRepairState | null> {
  const res = await api.get(`${BASE}/tag-repair/wdav/status`);
  return (res.data?.state ?? null) as WdavRepairState | null;
}

export async function stopWdavRepair(): Promise<{ requested: boolean; running: boolean }> {
  const res = await api.post(`${BASE}/tag-repair/wdav/stop`);
  return { requested: Boolean(res.data?.requested), running: Boolean(res.data?.running) };
}
