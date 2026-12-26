// ==================== Provider registries (lyrics / cover / metadata) ====================
//
// songloft's most valuable pattern: instead of hardcoding one lyrics/cover
// source, plugins REGISTER as providers and the host lazily iterates them,
// first-match-wins. Multiple providers can coexist (e.g. go-music-dl lyrics +
// a NetEase lyrics plugin) and the user toggles them independently in the
// admin Plugins page. See docs/RESEARCH-songloft-plugin-inspiration.md §1.2.
//
// Each provider receives a `host` context (never imports the backend) and
// returns structured data. Failures are recorded in the health tracker but
// never abort the loop — the next provider gets a chance.
//
// 2026-12-26 内容确定性判官全生命周期收口（P1–P3/C2/C4）：
//   - provider 命中结果必须带候选元数据证据 `match`（标题/歌手/专辑/时长/平台/得分）；
//     外置插件不返回证据 ⇒ 按未验证处理，直接跳过（不写盘/不落库/不返回）；
//   - 旧的宽松 lrcBelongsToSong 过滤已从本模块移除：判官链路通过 opts.validate* 注入
//     L1 统一判定；校验不通过则继续尝试下一个 provider（不再放行未验证候选）；
//   - 保留 searchLyrics/searchCover/searchMetadata 返回字符串/对象的旧签名（内部走带证据版本）。

import { getEnabledByCapability, getPluginConfigRaw } from "./registry.js";
import type { RegisteredPlugin } from "./registry.js";
import { createPluginHost, type PluginHost } from "./host.js";
import { recordSuccess, recordFailure, isCircuitOpen } from "./health.js";
import { getSetting } from "../services/settings.js";
import { lrcBelongsToSong } from "../services/lyricsMatch.js";
import type { LyricSongInput, ProviderMatchEvidence, SongMetadata } from "./types.js";
import { createLogger } from "../utils/logger.js";

const APP_VERSION = process.env.APP_VERSION || "dev";

/** 来源优先级设置的键前缀("lyrics" | "cover" | "metadata")。 */
export type ProviderPrefPrefix = "lyrics" | "cover" | "metadata";

const log = createLogger("cover");

// 2026-12-16(性能):每次能力调用都 createPluginHost(建 storage/comm/logger 闭包)。
// 按插件 id 复用 host,config 原始串变化(改配置/启停会改变 getPluginConfigRaw 结果)
// 时重建,保证 host.config 始终反映最新配置。
const hostCache = new Map<string, { raw: string; impl: any; host: PluginHost }>();

function hostFor(manifest: { id: string; permissions?: string[] }, impl: any): PluginHost {
  const raw = getPluginConfigRaw(manifest.id) ?? "{}";
  const cached = hostCache.get(manifest.id);
  if (cached && cached.raw === raw && cached.impl === impl) return cached.host;
  let cfg: Record<string, any> = {};
  try {
    cfg = JSON.parse(raw) || {};
  } catch {
    cfg = {};
  }
  const host = createPluginHost(manifest as any, cfg, APP_VERSION);
  hostCache.set(manifest.id, { raw, impl, host });
  return host;
}
export function hasLyricProvider(): boolean {
  return getEnabledByCapability("lyricProvider").length > 0;
}

/** Whether any enabled cover provider exists. */
export function hasCoverProvider(): boolean {
  return getEnabledByCapability("coverProvider").length > 0;
}

/**
 * 规范化优先级列表:仅保留非空字符串、trim、按值去重(保序)。非数组 → []。
 */
