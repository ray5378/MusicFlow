// ==================== 智能随机配置 / 窗口 / 保留期 ====================
//
// 配置归属 core-smart-shuffle 插件配置行(plugins.config JSON):
//   - defaultDays: 默认不重听窗口(默认 7,最小 1)
//   - playlistOverrides: 逻辑歌单 id → 覆盖天数
//
// 重要语义(四轮定稿):
//   - 各消费方窗口一律用 getEffectiveWindowDays(自身逻辑 id);
//   - getRetentionDays() = max(defaultDays, 有效覆盖) 只决定 play_history 保留多久,
//     不反过来扩大其它歌单窗口;
//   - 读配置/推导保留期不受插件停用影响(直接读 plugins 行,不走 getPluginConfig,
//     因为后者在停用时返回 null);
//   - 有效性:覆盖键必须指向仍然存在的目标(已安装插件(含停用)声明的逻辑 id /
//     关键词且声明插件已安装(由插件钩子判定) / 普通歌单行存在)。

import { sqlite, cleanupPlayHistory } from "../../db/index.js";
import { invalidatePluginCatalog } from "../../plugins/registry.js";
import {
  SMART_SHUFFLE_PLUGIN_ID,
  SMART_SHUFFLE_DEFAULT_DAYS,
  SMART_SHUFFLE_MIN_DAYS,
  SMART_SHUFFLE_MAX_DAYS,
} from "./constants.js";
import {
  isDeclaredLogicalPlaylist,
  listDeclaredLogicalIds,
  toLogicalPlaylistId,
} from "./identity.js";

export interface SmartShuffleConfigState {
  enabled: boolean;
  defaultDays: number;
  playlistOverrides: Record<string, number>;
}

export interface RetentionSource {
  type: "default" | "override";
  playlistId?: string;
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

/** 规范化覆盖表(读时宽容:丢弃非法值;写时另行严格校验)。 */
export function normalizeOverrides(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || "").trim();
    if (!key) continue;
    const days = parseDaysValue(v);
    if (days === null) continue;
    out[key] = days;
  }
  return out;
}

/** 读插件行(不要求启用)。不存在时回落默认配置且 enabled=false。 */
export function getSmartShuffleConfigState(): SmartShuffleConfigState {
  try {
    const row = sqlite
      .prepare("SELECT enabled, config FROM plugins WHERE name = ?")
      .get(SMART_SHUFFLE_PLUGIN_ID) as { enabled: number; config: string | null } | undefined;
    if (!row) {
      return { enabled: false, defaultDays: SMART_SHUFFLE_DEFAULT_DAYS, playlistOverrides: {} };
    }
    let cfg: any = {};
    try {
      cfg = row.config ? JSON.parse(row.config) : {};
    } catch {
      cfg = {};
    }
    const defaultDays = parseDaysValue(cfg?.defaultDays) ?? SMART_SHUFFLE_DEFAULT_DAYS;
    return {
      enabled: !!row.enabled,
      defaultDays,
      playlistOverrides: normalizeOverrides(cfg?.playlistOverrides),
    };
  } catch {
    return { enabled: false, defaultDays: SMART_SHUFFLE_DEFAULT_DAYS, playlistOverrides: {} };
  }
}

/** 覆盖键是否仍指向存在的目标(普通歌单行 / 已安装插件声明的逻辑歌单)。 */
export function isValidOverrideTarget(key: string): boolean {
  const k = String(key || "").trim();
  if (!k) return false;
  if (isDeclaredLogicalPlaylist(k)) return true;
  // 普通歌单(非插件托管副本)行存在即可。
  try {
    const row = sqlite
      .prepare("SELECT 1 AS ok FROM playlists WHERE id = ? AND plugin_logical_id IS NULL")
      .get(k) as { ok?: number } | undefined;
    return !!row;
  } catch {
    return false;
  }
}

/** 某歌单(逻辑 id / 物理副本 id / 普通歌单 id)当前生效窗口天数。 */
export function getEffectiveWindowDays(playlistId: string): number {
  const state = getSmartShuffleConfigState();
  const logical = toLogicalPlaylistId(playlistId);
  const ov = state.playlistOverrides;
  if (Object.prototype.hasOwnProperty.call(ov, logical)) {
    return clampDays(ov[logical]);
  }
  // 允许以普通歌单 id 直接命中的覆盖。
  if (Object.prototype.hasOwnProperty.call(ov, String(playlistId || ""))) {
    return clampDays(ov[String(playlistId)]);
  }
  return state.defaultDays;
}

