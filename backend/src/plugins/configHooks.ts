// ==================== 插件配置保存钩子(收敛路由里的插件 id 特判) ====================
//
// 背景:routes/api/plugins.ts 的 PUT /v1/plugins/:id 与 PUT /v1/plugins/:id/reset-config
// 里散落着 `p.id === SMART_SHUFFLE_PLUGIN_ID` / `CONTENT_JUDGE_PLUGIN_ID` 分支
// (配置归一、保留期调小二次确认、内容判官旧字段清理、保存后清播放侧缓存)。
// 2026-12-29 收敛到本模块:
//   - 插件专属的配置预处理(prepare)与保存后副作用(afterSave)统一登记为 hook;
//   - 路由只按通用流程执行 runConfigPrepareHooks / runConfigAfterSaveHooks,
//     不再出现具体插件 id 的 if 分支(插件 id 常量只在本文件出现);
//   - 与 manifest 类型/能力驱动的通用钩子(baseUrl 可信主机、batchParallel 并发)
//     不同,这两个是「插件自有语义」,不写死进通用规则。
//
// 行为与收敛前逐行等价(含响应体形状/状态码),由既有 smartShuffle / contentJudge
// 路由测试与 tests/plugins/configHooks.test.ts 共同守护。

import { smartShuffleAdmin } from "../services/pluginAccess.js";
import { SMART_SHUFFLE_PLUGIN_ID } from "../services/smartShuffle/constants.js";
import { CONTENT_JUDGE_PLUGIN_ID } from "../services/plugin/core/contentJudge.js";
import { validateCron } from "../utils/cron.js";
import { apiError, apiErrorStatus, BusinessErrorCode } from "../utils/errors.js";
import { HAOS_ENABLED_CONFIG_KEY, HAOS_PLUGIN_ID } from "../services/plugin/core/haos.js";
import { closeAllHaosClients } from "../services/haos/ws.js";
import { stopAllHaosSessions } from "../services/haos/session.js";

export interface PluginRowLike {
  id?: string | null;
  name?: string | null;
  config?: string | null;
  manifest?: unknown;
}

export interface PluginConfigSaveContext {
  row: PluginRowLike;
  manifest: any;
  prevConfig: any;
  body: any;
  nextConfig: any;
}

export interface ConfigHookReject {
  status: number;
  body: Record<string, unknown>;
}

export interface PluginConfigSaveHook {
  /** 插件 id(用于匹配 row.name/row.id);"*" = 通用钩子 */
  id: string;
  /** 保存前:可改写 ctx.nextConfig,或返回拒绝响应 */
  prepare?: (ctx: PluginConfigSaveContext) => ConfigHookReject | void;
  /** 落库后:副作用(清理/重算等),失败不影响已保存配置 */
  afterSave?: (ctx: PluginConfigSaveContext) => void | Promise<void>;
}

export function isSmartShuffleRow(p: { id?: string | null; name?: string | null }): boolean {
  return p.name === SMART_SHUFFLE_PLUGIN_ID || p.id === SMART_SHUFFLE_PLUGIN_ID;
}

export function isContentJudgeRow(p: { id?: string | null; name?: string | null }): boolean {
  return p.id === CONTENT_JUDGE_PLUGIN_ID || p.name === CONTENT_JUDGE_PLUGIN_ID;
}

/** 调小智能随机保留期(会立即不可逆清理更早播放历史)的二次确认拒绝响应。 */
export function retentionDecreaseReject(oldRetentionDays: number, newRetentionDays: number): ConfigHookReject {
  return {
    status: apiErrorStatus(BusinessErrorCode.CONFLICT),
    body: {
      ...apiError(BusinessErrorCode.CONFLICT, "调小保留期会立即删除更早的播放历史,请确认(confirm: true)"),
      code: "RETENTION_DECREASE_CONFIRM_REQUIRED",
      oldRetentionDays,
      newRetentionDays,
    },
  };
}