export function normalizeProviderPriority(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 读取某个能力的**有效**来源优先级(有序数组):
 *   - 新键 `<prefix>.providerPriority` 非空 → 直接用它;
 *   - 否则**兼容旧单源设置** `<prefix>.providerId`:有值则视作单源 [providerId](旧行为不丢);
 *   - 两者都空 → [](= 自动:全部启用 provider,注册顺序)。
 * @param prefix "lyrics" | "cover"
 */
export function getProviderPriority(prefix: ProviderPrefPrefix): string[] {
  const raw = getSetting(`${prefix}.providerPriority`, "");
  if (raw) {
    try {
      const list = normalizeProviderPriority(JSON.parse(raw));
      if (list.length > 0) return list;
    } catch { /* 非法 JSON → 回退 providerId */ }
  }
  const legacy = getSetting(`${prefix}.providerId`, "");
  return legacy ? [legacy] : [];
}

/**
 * 按来源优先级排序/筛选(播放来源优先级同款语义):
 *   - 新键 `<prefix>.providerPriority` 非空 → **严格按列表顺序**返回其中「存在于 all」
 *     的插件;未列出的不参与;指向不存在/未启用的插件 → 安全跳过。
 *   - 该键为空时**兼容旧单源** `<prefix>.providerId`:命中则只返回它(旧行为),
 *     未命中(插件被禁用/卸载)→ 回退全部启用项(旧行为:不因插件消失就没歌词)。
 *   - 两者都空 → 全部启用(注册顺序 first-match-wins)。
 * 核心始终只按 capability + 用户配置排序,绝不写死插件名。
 * @param all 已按 capability 过滤并启用排序的插件列表
 * @param prefix "lyrics" | "cover"
 */
export function filterProvidersByPreference(
  all: RegisteredPlugin[],
  prefix: ProviderPrefPrefix,
): RegisteredPlugin[] {
  if (all.length === 0) return all;

  // 新协议:有序优先级列表(严格)。
  const raw = getSetting(`${prefix}.providerPriority`, "");
  if (raw) {
    let priority: string[] = [];
    try { priority = normalizeProviderPriority(JSON.parse(raw)); } catch { priority = []; }
    if (priority.length > 0) {
      const byId = new Map(all.map((p) => [p.manifest.id, p]));
      const ordered: RegisteredPlugin[] = [];
      for (const id of priority) {
        const picked = byId.get(id);
        if (!picked) continue; // 不存在/未启用 → 跳过该条,继续下一项
        ordered.push(picked);
        byId.delete(id); // 去重(列表已规范化,这里防御性)
      }
      return ordered;
    }
  }

  // 兼容旧单源 providerId(未迁移的安装):命中只用它;未命中回退全部。
  const legacy = getSetting(`${prefix}.providerId`, "");
  if (!legacy) return all;
  const picked = all.filter((p) => p.manifest.id === legacy);
  return picked.length > 0 ? picked : all;
}

/**
 * 命中回调与判官校验选项（P2）：
 *   - onMatch 第三参带出命中候选的元数据证据；
 *   - validateLyrics / validateCover / validateMetadata 由判官链路注入统一 L1 判定：
 *     返回 false 则跳过该候选继续尝试下一个 provider（不再在 providers 内做宽松放行）。
 */
export interface ProviderMatchOptions {
  onMatch?: (providerId: string, builtin: boolean, evidence?: ProviderMatchEvidence) => void;
  validateLyrics?: (text: string, evidence: ProviderMatchEvidence, providerId: string) => boolean;
  validateCover?: (url: string, evidence: ProviderMatchEvidence, providerId: string) => boolean;
  validateMetadata?: (meta: SongMetadata, evidence: ProviderMatchEvidence, providerId: string) => boolean;
}

/** 规范化候选元数据证据；缺关键字段/非对象返回 null（按未验证处理）。 */
export function normalizeProviderEvidence(raw: unknown): ProviderMatchEvidence | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const out: ProviderMatchEvidence = {};
  const str = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t || undefined;
  };
  const title = str(e.title);
  const artist = str(e.artist);
  const album = str(e.album);
  if (title) out.title = title;
  if (artist) out.artist = artist;
  if (album) out.album = album;
  const dur = Number(e.durationSec ?? e.duration);
  if (Number.isFinite(dur) && dur > 0) out.durationSec = dur;
  const platform = str(e.platform);
  if (platform) out.platform = platform;
  const score = Number(e.score);
  if (Number.isFinite(score)) out.score = score;
  const url = str(e.url);
  if (url) out.url = url;
  // 至少要有标题/歌手/专辑/时长之一，否则视为空证据（未验证）。
  if (!out.title && !out.artist && !out.album && !out.durationSec) return null;
  return out;
}

