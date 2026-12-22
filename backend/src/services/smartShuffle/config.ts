// ==================== 智能随机配置 / 窗口 / 保留期 ====================
//
// 配置归属 core-smart-shuffle 插件配置行(plugins.config JSON):
//   - defaultDays: 全局不重听窗口(默认 7,最小 1),对所有歌单统一生效
//
// 重要语义(2026-12-22 定稿):
//   - 不再支持逐歌单覆盖窗口:所有歌单窗口一律 = defaultDays;
//   - getRetentionDays() = defaultDays,只决定 play_history 保留多久;
//   - 调小 defaultDays 会立即清理更早历史(路由层负责二次确认);
//   - 读配置/推导保留期不受插件停用影响(直接读 plugins 行,不走 getPluginConfig,
//     因为后者在停用时返回 null);
//   - 历史遗留的 playlistOverrides 字段读时忽略,写配置时自动剔除。

import { sqlite, cleanupPlayHistory } from "../../db/index.js";
import { invalidatePluginCatalog } from "../../plugins/registry.js";
import {
  SMART_SHUFFLE_PLUGIN_ID,
  SMART_SHUFFLE_DEFAULT_DAYS,
  SMART_SHUFFLE_MIN_DAYS,
  SMART_SHUFFLE_MAX_DAYS,
} from "./constants.js";

export interface SmartShuffleConfigState {
  enabled: boolean;
  defaultDays: number;
}

export interface RetentionSource {
  type: "default";
  days: number;
}

function clampDays(n: number): number {
  return Math.min(SMART_SHUFFLE_MAX_DAYS, Math.max(SMART_SHUFFLE_MIN_DAYS, Math.floor(n)));
}

/** 解析单值:仅接受 ≥1 的数字(数值/数字字符串);非法返回 null。 */
export function parseDaysValue(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  if (i < SMART_SHUFFLE_MIN_DAYS) return null;
  return Math.min(SMART_SHUFFLE_MAX_DAYS, i);
}

/** 读插件行(不要求启用)。不存在时回落默认配置且 enabled=false。 */
export function getSmartShuffleConfigState(): SmartShuffleConfigState {
  try {
    const row = sqlite
      .prepare("SELECT enabled, config FROM plugins WHERE name = ?")
      .get(SMART_SHUFFLE_PLUGIN_ID) as { enabled: number; config: string | null } | undefined;
    if (!row) {
      return { enabled: false, defaultDays: SMART_SHUFFLE_DEFAULT_DAYS };
    }
    let cfg: any = {};
    try {
      cfg = row.config ? JSON.parse(row.config) : {};
    } catch {
      cfg = {};
    }
    const defaultDays = parseDaysValue(cfg?.defaultDays) ?? SMART_SHUFFLE_DEFAULT_DAYS;
    return { enabled: !!row.enabled, defaultDays };
  } catch {
    return { enabled: false, defaultDays: SMART_SHUFFLE_DEFAULT_DAYS };
  }
}

/** 某歌单当前生效窗口天数(全局统一 defaultDays)。 */
export function getEffectiveWindowDays(_playlistId: string): number {
  return getSmartShuffleConfigState().defaultDays;
}

/** 升级一次性清理旧设置键 app.playHistoryRetentionDays,并剔除已废弃的 playlistOverrides。 */
export function purgeLegacyRetentionSetting(): void {
  try {
    const done = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("db.smart_shuffle_legacy_retention_v1") as { value?: string } | undefined;
    if (done?.value !== "1") {
      sqlite.prepare("DELETE FROM settings WHERE key = ?").run("app.playHistoryRetentionDays");
      sqlite
        .prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
        )
        .run("db.smart_shuffle_legacy_retention_v1", new Date().toISOString());
    }
  } catch {
    /* 无 settings 表(极简单测):忽略 */
  }
  try {
    const row = sqlite
      .prepare("SELECT config FROM plugins WHERE name = ?")
      .get(SMART_SHUFFLE_PLUGIN_ID) as { config: string | null } | undefined;
    if (!row?.config) return;
    let cfg: any = null;
    try {
      cfg = JSON.parse(row.config);
    } catch {
      cfg = null;
    }
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return;
    if (!Object.prototype.hasOwnProperty.call(cfg, "playlistOverrides")) return;
    delete cfg.playlistOverrides;
    sqlite
      .prepare("UPDATE plugins SET config = ?, updated_at = ? WHERE name = ?")
      .run(JSON.stringify(cfg), new Date().toISOString(), SMART_SHUFFLE_PLUGIN_ID);
    invalidatePluginCatalog();
  } catch {
    /* 无 plugins 表(极简单测):忽略 */
  }
}

/** 播放历史保留期 = 全局默认窗口天数。 */
export function getRetentionDays(): number {
  return clampDays(getSmartShuffleConfigState().defaultDays);
}

