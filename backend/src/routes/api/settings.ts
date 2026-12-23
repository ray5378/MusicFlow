// 自动生成 —— 由 index.ts 物理拆分而来（settings 域，19 条路由）。零逻辑改动。
import type { Hono } from "hono";
import { corsOrigins, saveAppConfig } from "../../services/appConfig.js";
import {
  HEAP_LIMIT_DEFAULT_MB,
  HEAP_LIMIT_MAX_MB,
  HEAP_LIMIT_MIN_MB,
  effectiveHeapLimitMB,
  getHeapLimitMB,
  setHeapLimitMB,
} from "../../services/system/heapLimit.js";
import {
  STREAM_BUFFER_NUM_SPECS,
  getStreamBufferSettings,
  resetStreamBufferSettings,
  setStreamBufferSettings,
} from "../../services/source/streamBufferConfig.js";
import {
  BusinessErrorCode,
  PLAY_PREFERENCE_PLUGIN_ID,
  adminMiddleware,
  apiError,
  backfillStatus,
  clearStreamFallbackCache,
  createLogger,
  db,
  eq,
  getCoverCacheBytes,
  getLibraryIndexStats,
  getLyricsCacheEntries,
  getMemorySnapshot,
  getReclaimStatus,
  getRenderedCoverBytes,
  getRequestMetrics,
  getSetting,
  getSettingBool,
  getProviderPriority,
  getStreamProbeSettings,
  getStreamProbeSnapshot,
  getStreamSourcePriority,
  isBatchBusy,
  isIdle,
  isLogLevel,
  listAvailableStreamSources,
  log,
  logLevelSnapshot,
  plugins,
  preferLocalEnabled,
  reclaimManual,
  saveLogLevel,
  setLyricsCoversSettings,
  setSetting,
  setStreamProbeSettings,
  setStreamSourcePriority,
  songs,
  startBackfill,
  runProbeOnce,
} from "./shared.js";

export function registerSettings(app: Hono): void {
app.get("/v1/settings", adminMiddleware, (c) => c.json({ writeBackTags: false, fingerprintEnabled: false }));

// 服务配置(原 compose 的 CORS_ORIGINS):前端设置页读写。
// 播放历史保留天数已改为由 core-smart-shuffle 插件配置推导(GET/PUT /v1/smart-shuffle/*),
// 旧字段 playHistoryRetentionDays 不再读写(仍接受旧客户端提交但忽略)。
app.get("/v1/admin/app-settings", adminMiddleware, (c) =>
  c.json({ corsOrigins: corsOrigins() }),
);

app.put("/v1/admin/app-settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  return c.json({ success: true, ...saveAppConfig(input) });
});

// 手动触发一轮空闲内存回收(系统设置页「立即回收」按钮)。返回各层回收结果 + 回收前后内存。

app.post("/v1/admin/memory/reclaim", adminMiddleware, (c) => {
  // 10 分钟最小间隔:设置页的轮询会以 ~85s 周期打这个端点,无节流时等于
  // 每小时做 40+ 次 GC + WAL truncate,RSS 却纹丝不动(240 实测)。
  // 被节流时返回 throttled/retryAfterMs,并回放上一次真实回收的报告保持响应形状。
  const r = reclaimManual();
  const last = getReclaimStatus().lastReclaim;
  return c.json({ success: true, throttled: r.throttled, retryAfterMs: r.retryAfterMs, ...(last ?? {}) });
});

// 空闲内存自动回收设置:开关 + 空闲阈值(分钟)。存 settings 表,reclaim 运行时读取。
// 附带实时内存快照与回收状态,供发版后一眼确认内存曲线(只读观测)。

