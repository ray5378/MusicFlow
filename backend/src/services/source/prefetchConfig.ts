// ==================== 预取调度配置(core-prefetch 内置插件配置) ====================
//
// 2026-12-20 用户拍板:原「插件管理 → 媒体获取」页手写的预取卡片**整张搬进**
// 内置核心插件 core-prefetch(config-only)。本模块是唯一读取门面:
//   - 配置真源 = plugins 表 core-prefetch 行的 config(JSON),插件管理页由
//     manifest.configSchema 自动渲染表单,即存即生效;
//   - 原 settings 表键 `prefetch.settings` 只在升级时一次性迁移(见 builtins.ts
//     migrateLegacyPrefetchSettings),之后不再读写(常量保留供迁移/测试引用);
//   - env 只在配置里缺该字段时兜底(兼容部署期注入)。
//
// 内容确定性判官（判官开关/阈值/起播前预检等待）已拆到独立内置插件
// core-content-judge，配置门面见 services/contentJudge/config.ts。
//
// 边界:每个字段独立 clamp(单字段坏值/越界只回退那一个字段,不坏整包);
// 整数字段四舍五入;PUT/PATCH 合并语义(只改带上来的字段,其余保持现值)。

import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { plugins } from "../../db/schema.js";
import { getPluginConfig, invalidatePluginCatalog } from "../../plugins/registry.js";
import {
  PREFETCH_PLUGIN_ID,
  prefetchManifest,
} from "../plugin/core/prefetch.js";

/** 旧设置键(仅升级迁移读取;运行时配置真源见 core-prefetch 插件 config)。 */
export const PREFETCH_SETTINGS_KEY = "prefetch.settings";

export interface PrefetchSettings {
  /** 向前预取曲目数（2-5）：调高扩大缓冲、减少连续失效音源等待，但增加内存与取流开销；调低反之。 */
  lookahead: number;
  /** 预取并发上限（2-5）：调高并行多首、缩短耗时，但增加上游压力、带宽竞争与内存占用；调低降低压力，但串行排队时失效音源会阻塞后续预取。 */
  concurrency: number;
  /** 预算闸门系数:在途 + 预估 > 全局预算 × 本系数 ⇒ 放弃(给正在播的那条留份额)。 */
  budgetRatio: number;
  /**
   * @deprecated 2026-12-23 起预取总宽限改读 Web「媒体获取」页 `stream.buffer.settings.prefetchGraceSec`
   * (默认 120s);本字段仅保留兼容旧配置/迁移测试,不再参与预取等待口径,也不再出现在插件表单。
   */
  deadlineSec: number;
  /** 单次预取停摆判据(秒)。 */
  stallSec: number;
  /** 预取索引条目有效期(秒)。 */
  entryTtlSec: number;
  /** 组内换源候选上限(0 = 关闭换源,判死即跳下一首)。 */
  maxAltSources: number;
}

interface NumSpec {
  min: number;
  max: number;
  def: number;
  int?: boolean;
  /** 仅在配置缺该字段时兜底读的 env 名(留空 = 无 env 兜底,直接用默认)。 */
  env?: string;
}

/** 数值字段的取值范围/默认/env 兜底。插件 manifest 的字段说明与本表保持同值。 */
export const PREFETCH_NUM_SPECS: Record<string, NumSpec> = {
  // 2026-12-16 用户拍板 2→1；2026-12-27 实测 240 后用户拍板恢复为 2/2
  // （1/1 串行时坏曲独占单通道，连续 10 首出现 11'52"/6'08" 长等待；2/2 后 10/10 命中内存预取）。
  // 2026-12-27 用户拍板:两项可设置范围 2-5(下限由 clamp 约束)。
  // lookahead 调高扩大预取缓冲、减少连续失效音源等待,但增加内存与取流开销;调低反之。
  // concurrency 调高并行多首、缩短耗时,但增加上游压力、带宽竞争与内存;调低降低压力,但串行排队时失效音源会阻塞后续预取。
  lookahead: { min: 2, max: 5, def: 2, int: true },
  concurrency: { min: 2, max: 5, def: 2, int: true },
  budgetRatio: { min: 0.1, max: 1, def: 0.5 },
  // 兼容保留:新口径是 streamBufferConfig.prefetchGraceSec(媒体获取页,默认 120s)。
  deadlineSec: { min: 10, max: 600, def: 120, int: true },
  stallSec: { min: 5, max: 300, def: 30, int: true },
  // 2026-12-27 用户拍板:最低 1800 秒(默认值),最高 7200 秒。
  entryTtlSec: { min: 1800, max: 7200, def: 1800, int: true },
  maxAltSources: { min: 0, max: 8, def: 3, int: true },
};