export interface LyricsWithEvidence {
  text: string;
  match: ProviderMatchEvidence;
  providerId: string;
  builtin: boolean;
}

/**
 * 元数据（歌词/封面）provider 单源等待预算。
 * 某些源（如在线标签聚合）可能 >1.5s 才返回甚至卡住；若不设单源预算，
 * 会拖死整条按需请求，后面的快速源（如 go-music-dl 直连 URL）永远轮不到。
 * 超时后跳过该源继续下一个；音频判官链路（注入 validate*）不受此预算影响。
 */
const METADATA_PROVIDER_TIMEOUT_MS = 10_000;
const PROVIDER_TIMEOUT = Symbol("provider-timeout");

async function awaitProviderWithTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof PROVIDER_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof PROVIDER_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(PROVIDER_TIMEOUT), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Search lyrics across enabled lyric providers (first-match-wins), honoring the
 * user's `lyrics.providerPriority` order (falls back to legacy `lyrics.providerId`).
 * 返回文本 + 候选元数据证据；无证据的 provider 结果按未验证跳过。
 */
export async function searchLyricsWithEvidence(
  song: LyricSongInput,
  opts?: ProviderMatchOptions,
): Promise<LyricsWithEvidence | null> {
  const providers = filterProvidersByPreference(getEnabledByCapability("lyricProvider"), "lyrics");
  for (const { manifest, impl } of providers) {
    if (typeof impl?.searchLyrics !== "function") continue;
    if (isCircuitOpen(manifest.id)) {
      log.debug(`provider ${manifest.id} 连续失败熔断中,本次跳过`);
      continue;
    }
    const host = hostFor(manifest, impl);
    try {
      const metadataMode = !opts?.validateLyrics;
      const r = metadataMode
        ? await awaitProviderWithTimeout(impl.searchLyrics(host, song), METADATA_PROVIDER_TIMEOUT_MS)
        : await impl.searchLyrics(host, song);
      if (r === PROVIDER_TIMEOUT) {
        log.debug(`provider ${manifest.id} 元数据搜索超时(>${METADATA_PROVIDER_TIMEOUT_MS}ms),跳过继续下一个源`);
        continue;
      }
      const text = r ? r.lrc || r.text || "" : "";
      if (text) {
        const evidence = normalizeProviderEvidence(r?.match);
        // 判官校验（音频下载/播放链路）：必须带证据并通过注入的校验器。
        // 未注入校验器时（歌词按需/批量/标签修复等元数据链路）恢复旧的归属闸门，
        // 不要求 provider 返回证据，避免把无证据的合法歌词源整体跳过。
        if (opts?.validateLyrics) {
          if (!evidence) {
            log.debug(`provider ${manifest.id} 返回歌词但未带候选元数据证据，按未验证跳过`);
            continue;
          }
          if (!opts.validateLyrics(text, evidence, manifest.id)) {
            log.debug(`provider ${manifest.id} 歌词未通过判官校验，继续下一个源`);
            continue;
          }
        } else if (!lrcBelongsToSong(text, song)) {
          log.debug(`provider ${manifest.id} 返回的歌词不可用(归属或内容不符),继续下一个源`);
          continue;
        }
        recordSuccess(manifest.id);
        opts?.onMatch?.(manifest.id, manifest.builtinTagSource === true, evidence ?? undefined);
        return { text, match: evidence ?? {}, providerId: manifest.id, builtin: manifest.builtinTagSource === true };
      }
      // Provider responded but had nothing for this song — keep trying others.
    } catch (e: any) {
      recordFailure(manifest.id, e?.message || String(e));
      log.error(`provider ${manifest.id} failed`, { err: e?.message || e });
    }
  }
  return null;
}