app.get("/v1/admin/memory-settings", adminMiddleware, (c) => {
  const v = parseInt(getSetting("memory_idle_minutes", "5"), 10);
  const mem = getMemorySnapshot();
  const rs = getReclaimStatus();
  const libIndex = getLibraryIndexStats();
  return c.json({
    success: true,
    enabled: getSettingBool("memory_auto_reclaim", true),
    idleMinutes: Number.isFinite(v) && v > 0 ? v : 5,
    // 主进程 V8 堆上限(MB):heapLimitMB=已保存配置;heapLimitEffectiveMB=当前进程实际生效值
    // (来自 V8 heap_size_limit;保存后需重启服务才会变化)。
    heapLimitMB: getHeapLimitMB(),
    heapLimitEffectiveMB: effectiveHeapLimitMB(),
    heapLimitDefaultMB: HEAP_LIMIT_DEFAULT_MB,
    heapLimitMinMB: HEAP_LIMIT_MIN_MB,
    heapLimitMaxMB: HEAP_LIMIT_MAX_MB,
    rssMB: mem.rssMB,
    heapUsedMB: mem.heapUsedMB,
    externalMB: mem.externalMB,
    arrayBuffersMB: mem.arrayBuffersMB,
    isIdle: isIdle(),
    isBatchBusy: isBatchBusy(),
    lastReclaimAt: rs.lastReclaimAt,
    lastReclaim: rs.lastReclaim,
    // 可重建缓存明细(全部可被空闲回收清空;pageCacheMB 为 SQLite 页缓存估算)。
    caches: {
      coverRawBytes: getCoverCacheBytes(),
      coverRenderedBytes: getRenderedCoverBytes(),
      lyricsEntries: getLyricsCacheEntries(),
      libraryIndexBuilt: libIndex.built,
      libraryIndexSongs: libIndex.songs,
      pageCacheMB: 10, // cache_size = -10000 KB
    },
  });
});

app.put("/v1/admin/memory-settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.enabled === "boolean") setSetting("memory_auto_reclaim", String(body.enabled));
  if (Number.isFinite(body.idleMinutes) && (body.idleMinutes as number) >= 1) {
    setSetting("memory_idle_minutes", String(Math.round(body.idleMinutes as number)));
  }
  // 主进程堆上限:校验失败 fail-closed(不落库、不写文件),返回 400 给设置页提示。
  let heapLimitMB: number | undefined;
  if (body.heapLimitMB !== undefined) {
    const res = setHeapLimitMB(body.heapLimitMB);
    if (!res.ok) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, res.error), 400);
    heapLimitMB = res.heapLimitMB;
  }
  return c.json({ success: true, ...(heapLimitMB !== undefined ? { heapLimitMB } : {}) });
});

// 请求指标:总请求数 / 慢请求数 / 端点调用计数(内存态,重启清零)。

app.get("/v1/admin/metrics", adminMiddleware, (c) => {
  // streamProbe 快照随 metrics 一起出:运维面板与「媒体获取」页状态行同一份真源。
  return c.json({ success: true, ...getRequestMetrics(), streamProbe: getStreamProbeSnapshot() });
});

// ==================== 日志等级(运行时可调) ====================
// 排障时在前端「设置 → 日志等级」切到 debug,**无需重启容器**即可让整条播放链路
// (拖动/seek/投递/解码/推流)的明细落到 stdout(docker logs 可见);用完切回 info。
// 真源 = settings 表 `log.level`;优先级:本设置 > 环境变量 LOG_LEVEL > 默认 info。
// 只影响本进程日志输出,不改任何播放行为。

app.get("/v1/admin/log-settings", adminMiddleware, (c) => {
  return c.json({ success: true, ...logLevelSnapshot() });
});

app.put("/v1/admin/log-settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  const level = typeof body?.level === "string" ? body.level.trim().toLowerCase() : "";
  if (!isLogLevel(level)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.logLevelFormat"), 400);
  }
  const snap = saveLogLevel(level);
  // 切换本身用 info 记录:这是一次"人主动做的运维动作",任何时候都该看得见。
  createLogger("ADMIN").info(`[log] 日志等级切换为 ${snap.level}`);
  return c.json({ success: true, ...snap });
});

// ==================== Playback settings ====================
// 播放优选(首选 Local)已并入「播放优选」内置插件(core-play-preference):
// 该端点保留仅为兼容旧调用方,读写直接落到插件配置——
// 关闭插件 = preferLocal 失效(按原源播放);插件的 preferLocal 子开关 = 旧版
// 全局设置 playback.preferLocal 的唯一真源。UI 入口在「插件管理」页开关/配置。

app.get("/v1/playback/settings", adminMiddleware, (c) => c.json({
  preferLocal: preferLocalEnabled(),
}));