function clamp(n: number, spec: NumSpec): number {
  const v = Math.min(spec.max, Math.max(spec.min, n));
  return spec.int ? Math.round(v) : v;
}

/** 单字段求解:配置值(有且合法) > env(配了且合法) > 默认。 */
function resolveNum(key: string, fromConfig: unknown): number {
  const spec = PREFETCH_NUM_SPECS[key];
  if (fromConfig !== undefined && fromConfig !== null && fromConfig !== "") {
    const n = Number(fromConfig);
    if (Number.isFinite(n)) return clamp(n, spec);
  }
  const envName = spec.env;
  if (envName) {
    const raw = process.env[envName];
    if (raw !== undefined && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) return clamp(n, spec);
    }
  }
  return spec.def;
}

/**
 * 读当前生效配置。插件行不存在/配置为空(测试或未注册场景)⇒ 逐字段回落 env/默认。
 * 热路径每次预取读一次(getPluginConfig 有目录版本缓存),成本可忽略。
 */
export function getPrefetchSettings(): PrefetchSettings {
  let saved: Record<string, unknown> = {};
  const cfg = getPluginConfig(PREFETCH_PLUGIN_ID);
  if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) saved = cfg as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(PREFETCH_NUM_SPECS)) {
    out[key] = resolveNum(key, saved[key]);
  }
  return out as unknown as PrefetchSettings;
}

/** 写入 core-prefetch 插件行 config(不存在则补种一行,强制 enabled=1)。 */
function writePrefetchPluginConfig(config: Record<string, unknown>): void {
  const now = new Date().toISOString();
  const row = db
    .select({ id: plugins.id })
    .from(plugins)
    .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
    .get() as any;
  if (row) {
    db.update(plugins)
      .set({ config: JSON.stringify(config), enabled: 1, updatedAt: now })
      .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
      .run();
  } else {
    db.insert(plugins)
      .values({
        id: PREFETCH_PLUGIN_ID,
        name: PREFETCH_PLUGIN_ID,
        version: prefetchManifest.version,
        description: prefetchManifest.description || "",
        manifest: JSON.stringify(prefetchManifest),
        enabled: 1,
        config: JSON.stringify(config),
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  invalidatePluginCatalog();
}

/**
 * 合并式保存:只改 patch 里带上来的字段(非数值/越界值由后端 clamp 兜底),其余保持现值。
 * 落库后即时生效。返回实际生效的全量配置,供调用方回读。
 */
export function setPrefetchSettings(patch: unknown): PrefetchSettings {
  const cur = getPrefetchSettings();
  const p = (patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {}) as Record<string, unknown>;
  const next: PrefetchSettings = { ...cur };
  for (const [key, spec] of Object.entries(PREFETCH_NUM_SPECS)) {
    if (!(key in p)) continue;
    const n = Number((p as Record<string, unknown>)[key]);
    if (!Number.isFinite(n)) continue;
    (next as unknown as Record<string, unknown>)[key] = clamp(n, spec);
  }
  // 保留插件 config 里可能存在的其它字段(未来字段向前兼容)。
  let stored: Record<string, unknown> = {};
  const rawCfg = getPluginConfig(PREFETCH_PLUGIN_ID);
  if (rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg)) stored = rawCfg;
  writePrefetchPluginConfig({ ...stored, ...next });
  return getPrefetchSettings();
}

/** 恢复默认(把插件 config 清空 ⇒ 逐字段回落 env/模块默认)。供 UI「恢复默认」与测试复用。 */
export function resetPrefetchSettings(): PrefetchSettings {
  writePrefetchPluginConfig({});
  return getPrefetchSettings();
}