/** 保留期来源(恒为全局默认窗口),供设置页展示/接口兼容。 */
export function getRetentionSource(): RetentionSource {
  return { type: "default", days: getRetentionDays() };
}

/** 设置页展示:全局默认窗口 + 保留期。 */
export function getSmartShuffleSettings() {
  const state = getSmartShuffleConfigState();
  return {
    pluginId: SMART_SHUFFLE_PLUGIN_ID,
    enabled: state.enabled,
    defaultDays: state.defaultDays,
    retentionDays: getRetentionDays(),
    retentionSource: getRetentionSource(),
  };
}

function persistConfig(state: SmartShuffleConfigState): boolean {
  try {
    const prev = sqlite
      .prepare("SELECT config FROM plugins WHERE name = ?")
      .get(SMART_SHUFFLE_PLUGIN_ID) as { config: string | null } | undefined;
    if (!prev) return false;
    let old: Record<string, any> = {};
    try {
      old = prev.config ? JSON.parse(prev.config) : {};
    } catch {
      old = {};
    }
    const next: Record<string, any> = { ...old, defaultDays: state.defaultDays };
    delete next.playlistOverrides;
    sqlite
      .prepare("UPDATE plugins SET config = ?, updated_at = ? WHERE name = ?")
      .run(JSON.stringify(next), new Date().toISOString(), SMART_SHUFFLE_PLUGIN_ID);
    invalidatePluginCatalog();
    return true;
  } catch {
    return false;
  }
}

/**
 * 通用 PUT /v1/plugins/:id 与 reset-config 的配置合并:
 *  - defaultDays 严格校验 ≥1(否则报错);
 *  - 历史遗留的 playlistOverrides 一律忽略并从保存结果中剔除;
 *  - 保留其它已知/未知子键(如未来扩展)。
 */
export function normalizeSmartShufflePluginConfigForSave(
  existingRaw: string | null | undefined,
  incoming: any,
): { ok: true; config: Record<string, any> } | { ok: false; error: string } {
  let base: Record<string, any> = {};
  try {
    base = existingRaw ? JSON.parse(existingRaw) : {};
    if (!base || typeof base !== "object" || Array.isArray(base)) base = {};
  } catch {
    base = {};
  }
  const next: Record<string, any> = { ...base };
  delete next.playlistOverrides;
  if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
    if (incoming.defaultDays !== undefined) {
      const d = parseDaysValue(incoming.defaultDays);
      if (d === null) return { ok: false, error: "defaultDays 必须为 ≥1 的整数天数" };
      next.defaultDays = d;
    } else if (next.defaultDays === undefined) {
      next.defaultDays = SMART_SHUFFLE_DEFAULT_DAYS;
    }
    for (const [k, v] of Object.entries(incoming)) {
      if (k === "defaultDays" || k === "playlistOverrides") continue;
      next[k] = v;
    }
  } else if (next.defaultDays === undefined) {
    next.defaultDays = SMART_SHUFFLE_DEFAULT_DAYS;
  }
  if (parseDaysValue(next.defaultDays) === null) {
    next.defaultDays = SMART_SHUFFLE_DEFAULT_DAYS;
  }
  return { ok: true, config: next };
}

/** reset-config 用:全局默认窗口恢复 7 天。 */
export function smartShuffleResetConfig(_existingRaw: string | null | undefined): Record<string, any> {
  return { defaultDays: SMART_SHUFFLE_DEFAULT_DAYS };
}

/** 管理员写默认窗口(严格校验)。不触发清理;由调用方决定是否清理。 */
export function setDefaultDays(input: unknown): { ok: true; config: SmartShuffleConfigState } | { ok: false; error: string } {
  const days = parseDaysValue(input);
  if (days === null) return { ok: false, error: "defaultDays 必须为 ≥1 的整数天数" };
  const state = getSmartShuffleConfigState();
  const next = { ...state, defaultDays: days };
  const ok = persistConfig(next);
  return ok ? { ok: true, config: next } : { ok: false, error: "保存配置失败" };
}

/** 重算保留期并立即清理播放历史(返回本次删除行数)。 */
export function recomputeRetentionAndCleanup(): { retentionDays: number; deleted: number } {
  const retentionDays = getRetentionDays();
  const deleted = cleanupPlayHistory(retentionDays);
  return { retentionDays, deleted };
}

/** 兼容旧调用点:歌单删除不再影响窗口/保留期,仅重算并清理。 */
export function onPlaylistRemoved(_playlistId: string): { removedOverride: boolean; deleted: number; retentionDays: number } {
  const { retentionDays, deleted } = recomputeRetentionAndCleanup();
  return { removedOverride: false, deleted, retentionDays };
}

/** 兼容旧调用点:插件声明变化不再影响窗口/保留期,仅重算并清理。 */
export function onPluginDeclarationsChanged(): { removed: string[]; deleted: number; retentionDays: number } {
  const { retentionDays, deleted } = recomputeRetentionAndCleanup();
  return { removed: [], deleted, retentionDays };
}
