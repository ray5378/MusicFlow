// ==================== 内容确定性判官配置(core-content-judge 内置插件配置) ====================
//
// 最高原则：判官永久开启不可关闭（不存在总开关，也不存在环境变量关闭兜底）。
// 配置真源 = plugins 表 core-content-judge 行的 config(JSON)，插件管理页由
// manifest.configSchema 自动渲染，即存即生效。env 仅在配置缺该字段时兜底。
// 旧 core-prefetch 里的判官字段由 builtins.ts 一次性迁移到本插件；旧字段
// (enabled/allowTaglessDownload) 一律忽略并在保存时清理。
// 「无标签允许播放」(allowTaglessPlayback) 是唯一例外：默认 true（开），
// 仅放行 purpose=play 的无标签在线音频且不落盘/不落库；下载/洗版仍永久拒绝无标签。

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

// 仅总开关与「无标签允许下载」永久移除；allowTaglessPlayback 是保留的播放侧唯一例外。
const REMOVED_KEYS = ["enabled", "allowTaglessDownload"] as const;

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
 * 判官永远开启：旧配置里的 enabled/allowTaglessDownload 一律忽略；
 * allowTaglessPlayback 缺省按 true（打开），只有显式 false 才关闭无标签播放例外。
 */
export function getContentJudgeSettings(): ContentJudgeSettings {
  let saved: Record<string, unknown> = {};
  const cfg = getPluginConfig(CONTENT_JUDGE_PLUGIN_ID);
  if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) saved = cfg as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(CONTENT_JUDGE_NUM_SPECS)) {
    out[key] = resolveNum(key, saved);
  }
  // 无标签允许播放：默认 true（用户 2026-12-26 要求默认打开，最大化网络歌曲可播）；
  // 只有显式 false 才关闭。仅影响播放，不影响下载/洗版/落盘。
  const allowTaglessPlayback = saved.allowTaglessPlayback !== false;
  // 歌手别名核对：默认 true；只有显式 false 才关闭（关闭只会更严格，不是放宽）。
  const allowArtistAlias = saved.allowArtistAlias !== false;
  return {
    ...(out as unknown as ContentJudgeSettings),
    allowTaglessPlayback,
    allowArtistAlias,
  };
}

/** 判官永久开启（保留函数供调用方语义化使用，但永远返回 true）。 */
export function isContentJudgeEnabled(): boolean {
  return true;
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
 * 忽略并清理旧字段 enabled/allowTaglessDownload；判官不可关闭。
 */
export function setContentJudgeSettings(patch: unknown): ContentJudgeSettings {
  const p = (patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {}) as Record<string, unknown>;
  const storedPatch: Record<string, unknown> = {};
  if (typeof p.allowTaglessPlayback === "boolean") storedPatch.allowTaglessPlayback = p.allowTaglessPlayback;
  if (typeof p.allowArtistAlias === "boolean") storedPatch.allowArtistAlias = p.allowArtistAlias;
  for (const [key, spec] of Object.entries(CONTENT_JUDGE_NUM_SPECS)) {
    if (!(key in p)) continue;
    const n = Number((p as Record<string, unknown>)[key]);
    if (!Number.isFinite(n)) continue;
    storedPatch[key] = clamp(n, spec);
  }
  // 保留插件 config 里可能存在的其它字段（未来字段向前兼容），但清理旧关闭/无标签字段。
  let stored: Record<string, unknown> = {};
  const rawCfg = getPluginConfig(CONTENT_JUDGE_PLUGIN_ID);
  if (rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg)) stored = { ...(rawCfg as Record<string, unknown>) };
  for (const k of REMOVED_KEYS) delete stored[k];
  writeContentJudgePluginConfig({ ...stored, ...storedPatch });
  return getContentJudgeSettings();
}

/** 恢复默认（把插件 config 清空 ⇒ 逐字段回落 env/模块默认）。 */
export function resetContentJudgeSettings(): ContentJudgeSettings {
  writeContentJudgePluginConfig({});
  return getContentJudgeSettings();
}