/** 给定 defaultDays + 覆盖表,计算保留期(只计有效覆盖)。供路由保存前预演。 */
export function computeRetentionDaysFor(defaultDays: number, overrides: Record<string, number>): number {
  let max = clampDays(defaultDays);
  for (const [key, days] of Object.entries(overrides || {})) {
    if (!isValidOverrideTarget(key)) continue;
    if (days > max) max = clampDays(days);
  }
  return max;
}

/** 升级一次性清理旧设置键 app.playHistoryRetentionDays(保留标记防重复写)。 */
export function purgeLegacyRetentionSetting(): void {
  try {
    const done = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("db.smart_shuffle_legacy_retention_v1") as { value?: string } | undefined;
    if (done?.value === "1") return;
    sqlite.prepare("DELETE FROM settings WHERE key = ?").run("app.playHistoryRetentionDays");
    sqlite
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
      )
      .run("db.smart_shuffle_legacy_retention_v1", new Date().toISOString());
  } catch {
    /* 无 settings 表(极简单测):忽略 */
  }
}

/** 播放历史保留期 = max(defaultDays, 有效覆盖)。只决定存储,不扩大其它歌单窗口。 */
export function getRetentionDays(): number {
  const state = getSmartShuffleConfigState();
  let max = state.defaultDays;
  for (const [key, days] of Object.entries(state.playlistOverrides)) {
    if (!isValidOverrideTarget(key)) continue;
    if (days > max) max = days;
  }
  return clampDays(max);
}

/** 保留期来源(默认 / 哪个覆盖),供设置页展示。 */
export function getRetentionSource(): RetentionSource {
  const state = getSmartShuffleConfigState();
  let max = state.defaultDays;
  let source: RetentionSource = { type: "default", days: max };
  for (const [key, days] of Object.entries(state.playlistOverrides)) {
    if (!isValidOverrideTarget(key)) continue;
    if (days > max) {
      max = days;
      source = { type: "override", playlistId: key, days };
    }
  }
  return source;
}

export interface EffectiveWindowInfo {
  playlistId: string;
  days: number;
  source: "default" | "override";
}

/** 设置页展示:默认值、有效覆盖、保留期、各逻辑歌单生效窗口。 */
export function getSmartShuffleSettings() {
  const state = getSmartShuffleConfigState();
  const validOverrides: Record<string, number> = {};
  const invalidOverrides: string[] = [];
  for (const [key, days] of Object.entries(state.playlistOverrides)) {
    if (isValidOverrideTarget(key)) validOverrides[key] = days;
    else invalidOverrides.push(key);
  }
  const ids = new Set<string>(listDeclaredLogicalIds());
  for (const key of Object.keys(validOverrides)) ids.add(key);
  const windows: EffectiveWindowInfo[] = [...ids].sort().map((playlistId) => {
    const override = validOverrides[playlistId];
    return override !== undefined
      ? { playlistId, days: override, source: "override" as const }
      : { playlistId, days: state.defaultDays, source: "default" as const };
  });
  const retentionDays = getRetentionDays();
  return {
    pluginId: SMART_SHUFFLE_PLUGIN_ID,
    enabled: state.enabled,
    defaultDays: state.defaultDays,
    playlistOverrides: validOverrides,
    invalidOverrides,
    retentionDays,
    retentionSource: getRetentionSource(),
    windows,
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
    const next = {
      ...old,
      defaultDays: state.defaultDays,
      playlistOverrides: state.playlistOverrides,
    };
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
 *  - playlistOverrides 若入参未带则保留原值(避免通用表单保存把覆盖表清空);
 *  - 若入参带 playlistOverrides 则做对象/值校验。
 * 返回 { ok:false, error } 时路由应拒绝保存。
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
  if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
    if (incoming.defaultDays !== undefined) {
      const d = parseDaysValue(incoming.defaultDays);
      if (d === null) return { ok: false, error: "defaultDays 必须为 ≥1 的整数天数" };
      next.defaultDays = d;
    } else if (next.defaultDays === undefined) {
      next.defaultDays = SMART_SHUFFLE_DEFAULT_DAYS;
    }
    if (incoming.playlistOverrides !== undefined) {
      if (
        incoming.playlistOverrides === null ||
        typeof incoming.playlistOverrides !== "object" ||
        Array.isArray(incoming.playlistOverrides)
      ) {
        return { ok: false, error: "playlistOverrides 必须为 歌单id→天数 的对象" };
      }
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(incoming.playlistOverrides as Record<string, unknown>)) {
        const key = String(k || "").trim();
        if (!key) return { ok: false, error: "playlistOverrides 键不能为空" };
        const d = parseDaysValue(v);
        if (d === null) return { ok: false, error: `playlistOverrides[${key}] 必须为 ≥1 的整数天数` };
        out[toLogicalPlaylistId(key)] = d;
      }
      next.playlistOverrides = out;
    }
    // 保留其它已知/未知子键(如未来扩展)。
    for (const [k, v] of Object.entries(incoming)) {
      if (k === "defaultDays" || k === "playlistOverrides") continue;
      next[k] = v;
    }
  } else if (next.defaultDays === undefined) {
    next.defaultDays = SMART_SHUFFLE_DEFAULT_DAYS;
  }
  if (!next.playlistOverrides || typeof next.playlistOverrides !== "object") {
    next.playlistOverrides = {};
  }
  return { ok: true, config: next };
}