/**
 * Search lyrics across enabled lyric providers (first-match-wins), honoring the
 * user's `lyrics.providerPriority` order (falls back to legacy `lyrics.providerId`).
 * @returns LRC/plain lyric text, or null if no provider could supply it.
 */
export async function searchLyrics(song: LyricSongInput, opts?: ProviderMatchOptions): Promise<string | null> {
  const r = await searchLyricsWithEvidence(song, opts);
  return r ? r.text : null;
}

export interface CoverWithEvidence {
  url: string;
  match: ProviderMatchEvidence;
  providerId: string;
  builtin: boolean;
}

/**
 * Search cover art across enabled cover providers (first-match-wins), honoring the
 * user's `cover.providerPriority` order (falls back to legacy `cover.providerId`).
 * 返回 URL + 候选元数据证据；无证据按未验证跳过。
 */
export async function searchCoverWithEvidence(
  song: LyricSongInput,
  opts?: ProviderMatchOptions,
): Promise<CoverWithEvidence | null> {
  const providers = filterProvidersByPreference(getEnabledByCapability("coverProvider"), "cover");
  for (const { manifest, impl } of providers) {
    if (typeof impl?.searchCover !== "function") continue;
    if (isCircuitOpen(manifest.id)) {
      log.debug(`provider ${manifest.id} 连续失败熔断中,本次跳过`);
      continue;
    }
    const host = hostFor(manifest, impl);
    try {
      const metadataMode = !opts?.validateCover;
      const r = metadataMode
        ? await awaitProviderWithTimeout(impl.searchCover(host, song), METADATA_PROVIDER_TIMEOUT_MS)
        : await impl.searchCover(host, song);
      if (r === PROVIDER_TIMEOUT) {
        log.debug(`provider ${manifest.id} 封面搜索超时(>${METADATA_PROVIDER_TIMEOUT_MS}ms),跳过继续下一个源`);
        continue;
      }
      if (r && r.url) {
        const evidence = normalizeProviderEvidence(r.match);
        // 判官校验（音频下载/播放链路）：必须带证据并通过注入的校验器。
        // 未注入校验器时（封面按需/批量/标签修复等元数据链路）恢复旧行为，
        // 不要求 provider 返回证据，避免封面源被整体跳过。
        if (opts?.validateCover) {
          if (!evidence) {
            log.debug(`provider ${manifest.id} 返回封面但未带候选元数据证据，按未验证跳过`);
            continue;
          }
          if (!opts.validateCover(r.url, evidence, manifest.id)) {
            log.debug(`provider ${manifest.id} 封面未通过判官校验，继续下一个源`);
            continue;
          }
        }
        recordSuccess(manifest.id);
        opts?.onMatch?.(manifest.id, manifest.builtinTagSource === true, evidence ?? undefined);
        return { url: r.url, match: evidence ?? {}, providerId: manifest.id, builtin: manifest.builtinTagSource === true };
      }
    } catch (e: any) {
      recordFailure(manifest.id, e?.message || String(e));
      log.error(`provider ${manifest.id} failed`, { err: e?.message || e });
    }
  }
  return null;
}

/**
 * Search cover art across enabled cover providers (first-match-wins), honoring the
 * user's `cover.providerPriority` order (falls back to legacy `cover.providerId`).
 * @returns a cover URL, or null if no provider could supply it.
 */
export async function searchCover(song: LyricSongInput, opts?: ProviderMatchOptions): Promise<string | null> {
  const r = await searchCoverWithEvidence(song, opts);
  return r ? r.url : null;
}

export interface MetadataWithEvidence {
  metadata: SongMetadata;
  match: ProviderMatchEvidence;
  providerId: string;
  builtin: boolean;
}

/**
 * Search full tag metadata across enabled metadata providers (first-match-wins),
 * honoring the user's `metadata.providerPriority` order (falls back to legacy
 * `metadata.providerId`). 返回元数据 + 候选证据（插件未给 match 时用其标题/歌手/专辑/时长组装）。
 */