app.put("/v1/playback/settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.preferLocal === "boolean") {
    const p = db.select().from(plugins).where(eq(plugins.id, PLAY_PREFERENCE_PLUGIN_ID)).get();
    if (p) {
      let cfg: any = {};
      try { cfg = p.config ? JSON.parse(p.config) : {}; } catch { /* keep {} */ }
      cfg.preferLocal = body.preferLocal;
      db.update(plugins)
        .set({ config: JSON.stringify(cfg), updatedAt: new Date().toISOString() })
        .where(eq(plugins.id, p.id))
        .run();
    }
  }
  return c.json({ success: true });
});

// ==================== Lyrics / covers media-fetch settings + backfill ====================
// A(按需)/B(落库)/C(批量补全) + 独立选源(providerId)。设置存全局 settings 表:
// 行为归核心、UI 按能力挂载(lyricProvider/coverProvider 插件配置页),与具体
// 插件解耦——换插件设置不变,选中插件被禁用/卸载自动回退全部启用 provider。

app.get("/v1/lyrics/settings", adminMiddleware, (c) => c.json({
  providerId: getSetting("lyrics.providerId", ""),
  // 兼容:providerPriority 为空且旧 providerId 有值时按 [providerId] 返回(旧值视作首项,
  // 前端自动迁移为列表首项);providerId 字段继续返回,不破坏别的消费方。
  providerPriority: getProviderPriority("lyrics"),
  onDemand: getSettingBool("lyrics.onDemand", true),
  persist: getSettingBool("lyrics.persist", false),
}));

app.put("/v1/lyrics/settings", adminMiddleware, (c) => setLyricsCoversSettings(c, "lyrics"));

app.get("/v1/covers/settings", adminMiddleware, (c) => c.json({
  providerId: getSetting("cover.providerId", ""),
  providerPriority: getProviderPriority("cover"),
  onDemand: getSettingBool("cover.onDemand", true),
  persist: getSettingBool("cover.persist", true),
}));
// 注意:封面的全局设置键前缀是 `cover.*`(与 providers.ts / covers.ts / GET 一致),
// 这里必须传 "cover" 而非字面的 "covers",否则写入 covers.* 而无人读取,等同未落库。

app.put("/v1/covers/settings", adminMiddleware, (c) => setLyricsCoversSettings(c, "cover"));

// ==================== 播放来源优先级(playback sources) ====================
// 「插件管理 → 媒体获取」页可调顺序的来源优先级列表:控制**播放平台歌曲**时按什么顺序
// 去各音源找可播的流。与「音乐下载」的 fetch.sourcePriority 完全独立(独立存储键
// stream.sourcePriority)。列表非空 → 换源严格按列表顺序;空 → 保持原行为(本尊优先)。
//
// 路径说明:刻意不用 /v1/stream/settings —— `/v1/stream` 前缀上已挂
// permMiddleware(PERM.LIBRARY_STREAM)(音频流权限门禁,见 routes/api/stream.ts),
// 把 admin 设置端点放进该命名空间会与流播权限语义耦合,故改用独立的
// playback-sources 命名空间,避免与音频流路由/守卫相互干扰。
app.get("/v1/playback-sources/settings", adminMiddleware, (c) => c.json({
  priority: getStreamSourcePriority(),
  available: listAvailableStreamSources(),
}));

app.put("/v1/playback-sources/settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  if (!Array.isArray(body?.priority)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.streamSourcePriority.invalidList"), 400);
  }
  const priority = setStreamSourcePriority(body.priority);
  // P2-1:取源顺序是全局决策,改动后必须让**既有换源/可播缓存**全部失效,
  // 否则用户调了顺序、已缓存的正/负结果仍按旧顺序命中,表现为「改了没效果」。
  // 更新前逐出全部缓存即可(下次 findFallbackStream 会按新顺序重新取源)。
  // 复用 streamFallback 已导出的 clearStreamFallbackCache(QueueController/preProbeScheduler
  // 用的是同文件的 evictStreamFallbackCache;这里改的是全局顺序,故清全部而非单曲)。
  clearStreamFallbackCache();
  return c.json({ success: true, priority });
});

