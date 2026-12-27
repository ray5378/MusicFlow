// 自动生成 —— 由 index.ts 物理拆分而来（recommend 域，7 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  apiErrorStatus,
  PERM,
  adminMiddleware,
  apiError,
  comboApi,
  dailyApi,
  dailyRecommendHomeCount,
  getEnabledByCapability,
  getPlugin,
  getPluginConfig,
  listHomeCardPlugins,
  log,
  localApi,
  permMiddleware,
  providerRecommendCache,
  runPluginJob,
  sqlite,
  startAsyncTask,
  touch,
} from "./shared.js";
import { warmPlatformPoolOnBoot } from "../../services/plugin/localPlatformRecommend.js";
import { resolveHomeCardMeta, scheduleHomeCardGeneration } from "../../services/smartShuffle/homeFixedCards.js";
import { createLogger } from "../../utils/logger.js";

const localLog = createLogger("LOCAL-RECOMMEND");

/**
 * /v1/local-recommend 各 provider 的**在途调用**单飞表:key = 插件 id → 正在进行的
 * recommendLocal() 调用 promise(解析为 provider 原始结果)。冷启动竞速与 SWR 后台刷新
 * **共用同一张表**:同一 provider 任意时刻至多发起一次沙箱调用;settle 时写缓存并自清。
 * (2026-10-15 复审发现的缺陷:此前只对「后台写缓存」去重,不挡调用本身 —— 前端 8s 轮询
 *  与多客户端并发会把同一慢 provider 反复并发外呼,正是本次要消除的负载。)
 * 置于模块作用域:便于测试钩子统一清空。
 */
const providerInvokeInflight = new Map<string, Promise<any>>();

/** 频道全量接口(/v1/local-recommend/channel)的 TTL 缓存与在途单飞表:
 *  key = `${pluginId}|${source}`;与首页 provider 缓存分开,不污染首页截断结果。 */
const providerFullChannelCache = new Map<string, { ts: number; channel: any }>();
const providerFullChannelInflight = new Map<string, Promise<any>>();

// ==================== provider 结果 last-good 落库(P0,2026-11-05) ====================
// 痛点:进程重启 / 空闲内存回收(reclaim 会清空 providerRecommendCache)之后,首页首个
// /v1/local-recommend 对每个声明 TTL 的插件退化为「内存无缓存 → raceDeadline 硬等
// LOCAL_PROVIDER_DEADLINE_MS(2500ms)」,生产实测重启后首个请求 0.9~3.4s。
// 这些 provider 的结果是本地库派生的确定性数据,把最后一次**非空**结果 write-through
// 到 settings 表;冷态时先回灌并返回,sandbox 调用交给后台单飞刷新 ——
// 请求路径从「等插件」降为「一次 PK 点查」,重启/回收后首页不再付这笔等待。
const PROVIDER_LASTGOOD_PREFIX = "localrec.provider.";
const PROVIDER_LASTGOOD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 读某 provider 的 last-good(内存 miss 时调用;不存在的 key / 坏行一律当无)。 */
function readProviderLastGoodDb(pluginId: string): { ts: number; result: any } | null {
  try {
    const row = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(PROVIDER_LASTGOOD_PREFIX + pluginId) as any;
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    if (!parsed || typeof parsed.ts !== "number" || !parsed.result) return null;
    return { ts: parsed.ts, result: parsed.result };
  } catch (e: any) {
    localLog.warn("last-good 回灌失败", { err: e?.message || e });
    return null;
  }
}