export async function searchMetadataWithEvidence(
  song: LyricSongInput,
  opts?: ProviderMatchOptions,
): Promise<MetadataWithEvidence | null> {
  const providers = filterProvidersByPreference(getEnabledByCapability("metadataProvider"), "metadata");
  for (const { manifest, impl } of providers) {
    if (typeof impl?.searchMetadata !== "function") continue;
    if (isCircuitOpen(manifest.id)) {
      log.debug(`provider ${manifest.id} 连续失败熔断中,本次跳过`);
      continue;
    }
    const host = hostFor(manifest, impl);
    try {
      const r = await impl.searchMetadata(host, song);
      if (r && typeof r === "object" && Object.keys(r).length > 0) {
        const meta = r as SongMetadata;
        const evidence =
          normalizeProviderEvidence(meta.match) ??
          normalizeProviderEvidence({
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            durationSec: meta.duration,
            platform: meta.platform,
            score: (meta as any).score,
            url: (meta as any).url,
          });
        if (!evidence) {
          log.debug(`provider ${manifest.id} 返回元数据但缺少可核实证据，按未验证跳过`);
          continue;
        }
        if (opts?.validateMetadata && !opts.validateMetadata(meta, evidence, manifest.id)) {
          log.debug(`provider ${manifest.id} 元数据未通过判官校验，继续下一个源`);
          continue;
        }
        recordSuccess(manifest.id);
        opts?.onMatch?.(manifest.id, manifest.builtinTagSource === true, evidence);
        return { metadata: { ...meta, match: evidence }, match: evidence, providerId: manifest.id, builtin: manifest.builtinTagSource === true };
      }
      // Provider responded but had nothing for this song — keep trying others.
    } catch (e: any) {
      recordFailure(manifest.id, e?.message || String(e));
      log.error(`provider ${manifest.id} failed`, { err: e?.message || e });
    }
  }
  return null;
}

/**
 * Search full tag metadata across enabled metadata providers (first-match-wins),
 * honoring the user's `metadata.providerPriority` order (falls back to legacy
 * `metadata.providerId`).
 * @returns the matched SongMetadata (含 match 证据), or null if no provider could supply it.
 */
export async function searchMetadata(song: LyricSongInput, opts?: ProviderMatchOptions): Promise<SongMetadata | null> {
  const r = await searchMetadataWithEvidence(song, opts);
  return r ? r.metadata : null;
}

/**
 * 专辑多平台一致判定(first-match-wins,按 `metadata.providerPriority` 顺序)。
 *
 * 只在专辑值「无法自证」(空 / 占位 / 纯符号)时调用:实现方应并发查多个平台,
 * **至少 2 个不同平台**报同一专辑名才返回;否则返回 null,由调用方决定回退策略。
 * @returns `{ album, platforms }` 或 null(无一致结果)。
 */
export async function searchAlbumConsensus(
  song: LyricSongInput,
  opts?: ProviderMatchOptions,
): Promise<{ album: string; platforms: string[] } | null> {
  const providers = filterProvidersByPreference(getEnabledByCapability("metadataProvider"), "metadata");
  for (const { manifest, impl } of providers) {
    if (typeof impl?.searchAlbumConsensus !== "function") continue;
    if (isCircuitOpen(manifest.id)) {
      log.debug(`provider ${manifest.id} 连续失败熔断中,本次跳过`);
      continue;
    }
    const host = hostFor(manifest, impl);
    try {
      const r = await impl.searchAlbumConsensus(host, song);
      if (r && r.album) {
        recordSuccess(manifest.id);
        opts?.onMatch?.(manifest.id, manifest.builtinTagSource === true);
        return r;
      }
    } catch (e: any) {
      recordFailure(manifest.id, e?.message || String(e));
      log.error(`provider ${manifest.id} failed`, { err: e?.message || e });
    }
  }
  return null;
}
