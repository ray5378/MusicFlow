// 自动生成 —— 由 index.ts 物理拆分而来（recommend 域，8 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  apiErrorStatus,
  PERM,
  RECOMMEND_CACHE_TTL_MS,
  adminMiddleware,
  and,
  apiError,
  comboApi,
  count,
  dailyApi,
  dailyRecommendHomeCount,
  findLocalRemotePlaylist,
  firstEnabledByCapability,
  getEnabledByCapability,
  getPlugin,
  getPluginConfig,
  listHomeCardPlugins,
  localApi,
  log,
  or,
  permMiddleware,
  playlists,
  plugins,
  providerRecommendCache,
  recommendCache,
  runPluginJob,
  songs,
  sqlite,
  startAsyncTask,
  touch,
} from "./shared.js";
import { warmPlatformPoolOnBoot } from "../../services/plugin/localPlatformRecommend.js";
import { resolveHomeCardMeta, scheduleHomeCardGeneration } from "../../services/smartShuffle/homeFixedCards.js";
import { createLogger } from "../../utils/logger.js";

const localLog = createLogger("LOCAL-RECOMMEND");

// ==================== stale-while-revalidate(SWR) ====================
// 原状:TTL(5min)过期后下一个请求阻塞式重调所有外网插件(冷 900ms+,插件慢时更久)。
// 现策略(2026-10-15 起冷启动也不阻塞):
//   有缓存(无论新旧) → 立即返回缓存;
//   缓存已过期       → 触发后台刷新(single-flight 去重,成功后原子更新缓存);
//   无任何缓存       → 立即返回空频道 + pending:true,后台 single-flight 拉取
//                      (指数退避:3s 起翻倍、封顶 60s,防前端重试打爆上游);前端轮询重试自动填充。
// 后台刷新与请求路径共用同一聚合函数 fetchRecommendChannels,保证两条路径产物一致。
// 聚合结果 write-through 落 settings 表(见下方 B1),进程重启/内存回收后不再冷。

// ==================== B1:聚合缓存落库持久化 ====================
// 内存 recommendCache 会被 reclaim cleaner 清空、进程重启归零——之后下一个请求原本
// 都要吃「冷启动全量外呼」。现把聚合结果 write-through 到 settings 表(key = 前缀 +
// cacheKey),内存 miss 时从 DB 回灌;DB 行超 7 天视为陈旧清理。channels 为纯 JSON
// 可序列化数据,settings(TEXT)足够;落库失败仅告警,不影响请求路径。
const AGG_CACHE_PREFIX = "recommend.aggCache.";
const AGG_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 内存 miss → 读 DB 回灌(不回写内存:PK 点查微秒级,避免旧值长驻)。 */
function readAggCacheDb(cacheKey: string): { ts: number; channels: any[]; disabled?: boolean } | null {
  try {
    const row = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(AGG_CACHE_PREFIX + cacheKey) as any;
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    if (!parsed || typeof parsed.ts !== "number" || !Array.isArray(parsed.channels)) return null;
    return parsed.disabled === true
      ? { ts: parsed.ts, channels: parsed.channels, disabled: true }
      : { ts: parsed.ts, channels: parsed.channels };
  } catch (e: any) {
    log.warn("聚合缓存回灌失败", { err: e?.message || e });
    return null;
  }
}

/** write-through:内存为主,同时落 DB;顺手清理超龄旧 key(换插件集后旧 key 不再命中)。
 *  走 shared.sqlite(全仓 DB 访问的统一注入点,测试在此替换为假库)。
 *  列名必须是 settings 表的真实列 `updated_at` —— 写成 drizzle 属性名 updatedAt 会在
 *  prepare 阶段抛 no such column,被下方 catch 静默吞掉,表现为「看似落库成功、
 *  实则从未写入」(2026-10-15 复查发现的缺陷)。 */
