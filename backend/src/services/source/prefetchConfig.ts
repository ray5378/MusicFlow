// ==================== 预取与完整性判官配置(core-prefetch 内置插件配置) ====================
//
// 2026-12-20 用户拍板:原「插件管理 → 媒体获取」页手写的预取/判官卡片**整张搬进**
// 内置核心插件 core-prefetch(config-only)。本模块是唯一读取门面:
//   - 配置真源 = plugins 表 core-prefetch 行的 config(JSON),插件管理页由
//     manifest.configSchema 自动渲染表单,即存即生效;
//   - 原 settings 表键 `prefetch.settings` 只在升级时一次性迁移(见 builtins.ts
//     migrateLegacyPrefetchSettings),之后不再读写(常量保留供迁移/测试引用);
//   - env 只在配置里缺该字段时兜底(兼容部署期注入)。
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
  /** 向前预取几首(队列下一首起)。 */
  lookahead: number;
  /** 预取并发上限(1 = 串行;天翼等共享带宽的源并发只会一起变慢)。 */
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
  /** 完整性判官总开关。 */
  integrityEnabled: boolean;
  /** metadata 真值路径判死线(秒):实际时长与曲库基准的绝对差超过这么多 ⇒ 判死。 */
  integrityDeltaSec: number;
  /** 码率推算路径判死线(秒):duration 缺失时按 字节×8÷码率 推算,近似值 ⇒ 独立放宽档。 */
  integrityBitrateDeltaSec: number;
  /** 音频文件的最小合理字节数(KB,低于此判 too-small)。 */
  minAudioKB: number;
  /** 起播前完整性预检的等待上限(ms):judgePlayable 在「负缓存 unknown + 网络源 +
   *  曲库 duration>0 + 判官开」时触发一次预取并**有界等**它的判官结论;判死 ⇒ 跳过。
   *  0 = 关闭这一闸。超时 / 预取异常 / 仍判不出 ⇒ 一律放行(绝不卡住起播)。 */
  precheckWaitMs: number;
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
  // 2026-12-16 用户拍板：默认预取首数 2→1（只预取下一首）、默认并发 2→1（串行）。
  lookahead: { min: 1, max: 5, def: 1, int: true },
  concurrency: { min: 1, max: 4, def: 1, int: true },
  budgetRatio: { min: 0.1, max: 1, def: 0.5 },
  // 兼容保留:新口径是 streamBufferConfig.prefetchGraceSec(媒体获取页,默认 120s)。
  deadlineSec: { min: 10, max: 600, def: 120, int: true },
  stallSec: { min: 5, max: 300, def: 30, int: true },
  entryTtlSec: { min: 60, max: 3600, def: 1800, int: true },
  maxAltSources: { min: 0, max: 8, def: 3, int: true },
  // 2026-12-20 用户拍板：判官时长绝对差默认值——元数据 15→8 秒，码率推算 80→15 秒。
  integrityDeltaSec: { min: 1, max: 600, def: 8, int: true, env: "PREFETCH_INTEGRITY_DELTA_SEC" },
  integrityBitrateDeltaSec: {
    min: 5, max: 1800, def: 15, int: true, env: "PREFETCH_INTEGRITY_DELTA_SEC_BITRATE",
  },
  minAudioKB: { min: 8, max: 4096, def: 64, int: true },
  // 上界 9000 是硬约束:playCurrent 外层 withTimeout 是 10s,这一闸必须严格小于它
  // (2026-10-21 240 事故 = playCurrent 被一次 await 永久占用)。env 兜底便于真机调参。
  precheckWaitMs: { min: 0, max: 9000, def: 3000, int: true, env: "PREFETCH_PRECHECK_WAIT_MS" },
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
  // 判官总开关:配置布尔优先;无记录时 env PREFETCH_INTEGRITY_OFF=1 可整体关闭。
  const integrityEnabled = typeof saved.integrityEnabled === "boolean"
    ? saved.integrityEnabled
    : process.env.PREFETCH_INTEGRITY_OFF !== "1";
  return { ...(out as unknown as PrefetchSettings), integrityEnabled };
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
  if (typeof p.integrityEnabled === "boolean") next.integrityEnabled = p.integrityEnabled;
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