/**
 * 内容判官旧配置清理：移除已删除的 enabled / allowTaglessDownload / baseUrl；
 * allowTaglessPlayback 是保留的唯一播放例外（默认 true），保存时必须保留。
 */
export function sanitizeContentJudgeConfig(cfg: unknown): Record<string, any> {
  const out: Record<string, any> = cfg && typeof cfg === "object" && !Array.isArray(cfg) ? { ...(cfg as any) } : {};
  delete out.enabled;
  delete out.allowTaglessDownload;
  delete out.baseUrl;
  return out;
}

/** 内容判官配置变更后清空播放侧/内容缓存(懒加载避免路由模块加载期拉起重依赖)。 */
export async function clearPlaybackCachesForContentJudge(): Promise<void> {
  try {
    const sf = await import("../services/source/online/streamFallback.js");
    sf.clearStreamFallbackCache();
  } catch { /* 清缓存失败不影响配置保存 */ }
  try {
    const pc = await import("../services/source/prefetchCache.js");
    pc.clearPrefetchCache();
  } catch { /* 清缓存失败不影响配置保存 */ }
  try {
    const anchor = await import("../services/contentJudge/anchor.js");
    anchor.clearContentJudgeAnchorCache();
  } catch { /* 清缓存失败不影响配置保存 */ }
  try {
    const lyrics = await import("../services/lyrics.js");
    lyrics.clearLyricsCache();
  } catch { /* 清缓存失败不影响配置保存 */ }
  try {
    const coversMod = await import("../services/covers.js");
    coversMod.clearAllCoverAttempts();
  } catch { /* 清缓存失败不影响配置保存 */ }
  try {
    const pcov = await import("../services/playlistCover.js");
    pcov.clearCoverResolveCache();
  } catch { /* 清缓存失败不影响配置保存 */ }
}

// 插件自定义 cron 定时同步配置键(与 services/plugin/jobScheduler.ts 的
// CONFIG_CRON_ENABLED_KEY / CONFIG_CRON_EXPR_KEY 保持一致)。
const SYNC_CRON_ENABLED_KEY = "syncCronEnabled";
const SYNC_CRON_EXPR_KEY = "syncCronExpr";

/**
 * 校验插件自定义 cron 定时同步配置(通用约定,不绑定具体插件 id):
 *   - 配置里不含这两个键 → 不干预(普通插件零影响);
 *   - syncCronEnabled=true 时 syncCronExpr 必填;
 *   - syncCronExpr 非空时必须能通过 5 段 cron 解析(与调度器同一套 utils/cron.ts)。
 * 注意:这是插件自身的定时,与全局设置的「每日定时任务」
 * (daily_recommend_enabled / daily_recommend_time)无关,这里只校验插件配置本身。
 * 返回 null 表示通过,否则返回中文错误原因。
 */
export function validateSyncCronConfig(cfg: unknown): string | null {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const c = cfg as Record<string, unknown>;
  if (!(SYNC_CRON_ENABLED_KEY in c) && !(SYNC_CRON_EXPR_KEY in c)) return null;
  const enabled = c[SYNC_CRON_ENABLED_KEY] === true;
  const raw = c[SYNC_CRON_EXPR_KEY];
  if (raw !== undefined && raw !== null && typeof raw !== "string") return "cron 表达式必须为文本";
  const expr = typeof raw === "string" ? raw.trim() : "";
  if (enabled && !expr) return "启用自定义 cron 定时同步时必须填写 cron 表达式(例:0 4 * * *)";
  if (expr) {
    const err = validateCron(expr);
    if (err) return `cron 表达式非法: ${err}`;
  }
  return null;
}