function writeAggCache(cacheKey: string, entry: { ts: number; channels: any[]; disabled?: boolean }): void {
  recommendCache.set(cacheKey, entry);
  try {
    sqlite
      .prepare(
        `INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(AGG_CACHE_PREFIX + cacheKey, JSON.stringify(entry), new Date().toISOString());
    // 超龄行清理:updated_at 为 ISO 串(字典序即时间序)。
    sqlite
      .prepare(`DELETE FROM settings WHERE key LIKE ? AND updated_at < ?`)
      .run(AGG_CACHE_PREFIX + "%", new Date(Date.now() - AGG_CACHE_MAX_AGE_MS).toISOString());
  } catch (e: any) {
    log.warn("聚合缓存落库失败", { err: e?.message || e });
  }
}

/** 判断插件配置是否声明「首页推荐已关闭」。规则由 manifest.recommendDisabledWhen
 *  提供(配置键 + 哨兵值数组),核心不写死插件名或配置键。 */
function isRecommendDisabledByManifest(manifest: any, config: any): boolean {
  const rule = manifest?.recommendDisabledWhen;
  if (!rule || typeof rule.key !== "string" || !Array.isArray(rule.values) || rule.values.length === 0) {
    return false;
  }
  const v = config?.[rule.key];
  if (Array.isArray(v)) return rule.values.some((x: any) => v.includes(x));
  return v !== undefined && rule.values.includes(v);
}

/** 参与 /v1/recommend 聚合、且实际可调用 recommend() 的插件注册列表。 */
function recommendProviderList(
  providerId: string,
  rp: ReturnType<typeof firstEnabledByCapability>,
  rpList: any[],
): any[] {
  const list: any[] = [];
  if (rp && typeof rp.impl?.recommend === "function") list.push(rp);
  for (const p of rpList) {
    if (p?.manifest?.id !== providerId && typeof p?.impl?.recommend === "function") list.push(p);
  }
  return list;
}

/** 主推荐插件是否已在配置中声明关闭(用于冷启动同步返回 disabled,避免首页
 *  先闪一下「平台精选后台准备中」占位)。 */
function primaryRecommendDisabledByConfig(
  providerId: string,
  rp: ReturnType<typeof firstEnabledByCapability>,
): boolean {
  if (!rp || typeof rp.impl?.recommend !== "function") return false;
  return isRecommendDisabledByManifest(rp.manifest, getPluginConfig(providerId) || {});
}

/** 所有可调用推荐插件是否都已在配置中声明关闭(用于冷启动同步返回 disabled,
 *  避免先回 pending 让首页闪一下「平台精选后台准备中」占位)。 */
function allRecommendProvidersDisabledByConfig(
  providerId: string,
  rp: ReturnType<typeof firstEnabledByCapability>,
  rpList: any[],
): boolean {
  const regs = recommendProviderList(providerId, rp, rpList);
  if (regs.length === 0) return false;
  return regs.every((p: any) =>
    isRecommendDisabledByManifest(p.manifest, getPluginConfig(p.manifest.id) || {}),
  );
}

/** 聚合所有推荐插件频道(请求路径与后台刷新共用)。 */
async function fetchRecommendChannels(
  providerId: string,
  rp: ReturnType<typeof firstEnabledByCapability>,
  rpList: any[],
): Promise<{ channels: any[]; primaryError?: string; disabled: boolean }> {
  const allChannels: any[] = [];
  let primaryError: string | undefined;
  let providersCalled = 0;
  let disabledProviders = 0;

  // ---- 1. 主推荐插件(如 go-music-dl) ----
  if (rp && typeof rp.impl?.recommend === "function") {
    providersCalled++;
    const config = getPluginConfig(providerId) || {};
    if (isRecommendDisabledByManifest(rp.manifest, config)) {
      // 插件配置声明「关闭首页推荐」:不调沙箱、不请求上游,直接记为关闭态。
      disabledProviders++;
    } else {
      try {
        const result = await rp.impl.recommend(config);
        if (result?.disabled === true) {
          // 运行时关闭信号({ channels: [], disabled: true }),与配置声明同语义。
          disabledProviders++;
        } else {
          const baseUrl = String(config.baseUrl || "").replace(/\/+$/, "");
          const channels = (Array.isArray(result?.channels) ? result.channels : []).map((ch: any) => ({
            source: ch.source || "",
            name: ch.name || ch.source || "",
            count: ch.count || 0,
            sortOrder: typeof ch.sortOrder === "number" ? ch.sortOrder : 99,
            _pluginId: providerId,
            playlists: (Array.isArray(ch.playlists) ? ch.playlists : []).map((pl: any) => {
              const source = pl.source || ch.source || "";
              const local = findLocalRemotePlaylist(pl.id, source, pl.name || "");
              return {
                id: pl.id,
                source,
                name: pl.name || "",
                creator: pl.creator || "",
                cover: pl.cover && !/^https?:\/\//i.test(String(pl.cover))
                  ? `${baseUrl}${String(pl.cover).startsWith("/") ? "" : "/"}${pl.cover}`
                  : (pl.cover || ""),
                trackCount: local ? String(local.songCount ?? "") : "",
                link: pl.link || "",
                imported: !!local,
              };
            }),
          }));
          for (const ch of channels) allChannels.push(ch);
        }
      } catch (e: any) {
        log.warn(`主推荐插件 ${providerId} recommend() 失败`, { err: e?.message || e });
        primaryError = String(e?.message || e);
        // 主推荐插件失败不阻断其他插件
      }
    }
  }

  log.info(`已加载 ${rpList.length} 个推荐歌单插件`, { ids: rpList.map((p: any) => p.manifest.id).join(",") });

  // ---- 2. 推荐歌单插件(具备 recommendPlaylist 能力,如榜单插件) ----
  // 并行聚合:各插件的 recommend() 各自看门狗/长耗时预算,互不阻塞。串行会累加
  // 墙钟(go-music-dl + 三个榜单),冷缓存下一次聚合轻松超过前端默认 15s 超时,导致
  // 首页整单(含 go-music-dl)被中止。并行 + 后端缓存后,首次即显著加快,后续秒开。
  // 每个插件独立 try/catch,单个失败不影响其它插件频道。
  const rpTasks = rpList
    .filter((p: any) => p.manifest.id !== providerId && typeof p.impl?.recommend === "function")
    .map((p: any) =>
      (async () => {
        providersCalled++;
        const pConfig = getPluginConfig(p.manifest.id) || {};
        if (isRecommendDisabledByManifest(p.manifest, pConfig)) {
          disabledProviders++;
          return;
        }
        try {
          const result = await p.impl.recommend(pConfig);
          if (result === undefined || result === null) {
            // 懒加载门面会为 capability 白名单里的方法都生成函数;插件实际未实现
            // recommend() 时调用得到 undefined —— 视为该插件不参与聚合,不计入
            // 「仍有活跃推荐 provider」判定(否则会掩盖其它 provider 的 disabled 状态)。
            providersCalled--;
            return;
          }
          if (result?.disabled === true) {
            disabledProviders++;
            return;
          }
          const channels = Array.isArray(result?.channels) ? result.channels : [];
          for (const ch of channels) {
            const playlists = (Array.isArray(ch.playlists) ? ch.playlists : []).map((pl: any) => {
              // 检查该歌单是否已入库(由 runDailyJob 同步)
              const local = findLocalRemotePlaylist(pl.id, ch.source || "", pl.name || "");
              return {
                id: pl.id,
                source: ch.source || "",
                name: pl.name || "",
                creator: pl.creator || "",
                cover: pl.cover || "",
                trackCount: local ? String(local.songCount ?? "") : "",
                link: pl.link || "",
                imported: !!local,
              };
            });
            allChannels.push({
              source: ch.source || "",
              name: ch.name || ch.source || "",
              count: ch.count || 0,
              sortOrder: typeof ch.sortOrder === "number" ? ch.sortOrder : 99,
              _pluginId: p.manifest.id,
              playlists,
            });
          }
        } catch (e: any) {
          log.warn(`插件 ${p.manifest.id} recommend() 失败`, { err: e?.message || e });
        }
      })()
    );
  await Promise.all(rpTasks);

  // ---- 3. 按 sortOrder 升序排列(数值越小越靠前) ----
  allChannels.sort((a: any, b: any) => {
    const sa = typeof a.sortOrder === "number" ? a.sortOrder : 99;
    const sb = typeof b.sortOrder === "number" ? b.sortOrder : 99;
    return sa - sb;
  });

  const disabled = allChannels.length === 0 && providersCalled > 0 && disabledProviders === providersCalled;
  return { channels: allChannels, primaryError, disabled };
}

/** 后台刷新 single-flight 表:key = 缓存 key。同一缓存在途刷新至多一个。 */
const recommendRefreshInflight = new Map<string, Promise<void>>();

/**
 * /v1/local-recommend 各 provider 的**在途调用**单飞表:key = 插件 id → 正在进行的
 * recommendLocal() 调用 promise(解析为 provider 原始结果)。冷启动竞速与 SWR 后台刷新
 * **共用同一张表**:同一 provider 任意时刻至多发起一次沙箱调用;settle 时写缓存并自清。
 * (2026-10-15 复审发现的缺陷:此前只对「后台写缓存」去重,不挡调用本身 —— 前端 8s 轮询
 *  与多客户端并发会把同一慢 provider 反复并发外呼,正是本次要消除的负载。)
 * 置于模块作用域:与 recommendRefreshInflight 同惯例,且便于测试钩子统一清空。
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

/** 冷启动/刷新失败退避表:key → { 上次失败时刻, 连续失败次数 }。按指数退避,
 *  退避窗口内不再重复发起后台拉取,防止前端轮询重试把故障中的上游打爆(2026-10-15 B2)。 */
const recommendColdFailAt = new Map<string, { at: number; streak: number }>();

/** 指数退避基准(首次失败后的等待窗口)。 */
export const RECOMMEND_REFRESH_BACKOFF_BASE_MS = 3_000;
/** 指数退避上限(封顶,避免退避窗口无限增长)。 */
export const RECOMMEND_REFRESH_BACKOFF_MAX_MS = 60_000;

/** 纯函数:按连续失败次数计算退避窗口。
 *  首次失败(base)起 3s → 6s → 12s … 翻倍,封顶 60s。failStreak <= 0 视为首轮,
 *  保证返回值始终有限(3s),绝不出现 NaN/Infinity。 */
export function recommendRefreshBackoffMs(failStreak: number): number {
  return Math.min(
    RECOMMEND_REFRESH_BACKOFF_MAX_MS,
    RECOMMEND_REFRESH_BACKOFF_BASE_MS * 2 ** Math.max(0, failStreak - 1),
  );
}

/** 缓存的后台刷新(SWR 过期续命 + 冷启动首拉共用,不 await):single-flight 去重;
 *  成功后原子更新缓存并 write-through 落 DB(B1)。聚合层面插件失败会被吞进
 *  primaryError 并返回空 channels —— 有旧缓存时**不覆盖**(保留 last-good,下次
 *  请求继续 stale 返回并再试);冷启动(无旧缓存)则记入失败退避表,按指数退避
 *  (3s 起翻倍、封顶 60s)不再 kick。 */
function refreshRecommendCacheInBackground(
  cacheKey: string,
  providerId: string,
  rp: ReturnType<typeof firstEnabledByCapability>,
  rpList: any[],
  opts?: { cold?: boolean },
): void {
  if (recommendRefreshInflight.has(cacheKey)) return;
  const f = recommendColdFailAt.get(cacheKey);
  if (f && Date.now() - f.at < recommendRefreshBackoffMs(f.streak)) return;
  /** 记一次失败:连续失败次数 +1,并按新次数取指数退避窗口(仅用于告警文案)。 */
  const markFailure = (): number => {
    const streak = (recommendColdFailAt.get(cacheKey)?.streak ?? 0) + 1;
    recommendColdFailAt.set(cacheKey, { at: Date.now(), streak });
    return recommendRefreshBackoffMs(streak);
  };
  const task = (async () => {
    const { channels, primaryError, disabled } = await fetchRecommendChannels(providerId, rp, rpList);
    // 推荐插件全部在配置中关闭(如 go-music-dl「关闭首页推荐」):这是稳态的「已关闭」,
    // 不是拉取失败 —— 写 disabled 缓存(不再 pending / 失败退避),前端隐藏占位与分区。
    if (disabled) {
      recommendColdFailAt.delete(cacheKey);
      writeAggCache(cacheKey, { ts: Date.now(), channels: [], disabled: true });
      log.info(`[RECOMMEND] 后台拉取完成(推荐已关闭): ${cacheKey}`);
      return;
    }
    // 冷启动(无旧缓存)时**空 channels 也绝不当稳态落库**:插件已注册但 recommend() 返回空
    // 且无 primaryError(如插件配置/上游为空)时,若照写会被当成稳态结果锁住整个 TTL(5min),
    // 首页空 5 分钟。故冷启动一律走失败退避 —— 保留 pending 语义,由前端轮询/预热冷档重试兜住。
    // 非冷启动(已有缓存)保持原语义:仅 primaryError 才不覆盖,空结果视为「今日无内容」。
    if (channels.length === 0 && (primaryError || opts?.cold === true)) {
      const backoffMs = markFailure();
      const why = primaryError || "聚合结果为空(冷启动不落空缓存)";
      log.warn(`后台拉取失败，退避 ${Math.round(backoffMs / 1000)}s: ${why}`);
      return;
    }
    recommendColdFailAt.delete(cacheKey);
    writeAggCache(cacheKey, { ts: Date.now(), channels });
    log.info(`[RECOMMEND] 后台拉取完成: ${cacheKey}`);
  })().catch((e: any) => {
    const backoffMs = markFailure();
    log.warn(`后台拉取失败，退避 ${Math.round(backoffMs / 1000)}s`, { err: e?.message || e });
  }).finally(() => {
    recommendRefreshInflight.delete(cacheKey);
  });
  recommendRefreshInflight.set(cacheKey, task);
}

// ==================== 周期性预热刷新 ====================
// 模式与 services/dailyScheduler.ts 一致:递归 setTimeout、finally 里 re-arm、
// 异常不断链。首轮用较短初始延迟(启动后 4s)尽早把首页聚合缓存暖起来 —— 否则
// 首次预热要等到 TTL/2(150s)后,期间首页首开全靠请求路径冷拉,开不快;
// 之后间隔 = TTL/2:用户请求几乎总能命中未过期缓存。定时器 unref,不阻进程退出。
//
// 2026-10-20 起**冷启动也预热**(此前「只预热已有缓存的 key、冷启动不做无谓外呼」):
// 进程刚启动时内存与 DB 都没有聚合缓存,首页首开必然走请求路径冷拉 —— 而这正是
// 最慢的一次(平台精选聚合要串起 go-music-dl + 各榜单插件的沙箱外呼,实测单插件
// 冷启动 1.6~16.6s)。改为启动后首轮就把这轮外呼挪到「无人等待窗口」里跑,首页首开
// 通常直接命中缓存,不再吃 pending + 8s×18 轮询。
// 但**插件未注册时绝不预热**:apiRoutes 在 plugins 之前挂载,首轮 tick 可能早于插件
// 注册;此时 fetchRecommendChannels 会因无插件返回空频道且无 primaryError,被
// refreshRecommendCacheInBackground 当成稳态结果写进缓存并保留整个 TTL(5min)——
// 首页会空 5 分钟。故未就绪时改用短周期(见 RECOMMEND_WARMER_COLD_RETRY_MS)重试,
// 就绪后才回到 TTL/2 稳态周期。
export const RECOMMEND_WARMER_INITIAL_MS = 4 * 1000;
/** 冷启动(无任何缓存)且推荐类插件尚未注册时的重试周期。 */
export const RECOMMEND_WARMER_COLD_RETRY_MS = 15 * 1000;
let recommendWarmerTimer: ReturnType<typeof setTimeout> | null = null;

/** 跑一轮预热判定(导出以便单测/守卫直接驱动,不必真等定时器):
 *  - 有缓存(内存或 DB 回灌)且已过期 → 后台单飞刷新;
 *  - 无任何缓存(冷启动)→ 仅当推荐类插件已就绪才 kick 一轮后台聚合;
 *    未就绪则**不 kick**(否则会把「空频道」写成稳态缓存,见上方注释)。
 *  返回「本轮之后是否已处于可稳态」(插件就绪 或 已有缓存):定时器据此选下一档延迟。 */
export function warmRecommendCacheOnce(): boolean {
  // 用当前插件集重算 cacheKey(插件增删后旧 key 自然不再预热,由内存清理兜底)。
  const rp = firstEnabledByCapability("recommend");
  const providerId = rp?.manifest.id || "";
  const rpList = getEnabledByCapability("recommendPlaylist");
  const rpSigs = rpList.map((p: any) => p.manifest.id).sort().join(",");
  const cacheKey = providerId + "|" + rpSigs;
  // B3(2026-10-15):内存 miss 时回退读 DB 落库缓存——进程重启后若首页曾被用过,
  // DB 里有 last-good,照常预热刷新,重启不再冷。
  const entry = recommendCache.get(cacheKey) ?? readAggCacheDb(cacheKey);
  if (entry) {
    if (Date.now() - entry.ts >= RECOMMEND_CACHE_TTL_MS) {
      refreshRecommendCacheInBackground(cacheKey, providerId, rp, rpList);
    }
    return true;
  }
  // 冷启动:插件就绪才发起,避免空频道落库(见上方注释)。
  const pluginsReady = !!rp || rpList.length > 0;
  if (pluginsReady) refreshRecommendCacheInBackground(cacheKey, providerId, rp, rpList, { cold: true });
  return pluginsReady;
}

/** 测试钩子:等待本轮所有后台刷新 settle(预热是 fire-and-forget,断言缓存前必须先等)。 */
export function __awaitRecommendWarmerForTest(): Promise<void> {
  return Promise.all([...recommendRefreshInflight.values()]).then(() => undefined);
}

/** 测试钩子:停掉并清空周期预热定时器,让各用例互不干扰地独立驱动调度。 */
export function __resetRecommendWarmerForTest(): void {
  if (recommendWarmerTimer) {
    clearTimeout(recommendWarmerTimer as any);
    recommendWarmerTimer = null;
  }
}

export function startRecommendCacheWarmer(): void {
  if (recommendWarmerTimer) return;
  const tick = (delayMs: number) => {
    recommendWarmerTimer = setTimeout(() => {
      // 默认稳态档:TTL/2。冷启动且插件未就绪时降到短重试档(见常量注释)。
      let nextDelayMs = RECOMMEND_CACHE_TTL_MS / 2;
      try {
        if (!warmRecommendCacheOnce()) nextDelayMs = RECOMMEND_WARMER_COLD_RETRY_MS;
      } catch (e: any) {
        log.warn("SWR 预热失败", { err: e?.message || e });
      } finally {
        tick(nextDelayMs); // re-arm(在 finally,异常也不能断链)
      }
    }, delayMs);
    recommendWarmerTimer?.unref?.();
  };
  tick(RECOMMEND_WARMER_INITIAL_MS);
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
 *  与 startRecommendCacheWarmer 同款;定时器 unref,不阻进程退出。首轮 1s(见上方说明),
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

/** 测试钩子:清空失败退避表、在途刷新表、provider 在途调用表与 provider 结果缓存
 *  (vitest 用例间隔离;预热用例需要从「缓存为空」的冷态起跑)。 */
export function __resetRecommendRefreshStateForTest(): void {
  recommendColdFailAt.clear();
  recommendRefreshInflight.clear();
  providerInvokeInflight.clear();
  providerRecommendCache.clear();
  providerFullChannelCache.clear();
  providerFullChannelInflight.clear();
}

export function registerRecommend(app: Hono): void {
app.use("/v1/recommend", permMiddleware(PERM.RECOMMEND_VIEW));

app.use("/v1/local-recommend", permMiddleware(PERM.RECOMMEND_VIEW));

app.use("/v1/home/playlist-count", permMiddleware(PERM.RECOMMEND_VIEW));

app.get("/v1/recommend", async (c) => {
  // ==================== 统一推荐聚合 ====================
  // 1) 调用主推荐插件(具备 recommend 能力,如 go-music-dl)获取频道
  // 2) 调用所有推荐歌单插件(具备 recommendPlaylist 能力,如 QQ/酷狗/网易云榜单)
  // 3) 合并所有频道,按 sortOrder 升序排列
  // 这样每个插件都是独立平等的,不依赖 go-music-dl 内部合并。
  // ====================================================
  const rp = firstEnabledByCapability("recommend");
  const providerId = rp?.manifest.id || "";

  // 缓存 key 包含所有 recommendPlaylist 插件 ID,避免缓存错乱
  const rpList = getEnabledByCapability("recommendPlaylist");
  const rpSigs = rpList.map((p: any) => p.manifest.id).sort().join(",");
  const cacheKey = providerId + "|" + rpSigs;
  const cached = recommendCache.get(cacheKey) ?? readAggCacheDb(cacheKey);
  const cachedResponse = (entry: { channels: any[]; disabled?: boolean }) =>
    entry.disabled
      ? { success: true, channels: entry.channels, providerId, disabled: true }
      : { success: true, channels: entry.channels, providerId };
  if (cached && Date.now() - cached.ts < RECOMMEND_CACHE_TTL_MS) {
    return c.json(cachedResponse(cached));
  }
  // SWR:有过期缓存 → 立即返回 stale + 后台单飞刷新(响应体形状与热路径一致)。
  if (cached) {
    refreshRecommendCacheInBackground(cacheKey, providerId, rp, rpList);
    return c.json(cachedResponse(cached));
  }

  // 冷启动时主推荐插件 manifest 声明「关闭首页推荐」配置命中(或所有可调用 provider 均关闭):
  // 同步返回 disabled(不显示 pending 占位),同时后台刷新一次以兼容其它 provider 仍可能有
  // 内容的情形(后台若确认全为关闭会写入 disabled 缓存,下次请求直接命中)。
  if (primaryRecommendDisabledByConfig(providerId, rp) || allRecommendProvidersDisabledByConfig(providerId, rp, rpList)) {
    refreshRecommendCacheInBackground(cacheKey, providerId, rp, rpList, { cold: true });
    return c.json({ success: true, channels: [], providerId, disabled: true });
  }

  // 无任何缓存(冷启动,2026-10-15 B2 起不再阻塞):立即返回空频道 + pending:true,
  // 后台 single-flight 拉取(成功 write-through 落 DB,失败走指数退避)。前端收到
  // pending 后轮询重试,数据到位自动填充——首页打开路径从此零阻塞外呼。
  // cold=true:空结果绝不落库(否则首页空缓存锁整个 TTL,见 refreshRecommendCacheInBackground)。
  refreshRecommendCacheInBackground(cacheKey, providerId, rp, rpList, { cold: true });
  return c.json({ success: true, channels: [], providerId, pending: true });
});

// 启动周期预热(SWR 的一部分;幂等,重复注册不会叠加定时器)。
startRecommendCacheWarmer();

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
          // SWR:过期缓存立即返回 stale,后台单飞刷新(与 /v1/recommend 同策略)。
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