// ==================== 整曲缓冲 / 预取候选超时(2026-12-23,「媒体获取」页设置项) ====================
// 用户拍板:不做 env 覆盖优先,改为 Web 前端设置项(settings 表 stream.buffer.settings)。
//   · 播放整曲缓冲:停摆默认 15s / 总时长默认 25s(WebDAV 固定 30s/120s,不在此配置);
//   · 预取候选:停摆默认 10s / 总时长默认 25s。
// 单位秒;PUT 合并语义(只改带上来的字段);返回实际生效全量 + 每字段范围供前端提示。
app.get("/v1/playback-sources/buffer-settings", adminMiddleware, (c) => c.json({
  success: true,
  settings: getStreamBufferSettings(),
  specs: STREAM_BUFFER_NUM_SPECS,
}));

app.put("/v1/playback-sources/buffer-settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  if (body?.reset === true) {
    const settings = resetStreamBufferSettings();
    createLogger("ADMIN").info(`[buffer] 超时设置已恢复默认 ${JSON.stringify(settings)}`);
    return c.json({ success: true, settings, specs: STREAM_BUFFER_NUM_SPECS });
  }
  const settings = setStreamBufferSettings(body);
  createLogger("ADMIN").info(`[buffer] 整曲缓冲/预取候选超时设置已更新 ${JSON.stringify(settings)}`);
  return c.json({ success: true, settings, specs: STREAM_BUFFER_NUM_SPECS });
});

// 2026-12-20:预取/判官参数已整张搬进内置插件 core-prefetch(plugins 表 config),
// 原 /v1/playback-sources/prefetch-settings 端点随 UI 卡片一并移除;配置读写走
// 插件管理页的插件配置表单(PUT /v1/plugins/core-prefetch),兼容旧值由升级迁移完成。

// ==================== 起播 TTFB 探针开关(默认关,「媒体获取」页可随时开关) ====================
// 金丝雀定位(空闲心跳 + 源配置静默腐烂检测)与三条卫生条件(钉死歌曲/播放避让/
// 状态翻转才 warn)见 services/source/streamProbe.ts 头部,此处不重复。
// 开启必须已有选定歌曲(setStreamProbeSettings 校验,否则 400 + i18n 键);
// 开启即探一次,不必等下一个整点 tick;关闭/改歌不补跑,下一轮 tick 自然按新配置来。

app.get("/v1/playback-sources/probe-settings", adminMiddleware, (c) => c.json({
  success: true,
  ...getStreamProbeSettings(),
  snapshot: getStreamProbeSnapshot(),
}));

app.put("/v1/playback-sources/probe-settings", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  const r = setStreamProbeSettings(body);
  if (!r.ok) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, r.error), 400);
  }
  createLogger("ADMIN").info(`[probe] TTFB 探针设置已更新 ${JSON.stringify(r.settings)}`);
  if (r.settings.enabled) void runProbeOnce();
  return c.json({ success: true, ...r.settings, snapshot: getStreamProbeSnapshot() });
});

// 手动批量补全(节流执行,后台运行;同种任务在跑则返回 running=true)

app.post("/v1/lyrics/backfill", adminMiddleware, (c) => c.json(startBackfill("lyrics")));

app.get("/v1/lyrics/backfill/status", adminMiddleware, (c) => c.json(backfillStatus("lyrics")));

app.post("/v1/covers/backfill", adminMiddleware, (c) => c.json(startBackfill("covers")));

app.get("/v1/covers/backfill/status", adminMiddleware, (c) => c.json(backfillStatus("covers")));

// covers-batch:并发批量补封面(≤2 并发,复用 runCoverBackfill,返回立即)。

app.post("/v1/covers/backfill-batch", adminMiddleware, (c) => c.json(startBackfill("covers-batch")));

app.get("/v1/covers/backfill-batch/status", adminMiddleware, (c) => c.json(backfillStatus("covers-batch")));

// ==================== Daily recommend (combined: remote + pool + local) ====================
//
// These admin endpoints let you inspect / reconfigure / manually trigger the
// daily-recommend system. The actual generation logic lives in
// services/plugin/dailyRecommend.ts; the scheduler that fires it daily lives
// in index.ts.

// Snapshot of the current daily-recommend config + state, for the admin UI.
}