/** reset-config 用:默认值(保留已有 playlistOverrides)。 */
export function smartShuffleResetConfig(existingRaw: string | null | undefined): Record<string, any> {
  let overrides: Record<string, number> = {};
  try {
    const old = existingRaw ? JSON.parse(existingRaw) : {};
    overrides = normalizeOverrides(old?.playlistOverrides);
  } catch {
    overrides = {};
  }
  return { defaultDays: SMART_SHUFFLE_DEFAULT_DAYS, playlistOverrides: overrides };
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

/** 管理员写单个歌单覆盖(playlistId 归一为逻辑 id;days=null 表示移除)。 */
export function setPlaylistOverride(
  playlistId: string,
  daysInput: unknown,
): { ok: true; config: SmartShuffleConfigState; removed: boolean } | { ok: false; error: string } {
  const rawKey = String(playlistId || "").trim();
  if (!rawKey) return { ok: false, error: "playlistId 不能为空" };
  const key = toLogicalPlaylistId(rawKey);
  const state = getSmartShuffleConfigState();
  const overrides = { ...state.playlistOverrides };
  let removed = false;
  if (daysInput === null || daysInput === undefined || daysInput === "") {
    if (!(key in overrides)) {
      return { ok: true, config: state, removed: false };
    }
    delete overrides[key];
    removed = true;
  } else {
    const days = parseDaysValue(daysInput);
    if (days === null) return { ok: false, error: "覆盖天数必须为 ≥1 的整数" };
    if (!isValidOverrideTarget(key)) return { ok: false, error: "目标歌单不存在或不再受插件声明" };
    overrides[key] = days;
  }
  const next = { ...state, playlistOverrides: overrides };
  const ok = persistConfig(next);
  return ok ? { ok: true, config: next, removed } : { ok: false, error: "保存配置失败" };
}

/** 清理失效覆盖键(目标歌单/关键词/插件已不存在)。仅在有变化时写库。 */
export function cleanupInvalidOverrides(): string[] {
  const state = getSmartShuffleConfigState();
  const removed: string[] = [];
  const next: Record<string, number> = {};
  for (const [key, days] of Object.entries(state.playlistOverrides)) {
    if (isValidOverrideTarget(key)) next[key] = days;
    else removed.push(key);
  }
  if (removed.length > 0) {
    persistConfig({ ...state, playlistOverrides: next });
  }
  return removed;
}

/** 重算保留期并立即清理播放历史(返回本次删除行数)。 */
export function recomputeRetentionAndCleanup(): { retentionDays: number; deleted: number } {
  cleanupInvalidOverrides();
  const retentionDays = getRetentionDays();
  const deleted = cleanupPlayHistory(retentionDays);
  return { retentionDays, deleted };
}

/** 某歌单被删除(普通歌单/逻辑 delete/关键词删除)时清理覆盖并立即重算清理。 */
export function onPlaylistRemoved(playlistId: string): { removedOverride: boolean; deleted: number; retentionDays: number } {
  const raw = String(playlistId || "").trim();
  const key = toLogicalPlaylistId(raw);
  const state = getSmartShuffleConfigState();
  let removedOverride = false;
  const overrides = { ...state.playlistOverrides };
  for (const k of new Set([raw, key])) {
    if (k && Object.prototype.hasOwnProperty.call(overrides, k)) {
      delete overrides[k];
      removedOverride = true;
    }
  }
  if (removedOverride) persistConfig({ ...state, playlistOverrides: overrides });
  const { retentionDays, deleted } = recomputeRetentionAndCleanup();
  return { removedOverride, deleted, retentionDays };
}

/** 插件卸载/声明失效时清理对应覆盖并立即重算清理。 */
export function onPluginDeclarationsChanged(): { removed: string[]; deleted: number; retentionDays: number } {
  const removed = cleanupInvalidOverrides();
  const retentionDays = getRetentionDays();
  const deleted = cleanupPlayHistory(retentionDays);
  return { removed, deleted, retentionDays };
}
