// ==================== 整曲缓冲 / 预取候选超时配置(settings 表,前端「媒体获取」页可调) ====================
//
// 2026-12-23 用户拍板:
//   - 播放整曲缓冲(冷路径 / 播放路径):停摆 15s、总时长 25s;
//   - 预取候选(后台预取逐个候选):停摆 10s、总时长 25s;
//   - 预取宽限等待(预取任务总宽限):默认 120s(只作用于预取链路,不影响普通播放 8s/6s);
//   - WebDAV 源保持 v5.3.6 已上线的 30s 停摆 / 120s 总时长(不在此处配置);
//   - **不做 env 覆盖优先**:新增 Web 前端「媒体获取」页设置项作为配置真源,即存即生效。
//     仅当设置项从未保存过时,才回落到旧 env(兼容部署期注入与既有测试),一旦 UI 保存过
//     就以设置值为准 —— env 绝不覆盖用户在 UI 保存的值。
//
// 存储键 `stream.buffer.settings`(JSON 全量快照,与 stream.probe.settings 同范式)。
// PUT 为合并语义:只改带上来的字段,其余保持现值;每字段独立 clamp(坏值只回退该字段)。
// 单位:UI/存储为**秒**(整数),运行时换算成毫秒交给 bufferedFetch.resolveCfg。

import { getSetting, setSetting } from "../settings.js";

/** settings 表键(与 stream.probe.settings / stream.sourcePriority 隔离)。 */
export const STREAM_BUFFER_SETTINGS_KEY = "stream.buffer.settings";

export interface StreamBufferSettings {
  /** 播放整曲缓冲(在线源)停摆判据(秒)。默认 15。 */
  playbackStallSec: number;
  /** 播放整曲缓冲(在线源)总取流时长硬顶(秒)。默认 25。 */
  playbackDeadlineSec: number;
  /** 预取单候选取流(在线源)停摆判据(秒)。默认 10。 */
  prefetchStallSec: number;
  /** 预取单候选取流(在线源)总取流时长硬顶(秒)。默认 25。 */
  prefetchDeadlineSec: number;
  /** 预取宽限等待(秒):预取任务总宽限,覆盖候选尝试/换源/等待同曲填充落地与判官。默认 120。 */
  prefetchGraceSec: number;
}

interface NumSpec {
  min: number;
  max: number;
  def: number;
  /** 仅当设置从未保存过时兜底读取的旧 env 名(毫秒);留空 = 无 env 兜底。 */
  legacyEnvMs?: string;
}

/** 字段范围/默认值/旧 env 兜底。前端表单提示与这里保持同值。 */
export const STREAM_BUFFER_NUM_SPECS: Record<keyof StreamBufferSettings, NumSpec> = {
  playbackStallSec: { min: 2, max: 300, def: 15, legacyEnvMs: "STREAM_BUFFER_STALL_MS" },
  playbackDeadlineSec: { min: 5, max: 600, def: 25, legacyEnvMs: "STREAM_BUFFER_TIMEOUT_MS" },
  prefetchStallSec: { min: 2, max: 300, def: 10 },
  prefetchDeadlineSec: { min: 5, max: 600, def: 25 },
  prefetchGraceSec: { min: 10, max: 600, def: 120 },
};

const KEYS = Object.keys(STREAM_BUFFER_NUM_SPECS) as Array<keyof StreamBufferSettings>;

function clampInt(n: number, spec: NumSpec): number {
  return Math.round(Math.min(spec.max, Math.max(spec.min, n)));
}

function readSaved(): Record<string, unknown> {
  const raw = getSetting(STREAM_BUFFER_SETTINGS_KEY, "");
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* 坏 JSON ⇒ 当作没保存过 */
  }
  return {};
}

function hasSavedField(saved: Record<string, unknown>, key: keyof StreamBufferSettings): boolean {
  const v = saved[key];
  if (v === undefined || v === null || v === "") return false;
  return Number.isFinite(Number(v));
}

/** 读当前生效配置(UI 保存值 > 默认;env 不参与 UI 展示口径,只在从未保存时兜底生效)。 */
export function getStreamBufferSettings(): StreamBufferSettings {
  const saved = readSaved();
  const out = {} as Record<keyof StreamBufferSettings, number>;
  for (const key of KEYS) {
    const spec = STREAM_BUFFER_NUM_SPECS[key];
    if (hasSavedField(saved, key)) {
      out[key] = clampInt(Number(saved[key]), spec);
    } else {
      out[key] = spec.def;
    }
  }
  return out;
}

/** 合并式保存:只改 patch 里带上来的字段,其余保持现值。返回实际生效全量配置。 */
export function setStreamBufferSettings(patch: unknown): StreamBufferSettings {
  const cur = getStreamBufferSettings();
  const p = (patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {}) as Record<string, unknown>;
  const next: StreamBufferSettings = { ...cur };
  for (const key of KEYS) {
    if (!(key in p)) continue;
    const n = Number(p[key]);
    if (!Number.isFinite(n)) continue;
    next[key] = clampInt(n, STREAM_BUFFER_NUM_SPECS[key]);
  }
  setSetting(STREAM_BUFFER_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/** 恢复默认(清空记录 ⇒ 回落到默认值/旧 env 兜底)。供 UI「恢复默认」与测试复用。 */
export function resetStreamBufferSettings(): StreamBufferSettings {
  setSetting(STREAM_BUFFER_SETTINGS_KEY, "");
  return getStreamBufferSettings();
}

/** 旧 env(毫秒)兜底:仅当该字段从未在 UI 保存过时生效。 */
function legacyEnvMs(key: keyof StreamBufferSettings): number | null {
  const envName = STREAM_BUFFER_NUM_SPECS[key].legacyEnvMs;
  if (!envName) return null;
  const raw = process.env[envName];
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** 解析某字段的生效毫秒值:UI 保存值(秒×1000) > 旧 env(毫秒,仅未保存过) > 默认(秒×1000)。 */
function resolveMs(key: keyof StreamBufferSettings, saved: Record<string, unknown>): number {
  const spec = STREAM_BUFFER_NUM_SPECS[key];
  if (hasSavedField(saved, key)) return clampInt(Number(saved[key]), spec) * 1000;
  const env = legacyEnvMs(key);
  if (env !== null) return env;
  return spec.def * 1000;
}

/** 播放整曲缓冲(在线源)生效超时(毫秒)。WebDAV 不走本函数(固定 30s/120s)。 */
export function getPlaybackBufferTimeoutsMs(): { stallMs: number; deadlineMs: number } {
  const saved = readSaved();
  return {
    stallMs: resolveMs("playbackStallSec", saved),
    deadlineMs: resolveMs("playbackDeadlineSec", saved),
  };
}

/** 预取候选(在线源)生效超时(毫秒)。WebDAV 候选仍走 webdav 档(30s/120s)。 */
export function getPrefetchCandidateTimeoutsMs(): { stallMs: number; deadlineMs: number } {
  const saved = readSaved();
  return {
    stallMs: resolveMs("prefetchStallSec", saved),
    deadlineMs: resolveMs("prefetchDeadlineSec", saved),
  };
}

/**
 * 预取宽限等待(毫秒):预取任务总宽限,默认 120s。
 * 只用于预取链路(后台预取任务 / `/rest/stream?prefetch=1`),不影响普通播放的 8s/6s 有界等待。
 */
export function getPrefetchGraceMs(): number {
  const saved = readSaved();
  return resolveMs("prefetchGraceSec", saved);
}