/** write-through:落 settings 表并顺手清理超龄行(7 天)。失败仅告警,不影响请求路径。 */
function writeProviderLastGood(pluginId: string, entry: { ts: number; result: any }): void {
  try {
    sqlite
      .prepare(
        `INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PROVIDER_LASTGOOD_PREFIX + pluginId, JSON.stringify(entry), new Date().toISOString());
    sqlite
      .prepare("DELETE FROM settings WHERE key LIKE ? AND updated_at < ?")
      .run(PROVIDER_LASTGOOD_PREFIX + "%", new Date(Date.now() - PROVIDER_LASTGOOD_MAX_AGE_MS).toISOString());
  } catch (e: any) {
    localLog.warn("last-good 落库失败", { err: e?.message || e });
  }
}

// ==================== 单飞调用(provider 结果缓存写入) ====================
// 从 registerRecommend 内提到模块作用域:后台预热器(warmLocalProvidersOnce)需要在
// 模块加载期就能复用它 —— 与请求路径共用同一在途表,避免重复外呼。
/** 取(或发起)某 provider 的单飞调用。返回**原始结果 promise**:成功时先写入
 *  providerRecommendCache 再 resolve 该结果(冷启动路径依赖此返回值当作本轮真值),
 *  失败原样 reject,由调用方各自处理(冷启动交 raceDeadline 竞速;SWR 后台自行 catch)。
 *  在途表 providerInvokeInflight 见模块顶部。 */
function kickProviderInvoke(pluginId: string, p: any): Promise<any> {
  const existing = providerInvokeInflight.get(pluginId);
  if (existing) return existing;
  const tracked: Promise<any> = p.impl
    .recommendLocal(getPluginConfig(pluginId) || {})
    .then((fresh: any) => {
      providerRecommendCache.set(pluginId, { ts: Date.now(), result: fresh });
      // 只在有内容时落 last-good:空频道(上游今日无内容 / 插件异常)不落,
      // 免得把「空」锁成重启后的兜底结果。
      if (Array.isArray(fresh?.channels) && fresh.channels.length > 0) {
        writeProviderLastGood(pluginId, { ts: Date.now(), result: fresh });
      }
      return fresh;
    })
    .finally(() => {
      providerInvokeInflight.delete(pluginId);
    });
  providerInvokeInflight.set(pluginId, tracked);
  return tracked;
}

// ==================== local-recommend 冷启动预热(优化 #4) ====================
// 根因:进程刚启动(或内存缓存被 reclaim 清空)时 providerRecommendCache 无条目,
// 首页首个 /v1/local-recommend 会对每个声明 TTL 的榜单插件走 raceDeadline,硬等
// LOCAL_PROVIDER_DEADLINE_MS(2500ms) —— 生产日志实测慢请求 ms=2582/2484/1756/1521/1208。
// 这段等待发生在请求路径上,直接把首页打开拖慢。沙箱 provider 的首次调用成本高
// (冷启动加载/握手),是一次性昂贵开销;与其让请求路径买单,不如在后台提前跑一轮把
// 结果写进 providerRecommendCache —— 之后请求路径直接命中缓存秒回。
// 为什么用后台预热而不是让请求路径继续等 2500ms:等待是「每进程首启一次」的确定性
// 成本,后台预热把它挪到无人等待的时间窗口;请求路径仍保持有界(超时转 pending,前端
// 轮询自愈)。只预热**声明了 recommendCacheTtlSeconds(>0)** 的插件 —— 内置「本地随机」
// (localPlatformRecommend 能力但无该字段)每次需重洗,缓存分支根本不命中它,预热无意义。
//
// 2026-11-05(P1):首轮 4s → 1s。容器启动到 HTTP 监听实测约 2.2s,用户常在 3~5s 内打开
// 首页;4s 首轮与首个 /v1/local-recommend 撞车(请求路径先跑、预热白跑)。提前到 1s 让
// 沙箱冷调用尽量落在用户点击之前。但插件注册可能晚于 1s(apiRoutes 先于 plugins 挂载),
// 此时 getEnabledByCapability 为空 —— 原实现会直接顺延到 60s 周期,首轮等于丢失;故新增
// 「未就绪短重试」:连续若干轮仍无声明 TTL 的插件则退回 60s,避免空转。
const LOCAL_PROVIDER_WARMER_INITIAL_MS = 1 * 1000;
const LOCAL_PLATFORM_POOL_WARM_MS = 2 * 1000; // 内置「本地随机」池/封面快照预热延迟
const LOCAL_PROVIDER_WARMER_MAX_INTERVAL_MS = 60 * 1000;
const LOCAL_PROVIDER_WARMER_NOT_READY_RETRY_MS = 2 * 1000;
const LOCAL_PROVIDER_WARMER_NOT_READY_MAX_TRIES = 10; // ≈20s 内插件仍不出现则退回 60s 周期
let localProviderWarmerTimer: ReturnType<typeof setTimeout> | null = null;
let localProviderWarmerNotReadyTries = 0;

/** 声明了 TTL(可预热)的 localPlatformRecommend 插件数量;0 表示插件尚未注册就绪。 */
function warmableLocalProviderCount(): number {
  let n = 0;
  for (const p of getEnabledByCapability("localPlatformRecommend")) {
    if (typeof p.impl?.recommendLocal !== "function") continue;
    const ttlSec = Number(p.manifest?.recommendCacheTtlSeconds);
    if (Number.isFinite(ttlSec) && ttlSec > 0) n++;
  }
  return n;
}

/** 预热周期 = min(60s, 所有声明 TTL 插件的最小 ttl/2)。
 *  取二者较小值:ttl/2 保证 TTL 较短的插件也在过期前被刷新;60s 为上限,避免非必要的
 *  频繁外呼。现有榜单插件 TTL 均为 120s(ttl/2 = 60s),正好与上限相等。 */
function localProviderWarmIntervalMs(): number {
  let interval = LOCAL_PROVIDER_WARMER_MAX_INTERVAL_MS;
  for (const p of getEnabledByCapability("localPlatformRecommend")) {
    const ttlSec = Number(p.manifest?.recommendCacheTtlSeconds);
    if (Number.isFinite(ttlSec) && ttlSec > 0) interval = Math.min(interval, (ttlSec * 1000) / 2);
  }
  return interval;
}

/** 跑一轮预热:遍历声明 TTL 的 localPlatformRecommend 插件,缓存缺失或已过期则后台
 *  单飞拉取(kickProviderInvoke 与请求路径共用同一在途表);返回全部在途 promise,
 *  便于测试等待其完成。 */
function warmLocalProvidersOnce(): Promise<void> {
  const tasks: Promise<any>[] = [];
  for (const p of getEnabledByCapability("localPlatformRecommend")) {
    if (typeof p.impl?.recommendLocal !== "function") continue;
    const ttlSec = Number(p.manifest?.recommendCacheTtlSeconds);
    if (!(Number.isFinite(ttlSec) && ttlSec > 0)) continue; // 未声明 TTL:不预热
    const pluginId = p.manifest.id;
    const cached = providerRecommendCache.get(pluginId);
    if (cached && Date.now() - cached.ts < ttlSec * 1000) continue; // 仍新鲜,不重复拉
    // 失败仅 warn,不阻塞、不设退避 —— 下一轮仍会重试。
    tasks.push(kickProviderInvoke(pluginId, p).catch((e: any) => {
      localLog.warn(`插件 ${pluginId} 预热失败`, { err: e?.message || e });
    }));
  }
  return Promise.all(tasks).then(() => undefined);
}

/** 测试钩子:跑一轮预热并等待所有 kick 结束(vitest 据此断言缓存已写入)。 */
export function __warmLocalProvidersOnceForTest(): Promise<void> {
  return warmLocalProvidersOnce();
}

/** 启动周期预热(幂等:已有定时器直接 return)。递归 setTimeout + finally re-arm,
 *  定时器 unref,不阻进程退出。首轮 1s(见上方说明),
 *  之后按 min(60s, ttl/2) 周期;首轮插件尚未注册时按 2s 短重试,最多 10 次。 */
export function startLocalProviderWarmer(): void {
  if (localProviderWarmerTimer) return;
  // 内置「本地随机」的候选池 + 封面快照预热(一次性):它不声明 recommendCacheTtlSeconds
  // (每次都要重洗),上面的 provider 预热覆盖不到它。首页首个 /v1/local-recommend 若撞上
  // 冷池,要同步建池 + 解析上百个歌单封面(240 实测串行 8 次 5.22→0.81s、并发时把
  // /ping 堵到 1.48s)。挪到服务起来后的无人等待窗口做掉,首屏请求直接命中。
  // 延迟 2s:错开 provider 预热的 1s 首轮,避免启动期争抢主线程。
  const poolWarmTimer = setTimeout(() => warmPlatformPoolOnBoot(), LOCAL_PLATFORM_POOL_WARM_MS);
  (poolWarmTimer as any)?.unref?.();
  const tick = (delayMs: number) => {
    localProviderWarmerTimer = setTimeout(() => {
      warmLocalProvidersOnce()
        .catch((e: any) => {
          localLog.warn("预热轮次失败", { err: e?.message || e });
        })
        .finally(() => {
          const ready = warmableLocalProviderCount() > 0;
          if (ready) {
            localProviderWarmerNotReadyTries = 0;
            tick(localProviderWarmIntervalMs());
            return;
          }
          localProviderWarmerNotReadyTries += 1;
          // 未就绪:短重试;超过上限(≈20s)仍为空说明确实没有可预热插件,退回 60s。
          tick(
            localProviderWarmerNotReadyTries <= LOCAL_PROVIDER_WARMER_NOT_READY_MAX_TRIES
              ? LOCAL_PROVIDER_WARMER_NOT_READY_RETRY_MS
              : LOCAL_PROVIDER_WARMER_MAX_INTERVAL_MS,
          );
        });
    }, delayMs);
    localProviderWarmerTimer?.unref?.();
  };
  tick(LOCAL_PROVIDER_WARMER_INITIAL_MS);
}

/** 测试钩子:清空 provider 在途调用表、结果缓存与全量频道缓存
 *  (vitest 用例间隔离;预热用例需要从「缓存为空」的冷态起跑)。 */
export function __resetRecommendRefreshStateForTest(): void {
  providerInvokeInflight.clear();
  providerRecommendCache.clear();
  providerFullChannelCache.clear();
  providerFullChannelInflight.clear();
}

export function registerRecommend(app: Hono): void {
app.use("/v1/local-recommend", permMiddleware(PERM.RECOMMEND_VIEW));

app.use("/v1/home/playlist-count", permMiddleware(PERM.RECOMMEND_VIEW));

// 启动 local provider 后台预热(优化 #4;幂等,重复注册不会叠加定时器)。
startLocalProviderWarmer();

// ==================== 首页「本地随机(按平台)」(能力驱动,不写死插件名) ====================
// 由启用的 `localPlatformRecommend` 插件(如内置 local-random-recommend)提供:
// 从本地库按平台分组随机取已入库歌单,供三端(Web/客户端/HA)统一展示动态刷新的
// 平台歌单——不依赖上游固定精选。核心只按能力遍历调用并透传数据。

/** 冷启动 provider 软截止(ms):超过则本轮不再阻塞等待,转后台单飞拉取。 */
const LOCAL_PROVIDER_DEADLINE_MS = 2500;

/** 与截止时间竞速:超时返回 {ok:false};provider 自身报错则原样抛出(交外层 try/catch
 *  记录,与改动前「recommendLocal() failed」的告警语义一致)。两个分支都给 `p` 挂了
 *  处理函数,杜绝迟到 settle 造成的 unhandled rejection。 */
function raceDeadline<T>(p: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve({ ok: false }); } }, ms);
    p.then(
      (value) => { if (!done) { done = true; clearTimeout(t); resolve({ ok: true, value }); } },
      (err) => { if (!done) { done = true; clearTimeout(t); reject(err); } },
    );
  });
}

/**
 * 归一化 provider 返回的 channel(首页与频道全量接口共用):字段兜底 + 透传承载
 * 卡片类型 kind 与命中歌单数 playlistCount;附 pluginId 标识频道归属插件 ——
 * 同名 source 可能来自不同插件(如 qq 榜单 qq-chart vs qq 本地歌单 local-random-recommend)。
 */
function mapLocalChannel(ch: any, pluginId: string): any {
  return {
    source: ch?.source || "",
    name: ch?.name || ch?.source || "",
    count: ch?.count || 0,
    sortOrder: typeof ch?.sortOrder === "number" ? ch.sortOrder : 99,
    // 可选展示文案(由提供方决定;缺省时前端回落为「本地随机」默认表述):
    //   subtag  → 分区标题后缀(如「每日更新」),缺省用「本地随机」
    //   tagline → 分区副标题说明,缺省用「从你的 X 歌单里随机(每次刷新不同)」
    subtag: typeof ch?.subtag === "string" ? ch.subtag : undefined,
    tagline: typeof ch?.tagline === "string" ? ch.tagline : undefined,
    pluginId,
    // 本地歌单:直接透传 DB 字段(coverArt 为本地封面 ref,三端用各自 cover 工具拼 URL)。
    playlists: (Array.isArray(ch?.playlists) ? ch.playlists : []).map((pl: any) => ({
      id: pl.id ?? "",
      name: pl.name ?? "",
      coverArt: pl.coverArt ?? null,
      songCount: pl.songCount ?? 0,
      imported: true,
      // 可选卡片类型(如关键词漫游 kind='keyword'):三端据此走关键词详情/洗牌分支。
      ...(typeof pl.kind === "string" && pl.kind ? { kind: pl.kind } : {}),
      // 可选命中歌单数(关键词卡「N 个歌单 · M 首」)。
      ...(typeof pl.playlistCount === "number" && Number.isFinite(pl.playlistCount)
        ? { playlistCount: pl.playlistCount }
        : {}),
    })),
  };
}

app.get("/v1/local-recommend", async (c) => {
  // 遍历所有具备该能力的插件,合并多插件的 channels(支持多提供方共存)。
  // 并发调用各 provider(P0-1):把若干「榜单类」插件(P1-1 命中缓存后近乎零成本)与
  // 内置「本地随机」(P0-3 池缓存后仅洗牌)的墙钟重叠,不再串行累加。各 provider 独立
  // try/catch,单个失败只记 warn、不影响其它;合并结果最后统一按 sortOrder 排序。
  const providers = getEnabledByCapability("localPlatformRecommend");
  const allChannels: any[] = [];
  let pendingAny = false;
  await Promise.all(
    providers.map(async (p) => {
      if (typeof p.impl?.recommendLocal !== "function") return;
      const pluginId = p.manifest.id;
      // P1-1:仅当插件 manifest 显式声明 recommendCacheTtlSeconds(>0 秒)才缓存其结果。
      // 完全由 manifest 字段驱动,核心不写死插件名;内置「本地随机」不声明该字段
      // (需每次重洗),故永不进入该缓存分支。
      const ttlSec = Number(p.manifest?.recommendCacheTtlSeconds);
      const cacheable = Number.isFinite(ttlSec) && ttlSec > 0;
      try {
        let result: any;
        const cached = cacheable ? providerRecommendCache.get(pluginId) : undefined;
        if (cached && Date.now() - cached.ts < ttlSec * 1000) {
          result = cached.result;
        } else if (cached) {
          // SWR:过期缓存立即返回 stale,后台单飞刷新。
          // kickProviderInvoke 与冷分支共用单飞表 → 已有在途调用时直接复用它。
          // 后台刷新为 fire-and-forget:失败仅告警,勿让 rejection 逃逸成未处理拒绝。
          kickProviderInvoke(pluginId, p).catch((e: any) => {
            localLog.warn(`插件 ${pluginId} 拉取失败`, { err: e?.message || e });
          });
          result = cached.result;
        } else if (cacheable) {
          // 冷态(内存无缓存,典型:进程重启 / 空闲回收后的首个请求):先查 last-good。
          // 有 → 立即回灌内存并返回,sandbox 调用转后台单飞刷新(TTL 内则不必刷);
          // 无 → 才走软截止竞速(每进程真正冷启的首轮)。
          const lastGood = readProviderLastGoodDb(pluginId);
          if (lastGood) {
            providerRecommendCache.set(pluginId, lastGood);
            if (Date.now() - lastGood.ts >= ttlSec * 1000) {
              kickProviderInvoke(pluginId, p).catch((e: any) => {
                localLog.warn(`插件 ${pluginId} last-good 后台刷新失败`, { err: e?.message || e });
              });
            }
            result = lastGood.result;
          } else {
            // 冷启动无缓存:不再同步阻塞(2026-10-15 首页偶发卡死修复)。沙箱 provider 调用
            // 实测 1.6–16.6s(最坏超过前端 15s 超时),会拖住首页打开。用软截止竞速**单飞调用**:
            // 截止内返回就用其真值(缓存已由 kickProviderInvoke 写入);超时则本轮该 provider 不产出
            // 频道并置 pending,后台同一条 promise 仍在跑,settle 后写缓存,下一轮请求即命中秒回。
            const raced = await raceDeadline(kickProviderInvoke(pluginId, p), LOCAL_PROVIDER_DEADLINE_MS);
            if (!raced.ok) {
              pendingAny = true;
              return; // 本轮跳过该 provider
            }
            result = raced.value;
          }
        } else {
          // 未声明 TTL 的 provider(内置本地随机,纯进程内洗牌):保持同步调用。
          result = await p.impl.recommendLocal(getPluginConfig(pluginId) || {});
        }
        const channels = Array.isArray(result?.channels) ? result.channels : [];
        for (const ch of channels) {
          allChannels.push(mapLocalChannel(ch, pluginId));
        }
      } catch (e: any) {
        // provider 本轮未产出(调起失败/拒绝):置 pending,前端据此继续轮询自愈 ——
        // 否则返回 200 + 空频道 + 无 pending,前端会当作「稳态空」而停止重试,分区永久空白。
        pendingAny = true;
        localLog.warn(`插件 ${p.manifest.id} recommendLocal() 失败`, { err: e?.message || e });
      }
    }),
  );
  // 按 sortOrder 升序排列(数值越小越靠前)
  allChannels.sort((a, b) => {
    const sa = typeof a.sortOrder === "number" ? a.sortOrder : 99;
    const sb = typeof b.sortOrder === "number" ? b.sortOrder : 99;
    return sa - sb;
  });
  return c.json(
    pendingAny
      ? { success: true, channels: allChannels, pending: true }
      : { success: true, channels: allChannels },
  );
});

// ==================== 频道全量歌单(风格页「类合歌单」/ 首页频道标题跳转页) ====================
// 首页 /v1/local-recommend 按各插件配置的 homeCount 截断(如 12);风格页与频道独立页
// 需要该频道的**全部**歌单。复用首页 provider 的缓存策略(TTL 复用 / 过期 SWR 后台单飞
// 刷新 / last-good 落库兜底冷启动 / 在途调用单飞),仅缓存键带 full 维度,不污染首页结果。
const FULL_CHANNEL_HOME_COUNT = 100000; // 传给插件的 homeCount(等效不截断)
const FULL_CHANNEL_LASTGOOD_PREFIX = "localrec.full.";

/** 读全量频道的 last-good(内存 miss 时调用;坏行当无)。 */
function readFullChannelLastGoodDb(key: string): { ts: number; channel: any } | null {
  try {
    const row = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(FULL_CHANNEL_LASTGOOD_PREFIX + key) as any;
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    if (!parsed || typeof parsed.ts !== "number" || !parsed.channel) return null;
    return { ts: parsed.ts, channel: parsed.channel };
  } catch (e: any) {
    localLog.warn("full channel last-good 回灌失败", { err: e?.message || e });
    return null;
  }
}

/** 写全量频道 last-good(settings 表)并顺手清理超龄行。失败仅告警。 */
function writeFullChannelLastGood(key: string, entry: { ts: number; channel: any }): void {
  try {
    sqlite
      .prepare(
        `INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(FULL_CHANNEL_LASTGOOD_PREFIX + key, JSON.stringify(entry), new Date().toISOString());
    sqlite
      .prepare("DELETE FROM settings WHERE key LIKE ? AND updated_at < ?")
      .run(
        FULL_CHANNEL_LASTGOOD_PREFIX + "%",
        new Date(Date.now() - PROVIDER_LASTGOOD_MAX_AGE_MS).toISOString(),
      );
  } catch (e: any) {
    localLog.warn("full channel last-good 落库失败", { err: e?.message || e });
  }
}

/** 单飞拉取某插件的全量频道:传 full:true + 上限 homeCount,让插件返回不截断的列表。 */
function invokeFullChannel(pluginId: string, p: any, source: string): Promise<any> {
  const key = `${pluginId}|${source}`;
  const existing = providerFullChannelInflight.get(key);
  if (existing) return existing;
  const config = {
    ...(getPluginConfig(pluginId) || {}),
    full: true,
    source,
    homeCount: FULL_CHANNEL_HOME_COUNT,
  };
  const task: Promise<any> = Promise.resolve()
    .then(() => p.impl.recommendLocal(config))
    .then((result: any) => {
      const channels = Array.isArray(result?.channels) ? result.channels : [];
      const raw = channels.find((ch: any) => (ch?.source || "") === source);
      return raw ? mapLocalChannel(raw, pluginId) : null;
    })
    .finally(() => {
      providerFullChannelInflight.delete(key);
    });
  providerFullChannelInflight.set(key, task);
  return task;
}

app.use("/v1/local-recommend/channel", permMiddleware(PERM.RECOMMEND_VIEW));

app.get("/v1/local-recommend/channel", async (c) => {
  const pluginId = (c.req.query("pluginId") || "").trim();
  const source = (c.req.query("source") || "").trim();
  if (!pluginId || !source) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "pluginId 与 source 必填"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  }
  const p = getEnabledByCapability("localPlatformRecommend").find(
    (x: any) => x?.manifest?.id === pluginId && typeof x?.impl?.recommendLocal === "function",
  );
  if (!p) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "频道插件未启用或不存在"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  const key = `${pluginId}|${source}`;
  const ttlSec = Number(p.manifest?.recommendCacheTtlSeconds);
  const cacheable = Number.isFinite(ttlSec) && ttlSec > 0;
  const refreshInBackground = () => {
    invokeFullChannel(pluginId, p, source)
      .then((channel: any) => {
        if (!channel) return;
        providerFullChannelCache.set(key, { ts: Date.now(), channel });
        if (Array.isArray(channel.playlists) && channel.playlists.length > 0) {
          writeFullChannelLastGood(key, { ts: Date.now(), channel });
        }
      })
      .catch((e: any) => {
        localLog.warn(`插件 ${pluginId} 全量频道后台刷新失败`, { err: e?.message || e });
      });
  };
  try {
    if (cacheable) {
      const cached = providerFullChannelCache.get(key);
      if (cached && Date.now() - cached.ts < ttlSec * 1000) {
        return c.json({ success: true, channel: cached.channel });
      }
      if (cached) {
        // SWR:过期缓存立即返回,后台单飞刷新。
        refreshInBackground();
        return c.json({ success: true, channel: cached.channel });
      }
      const lastGood = readFullChannelLastGoodDb(key);
      if (lastGood) {
        providerFullChannelCache.set(key, lastGood);
        if (Date.now() - lastGood.ts >= ttlSec * 1000) refreshInBackground();
        return c.json({ success: true, channel: lastGood.channel });
      }
      const channel = await invokeFullChannel(pluginId, p, source);
      if (channel) {
        providerFullChannelCache.set(key, { ts: Date.now(), channel });
        if (Array.isArray(channel.playlists) && channel.playlists.length > 0) {
          writeFullChannelLastGood(key, { ts: Date.now(), channel });
        }
      }
      return c.json({ success: true, channel: channel ?? null });
    }
    // 未声明 TTL 的内置 provider(类合歌单 / 本地随机全量):进程内直算。
    const channel = await invokeFullChannel(pluginId, p, source);
    return c.json({ success: true, channel: channel ?? null });
  } catch (e: any) {
    localLog.warn(`插件 ${pluginId} 全量频道拉取失败`, { err: e?.message || e });
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, "频道加载失败"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// 首页顶部「每日推荐 + 本地推荐 + 随机歌单」展示张数(含两张固定推荐)。
// 由每日推荐插件的 homeCount 配置控制(默认 8),核心经能力门面读取,不写死插件名。

app.get("/v1/home/playlist-count", (c) => {
  return c.json({ success: true, count: dailyRecommendHomeCount() });
});

// ==================== 首页固定卡(推荐插件自治) ====================
// 哪些推荐歌单固定在首页顶部、按什么位次排,由各插件自己的配置决定:
//   manifest.configSchema 声明 showOnHome(switch) / homePosition(number);
//   manifest.homePlaylistId 声明首页对应的固定歌单 id。
// 核心按能力收集(不写死插件名),位次冲突在保存插件配置时校验。

/** 缺行告警去重:每张卡**每小时**最多一条(长期坏卡不再每请求刷一条日志)。
 *  集合上界 = 该小时坏卡张数,跨小时自动清空,不会无界增长。 */
let homeCardsMissingWarnedBucket = -1;
const homeCardsMissingWarned = new Set<string>();

app.get("/v1/recommend/home-cards", (c) => {
  // ?all=1 返回全部固定推荐歌单(含未开启「在首页显示」的),供音流等场景
  // 选择固定引用;默认只返回 showOnHome(首页展示)。
  const all = c.req.query("all") === "1";
  const userId = (c.get("user") as any)?.id || "";
  const plugins = listHomeCardPlugins().filter((p) => p.showOnHome || all);
  // 位次排序:0(未固定)排最后,固定位次升序。
  const sorted = [...plugins].sort((a, b) => {
    const pa = a.position || Number.MAX_SAFE_INTEGER;
    const pb = b.position || Number.MAX_SAFE_INTEGER;
    return pa - pb || a.pluginId.localeCompare(b.pluginId);
  });
  const cards = sorted.map((p) => {
    // 每用户化后固定卡逻辑行可能不存在:先查逻辑行,缺行再按「本人物理副本 → 最新快照」
    // 兜底(位置稳定不跳位并标 generating);none 时后台 single-flight 补充生成。
    const pl = sqlite.prepare("SELECT id, name, song_count, cover_art FROM playlists WHERE id = ?").get(p.playlistId) as any;
    const meta = pl
      ? { name: String(pl.name || ""), songCount: Number(pl.song_count) || 0, source: "row" as const, generating: false }
      : resolveHomeCardMeta(p.playlistId, userId);
    // 缺行可观测(2026-11-15):固定卡声明的歌单行不存在时(插件当日还没生成 / 歌单被删 /
    // manifest id 配错),songCount 会静默变成 0、coverArt 变 null,前端按门槛把整张卡吞掉,
    // 现场只表现为「首页少了一张卡」,任何日志都查不到。这里补一条 warn 带上两侧 id,
    // 并在该卡对象上标 missing(只在缺行时出现,既有字段名/类型一律不变)。
    const missing = meta.source === "none";
    if (missing) {
      scheduleHomeCardGeneration(p.playlistId, userId);
      // 每张卡每小时最多一条:长期坏卡不会把日志刷爆。
      const hourBucket = Math.floor(Date.now() / 3600000);
      if (homeCardsMissingWarnedBucket !== hourBucket) {
        homeCardsMissingWarnedBucket = hourBucket;
        homeCardsMissingWarned.clear();
      }
      if (!homeCardsMissingWarned.has(p.playlistId)) {
        homeCardsMissingWarned.add(p.playlistId);
        log.warn(
          `[home-cards] 固定卡歌单行缺失: playlistId=${p.playlistId} pluginId=${p.pluginId}(songCount 按 0 返回;本小时仅告警一次)`,
        );
      }
    }
    const card = {
      pluginId: p.pluginId,
      name: p.name,
      playlistId: p.playlistId,
      position: p.position,
      capabilities: p.capabilities,
      isCombo: p.capabilities.includes("comboPlaylist"),
      // 歌单信息(前端按 songCount > 30 门槛展示)
      playlistName: meta.name,
      songCount: meta.songCount,
      // 统一返回标准逻辑 ref pl-<id>(getCoverArt 按 pl- 前缀查歌单行解析;
      // 直接返回 cover_art 原始值(如 pl-pl-daily-today.jpg)会被当成 playlistId
      // 查表失败 → 首页卡片无封面)。
      coverArt: meta.source === "none" ? null : `pl-${p.playlistId}`,
    };
    if (missing) return { ...card, missing: true };
    if (meta.generating) return { ...card, generating: true };
    return card;
  });
  return c.json({ success: true, cards });
});

// ==================== 网络代理(管理员,仅插件拉取链路) ====================
// 系统设置里的「网络代理」:http://ip:port、https://ip:port 或 socks5://ip:port,
// 用于插件市场拉取 GitHub 等源(registry / plugin.json / 安装包)。仅影响插件拉取,
// 其它后端网络直连。

app.post("/v1/recommend/refresh", adminMiddleware, async (c) => {
  touch(); // 标记活动:推荐歌单刷新
  const body = await c.req.json().catch(() => ({}));

  // 单插件手动刷新:任意声明 dailyPlaylist / localPlaylist / comboPlaylist /
  // recommendPlaylist / localPlatformRecommend / playlistCleanup / playlistCoverRepair
  // 能力的插件(内置或外置)都可经此入口强制重跑。传 force 绕过插件自身的间隔闸门。
  // **异步任务通道**:任务在后台跑(沙箱用 manifest.longRunning
  // 长预算),立即返回,前端轮询 GET /v1/plugins/:id/job 看结果——不再被沙箱 15s
  // 或前端 axios 15s 卡死。
  const pluginId = body?.pluginId;
  if (pluginId) {
    const reg = getPlugin(pluginId);
    if (!reg) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
    const caps: string[] = reg.manifest.capabilities || [];
    const isDaily =
      caps.includes("dailyPlaylist") ||
      caps.includes("localPlaylist") ||
      caps.includes("comboPlaylist") ||
      caps.includes("recommendPlaylist") ||
      caps.includes("localPlatformRecommend") ||
      caps.includes("playlistCleanup") ||
      caps.includes("playlistCoverRepair");
    if (!isDaily) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.noRefresh"), 400);
    }
    // 未启用(或尚无 DB 行)视为不可用。
    if (getPluginConfig(pluginId) === null) {
      return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.plugin.notEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
    }
    const impl = reg.impl;
    if (typeof impl?.runDailyJob !== "function") {
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.plugin.noDailyJob"), 500);
    }
    const { started, alreadyRunning } = runPluginJob(pluginId, "runDailyJob", { force: true, keywordOnly: !!body?.keywordOnly });
    if (alreadyRunning) {
      return c.json({ success: true, pluginId, alreadyRunning: true, message: "该插件刷新任务已在后台运行中" }, 200);
    }
    if (!started) {
      return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.task.startFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
    }
    return c.json({ success: true, pluginId, started: true, message: "已开始后台刷新,可通过 GET /v1/plugins/:id/job 查询进度" }, 202);
  }

  const targets = Array.isArray(body?.targets) ? body.targets : ["daily", "local", "roam"];
  // 同步前置校验:能力不存在直接 503(契约保留)。实际生成在一次性批量子进程内跑
  // (recommend-refresh,方案3),峰值内存随子进程退出归还;前端 202 后轮询
  // GET /v1/tasks/:taskId 取结果(task.result = { success, seedSalt, results })。
  if (targets.includes("daily") && !dailyApi()) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.common.dailyRecommendDisabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  if (targets.includes("local") && (!localApi() || typeof localApi().generateLocalDailyPlaylist !== "function")) {
    return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.common.localRecommendDisabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  }
  if (targets.includes("roam") && (!comboApi() || typeof comboApi().generateComboPlaylist !== "function")) {
    return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.common.roamRecommendDisabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  }
  const seedSalt = Math.floor(Math.random() * 1_000_000);
  const started = startAsyncTask("recommend-refresh", `targets:${targets.join(",")}`, {
    kind: "recommend-refresh",
    args: { targets, seedSalt },
  });
  if (!started.started) {
    return c.json({
      success: true, started: false, alreadyRunning: true, taskId: started.taskId, seedSalt,
      message: "刷新任务已在后台运行中,可通过 GET /v1/tasks/:taskId 查询进度",
    }, 202);
  }
  return c.json({
    success: true, started: true, taskId: started.taskId, seedSalt,
    message: "已开始后台刷新,可通过 GET /v1/tasks/:taskId 查询进度",
  }, 202);
});

// ==================== User recommend pool ====================
// A user can click "加入每日推荐池" on any playlist (or on "我喜欢的音乐")
// to add that source to the pool. Each daily-recommend run picks up to 50
// random playable songs from every pool member and merges them into the
// day's combined "每日推荐" playlist.

// List all pool members (for an admin management page if desired).
}
