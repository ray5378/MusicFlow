// ==================== 内容确定性判官配置(core-content-judge 内置插件配置) ====================
//
// 配置真源 = plugins 表 core-content-judge 行的 config(JSON)，插件管理页由
// manifest.configSchema 自动渲染，即存即生效。env 仅在配置缺该字段时兜底。
// 旧 core-prefetch 里的判官字段由 builtins.ts 一次性迁移到本插件；旧字段名
// (integrityEnabled / integrityDeltaSec / integrityBitrateDeltaSec) 迁移后不再读取。
//
// 边界：每个字段独立 clamp（坏值/越界只回退该字段）；整数字段四舍五入；
// PUT/PATCH 合并语义（只改带上来的字段，其余保持现值）。

import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { plugins } from "../../db/schema.js";
import { getPluginConfig, invalidatePluginCatalog } from "../../plugins/registry.js";
import {
  CONTENT_JUDGE_PLUGIN_ID,
  contentJudgeManifest,
} from "../plugin/core/contentJudge.js";
import type { ContentJudgeSettings } from "./types.js";

interface NumSpec {
  min: number;
  max: number;
  def: number;
  int?: boolean;
  env?: string;
}

/** 数值字段取值范围/默认/env 兜底；与 manifest.configSchema 保持同值。 */
export const CONTENT_JUDGE_NUM_SPECS: Record<string, NumSpec> = {
  // 2026-12-26 用户拍板：判官时长绝对差默认值——元数据 2→3 秒，码率推算保持 10 秒。
  durationDeltaSec: {
    min: 1, max: 600, def: 3, int: true,
    env: "PREFETCH_INTEGRITY_DELTA_SEC",
  },
  bitrateDeltaSec: {
    min: 5, max: 1800, def: 10, int: true,
    env: "PREFETCH_INTEGRITY_DELTA_SEC_BITRATE",
  },
  minAudioKB: { min: 8, max: 4096, def: 64, int: true },
  // 上界 9000 是硬约束：playCurrent 外层 withTimeout 是 10s，这一闸必须严格小于它
  // (2026-10-21 240 事故 = playCurrent 被一次 await 永久占用)。env 兜底便于真机调参。
  precheckWaitMs: {
    min: 0, max: 9000, def: 3000, int: true,
    env: "PREFETCH_PRECHECK_WAIT_MS",
  },
};

function clamp(n: number, spec: NumSpec): number {
  const v = Math.min(spec.max, Math.max(spec.min, n));
  return spec.int ? Math.round(v) : v;
}

/** 单字段求解：配置字段 > env(配了且合法) > 默认。 */
function resolveNum(key: string, saved: Record<string, unknown>): number {
  const spec = CONTENT_JUDGE_NUM_SPECS[key];
  const raw = saved[key];
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return clamp(n, spec);
  }
  if (spec.env) {
    const envRaw = process.env[spec.env];
    if (envRaw !== undefined && envRaw !== "") {
      const n = Number(envRaw);
      if (Number.isFinite(n)) return clamp(n, spec);
    }
  }
  return spec.def;
}

/**
 * 读当前生效配置。插件行不存在/配置为空（测试或未注册场景）⇒ 逐字段回落 env/默认。
 */
export function getContentJudgeSettings(): ContentJudgeSettings {
  let saved: Record<string, unknown> = {};
  const cfg = getPluginConfig(CONTENT_JUDGE_PLUGIN_ID);
  if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) saved = cfg as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(CONTENT_JUDGE_NUM_SPECS)) {
    out[key] = resolveNum(key, saved);
  }
  // 判官总开关：插件配置 enabled 优先；无记录时 env 可整体关闭。
  const enabled = typeof saved.enabled === "boolean"
    ? saved.enabled
    : process.env.PREFETCH_INTEGRITY_OFF !== "1";
  // 无标签开关：老配置/未保存过该字段 ⇒ 默认关闭（false），缺任一身份标签即判死 tagless。
  const allowTaglessPlayback = saved.allowTaglessPlayback === true;
  const allowTaglessDownload = saved.allowTaglessDownload === true;
  return {
    ...(out as unknown as ContentJudgeSettings),
    enabled,
    allowTaglessPlayback,
    allowTaglessDownload,
  };
}

/** 判官总开关快捷读取（播放/下载/洗版热路径使用）。 */
export function isContentJudgeEnabled(): boolean {
  return getContentJudgeSettings().enabled;
}

/** 写入 core-content-judge 插件行 config（不存在则补种一行，强制 enabled=1）。 */
function writeContentJudgePluginConfig(config: Record<string, unknown>): void {
  const now = new Date().toISOString();
  const row = db
    .select({ id: plugins.id })
    .from(plugins)
    .where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID))
    .get() as any;
  if (row) {
    db.update(plugins)
      .set({ config: JSON.stringify(config), enabled: 1, updatedAt: now })
      .where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID))
      .run();
  } else {
    db.insert(plugins)
      .values({
        id: CONTENT_JUDGE_PLUGIN_ID,
        name: CONTENT_JUDGE_PLUGIN_ID,
        version: contentJudgeManifest.version,
        description: contentJudgeManifest.description || "",
        manifest: JSON.stringify(contentJudgeManifest),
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
 * 合并式保存：只改 patch 里带上来的字段（越界值 clamp 兜底），其余保持现值。
 * 返回实际生效的全量配置。
 */
export function setContentJudgeSettings(patch: unknown): ContentJudgeSettings {
  const p = (patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {}) as Record<string, unknown>;
  // 只落库本次显式提供的字段（未提供的字段继续走 env/默认兜底；插件页保存会带全量字段）。
  const storedPatch: Record<string, unknown> = {};
  if (typeof p.enabled === "boolean") storedPatch.enabled = p.enabled;
  if (typeof p.allowTaglessPlayback === "boolean") storedPatch.allowTaglessPlayback = p.allowTaglessPlayback;
  if (typeof p.allowTaglessDownload === "boolean") storedPatch.allowTaglessDownload = p.allowTaglessDownload;
  for (const [key, spec] of Object.entries(CONTENT_JUDGE_NUM_SPECS)) {
    if (!(key in p)) continue;
    const n = Number((p as Record<string, unknown>)[key]);
    if (!Number.isFinite(n)) continue;
    storedPatch[key] = clamp(n, spec);
  }
  // 保留插件 config 里可能存在的其它字段（未来字段向前兼容）。
  let stored: Record<string, unknown> = {};
  const rawCfg = getPluginConfig(CONTENT_JUDGE_PLUGIN_ID);
  if (rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg)) stored = rawCfg;
  writeContentJudgePluginConfig({ ...stored, ...storedPatch });
  return getContentJudgeSettings();
}

/** 恢复默认（把插件 config 清空 ⇒ 逐字段回落 env/模块默认）。 */
export function resetContentJudgeSettings(): ContentJudgeSettings {
  writeContentJudgePluginConfig({});
  return getContentJudgeSettings();
}