const HOOKS: PluginConfigSaveHook[] = [
  {
    id: SMART_SHUFFLE_PLUGIN_ID,
    prepare(ctx) {
      // 原逻辑:无论 body.config 是否传入都做归一(保持旧默认值写回的既有行为)。
      const merged = smartShuffleAdmin.normalizePluginConfigForSave(ctx.row.config ?? null, ctx.body.config ?? {});
      if (!merged.ok) {
        return { status: 400, body: apiError(BusinessErrorCode.INVALID_PARAM, merged.error) as unknown as Record<string, unknown> };
      }
      ctx.nextConfig = merged.config;
      if (ctx.body.config !== undefined) {
        const currentRetention = smartShuffleAdmin.getRetentionDays();
        const nextRetention = Number(ctx.nextConfig?.defaultDays);
        if (Number.isFinite(nextRetention) && nextRetention < currentRetention && ctx.body.confirm !== true) {
          return retentionDecreaseReject(currentRetention, nextRetention);
        }
      }
    },
    afterSave(ctx) {
      if (ctx.nextConfig !== undefined) smartShuffleAdmin.recomputeRetentionAndCleanup();
    },
  },
  {
    id: CONTENT_JUDGE_PLUGIN_ID,
    prepare(ctx) {
      if (ctx.body.config !== undefined) ctx.nextConfig = sanitizeContentJudgeConfig(ctx.body.config);
    },
    async afterSave(ctx) {
      if (ctx.body.config !== undefined) await clearPlaybackCachesForContentJudge();
    },
  },
  {
    // HAOS 全局开关(2026-12-30):关闭后立即断开所有用户已建立的 HA 实时通道(WS)
    // 与按用户会话(含 HA 长连接);打开无副作用(用户进入页面时按需重连)。
    // 仅当本次确实保存了配置才处理;每用户连接配置与仪表板数据不动。
    id: HAOS_PLUGIN_ID,
    afterSave(ctx) {
      if (ctx.body?.config === undefined) return;
      const cfg = ctx.nextConfig;
      if (cfg && typeof cfg === "object" && (cfg as any)[HAOS_ENABLED_CONFIG_KEY] === true) return;
      closeAllHaosClients();
      stopAllHaosSessions();
    },
  },
  {
    // 通用钩子(不绑定插件 id):任何保存了 syncCronEnabled / syncCronExpr 的插件
    // 保存前校验 cron 表达式;与全局每日定时任务无关,只校验插件自身配置。
    id: "*",
    prepare(ctx) {
      if (ctx.body.config === undefined) return;
      const err = validateSyncCronConfig(ctx.nextConfig);
      if (!err) return;
      return {
        status: 400,
        body: apiError(BusinessErrorCode.INVALID_PARAM, err) as unknown as Record<string, unknown>,
      };
    },
  },
];

function hooksFor(row: PluginRowLike): PluginConfigSaveHook[] {
  const out: PluginConfigSaveHook[] = [];
  for (const h of HOOKS) {
    if (h.id === "*" || (h.id === row.name || h.id === row.id)) out.push(h);
  }
  return out;
}

/** 执行保存前钩子(按登记顺序)。返回拒绝响应;通过则 null(结果写回 ctx.nextConfig)。 */
export function runConfigPrepareHooks(ctx: PluginConfigSaveContext): ConfigHookReject | null {
  for (const h of hooksFor(ctx.row)) {
    if (!h.prepare) continue;
    const rej = h.prepare(ctx);
    if (rej) return rej;
  }
  return null;
}

/** 执行保存后钩子(按登记顺序)。单个钩子抛错不影响其它钩子。 */
export async function runConfigAfterSaveHooks(ctx: PluginConfigSaveContext): Promise<void> {
  for (const h of hooksFor(ctx.row)) {
    if (!h.afterSave) continue;
    try {
      await h.afterSave(ctx);
    } catch { /* 副作用失败不影响已保存的配置 */ }
  }
}

/** 测试专用:读取已登记钩子列表(只读副本,便于断言收敛结果)。 */
export function listConfigHooks(): Array<{ id: string; hasPrepare: boolean; hasAfterSave: boolean }> {
  return HOOKS.map((h) => ({ id: h.id, hasPrepare: !!h.prepare, hasAfterSave: !!h.afterSave }));
}
