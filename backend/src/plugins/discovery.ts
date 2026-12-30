// ==================== External (drop-in) plugin discovery ====================
//
// Phase 3: at boot, scan `<data>/plugins/<id>/index.js`, dynamically import each
// one, validate its manifest, check the app-version floor, and register it into
// the same runtime registry the built-ins use. From that point on the core treats
// an external plugin exactly like a built-in — no special-casing anywhere.
//
// Safety boundaries:
//   - path whitelist: only `<data>/plugins/<id>/index.js` is importable; a plugin
//     can NEVER escape that directory (path-traversal guard in safeResolve()).
//   - manifest validation: id / type / capabilities / configSchema must be well
//     formed or the plugin is skipped (never throws, never halts boot).
//   - minAppVersion: a plugin requiring a newer app is skipped with a warning.
//   - id collision: a built-in (or already-discovered) id wins; the duplicate is
//     skipped so an external file can't shadow a first-party plugin.

import fs from "fs";
import os from "os";
import path from "path";
import { execFile, spawn } from "child_process";
import dgram from "dgram";
import net from "net";
import WebSocket from "ws";
import { and, eq, like, or } from "drizzle-orm";
import { getDataDir } from "../utils/env.js";
import { db, sqlite } from "../db/index.js";
import { songs } from "../db/schema.js";
import { registerPlugin, getPlugin, getPluginImpl, getPluginConfig, getPluginConfigRaw, getEnabledByCapability } from "./registry.js";
import { seedPluginRows } from "./builtins.js";
import { validatePermissions } from "./host.js";
import { createPluginCrypto } from "./pluginCrypto.js";
import { systemOwnerId } from "../services/plugin/shared.js";
import { isStreamSourceAllowed } from "../services/source/online/streamSourcePriority.js";
import { enqueueAutoMatchJob } from "../services/smartShuffle/autoMatchQueue.js";
import { cacheRemoteCover, firstPlayableCoverFile } from "../services/playlistCover.js";
import {
  loadSandboxedPlugin, type SandboxedPlugin, getSandboxModule, markSandboxModulePoisoned,
  CAP_METHODS,
  pluginMethodNames, isSyncPluginMethod,
} from "./sandbox.js";
import { makeScopedStorage } from "./storage.js";
import { matchSongsToLibrary } from "../services/plugin/libraryMatch.js";
import { deletePlaylistCascade } from "../services/playlistDelete.js";
import { applyPluginPlaylistWritePolicy, listPluginManagedPlaylists, PLAYLIST_POLICY_VALUES } from "../services/smartShuffle/playlistGateway.js";
import { createComm } from "./comm.js";
import { upsertPluginNotice, clearPluginNotice } from "./notices.js";
import { proxyFetch } from "../services/proxy.js";
import {
  PLUGIN_TYPES,
  PLUGIN_CAPABILITIES,
  BUILTIN_ONLY_TYPES,
  BUILTIN_ONLY_CAPABILITIES,
  CONFIG_FIELD_TYPES,
  type PluginManifest,
  type PluginType,
  type PluginCapability,
} from "./types.js";
import { importOnlineSongs } from "../services/source/online/service.js";
import { passesImportGate } from "../services/source/online/importGate.js";
import { isSearchNegativeCached, markSearchNegative, clearSearchNegativeCache } from "../services/source/online/searchNegativeCache.js";
import { createLogger, isBatchChildProcess } from "../utils/logger.js";
import { isBackgroundTask } from "../utils/backgroundTaskContext.js";
import { checkOutboundUrlAllowed, checkOutboundHostAllowed, guardedFetch } from "../utils/ssrf.js";
import { currentFetchConfig } from "../services/fetch/configStore.js";
import { derivePermissions } from "./permissionDerivation.js";
import { checkManifestContract, effectivePermissions, checkCapabilityConsistency } from "./manifestConsistency.js";
import { validateCron } from "../utils/cron.js";
import { validatePluginLimits } from "./sandbox.js";

// 能力→权限推导表已下沉到 permissionDerivation.ts(与 manifestConsistency.ts 共用);
// discovery 仍导出 derivePermissions 保持既有引用不变。
export { derivePermissions };

// 外置插件可用的类型/能力 = 单一清单(types.ts PLUGIN_TYPES / PLUGIN_CAPABILITIES)
// 去掉「内置专用」项;一致性由 tests/plugins/manifestLists.test.ts 钉死。
const VALID_TYPES: readonly PluginType[] = PLUGIN_TYPES.filter((t) => !BUILTIN_ONLY_TYPES.includes(t));
const VALID_CAPS: readonly PluginCapability[] = PLUGIN_CAPABILITIES.filter(
  (c) => !BUILTIN_ONLY_CAPABILITIES.includes(c),
);
const VALID_CONFIG_FIELD_TYPES = new Set<string>(CONFIG_FIELD_TYPES);

// 权限口径(开放第三方生态 = 用户自担信任、系统守边界):
//   - plugin.json 是唯一授权契约(展示给用户看的清单即实际能用的权限);
//   - index.js 的 capabilities 必须与 plugin.json 一致,permissions 不得超出
//     plugin.json 声明 ∪ 能力推导权限 —— 越界在加载期拒绝(checkManifestContract);
//   - 能力推导(derivePermissions,见 permissionDerivation.ts)仍自动补齐必需权限,
//     解决「漏写 net 导致搜索/歌词静默失效」的 P0 问题;
//   - 无 plugin.json 的裸目录插件允许加载,但 manifest.declaredIn = "index.js",
//     插件页据实标注「未提供 plugin.json」。
const log = createLogger("auto-match");

// 宿主 HTTP 429 指标(2026-12-24):按 pluginId + host 聚合,供日志收敛/排查/测试读取。
// 只做进程内聚合,不新增外部依赖;日志只打「首次 429 / 退避升级 / 恢复」三个状态转移。
export interface PluginHttp429Stat {
  pluginId: string;
  host: string;
  rateLimited: number;
  suppressedLogs: number;
  cooldownFastFails: number;
  recovered: number;
  strikes: number;
  until: number;
}
const pluginHttp429Metrics = new Map<string, PluginHttp429Stat>();

function http429Stat(pluginId: string, host: string): PluginHttp429Stat {
  const key = `${pluginId}|${host}`;
  let s = pluginHttp429Metrics.get(key);
  if (!s) {
    s = { pluginId, host, rateLimited: 0, suppressedLogs: 0, cooldownFastFails: 0, recovered: 0, strikes: 0, until: 0 };
    pluginHttp429Metrics.set(key, s);
  }
  return s;
}

/** 读取当前进程内宿主 HTTP 429 聚合指标(测试/诊断用)。 */
export function getPluginHttp429Stats(): PluginHttp429Stat[] {
  return Array.from(pluginHttp429Metrics.values()).map((s) => ({ ...s }));
}

/** 清空指标(测试隔离用)。 */
export function _resetPluginHttp429StatsForTest(): void {
  pluginHttp429Metrics.clear();
}
const pluginLogs = new Map<string, ReturnType<typeof createLogger>>();
function pluginLog(id: string): ReturnType<typeof createLogger> {
  let l = pluginLogs.get(id);
  if (!l) { l = createLogger(`PLUGIN:${id}`); pluginLogs.set(id, l); }
  return l;
}

/** 插件出网守卫的信任表来源:「允许本项目访问的内网服务」= fetch.config.ssrfTrustedHosts。
 *  与核心下载器共用同一份设置;读取失败/表未就绪按空表处理(从严,只放行公网)。
 *  host.http / host.net / host.ws 三处统一用它,未授权内网一律拦截。 */
function pluginTrustedHosts(): string[] {
  try {
    const cfg = currentFetchConfig();
    return Array.isArray(cfg.ssrfTrustedHosts) ? cfg.ssrfTrustedHosts : [];
  } catch {
    return [];
  }
}

function outboundBlockedError(reason?: string): string {
  return `插件出网被内网访问守卫拦截: ${reason || "目标地址不可访问"}`;
}
/** 已加载外置插件的沙箱实例(id → SandboxedPlugin),热重载/卸载时 dispose。 */
export const pluginSandboxes = new Map<string, SandboxedPlugin>();

// ==================== 外置插件懒加载 ====================
//
// 根因(240 内存快照,4.12.20):开机 `discoverExternalPlugins` 会对 data/plugins
// 下**每一个**外置插件立刻建 QuickJS 运行时、eval 整份 index.js、调 create(),
// 哪怕这个插件本次开机根本不会被调用(榜单类插件只在「刷新/每日任务」用一次,
// playlist-cleaner 这类 longRunning 插件还会顺手拉起一条 worker 线程)。
// 实测 11 个外置插件里只有 go-music-dl / lx-source 的 streamUrl 是「同步契约」
// (由核心同步取值),其余 9 个的能力全是异步方法 —— 完全可以推迟到首次调用。
//
// 因此:发现阶段只解析 plugin.json + 建好宿主 env(纯闭包,不碰 QuickJS),登记
// manifest 与一个**懒加载门面**(方法调用时才 ensurePluginLoaded);沙箱实例、
// index.js 求值、create()、worker 线程全部推迟到第一次真正调用该插件的能力。
//
// 同步契约(streamUrl/lyricUrl/canHandle/canHandleFile)不能返回 Promise,
// 声明了这些方法的插件仍然开机就绪,语义与改造前完全一致。
interface ExternalPluginRecord {
  /** 最终注册 id(= manifest.id,延迟加载成功后回填)。 */
  id: string;
  dir: string;
  file: string;
  /** plugin.json(权威 manifest;缺失时不允许懒加载)。 */
  expected?: PluginManifest;
  /** 宿主 env(闭包,不占沙箱内存)。 */
  env: any;
  initialPerms: string[];
  appVersion: string;
  lazy: boolean;
  loaded: boolean;
  loading: Promise<void> | null;
  /** 懒加载门面要暴露的方法名(已剔除同步方法)。 */
  methods: string[];
  /** 稳定门面:注册表里始终是它,方法内部再取真实 impl。 */
  facade?: any;
  /** 真实实现(未加载/空闲驱逐后为 undefined)。 */
  impl?: any;
  /** 真实沙箱实例(空闲驱逐时 dispose)。 */
  sandbox?: SandboxedPlugin;
  /** 最近一次能力调用结束时间(空闲驱逐判定)。 */
  lastUsedAt: number;
}

/** 外置插件登记表(manifest.id → 记录);ensurePluginLoaded / 删除插件都要用。 */
const externalPlugins = new Map<string, ExternalPluginRecord>();

/** 曾经由外置插件占用的 id(含懒加载门面)。用来区分「注册表里的是自己的门面」
 *  与「内置插件」——前者允许在首次加载/热重载时被真实 impl 替换,后者永远不可遮蔽。 */
const externalOwnedIds = new Set<string>();

/** 按插件 id 统计在途调用数。不能记在 record 上:热重载会换 record,而服务里缓存
 *  的旧门面仍然持有旧 record,计数会错位(旧门面在用、新 record 却是 0 → 被误驱逐)。 */
const inflightById = new Map<string, number>();

/** 删除插件时同步清掉登记表(否则同 id 重装后 ensure 会命中已删除目录的旧记录)。 */
export function forgetExternalPlugin(id: string): void {
  const rec = externalPlugins.get(String(id));
  if (!rec) return;
  if (rec.impl) {
    try { pluginSandboxes.get(rec.id)?.dispose(); } catch { /* ignore */ }
    pluginSandboxes.delete(rec.id);
  }
  externalPlugins.delete(String(id));
  externalOwnedIds.delete(String(id));
  inflightById.delete(String(id));
}

/** 懒加载门面:方法被调用时才建沙箱,再转给真实 impl。
 *  未实现的方法返回 undefined(插件缺方法时核心一律按「没有结果」兜底,
 *  这也与 makeImpl 不暴露该方法时的可观测行为一致)。
 *  注意:这里**不挂 health**。health 只由插件页主动 ping,若门面暴露它,
 *  一次打开插件页就会把全部懒插件拉起来,懒加载等于白做;未加载插件的健康度
 *  回落到 plugin_health 表的被动观测记录(首次真实调用后即有)。
 *
 *  门面是**稳定对象**:注册表里始终保存它,所以空闲驱逐把沙箱 dispose 掉之后,
 *  之前被各处缓存的 impl 引用依然有效,下次调用会自动重建沙箱(见 ensurePluginLoaded)。
 *  每次调用都会累计 inflight / lastUsedAt,空闲驱逐只在 inflight=0 且闲置超阈值时生效。 */
function makeFacadeMethod(rec: ExternalPluginRecord, m: string): (...args: any[]) => Promise<any> {
  // 固定 id:门面可能在热重载后成为「旧门面」,但 id 不变,计数与时间戳始终记在 id 上。
  const id = rec.id;
  return async (...args: any[]) => {
    inflightById.set(id, (inflightById.get(id) ?? 0) + 1);
    try {
      const real = await ensurePluginLoaded(id);
      const fn = real?.[m];
      if (typeof fn !== "function") return undefined;
      return await fn(...args);
    } finally {
      const left = (inflightById.get(id) ?? 1) - 1;
      if (left > 0) inflightById.set(id, left); else inflightById.delete(id);
      const cur = externalPlugins.get(id) ?? rec;
      cur.lastUsedAt = Date.now();
    }
  };
}

function makeLazyImpl(rec: ExternalPluginRecord): any {
  const impl: any = {};
  for (const m of rec.methods) impl[m] = makeFacadeMethod(rec, m);
  return impl;
}

/** 确保某个外置插件已加载(首次调用/热重载后调用时触发)。
 *  内置插件或未知 id 直接回 registry 里的 impl,不抛错。 */
export async function ensurePluginLoaded(id: string): Promise<any> {
  const rec = externalPlugins.get(String(id));
  if (!rec) return getPluginImpl(id);
  if (rec.loaded) return rec.impl;
  if (!rec.loading) {
    rec.loading = (async () => {
      try {
        // 记录可能在等待期间被热重载替换/删除:此时放弃本次加载,避免旧代码覆盖新登记。
        if (externalPlugins.get(rec.id) !== rec) return;
        const code = fs.readFileSync(rec.file, "utf8");
        const { sandbox, impl } = await loadSandboxedPlugin(rec.id, code, rec.env, rec.expected);
        await finishExternalLoad(rec, sandbox, impl, false, true);
      } catch (e: any) {
        log.warn(`[PLUGIN] 懒加载外置插件 ${rec.id} 失败: ${e?.message || e}`);
      } finally {
        rec.loading = null;
      }
    })();
  }
  const p = rec.loading;
  await p;
  return rec.impl;
}

/** 外置插件空闲驱逐阈值:闲置超过该时长且无在途调用 → dispose 沙箱、回退到门面,
 *  下次调用自动重建。只作用于懒加载插件:同步契约插件(streamUrl 等)必须常驻,
 *  否则核心同步取值会拿到 undefined。可用 MF_PLUGIN_IDLE_EVICT_MS 覆盖(最小 60s)。 */
export const PLUGIN_IDLE_EVICT_MS = Math.max(
  60_000,
  Number(process.env.MF_PLUGIN_IDLE_EVICT_MS) || 10 * 60 * 1000,
);

/** 扫描并驱逐空闲插件,返回本次被驱逐的 id(供运维观测与测试)。
 *  三条保护:只在懒加载插件上生效、加载中/有在途调用一律跳过、dispose 失败不影响其它插件。 */
export function sweepIdlePlugins(now = Date.now()): string[] {
  const evicted: string[] = [];
  for (const rec of externalPlugins.values()) {
    if (!rec.lazy || !rec.loaded || rec.loading) continue;
    if ((inflightById.get(rec.id) ?? 0) > 0) continue;
    if (now - rec.lastUsedAt < PLUGIN_IDLE_EVICT_MS) continue;
    const sb = rec.sandbox ?? pluginSandboxes.get(rec.id);
    try { sb?.dispose(); } catch { /* ignore */ }
    pluginSandboxes.delete(rec.id);
    rec.sandbox = undefined;
    rec.impl = undefined;
    rec.loaded = false;
    evicted.push(rec.id);
    log.info(`[PLUGIN] 空闲驱逐 ${rec.id}: 已释放沙箱(闲置 ${Math.round((now - rec.lastUsedAt) / 1000)}s)`);
  }
  return evicted;
}

let idleSweepTimer: ReturnType<typeof setInterval> | null = null;

/** 启动空闲驱逐定时器(只在主进程调用;unref,不阻止进程退出)。 */
export function startPluginIdleSweeper(intervalMs = 60_000): void {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    try { sweepIdlePlugins(); } catch { /* ignore */ }
  }, Math.max(5_000, intervalMs));
  idleSweepTimer.unref?.();
  log.info(
    `[PLUGIN] 空闲驱逐已启用:闲置 > ${Math.round(PLUGIN_IDLE_EVICT_MS / 1000)}s 且无在途调用时释放沙箱`,
  );
}

/** 沙箱创建成功后的收尾:manifest 合并/权限推导/校验/冲突处理/注册。
 *  返回 false 表示该插件被跳过(调用方不计入 loaded)。 */
async function finishExternalLoad(
  rec: ExternalPluginRecord,
  sandbox: SandboxedPlugin,
  impl: any,
  reload: boolean,
  replaceSelf = false,
): Promise<boolean> {
  const env = rec.env;
  try {
    const manifest: PluginManifest = sandbox.manifest;
    const expectedManifest = rec.expected;
    const appVersion = rec.appVersion;
    // 权威契约:plugin.json 存在时,index.js 的 capabilities 必须一致、permissions
    // 不得越界(否则「展示权限」失真)。越界直接拒绝加载,不做静默并集扩权。
    if (expectedManifest) {
      const contractErr = checkManifestContract(expectedManifest, manifest);
      if (contractErr) {
        sandbox.dispose();
        log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: ${contractErr}`);
        return false;
      }
    }
    // plugin.json 的 schedules 声明优先于 index.js(让外置插件无需改 index.js
    // 就能在 plugin.json 里声明定时开关能力)。index.js 未声明时用 plugin.json 的。
    if (manifest.schedules === undefined && expectedManifest?.schedules !== undefined) {
      manifest.schedules = expectedManifest.schedules;
    }
    // plugin.json 的 jobs 声明优先于 index.js(同 schedules 口径:外置插件无需改
    // index.js 就能在 plugin.json 里声明 cron 定时任务);index.js 未声明时用 plugin.json 的。
    if (manifest.jobs === undefined && expectedManifest?.jobs !== undefined) {
      manifest.jobs = expectedManifest.jobs;
    }
    // 生效权限 = 权威声明 ∪ 能力推导(plugin.json 为唯一权威;裸目录以 index.js 为权威)。
    // 展示清单(manifest.permissions)与沙箱实际 env.permissions 保持同一份值,
    // 不并入 index.js 的额外声明 —— 「页面看到的权限」永远等于「实际能用的权限」。
    const authority = expectedManifest ?? manifest;
    const effective = effectivePermissions(authority);
    env.permissions = effective;
    manifest.permissions = effective;
    manifest.declaredIn = expectedManifest ? "plugin.json" : "index.js";
    if (Array.isArray(authority.capabilities)) manifest.capabilities = authority.capabilities;
    const added = effective.filter((p) => !(authority.permissions ?? []).includes(p));
    if (added.length) {
      log.warn(`[PLUGIN] ${rec.id}: 按能力/类型推导自动补齐权限: ${added.join(",")}`);
    }
    const reason = validateManifest(manifest);
    if (reason) { sandbox.dispose(); log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: ${reason}`); return false; }
    if (!impl || typeof impl !== "object") {
      sandbox.dispose();
      log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: create() 未返回 impl 对象`);
      return false;
    }

    // 能力↔方法↔权限一致性 fail-fast(2026-12-29):声明能力却无对应实现、或能力所需
    // 权限未被生效权限覆盖 → 拒绝加载(调用时必然失败);方法未声明对应能力 → 仅告警。
    try {
      const capCheck = checkCapabilityConsistency(manifest, sandbox.presentMethods(), CAP_METHODS);
      for (const w of capCheck.warnings) log.warn(`[PLUGIN] ${rec.id}: ${w}`);
      if (capCheck.errors.length > 0) {
        sandbox.dispose();
        log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: ${capCheck.errors.join("; ")}`);
        return false;
      }
    } catch { /* 静态核对异常不阻塞加载 */ }    if (getPlugin(manifest.id) && !reload && !replaceSelf) {
      sandbox.dispose();
      log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: 与已注册插件 id 冲突`);
      return false;
    }
    // 允许覆盖自己的门面/旧沙箱,但**内置插件永远不可被外置插件遮蔽**。
    if ((reload || replaceSelf) && getPlugin(manifest.id) && !externalOwnedIds.has(manifest.id)) {
      sandbox.dispose();
      log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: 与内置插件 id 冲突,不可覆盖`);
      return false;
    }
    if (reload || replaceSelf) {
      const existingSandbox = pluginSandboxes.get(manifest.id);
      if (existingSandbox) {
        try { existingSandbox.dispose(); } catch { /* ignore */ }
        pluginSandboxes.delete(manifest.id);
      }
    }
    if (!isAppVersionCompatible(manifest, appVersion)) {
      sandbox.dispose();
      log.warn(`[PLUGIN] 跳过外置插件 ${rec.id}: 需要 App >= ${manifest.minAppVersion}, 当前 ${appVersion}`);
      return false;
    }
    rec.id = manifest.id;
    rec.impl = impl;
    rec.sandbox = sandbox;
    rec.loaded = true;
    rec.loading = null;
    rec.lastUsedAt = Date.now();
    // 懒加载插件:注册表里**始终**是稳定门面(而不是真实 impl),这样空闲驱逐
    // dispose 沙箱后,各服务缓存的 impl 引用仍然有效,下次调用自动重建。
    // index.js 里实现了但 manifest 未声明的方法也并入门面,避免首载后能力缺角。
    if (rec.lazy) {
      if (!rec.facade) rec.facade = makeLazyImpl(rec);
      for (const m of Object.keys(impl)) {
        if (typeof (impl as any)[m] !== "function") continue;
        if (isSyncPluginMethod(m) || rec.methods.includes(m)) continue;
        rec.methods.push(m);
        rec.facade[m] = makeFacadeMethod(rec, m);
      }
    }
    registerPlugin(manifest, rec.lazy ? rec.facade : impl);
    pluginSandboxes.set(manifest.id, sandbox);
    externalOwnedIds.add(manifest.id);
    externalPlugins.set(manifest.id, rec);
    (isBatchChildProcess() ? log.debug : log.info)(
      `[PLUGIN] 已加载外置插件 ${rec.id} (${manifest.type}, ${manifest.capabilities.join("/")}) [沙箱]`,
    );
    return true;
  } catch (e: any) {
    try { sandbox.dispose(); } catch { /* ignore */ }
    log.warn(`[PLUGIN] 加载外置插件 ${rec.id} 失败: ${e?.message || e}`);
    return false;
  }
}

/** 本机 IPv4 地址(非回环),供 host.plugin.getNetworkAddresses 使用。 */
function getNetworkAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const it of list || []) {
      if (it.family === "IPv4" && !it.internal) out.push(it.address);
    }
  }
  return out;
}

/** songs 表 → 沙箱插件可见的脱敏视图(不含 path/streamHeaders/sourceData 等内部字段)。 */
function toPluginSong(s: any): any {
  return {
    id: s.id,
    title: s.title,
    artist: s.artist || "",
    album: s.album || "",
    duration: s.duration || 0,
    coverArt: s.coverArt || "",
    playCount: s.playCount || 0,
    genre: s.genre || "",
    track: s.track || 0,
    type: s.type || "local",
  };
}

/** 插件私有数据目录名:`<插件目录>/files`,也是 host.fs 的唯一可写根(见 makeFsApi)。
 *  抽出为常量是因为热重载必须按它过滤事件 —— 这里是运行期写入区,不是代码/配置。 */
export const PLUGIN_FILES_DIR = "files";

/** host.fs:插件专属目录文件读写(防路径穿越,只允许 <pluginDir>/files/ 内)。
 *  防逃逸不仅做词法前缀检查:逐段 lstat 拒绝符号链接,已存在目标再 realpath 校验,
 *  防止插件包内预置 `files/link -> /etc/...` 绕过前缀检查读写宿主文件。 */
export function makeFsApi(pluginDir: string): any {
  const baseDir = path.join(pluginDir, PLUGIN_FILES_DIR);
  fs.mkdirSync(baseDir, { recursive: true });
  const baseReal = fs.realpathSync(baseDir);
  const outside = (p: string): boolean => {
    const rel = path.relative(baseReal, p);
    return rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel));
  };
  const resolveSafe = (p: string): string => {
    const raw = String(p ?? "");
    const target = path.resolve(baseReal, raw);
    if (outside(target)) throw new Error("路径越界: 只能在插件 files/ 目录内");
    const rel = path.relative(baseReal, target);
    if (!rel) return baseReal;
    // 逐段检查已存在组件:遇到符号链接立即拒绝(即使 realpath 恰好指回根内,
    // 也不接受链接组件,避免 link->外部 被后续写入跟随)。
    let cur = baseReal;
    for (const seg of rel.split(path.sep)) {
      cur = path.join(cur, seg);
      let st: fs.Stats;
      try { st = fs.lstatSync(cur); } catch (e: any) { if (e?.code === "ENOENT") break; throw e; }
      if (st.isSymbolicLink()) throw new Error("路径越界: 不接受符号链接");
    }
    if (fs.existsSync(target)) {
      const real = fs.realpathSync(target);
      if (outside(real)) throw new Error("路径越界: 只能在插件 files/ 目录内");
      return real;
    }
    // 非存在目标:已检查的父目录前缀不存在符号链接,返回词法规范化后的目标。
    return target;
  };
  return {
    readFile: async (p: string, enc?: string) => fs.readFileSync(resolveSafe(p), (enc || "utf8") as any),
    writeFile: async (p: string, data: string, enc?: string) => { fs.writeFileSync(resolveSafe(p), data, (enc || "utf8") as any); return null; },
    appendFile: async (p: string, data: string, enc?: string) => { fs.appendFileSync(resolveSafe(p), data, (enc || "utf8") as any); return null; },
    readdir: async (p: string) => { const full = resolveSafe(p); if (!fs.existsSync(full)) return []; return fs.readdirSync(full); },
    unlink: async (p: string) => { fs.rmSync(resolveSafe(p), { force: true }); return null; },
    exists: async (p: string) => fs.existsSync(resolveSafe(p)),
    mkdir: async (p: string, o?: any) => { fs.mkdirSync(resolveSafe(p), { recursive: !!(o && o.recursive) }); return null; },
    stat: async (p: string) => {
      const full = resolveSafe(p);
      if (!fs.existsSync(full)) return null;
      const s = fs.statSync(full);
      return { size: s.size, mtime: s.mtime.toISOString(), isDirectory: s.isDirectory() };
    },
    rename: async (a: string, b: string) => { fs.renameSync(resolveSafe(a), resolveSafe(b)); return null; },
  };
}

/** host.command:执行外部命令(exec 走 execFile 不经 shell;start/stop 管理常驻进程)。
 *  资源治理:常驻进程 + 并发 exec 合计上限(默认 8,MF_MAX_PLUGIN_PROCS);stdout/stderr
 *  丢弃(stdio ignore)避免管道背压/泄漏;dispose() 强杀全部子进程(SandboxedPlugin.dispose 联动)。 */
export function makeCommandApi(): any {
  const procs = new Map<string, any>();
  let activeExec = 0;
  const maxProcs = (() => {
    const v = Number(process.env.MF_MAX_PLUGIN_PROCS);
    return Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : 8;
  })();
  const limitErr = () => new Error(`沙箱限制:插件常驻进程/并发命令数量已达上限(${maxProcs}),请先 stop 或等待命令结束`);
  return {
    exec: async (program: string, args: string[], options?: any) => {
      if (procs.size + activeExec >= maxProcs) throw limitErr();
      activeExec++;
      const timeout = Number(options?.timeout) > 0 ? Number(options.timeout) : 30000;
      return new Promise((resolve) => {
        try {
          execFile(program, args || [], { timeout, maxBuffer: 16 * 1024 * 1024 }, (err: any, stdout, stderr) => {
            activeExec = Math.max(0, activeExec - 1);
            resolve({
              code: err ? (err.code ?? -1) : 0,
              stdout: String(stdout || ""),
              stderr: String(stderr || ""),
              timedOut: !!(err && err.killed),
            });
          });
        } catch (e) {
          activeExec = Math.max(0, activeExec - 1);
          throw e;
        }
      });
    },
    start: async (name: string, program: string, args: string[]) => {
      // 同名复用回传既有进程 pid:调用方据此确认复用/监控/终止的是同一个进程(MF-004)。
      const running = procs.get(name);
      if (running) return { name, running: true, pid: running.pid };
      if (procs.size + activeExec >= maxProcs) throw limitErr();
      const child = spawn(String(program), args || [], { stdio: "ignore" });
      procs.set(name, child);
      child.on("exit", () => procs.delete(name));
      return { name, running: true, pid: child.pid };
    },
    stop: async (name: string) => { const p = procs.get(String(name)); if (p) { try { p.kill(); } catch { /* ignore */ } procs.delete(String(name)); } return null; },
    isRunning: async (name: string) => { const p = procs.get(String(name)); return !!(p && !p.killed); },
    /** 沙箱销毁时联动:强杀全部常驻进程并清空登记。 */
    dispose: () => {
      for (const p of procs.values()) { try { p.kill("SIGKILL"); } catch { /* ignore */ } }
      procs.clear();
      return null;
    },
  };
}

/** host.net:原始 UDP/TCP socket。数据收/发均为 base64 字符串(二进制安全):
 *  发送端先 base64 解码成字节(0x00~0xFF 任意载荷无损),接收回调给的是原始字节的 base64。
 *  资源治理:每插件 socket 上限(默认 32,MF_MAX_PLUGIN_SOCKETS);dispose() 关闭全部。 */
export function makeNetApi(): any {
  const maxSockets = (() => {
    const v = Number(process.env.MF_MAX_PLUGIN_SOCKETS);
    return Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : 32;
  })();
  const udps = new Map<string, any>();
  const udpHooks = new Map<string, (data: any) => void>();
  const tcpSockets = new Map<string, any>();
  const tcpDataHooks = new Map<string, (data: any) => void>();
  const tcpCloseHooks = new Map<string, () => void>();
  const pendingTcp = new Set<any>();
  const overLimit = () => udps.size + tcpSockets.size + pendingTcp.size >= maxSockets;
  const limitErr = () => new Error(`沙箱限制:插件网络 socket 数量已达上限(${maxSockets})`);
  const nextId = (prefix: string) => `${prefix}${Date.now()}${Math.floor(Math.random() * 10000)}`;
  return {
    udpBind: async (options?: any) => {
      if (overLimit()) throw limitErr();
      const sock = dgram.createSocket({ type: options?.ipv6 ? "udp6" : "udp4", reuseAddr: !!options?.reuseAddr });
      const id = nextId("udp");
      sock.on("message", (msg, rinfo) => { const h = udpHooks.get(id); if (h) h({ data: msg.toString("base64"), from: rinfo.address, port: rinfo.port }); });
      try {
        await new Promise((resolve, reject) => {
          sock.once("error", reject);
          sock.bind(Number(options?.port) || 0, options?.address || "0.0.0.0", () => { sock.removeListener("error", reject); resolve(null); });
        });
      } catch (e) {
        try { sock.close(); } catch { /* ignore */ }
        throw e;
      }
      udps.set(id, sock);
      return { socketId: id, address: sock.address().address, port: sock.address().port };
    },
    udpSend: async (socketId: string, data: string, addr?: any) => {
      const sock = udps.get(String(socketId));
      if (!sock) throw new Error("UDP socket 不存在");
      const targetHost = String(addr?.address || "127.0.0.1");
      const targetPort = Number(addr?.port) || 0;
      const guard = await checkOutboundHostAllowed(targetHost, targetPort, pluginTrustedHosts());
      if (!guard.allowed) throw new Error(outboundBlockedError(guard.reason));
      await new Promise((resolve, reject) => {
        sock.send(Buffer.from(String(data), "base64"), targetPort, targetHost, (err: any) => err ? reject(err) : resolve(null));
      });
      return null;
    },
    udpClose: async (socketId: string) => {
      const s = udps.get(String(socketId));
      if (s) { try { s.close(); } catch { /* ignore */ } udps.delete(String(socketId)); udpHooks.delete(String(socketId)); }
      return null;
    },
    udpOnData: (socketId: string, handler: (data: any) => void) => udpHooks.set(String(socketId), handler),
    tcpConnect: async (host: string, port: number, options?: any) => {
      const guard = await checkOutboundHostAllowed(String(host), Number(port), pluginTrustedHosts());
      if (!guard.allowed) throw new Error(outboundBlockedError(guard.reason));
      if (overLimit()) throw limitErr();
      return new Promise((resolve, reject) => {
        const sock = net.connect({ host: String(host), port: Number(port) });
        pendingTcp.add(sock);
        const id = nextId("tcp");
        const timer = setTimeout(() => { pendingTcp.delete(sock); try { sock.destroy(); } catch { /* ignore */ } reject(new Error("TCP 连接超时")); }, Number(options?.timeout) || 10000);
        sock.once("connect", () => {
          clearTimeout(timer);
          pendingTcp.delete(sock);
          tcpSockets.set(id, sock);
          resolve({ socketId: id, localAddr: `${sock.localAddress}:${sock.localPort}`, remoteAddr: `${host}:${port}` });
        });
        sock.once("error", (e) => { clearTimeout(timer); pendingTcp.delete(sock); reject(e); });
        sock.on("data", (buf) => { const h = tcpDataHooks.get(id); if (h) h({ data: buf.toString("base64") }); });
        sock.on("close", () => {
          pendingTcp.delete(sock);
          tcpSockets.delete(id);
          const h = tcpCloseHooks.get(id);
          if (h) h();
          tcpDataHooks.delete(id); tcpCloseHooks.delete(id);
        });
      });
    },
    tcpSend: async (socketId: string, data: string) => {
      const s = tcpSockets.get(String(socketId));
      if (!s) throw new Error("TCP socket 不存在");
      s.write(Buffer.from(String(data), "base64"));
      return null;
    },
    tcpClose: async (socketId: string) => {
      const s = tcpSockets.get(String(socketId));
      if (s) { try { s.end(); } catch { /* ignore */ } tcpSockets.delete(String(socketId)); }
      return null;
    },
    tcpOnData: (socketId: string, handler: (data: any) => void) => tcpDataHooks.set(String(socketId), handler),
    tcpOnClose: (socketId: string, handler: () => void) => tcpCloseHooks.set(String(socketId), handler),
    /** 沙箱销毁时联动:关闭所有 UDP/TCP socket 并清空回调。 */
    dispose: () => {
      for (const s of udps.values()) { try { s.close(); } catch { /* ignore */ } }
      udps.clear(); udpHooks.clear();
      for (const s of tcpSockets.values()) { try { s.destroy(); } catch { /* ignore */ } }
      tcpSockets.clear();
      for (const s of pendingTcp) { try { s.destroy(); } catch { /* ignore */ } }
      pendingTcp.clear();
      tcpDataHooks.clear(); tcpCloseHooks.clear();
      return null;
    },
  };
}

/** host.ws:WebSocket 客户端(文本直传,二进制 base64)。
 *  资源治理:每插件连接上限(默认 32,MF_MAX_PLUGIN_SOCKETS);dispose() 强制关闭全部。 */
export function makeWsApi(): any {
  const maxSockets = (() => {
    const v = Number(process.env.MF_MAX_PLUGIN_SOCKETS);
    return Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : 32;
  })();
  const sockets = new Map<string, any>();
  const pendingWs = new Set<any>();
  const msgHooks = new Map<string, (data: any) => void>();
  const closeHooks = new Map<string, (code: number, reason: string) => void>();
  const nextId = () => `ws${Date.now()}${Math.floor(Math.random() * 10000)}`;
  const overLimit = () => sockets.size + pendingWs.size >= maxSockets;
  return {
    connect: async (url: string, options?: any) => {
      const guard = await checkOutboundUrlAllowed(String(url), pluginTrustedHosts(), {
        protocols: ["ws:", "wss:"],
      });
      if (!guard.allowed) throw new Error(outboundBlockedError(guard.reason));
      if (overLimit()) throw new Error(`沙箱限制:插件 WebSocket 数量已达上限(${maxSockets})`);
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(String(url), options?.protocols, {
          headers: options?.headers || {},
          handshakeTimeout: Number(options?.timeout) || 10000,
        });
        pendingWs.add(ws);
        const id = nextId();
        ws.once("open", () => { pendingWs.delete(ws); sockets.set(id, ws); resolve({ socketId: id }); });
        ws.once("error", (e) => { pendingWs.delete(ws); reject(e); });
        ws.on("message", (data, isBinary) => {
          const h = msgHooks.get(id);
          if (h) h(isBinary ? { data: Buffer.from(data as any).toString("base64"), binary: true } : { data: String(data), binary: false });
        });
        ws.on("close", (code, reason) => {
          pendingWs.delete(ws);
          sockets.delete(id);
          const h = closeHooks.get(id);
          if (h) h(code || 0, String(reason || ""));
          msgHooks.delete(id); closeHooks.delete(id);
        });
      });
    },
    wsSend: async (socketId: string, data: string) => {
      const ws = sockets.get(String(socketId));
      if (!ws) throw new Error("WS 连接不存在");
      ws.send(String(data));
      return null;
    },
    wsClose: async (socketId: string) => {
      const ws = sockets.get(String(socketId));
      if (ws) { try { ws.close(); } catch { /* ignore */ } sockets.delete(String(socketId)); }
      return null;
    },
    wsOnMessage: (socketId: string, handler: (data: any) => void) => msgHooks.set(String(socketId), handler),
    wsOnClose: (socketId: string, handler: (code: number, reason: string) => void) => closeHooks.set(String(socketId), handler),
    /** 沙箱销毁时联动:强制终止全部 WS 连接(含握手中的)并清空回调。 */
    dispose: () => {
      for (const ws of sockets.values()) {
        try { if (typeof ws.terminate === "function") ws.terminate(); else ws.close(); } catch { /* ignore */ }
      }
      sockets.clear();
      for (const ws of pendingWs) {
        try { if (typeof ws.terminate === "function") ws.terminate(); else ws.close(); } catch { /* ignore */ }
      }
      pendingWs.clear();
      msgHooks.clear(); closeHooks.clear();
      return null;
    },
  };
}

/** host.jsenv:嵌套 QuickJS 子环境(独立 context,与主沙箱共享 WASM 模块)。
 *
 * opts.http:宿主真实网络实现。传入后会往子环境注入 `__mfJsenvHttp` —— 子环境里
 * 挂起的请求由宿主代发(deferred 手动 settle),并由 execute() 负责推进微任务队列。
 * 不传时行为与改造前完全一致(不注入、不泵),保证既有插件不受影响。 */
export function makeJsenvApi(opts?: { http?: (url: string, init?: any) => Promise<any> }): any {
  // 默认 32（2026-12-17 由 16 上调）：lx-source 这类「每个音源脚本一个子环境」的插件，
  // 订阅（pdone/lx-music-source 17 个）+ 手填（5 个）合计 22 个源，16 个名额会让
  // 下标 ≥16 的源直接 create 失败（240 实测「子环境数量已达上限(16)」→ 音源脚本加载失败
  // → 沙箱无返回）。子环境内存限制 64MB 是**上限**而非预分配，实际常驻仅数 MB/个。
  const maxEnvs = (() => {
    const v = Number(process.env.MF_MAX_JSENV_ENVS);
    return Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : 32;
  })();
  const envs = new Map<string, {
    runtime: any;
    ctx: any;
    netQueue: any[];
    /**
     * 已出队但**尚未结算**的宿主请求项(drainNet 已 shift 走、正 await 宿主网络)。
     * ⚠️ 它们同样捏着未结算的 promise/resolve/reject 句柄 —— teardown 时必须一并结算,
     * 否则和「留在 netQueue 里」一样触发 gc_obj_list 断言(240 现场大量 destroy 正是
     * 撞在执行中的 drainNet 上,队列反而已被取空)。
     */
    inflight?: Set<any>;
    disposed?: boolean;
  }>();
  const modulePromise = getSandboxModule();
  const hostHttp = opts && opts.http;

  /**
   * 安全销毁一个 jsenv 子环境(teardown 前必须先把路上的人清干净)。
   *
   * 根因(2026-10-11 240 实测 + 本机复现):直接 `ctx.dispose(); runtime.dispose();` 时,
   * 只要子环境里还有**未结算的宿主网络 deferred**(`__mfJsenvHttp` 由 `ctx.newPromise()`
   * 创建,promise + resolve + reject 三枚 JSValue 句柄)或还没跑完的 pending job,这些
   * 对象就被引用计数钉在 `rt->gc_obj_list` 上 —— `JS_FreeRuntime` 随即命中
   * `Assertion failed: list_empty(&rt->gc_obj_list)` → emscripten abort(容器日志里那行
   * `Aborted(...)`),并毒化共享 WASM module。
   *
   * lx-source 的 loadOne() 是「先 `host.jsenv.destroy(envName)` 再 create」,而洛雪音源
   * 脚本注册过程中必然发起网络请求;并发取链时 destroy 撞上在途请求是常态,于是每首歌
   * 每次兜底取链都刷一条 Aborted —— 这就是生产上的断言风暴。
   *
   * 清理步骤与 sandbox.ts 的 oomCleanup 同源经验:先解除内存限制 + 禁用 interrupt
   * (否则清理代码自己会被旧 deadline / malloc 限制卡住),把在途 deferred 全部结算并
   * 释放句柄,再排空 pending jobs,最后用小分配驱动一次周期 GC,令 gc_obj_list 归零后
   * 才 teardown。本机复现:不清理必 abort(T4),清理后再 dispose 全程干净(T5)。
   */
  function safeDisposeEntry(e: any): void {
    if (!e || e.disposed) return;
    // 仅 regression 测试用:强制走修复前的「裸 dispose」路径,证明下面的守卫确有判别力
    // (生产恒为 false,见 tests/plugins/jsenvTeardown.test.ts)。
    if (process.env.MF_JSENV_UNSAFE_TEARDOWN === "1") {
      try { e.ctx.dispose(); } catch { /* ignore */ }
      try { e.runtime.dispose(); } catch { markSandboxModulePoisoned(); }
      return;
    }
    e.disposed = true;
    try { e.runtime.setMemoryLimit(-1); } catch { /* ignore */ }
    // interrupt 不能「禁用」——那样一个恶意/跑飞的 guest 脚本能在清阶段里无限占用主线程。
    // 而是换成**清理专用 deadline**:创建时那个 JSENV_DEADLINE_MS(10s)此刻多半已过期,
    // 沿用它会让清理代码一执行就被中断;给一个短而有限的窗口,既保证 drain 能跑完,
    // 又把 teardown 的 CPU 占用封顶。
    const teardownDeadline = Date.now() + JSENV_TEARDOWN_INTERRUPT_MS;
    try { e.runtime.setInterruptHandler(() => Date.now() > teardownDeadline); } catch { /* ignore */ }
    try {
      // 多轮:某一轮结算/deferred 释放会唤醒 guest continuation,它可能又发起新请求,
      // 直到 netQueue 不再产生新的在途项为止(上限 4 轮,防恶意脚本无限续期)。
      for (let round = 0; round < 4; round++) {
        // netQueue(未出队)+ inflight(已出队、正 await 宿主网络)必须**一起**结算
        const queued: any[] = [
          ...(e.netQueue || []).splice(0),
          ...Array.from(e.inflight || new Set<any>()),
        ];
        for (const item of queued) {
          const d = item && item.d;
          if (!d || !d.alive) continue;
          try {
            const eh = e.ctx.newString("沙箱限制:jsenv 子环境正在销毁,该请求已取消");
            try { d.reject(eh); } catch { /* ignore */ }
            try { eh.dispose(); } catch { /* ignore */ }
          } catch { /* ignore */ }
          try { d.dispose(); } catch { /* ignore */ }
        }
        try { (e.inflight as Set<any> | undefined)?.clear(); } catch { /* ignore */ }
        try { if (e.runtime.hasPendingJob()) e.runtime.executePendingJobs(256); } catch { break; }
        if (!(e.netQueue || []).length && !(e.inflight || { size: 0 }).size) break;
      }
    } catch { /* ignore */ }
    // 小分配驱动周期 GC:让引用计数已归零的对象真正出队,teardown 才敢断言链表为空。
    try {
      e.ctx.evalCode(
        `let __mfGc__ = []; for (let __mfI__ = 0; __mfI__ < 128; __mfI__++) __mfGc__.push({ __mfS__: "y".repeat(2048) }); __mfGc__ = null; 1;`,
      );
    } catch { /* ignore */ }
    try { e.runtime.executePendingJobs(256); } catch { /* ignore */ }
    try { e.ctx.dispose(); } catch { /* ignore */ }
    // 兜底:teardown 断言若仍发生(WASM 层 abort,try/catch 抓不住),共享 module 已不可信
    // ——标记后下一个沙箱会加载全新 module,避免单个插件把全局沙箱能力拖垮
    //(与 sandbox.ts dispose() 的兜底同一套机制)。
    try { e.runtime.dispose(); } catch { markSandboxModulePoisoned(); }
  }

  /** JS 值 -> VM handle(deferred.resolve 只收 handle;递归构造纯 JSON 结构)。 */
  function toVmHandle(ctx: any, v: any): any {
    if (v === undefined) return ctx.undefined;
    if (v === null) return ctx.null;
    if (typeof v === "string") return ctx.newString(v);
    if (typeof v === "number") return ctx.newNumber(v);
    if (typeof v === "boolean") return v ? ctx.true : ctx.false;
    if (Array.isArray(v)) {
      const a = ctx.newArray();
      for (let i = 0; i < v.length; i++) {
        const h = toVmHandle(ctx, v[i]);
        ctx.setProp(a, i, h);
        try { h.dispose(); } catch { /* ignore */ }
      }
      return a;
    }
    if (typeof v === "object") {
      const o = ctx.newObject();
      for (const k of Object.keys(v)) {
        const h = toVmHandle(ctx, v[k]);
        ctx.setProp(o, k, h);
        try { h.dispose(); } catch { /* ignore */ }
      }
      return o;
    }
    return ctx.newString(String(v));
  }

  /** 用宿主真实网络处理子环境里挂起的 __mfJsenvHttp 调用。 */
  /**
   * 预算上限必须小于宿主主线程 INVOKE_TIMEOUT_MS(20s, 见 sandbox.ts),
   * 否则单次 jsenv 调用就能把整个插件方法拖到超时(表现为 HTTP 500)。
   */
  const JSENV_NET_BUDGET_MS = 8000;
  const JSENV_PUMP_BUDGET_MS = 8000;
  const JSENV_DEADLINE_MS = 10000;
  /** teardown 清阶段的 CPU 窗口(见 safeDisposeEntry):给 pending jobs 一点时间跑完,
   *  但不允许无限占用主线程。远小于宿主 INVOKE 预算,不影响调用方体感。 */
  const JSENV_TEARDOWN_INTERRUPT_MS = 2000;

  async function drainNet(e: any, budgetMs = JSENV_NET_BUDGET_MS): Promise<void> {
    const t0 = Date.now();
    while (e.netQueue.length && Date.now() - t0 < budgetMs) {
      // 子环境正在销毁/已销毁:句柄已被 dispose,继续用会抛 QuickJSUseAfterFree
      // ("Lifetime not alive"),此处必须提前退出。
      if (e.disposed || !e.runtime.alive) return;
      const item = e.netQueue.shift();
      // 出队即登记为「在途」:teardown 要按同一份名单结算(见 envs 的 inflight 注释)。
      try { (e.inflight as Set<any>).add(item); } catch { /* ignore */ }
      const releaseInflight = () => { try { (e.inflight as Set<any>).delete(item); } catch { /* ignore */ } };
      try {
        const resp = await hostHttp!(item.url, item.opt || {});
        // await 期间子环境可能已被并发 destroy:promise/ctx 句柄都已失效,继续 settle
        // 会抛 QuickJSUseAfterFree("Lifetime not alive")——丢弃该请求即可。
        if (e.disposed || !e.runtime.alive || !item.d?.alive) {
          try { item.d.dispose(); } catch { /* ignore */ }
          releaseInflight();
          continue;
        }
        const h = toVmHandle(e.ctx, resp);
        item.d.resolve(h);
        try { h.dispose(); } catch { /* ignore */ }
      } catch (err) {
        const msg = err instanceof Error ? String(err.message) : String(err);
        try {
          const h = e.ctx.newString(msg);
          try { item.d.reject(h); } catch { /* ignore */ }
          try { h.dispose(); } catch { /* ignore */ }
        } catch { /* 子环境已销毁:连错误句柄都造不出来,放弃该请求 */ }
      }
      try { item.d.dispose(); } catch { /* ignore */ }
      releaseInflight();
    }
  }

  /**
   * 推进子环境微任务队列(jsenv.execute 默认不泵,异步注册的脚本会永远卡住)。
   *
   * until:结算判定回调 —— 目标 promise 一 settle 就立刻返回,不再跑满预算。
   * ⚠️ 历史缺陷:调用方(execute)算出了 done 却从未传给本函数,导致哪怕一个
   * 1ms 就能结算的微任务也要空转满 25s,直接把插件方法拖过宿主 20s 预算。
   */
  async function pumpJobs(e: any, budgetMs = JSENV_PUMP_BUDGET_MS, until?: () => boolean): Promise<void> {
    const t0 = Date.now();
    while (Date.now() - t0 < budgetMs) {
      if (!e.runtime || !e.runtime.alive) return;
      // 开头先判一次:上一轮泵完就已结算时立刻返回,省掉一轮无谓的 drainNet + setImmediate
      if (until && until()) return;
      try { await drainNet(e); } catch { /* ignore */ }
      if (e.runtime.hasPendingJob()) { try { e.runtime.executePendingJobs(50); } catch { /* ignore */ } }
      await new Promise((r) => setImmediate(r));
      if (until && until()) return;
    }
  }

  return {
    create: async (name: string, initCode?: string) => {
      const n = String(name);
      if (envs.has(n)) return n;
      if (envs.size >= maxEnvs) {
        throw new Error(`沙箱限制:jsenv 子环境数量已达上限(${maxEnvs}),请先 destroy 不再使用的子环境`);
      }
      const module = await modulePromise;
      const runtime = module.newRuntime();
      runtime.setMemoryLimit(64 * 1024 * 1024);
      runtime.setMaxStackSize(512 * 1024);
      let deadline = Date.now() + JSENV_DEADLINE_MS;
      runtime.setInterruptHandler(() => Date.now() > deadline);
      const ctx = runtime.newContext();
      const entry = { runtime, ctx, netQueue: [] as any[], inflight: new Set<any>() };
      envs.set(n, entry);
      // 宿主网络桥:sync 版 quickjs 不允许宿主回调直接返回 Promise,
      // 故这里用 deferred 手动 settle —— 子环境拿到的是可 await 的 promise handle。
      if (hostHttp) {
        const bridge = ctx.newFunction("__mfJsenvHttp", (url: any, opt: any) => {
          let u = "", o: any = {};
          // url/opt 都是 VM handle:必须 ctx.dump 成宿主 JS 值,否则 String(url) 得到 "[object Object]"
          try { u = String(ctx.dump(url)); } catch { u = ""; }
          try { o = ctx.dump(opt) || {}; } catch { o = {}; }
          const d = ctx.newPromise();
          entry.netQueue.push({ d, url: u, opt: o });
          return d.handle;
        });
        ctx.setProp(ctx.global, "__mfJsenvHttp", bridge);
        bridge.dispose();
      }
      if (initCode) {
        const r = ctx.evalCode(String(initCode));
        if (r.error !== undefined) {
          const e = ctx.dump(r.error); r.error.dispose();
          // initCode 里发起的请求可能仍在 netQueue/newPromise 上:走安全销毁,
          // 否则 runtime.dispose() 会命中 gc_obj_list 断言(同 destroy 的根因)。
          safeDisposeEntry(entry);
          envs.delete(n);
          throw new Error(`jsenv init 失败: ${e}`);
        }
        ctx.unwrapResult(r).dispose();
      }
      return n;
    },
    execute: async (name: string, code: string) => {
      const e = envs.get(String(name));
      if (!e) throw new Error(`jsenv 不存在: ${name}`);
      // 并发保护:另一次调用正在 destroy 本子环境时,ctx/runtime 句柄已经被 dispose,
      // 继续 eval 会抛 QuickJSUseAfterFree("Lifetime not alive") 并把栈顶错误交由宿主
      // 记成 host.execute 执行异常。这里回一个干净信封,让插件自行回退/上报,
      // 不再制造第二次问题。
      if (e.disposed || !e.runtime.alive || !e.ctx.alive) {
        return { ok: false, error: `沙箱限制:jsenv 子环境 ${String(name)} 已销毁,该调用已失效` };
      }
      deadlineRefresh(e, JSENV_DEADLINE_MS);
      try {
        // 子环境挂起的 http 请求先由宿主真实发出,否则 await 永远挂住
        if (hostHttp && e.netQueue.length) { try { await drainNet(e); } catch { /* ignore */ } }
        if (e.disposed || !e.runtime.alive || !e.ctx.alive) {
          return { ok: false, error: `沙箱限制:jsenv 子环境 ${String(name)} 已销毁,该调用已失效` };
        }
        const r = e.ctx.evalCode(String(code));
        if (r.error !== undefined) {
          const msg = e.ctx.dump(r.error); r.error.dispose();
          return { ok: false, error: String(msg) };
        }
        const vh = e.ctx.unwrapResult(r);
        // 返回的是 promise(异步脚本在跑):泵到结算,否则调用方永远拿不到结果
        if (e.runtime.alive && e.runtime.hasPendingJob()) {
          let done = false;
          try {
            e.ctx.resolvePromise(vh).then(
              (res: any) => { done = true; try { res?.dispose?.(); } catch { /* ignore */ } },
              (err: any) => { done = true; try { err?.dispose?.(); } catch { /* ignore */ } },
            );
          } catch { done = true; }
          // 结算即退出:done 曾是「算了不用」的死变量,pump 会空转满预算 -> 宿主超时 500
          await pumpJobs(e, JSENV_PUMP_BUDGET_MS, () => done);
        }
        let v: any = null;
        try { v = e.ctx.dump(vh); } catch { v = undefined; }
        // dump 会消费 handle(实测再 dispose 抛 QuickJSUseAfterFree);
        // dump 抛错时 handle 仍活着,仍需要 dispose —— 两种情况都容错。
        try { vh.dispose(); } catch { /* dump 已消费 handle,无害 */ }
        return { ok: true, result: v };
      } catch (err: any) {
        // 走到这里基本都是「句柄已失效」(并发 destroy / 模块被污染):给插件一个
        // 可识别的信封,而不是把 UseAfterFree 顶到宿主日志里刷屏。
        return { ok: false, error: `jsenv execute 失败: ${String(err && err.message || err)}` };
      }
    },
    destroy: async (name: string) => {
      const e = envs.get(String(name));
      if (e) {
        safeDisposeEntry(e);
        envs.delete(String(name));
      }
      return null;
    },
    /** 沙箱销毁时联动:安全销毁全部子环境(见 safeDisposeEntry 的 teardown 纪律)。 */
    disposeAll: async () => {
      for (const e of envs.values()) {
        try { safeDisposeEntry(e); } catch { /* ignore */ }
      }
      envs.clear();
      return null;
    },
  };
  function deadlineRefresh(e: { runtime: any }, ms: number) {
    const dl = Date.now() + ms;
    try { e.runtime.setInterruptHandler(() => Date.now() > dl); } catch { /* ignore */ }
  }
}

/** Validate a plugin manifest. Returns an error string, or null when valid. Pure. */
export function validateManifest(manifest: any): string | null {
  if (!manifest || typeof manifest !== "object") return "manifest 必须是对象";
  if (typeof manifest.id !== "string" || !manifest.id) return "manifest.id 缺失";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(manifest.id)) {
    return "manifest.id 只能含字母/数字/连字符,且不以连字符开头";
  }
  if (typeof manifest.name !== "string" || !manifest.name) return "manifest.name 缺失";
  if (typeof manifest.version !== "string" || !manifest.version) return "manifest.version 缺失";
  if ((BUILTIN_ONLY_TYPES as readonly string[]).includes(manifest.type)) {
    return `manifest.type 为内置专用类型(外置插件不可使用): ${String(manifest.type)}`;
  }
  if (!VALID_TYPES.includes(manifest.type)) return `manifest.type 非法: ${String(manifest.type)}`;
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
    return "manifest.capabilities 必须是非空数组";
  }
  for (const c of manifest.capabilities) {
    if ((BUILTIN_ONLY_CAPABILITIES as readonly string[]).includes(c)) {
      return `manifest.capabilities 含内置专用能力(外置插件不可声明): ${String(c)}`;
    }
    if (!VALID_CAPS.includes(c)) return `manifest.capabilities 含非法能力: ${String(c)}`;
  }
  // navEntry(可插拔导航入口,2026-12-30):只允许随主程序发版的内置插件声明;
  // 外置沙箱插件没有前端页面/路由加载能力,声明即拒绝(避免清单展示与实际能力不符)。
  if (manifest.navEntry !== undefined) {
    return "manifest.navEntry 仅内置插件可声明(外置插件无前端页面能力)";
  }
  if (!Array.isArray(manifest.configSchema)) return "manifest.configSchema 必须是数组";
  const seenKeys = new Set<string>();
  for (let i = 0; i < manifest.configSchema.length; i++) {
    const f = manifest.configSchema[i];
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      return `manifest.configSchema[${i}] 必须是对象`;
    }
    if (typeof f.key !== "string" || !f.key.trim()) {
      return `manifest.configSchema[${i}].key 缺失或为空`;
    }
    if (seenKeys.has(f.key)) return `manifest.configSchema 含重复 key: ${f.key}`;
    seenKeys.add(f.key);
    if (typeof f.type !== "string" || !VALID_CONFIG_FIELD_TYPES.has(f.type)) {
      return `manifest.configSchema[${i}].type 非法: ${String(f.type)}`;
    }
  }
  const permErr = validatePermissions(manifest.permissions);
  if (permErr) return `manifest.permissions: ${permErr}`;
  // playlistPolicy(可选):声明歌单写入策略时只能是 user-scoped / shared-source 两值。
  // 缺失放行(只读插件/清理插件本就不写歌单);出现 import 等非法值必须拒绝(fail-closed)。
  if (manifest.playlistPolicy != null) {
    if (!(PLAYLIST_POLICY_VALUES as readonly string[]).includes(manifest.playlistPolicy)) {
      return `manifest.playlistPolicy 非法: ${String(manifest.playlistPolicy)}(仅允许 user-scoped / shared-source)`;
    }
  }
  // backgroundMatch(可选):必须是布尔值;false = 不参与后台自动匹配候选链。
  if (manifest.backgroundMatch != null && typeof manifest.backgroundMatch !== "boolean") {
    return "manifest.backgroundMatch 必须是布尔值";
  }
  // httpMinIntervalMs(可选):同插件 host.http 最小间隔,0~10000 毫秒。
  if (manifest.httpMinIntervalMs != null) {
    const v = Number(manifest.httpMinIntervalMs);
    if (!Number.isFinite(v) || v < 0 || v > 10000) {
      return "manifest.httpMinIntervalMs 必须是 0~10000 之间的毫秒数";
    }
  }
  // longRunning:方法名(字符串)→ 预算毫秒,1s~300s 之间。
  if (manifest.longRunning != null) {
    if (typeof manifest.longRunning !== "object" || Array.isArray(manifest.longRunning)) {
      return "manifest.longRunning 必须是 { 方法名: 毫秒 } 对象";
    }
    for (const [m, v] of Object.entries(manifest.longRunning)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 1000 || v > 600000) {
        return `manifest.longRunning[${m}] 必须是 1000~600000 之间的毫秒数`;
      }
    }
  }

  // jobs(可选,P2-1):插件自定义 cron 定时任务数组。
  // cron 为 5 段标准表达式(分 时 日 月 周,服务器本地时区,分钟粒度);
  // 禁止 method=runDailyJob(由每日定时同步 schedules 通道统一调度,避免重复跑);
  // 同插件 jobs[].method 不得重复(语义二义)。
  if (manifest.jobs != null) {
    if (!Array.isArray(manifest.jobs)) return "manifest.jobs 必须是数组";
    const seenJobMethods = new Set<string>();
    for (let i = 0; i < manifest.jobs.length; i++) {
      const j = manifest.jobs[i];
      if (!j || typeof j !== "object" || Array.isArray(j)) return `manifest.jobs[${i}] 必须是对象`;
      if (typeof j.method !== "string" || !j.method.trim()) return `manifest.jobs[${i}].method 缺失或为空`;
      if (j.method === "runDailyJob") {
        return `manifest.jobs[${i}].method 不能是 runDailyJob:它由每日定时同步统一调度(schedules + 每日时刻设置),如需自定义节律请改用其他方法名`;
      }
      if (seenJobMethods.has(j.method)) return `manifest.jobs 含重复 method: ${j.method}`;
      seenJobMethods.add(j.method);
      if (typeof j.cron !== "string" || !j.cron.trim()) return `manifest.jobs[${i}].cron 缺失或为空`;
      const cerr = validateCron(j.cron);
      if (cerr) return `manifest.jobs[${i}].cron 非法(${j.cron}): ${cerr}`;
    }
  }

  // limits(可选):按插件资源上限,必须在绝对范围内(见 plugins/sandbox.ts)。
  if (manifest.limits !== undefined) {
    const lerr = validatePluginLimits(manifest.limits);
    if (lerr) return lerr;
  }
  return null;
}

/** Compare two semver-ish version strings.
 *  Returns <0 if a<b, 0 if equal, >0 if a>b. Missing/non-numeric segments = 0.
 *  Tolerates a leading "v"/"V" (git describe tags like "v1.5.0-8-g595a0d8" would
 *  otherwise parse the first segment as 0 and wrongly fail minAppVersion checks). */
export function compareVersion(a: string, b: string): number {
  const clean = (s: string) => String(s).replace(/^[vV]/, "");
  const pa = clean(a).split(".").map((x) => parseInt(x, 10) || 0);
  const pb = clean(b).split(".").map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Is the plugin compatible with the running app version?
 *  `dev` builds accept any plugin (no version floor enforced). */
export function isAppVersionCompatible(manifest: PluginManifest, appVersion: string): boolean {
  if (!manifest.minAppVersion) return true;
  if (appVersion === "dev" || appVersion === "") return true;
  return compareVersion(appVersion, manifest.minAppVersion) >= 0;
}

/** Build the absolute path to a plugin's entry file, guaranteeing it stays
 *  inside `root`. Returns null on any escape attempt. Exported for testing. */
export function safeResolve(root: string, id: string): string | null {
  const full = path.resolve(root, id, "index.js");
  const rootResolved = path.resolve(root);
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) return null;
  return full;
}

/**
 * Scan `data/plugins` for drop-in plugins and register the valid ones.
 *
 * @param appVersion  running app version (from process.env.APP_VERSION)
 * @param rootDir     override the scan root (used by tests); when omitted the
 *                    real `data/plugins` directory is used and discovered plugins
 *                    are seeded into the DB immediately.
 * @param opts.reload 热重载模式:同 id 的外置插件先 dispose 旧沙箱再覆盖注册(文件改动生效);
 *                    内置插件仍不可被外置遮蔽。
 * @returns number of plugins successfully loaded
 */
export async function discoverExternalPlugins(
  appVersion: string,
  rootDir?: string,
  opts?: { reload?: boolean; lazy?: boolean; only?: string[] },
): Promise<number> {
  const reload = opts?.reload === true;
  /** 懒加载开关:开机/子进程/热重载路径显式传 true;测试与旧调用方不传 → 保持
   *  「发现即建沙箱」的原有语义(插件沙箱可被同步观测)。 */
  const lazyMode = opts?.lazy === true;
  /** 热重载增量:只处理指定目录 id(不传 = 全量,行为等价旧实现)。 */
  const onlySet = Array.isArray(opts?.only) ? new Set(opts!.only!.map((x) => String(x))) : null;
  const root = rootDir ?? path.join(getDataDir(), "plugins");
  if (!rootDir && !fs.existsSync(root)) return 0; // real dir absent → nothing to do
  if (rootDir && !fs.existsSync(root)) return 0;

  let loaded = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    // 跳过隐藏/临时目录(如安装中的 .install-* 暂存目录),避免噪音日志。
    if (entry.name.startsWith(".")) continue;
    const id = entry.name;
    if (onlySet && !onlySet.has(id)) continue;
    const file = safeResolve(root, id);
    if (!file || !fs.existsSync(file)) {
      log.warn(`[PLUGIN] 跳过外置插件 ${id}: 缺少 index.js`);
      continue;
    }
    try {
      // 外置插件一律在 QuickJS 沙箱里运行(拿不到 Node 能力,只能用 host.*)。
      // 注意:index.js 源码**不在这里读**——懒加载路径要等到首次调用才读盘/求值。
      // 优先用插件目录里的 plugin.json 作为 manifest(与 index.js 内 manifest 比对)。
      let expectedManifest: PluginManifest | undefined;
      const jsonPath = path.join(path.dirname(file), "plugin.json");
      if (fs.existsSync(jsonPath)) {
        try { expectedManifest = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as PluginManifest; } catch { /* ignore */ }
      }
      // 归一 plugin.json 的权限展示口径 = 实际生效权限(声明 ∪ 能力推导),并标注来源。
      // 懒加载首调前前端读的就是这份注册 manifest,必须与运行期 env.permissions 同源。
      if (expectedManifest && typeof expectedManifest === "object") {
        expectedManifest.permissions = effectivePermissions(expectedManifest);
        expectedManifest.declaredIn = "plugin.json";
      }
      // 版本预检:用 plugin.json 的 manifest 提前判定,不兼容则根本不必创建 QuickJS 沙箱。
      // 这是必须的——若等沙箱建好再 dispose,QuickJS JS_FreeRuntime 的 gc 断言
      // (list_empty(&rt->gc_obj_list))会以 abort 终止整个进程(实测崩溃,容器退出)。
      if (expectedManifest && !isAppVersionCompatible(expectedManifest, appVersion)) {
        log.warn(`[PLUGIN] 跳过外置插件 ${id}: 需要 App >= ${expectedManifest.minAppVersion}, 当前 ${appVersion}`);
        continue;
      }
      const declaredPerms = expectedManifest?.permissions ?? [];
      // P0:按 plugin.json 的 capabilities 推导必需权限,与声明权限取并集
      // (plugin.json 缺 capabilities 时,待沙箱加载后用 index.js manifest 再补一次)。
      const derivedFromJson = derivePermissions(expectedManifest?.capabilities);
      const initialPerms = [...new Set([...declaredPerms, ...derivedFromJson])];
      // 懒加载资格(判定必须只看 plugin.json,不能碰 index.js):
      //   - plugin.json 合法(authoritative manifest 可直接登记);
      //   - 门面方法里**没有同步契约**(SYNC_METHODS 由核心同步取值,不能返回 Promise);
      //   - 有实际要暴露的方法,否则登记了也没有调用入口。
      const lazyEligible = lazyMode
        && !!expectedManifest
        && validateManifest(expectedManifest) === null
        && pluginMethodNames(expectedManifest).length > 0
        && !pluginMethodNames(expectedManifest).some(isSyncPluginMethod);
      const comm = createComm(id, initialPerms);
      // 宿主 HTTP 实现(具名提升:env.http 与 jsenv 网络桥共用,避免 env 自引用)
      // F4(2026-12-16 性能):429 限流指数退避 + 单次超时按接口细分。
      //   - 上游返回 429:按插件维度指数退避(10s→20s→40s…上限 10min,尊重 Retry-After),
      //     冷却期内直接快速失败、不再打上游;后续收到非 429/非 5xx 响应即清零退避。
      //   - 2026-12-22:429/获取失败属于临时上游状态,不再写 plugin_notices / 不在打开 MF 时
      //     弹窗,只记服务端日志(用户要求:限流/获取失败信息只写日志,不提醒;Cookie 过期等
      //     需要用户处理的提醒仍由插件经 host.notify 写入并弹窗)。
      //   - 可选节流:manifest.httpMinIntervalMs > 0 时,同插件请求串行排队且相邻请求至少间隔
      //     该毫秒数(Apple Music 等易限流插件用),从源头避免短时间大量请求触发 429。
      //   - 超时:插件显式传 init.timeout 时按接口封顶(搜索/歌词/详情类短接口 12s,
      //     其余 60s);未传时搜索/歌词类默认 10s、其余 20s。
      //     目的:go-music-dl 等外置插件对搜索类请求自报 15~30s,失败时白等 20s+ 才回退。
      const httpMinIntervalMs = (() => {
        const v = Number((expectedManifest as any)?.httpMinIntervalMs);
        return Number.isFinite(v) && v > 0 ? Math.min(v, 10000) : 0;
      })();
      let httpNextAt = 0;
      let httpQueue: Promise<any> = Promise.resolve();
      const HTTP_TIMEOUT_DEFAULT_MS = 20000;
      const HTTP_TIMEOUT_SHORT_MS = 10000;
      const HTTP_TIMEOUT_SHORT_CAP_MS = 12000;
      const HTTP_TIMEOUT_MAX_MS = 60000;
      const HTTP_SHORT_ENDPOINT_RE =
        /(?:\/music\/search|\/music\/inspect|[?&]type=song|\/lyric|\/search\?|\/suggest\?|\/song\/detail|\/songinfo)/i;
      const HTTP_429_BASE_MS = (() => {
        const v = Number(process.env.MF_PLUGIN_HTTP_429_BASE_MS);
        return Number.isFinite(v) && v > 0 ? v : 10_000;
      })();
      const HTTP_429_MAX_MS = 10 * 60_000;
      // 后台任务(自动匹配/预取)的按 host 最小间隔:串行 + 节流,避免插件内部多源并发
      // 扇出把同一 host 打到 429。前台播放/手动搜索不受此限制。
      const HTTP_BG_MIN_INTERVAL_MS = (() => {
        const v = Number(process.env.MF_PLUGIN_HTTP_BG_MIN_INTERVAL_MS);
        return Number.isFinite(v) && v >= 0 ? v : (process.env.NODE_ENV === "test" ? 0 : 250);
      })();
      interface Host429State {
        until: number;
        strikes: number;
        probeInFlight: boolean;
        suppressed: number;
        lastLoggedBackoff: number;
      }
      const host429States = new Map<string, Host429State>();
      const getHost429State = (hostKey: string): Host429State => {
        let st = host429States.get(hostKey);
        if (!st) {
          st = { until: 0, strikes: 0, probeInFlight: false, suppressed: 0, lastLoggedBackoff: 0 };
          host429States.set(hostKey, st);
        }
        return st;
      };
      const hostOf = (url: string): string => {
        try { return new URL(url).host.toLowerCase(); } catch { return ""; }
      };
      const bgHostNextAt = new Map<string, number>();
      const bgHostQueues = new Map<string, Promise<any>>();
      const pluginHttpRaw = async (input: string, init?: any) => {
          const urlStr = String(input);
          const host = hostOf(urlStr);
          const hostKey = host || "_default";
          const state = getHost429State(hostKey);
          const stat = http429Stat(id, hostKey);
          // 内网访问守卫(与核心下载器同一份「允许本项目访问的内网服务」):
          // 公网放行;内网/回环/保留地址只有命中可信 IP:端口才放行。必须在发起
          // 网络请求前做(DNS 解析后判定),否则被挟持插件可借 host.http 扫内网。
          const guard = await checkOutboundUrlAllowed(urlStr, pluginTrustedHosts());
          if (!guard.allowed) {
            log.warn(`[PLUGIN] ${id} host.http 被内网访问守卫拦截: ${urlStr} (${guard.reason})`);
            return { ok: false, status: 0, headers: {}, body: "", error: outboundBlockedError(guard.reason) };
          }
          if (state.until > Date.now()) {
            // 冷却期:直接快速失败,不打上游(避免每个调用点都去撞 429 再退避)。
            stat.cooldownFastFails++;
            const waitSec = Math.max(1, Math.ceil((state.until - Date.now()) / 1000));
            return { ok: false, status: 429, headers: {}, body: "", error: `上游接口 429 限流冷却中(${hostKey}),约 ${waitSec}s 后可重试` };
          }
          // 冷却到期后的 single-flight 探测:只放一个请求去探上游,其余快速失败,
          // 避免冷却刚到期时多个并发请求同时撞 429。
          if (state.strikes > 0 && state.probeInFlight) {
            stat.cooldownFastFails++;
            stat.suppressedLogs++;
            return { ok: false, status: 429, headers: {}, body: "", error: `上游接口 429 限流恢复探测中(${hostKey}),请稍后重试` };
          }
          const isProbe = state.strikes > 0;
          if (isProbe) state.probeInFlight = true;
          try {
            const explicit = Number(init?.timeout);
            const shortEp = HTTP_SHORT_ENDPOINT_RE.test(urlStr);
            let timeout = HTTP_TIMEOUT_DEFAULT_MS;
            if (explicit > 0) {
              timeout = Math.min(explicit, shortEp ? HTTP_TIMEOUT_SHORT_CAP_MS : HTTP_TIMEOUT_MAX_MS);
            } else if (shortEp) {
              timeout = HTTP_TIMEOUT_SHORT_MS;
            }
            const { timeout: _t, ...rest } = init || {};
            // 走系统「网络代理」(启用时),与内置插件 host.http 一致;未配置则直连。
            // 手动跟随重定向并逐跳复查内网守卫(Node fetch 默认自动跟随会绕过出网守卫)。
            const signal = AbortSignal.timeout(timeout);
            const outcome = await guardedFetch(urlStr, rest, {
              trustedHosts: pluginTrustedHosts(),
              signal,
              fetchImpl: (u, i) => proxyFetch(u, i),
            });
            if (outcome.blocked) {
              log.warn(`[PLUGIN] ${id} host.http 重定向被内网访问守卫拦截: ${outcome.reason}`);
              return { ok: false, status: 0, headers: {}, body: "", error: outboundBlockedError(outcome.reason) };
            }
            const res = outcome.res;
            if (res.status === 429) {
              // 429:按 host 维度指数退避;响应仍按原样回给插件(ok:false,status:429)。只记状态转移日志。
              state.strikes += 1;
              stat.rateLimited++;
              stat.strikes = state.strikes;
              let retryAfterMs = 0;
              const raRaw = String(res.headers?.get?.("retry-after") ?? "").trim();
              if (raRaw) {
                const sec = Number(raRaw);
                if (Number.isFinite(sec) && sec > 0) retryAfterMs = sec * 1000;
                else {
                  const t = Date.parse(raRaw);
                  if (Number.isFinite(t)) retryAfterMs = Math.max(0, t - Date.now());
                }
              }
              const baseBackoff = Math.min(
                HTTP_429_MAX_MS,
                Math.max(HTTP_429_BASE_MS * Math.pow(2, Math.min(state.strikes - 1, 6)), retryAfterMs),
              );
              // 加 0~10% 抖动,避免多个 host/插件在同一时刻齐步重试。
              const backoff = Math.min(HTTP_429_MAX_MS, baseBackoff + Math.floor(baseBackoff * 0.1 * Math.random()));
              state.until = Date.now() + backoff;
              stat.until = state.until;
              // 日志收敛:只打首次 429 与退避升级(或退避时长变化),其余计数聚合。
              const shouldLog = state.strikes === 1 || baseBackoff > state.lastLoggedBackoff;
              if (shouldLog) {
                const suppressed = state.suppressed;
                state.suppressed = 0;
                state.lastLoggedBackoff = baseBackoff;
                log.warn(
                  `[PLUGIN] ${id} host.http 429 限流(${host || "上游接口"}),退避 ${Math.ceil(backoff / 1000)}s(连续第 ${state.strikes} 次${suppressed ? `,期间抑制 ${suppressed} 条重复限流` : ""})`,
                );
              } else {
                state.suppressed += 1;
                stat.suppressedLogs += 1;
              }
            } else if (res.status !== 429 && res.status < 500) {
              // 只清零本 host 的 429 退避;其它 host 的成功不影响它(避免 A 的退避被 B 的成功清掉)。
              if (state.strikes > 0 || state.until > 0) {
                const suppressed = state.suppressed;
                state.strikes = 0;
                state.until = 0;
                state.lastLoggedBackoff = 0;
                state.suppressed = 0;
                stat.strikes = 0;
                stat.until = 0;
                stat.recovered++;
                log.info(
                  `[PLUGIN] ${id} host.http 429 恢复(${hostKey})${suppressed ? `,期间抑制 ${suppressed} 条重复限流` : ""}`,
                );
              }
            }
            // 响应体积护栏:超大响应(异常/恶意页面)全量入沙箱内存会打爆 256MB VM。
            const MAX_BODY = 20 * 1024 * 1024;
            const cl = Number(res.headers.get("content-length") || 0);
            if (cl > MAX_BODY) return { ok: false, status: 0, headers: {}, body: "", error: `响应过大(${cl} 字节 > 20MB),已拒绝` };
            // opt-in 二进制通道(4.3.2):init.encoding="base64" 时响应体以 base64 回传
            // (PNG 等)。⚠️ 不做 latin1 字节串:沙箱桥 newString 走 NUL 结尾 C 串,
            // 含 0x00 的 latin1 串会被截断(PNG 头部即含 NUL,实测截到 8 字节);
            // base64 纯 ASCII 免截断,插件侧直接拼 data:image/png;base64, 前缀。
            // 默认仍 utf8 文本。
            const body = (init as any)?.encoding === "base64"
              ? Buffer.from(await res.arrayBuffer()).toString("base64")
              : await res.text();
            if (body.length > MAX_BODY) return { ok: false, status: 0, headers: {}, body: "", error: "响应过大(> 20MB),已拒绝" };
            const headers: Record<string, string> = {};
            res.headers.forEach((v, k) => {
              // 多条 Set-Cookie 不可覆盖:undici forEach 逐条回调,直接赋值只留
              // 最后一条(ptlogin2 check_sig 一跳 8 枚 cookie,p_skey 被丢即 QQ
              // 登录置链必败)。合并为逗号连接串,与插件侧 cookie 解析器兼容。
              if (k === "set-cookie") {
                headers[k] = headers[k] ? headers[k] + ", " + v : v;
                return;
              }
              headers[k] = v;
            });
            // getSetCookie()(Node 24 undici):逐条数组直出,免「合串再拆」的逗号歧义
            // (expires 日期自带逗号,朴素 split 把日期炸成假 cookie —— 240 真机
            // MUSIC_U 丢失根因链一环)。数组经桥序列化安全;插件侧 setCookieList 优先。
            const setCookieList: string[] = typeof (res.headers as any).getSetCookie === "function"
              ? (res.headers as any).getSetCookie()
              : (headers["set-cookie"] ? [headers["set-cookie"]] : []);
            return { ok: res.ok, status: res.status, headers, setCookieList, body };
          } catch (e: any) {
            return { ok: false, status: 0, headers: {}, body: "", error: String(e?.message || e) };
          } finally {
            if (isProbe) state.probeInFlight = false;
          }
        };
      // 可选节流包装:同插件请求串行 + 相邻请求至少间隔 httpMinIntervalMs(默认 0=直通)。
      const pluginHttpWithManifestPace = httpMinIntervalMs > 0
        ? (input: string, init?: any) => {
            const run = async () => {
              const wait = Math.max(0, httpNextAt - Date.now());
              if (wait > 0) await new Promise((r) => setTimeout(r, wait));
              httpNextAt = Date.now() + httpMinIntervalMs;
              return pluginHttpRaw(input, init);
            };
            const p = httpQueue.then(run, run);
            httpQueue = p.then(() => undefined, () => undefined);
            return p;
          }
        : pluginHttpRaw;
      // 后台任务节流:后台(自动匹配/预取)按 host 串行 + 最小间隔;前台调用保持原样。
      const pluginHttp = HTTP_BG_MIN_INTERVAL_MS > 0
        ? (input: string, init?: any) => {
            if (!isBackgroundTask()) return pluginHttpWithManifestPace(input, init);
            const hostKey = hostOf(String(input)) || "_default";
            const run = async () => {
              const wait = Math.max(0, (bgHostNextAt.get(hostKey) ?? 0) - Date.now());
              if (wait > 0) await new Promise((r) => setTimeout(r, wait));
              bgHostNextAt.set(hostKey, Date.now() + HTTP_BG_MIN_INTERVAL_MS);
              return pluginHttpWithManifestPace(input, init);
            };
            const prev = bgHostQueues.get(hostKey) ?? Promise.resolve();
            const p = prev.then(run, run);
            bgHostQueues.set(hostKey, p.then(() => undefined, () => undefined));
            return p;
          }
        : pluginHttpWithManifestPace;

      const commandApi = makeCommandApi();
      const netApi = makeNetApi();
      const wsApi = makeWsApi();
      const jsenvApi = makeJsenvApi({ http: pluginHttp });
      const env = {
        version: process.env.APP_VERSION || "dev",
        getConfig: () => getPluginConfig(id) ?? {},
        // 原始 JSON 串供 sandbox.refreshConfig 判变化(未变跳过重建 host.config)。
        getConfigRaw: () => getPluginConfigRaw(id),
        permissions: initialPerms,
        // host.crypto 原语唯一实现源 = pluginCrypto.ts(md5/sha1/sha256/randomBytes/
        // aesEncrypt/aesDecrypt/rsaEncrypt)。与主线程沙箱( sandbox.ts 转发)、worker
        // (sandboxWorker.ts)三处共用同一实现,杜绝「后台任务签名能过、前台不能过」类漂移。
        crypto: createPluginCrypto(),
        http: pluginHttp,

        storage: makeScopedStorage(id),
        notify: {
          upsert: async (input: any) => { upsertPluginNotice(id, input || {}); return null; },
          clear: async (key: string) => { clearPluginNotice(id, String(key || "")); return null; },
        },
        log: (...args: any[]) => {
          const line = args.map((a) => String(a)).join(" ");
          // 批量任务子进程 bootstrap 阶段(发现/加载外置插件)插件自身的 host.log 输出
          // 降级为 debug;进入真正任务执行后 MF_BATCH_BOOTSTRAP 被清除,恢复正常 info。
          if (process.env.MF_BATCH_BOOTSTRAP === "1") pluginLog(id).debug(line);
          else pluginLog(id).info(line);
        },
        comm: {
          send: (targetId: string, message: any) => comm.send(targetId, message),
          broadcast: (message: any) => comm.broadcast(message),
          on: (handler: (message: any) => void) => comm.on(handler),
        },
        songs: {
          list: async (options?: any) => {
            const limit = Math.min(Math.max(Number(options?.limit) || 200, 1), 2000);
            const offset = Math.max(Number(options?.offset) || 0, 0);
            return db.select().from(songs).limit(limit).offset(offset).all().map(toPluginSong);
          },
          search: async (query: string, options?: any) => {
            const q = String(query || "").trim();
            if (!q) return [];
            const limit = Math.min(Math.max(Number(options?.limit) || 50, 1), 200);
            // 分词 AND 搜索：按空白切词，每个词需命中 title/artist/album 任一，
            // 词间 AND。替代旧的「整串 LIKE」——整串模式对 "歌名 歌手" 型多词
            // 查询必 0 命中（任何单字段都不会含完整串），曾迫使全部外置插件回退
            // 裸歌名搜索、歌手信息在第一轮丢失，导致榜单同名单曲错绑
            // （QQ 热歌榜《唯一》被绑成王力宏版）——此处为根因层修复。
            const tokens = q.split(/\s+/).filter(Boolean);
            const matchToken = (tok: string) => {
              const likeQ = `%${tok}%`;
              return or(like(songs.title, likeQ), like(songs.artist, likeQ), like(songs.album, likeQ));
            };
            const conds = tokens.map(matchToken);
            return db.select().from(songs)
              .where(conds.length === 1 ? conds[0] : and(...conds))
              .limit(limit).all().map(toPluginSong);
          },
          getById: async (songId: string) => {
            const s = db.select().from(songs).where(eq(songs.id, String(songId))).get();
            return s ? toPluginSong(s) : null;
          },
          // 批量库内匹配(方案A核心匹配器):插件榜单/推荐同步用——先匹配库、
          // 缺了才进,各插件不再各自复制 matchLocal 四维评分。入参/返回等长
          // 对齐,未命中为 null。语义与 remoteImport 导入前匹配完全同源。
          match: async (list: any) => {
            const arr = Array.isArray(list) ? list.slice(0, 2000) : [];
            return matchSongsToLibrary(arr as any);
          },
        },
        playlists: (() => {
          const legacyGateway = {
            upsert: async (pid: string, o: any) => upsertPluginPlaylist(String(pid), o || {}, id),
            delete: async (pid: string) => deletePlaylistCascade(String(pid)),
            updateCover: async (pid: string, coverSongId: string) => {
              const cover = firstPlayableCoverFile(String(pid), { preferSongId: String(coverSongId) });
              if (cover) sqlite.prepare("UPDATE playlists SET cover_art = ?, updated_at = ? WHERE id = ?").run(cover, new Date().toISOString(), String(pid));
              return { ok: true };
            },
            replaceEntries: async (pid: string, entries: any[]) => {
              // 刷新歌单只换条目:既有行的名称/描述/来源元数据原样保留,不得被
              // upsertPluginPlaylist 的缺省值抹掉(MF-003 —— 否则前端平台徽标与
              // findBySource 去重键随刷新丢失)。新歌单仍按默认值 + 当前插件归属创建。
              const existing = sqlite
                .prepare("SELECT name, comment, source_platform, source_url, source_plugin, external_id FROM playlists WHERE id = ?")
                .get(String(pid)) as any;
              return upsertPluginPlaylist(String(pid), {
                name: existing?.name || "插件歌单",
                description: existing?.comment ?? undefined,
                sourcePlatform: existing?.source_platform ?? undefined,
                sourceUrl: existing?.source_url ?? undefined,
                externalId: existing?.external_id ?? undefined,
                entries: entries || [],
              }, existing ? (existing.source_plugin ?? undefined) : id);
            },
          };
          const readableId = (raw: any): string => {
            let v = String(raw ?? "").trim();
            try { v = decodeURIComponent(v); } catch { /* 保持原值 */ }
            if (v.includes(":")) throw new Error(`物理副本 id 不允许经插件宿主桥访问: ${v}`);
            return v;
          };
          return {
            upsert: async (playlistId: string, opts: any) =>
              applyPluginPlaylistWritePolicy({ method: "upsert", pluginId: id, playlistId, opts: opts || {}, legacy: legacyGateway }),
            get: async (playlistId: string) => {
              const pid = readableId(playlistId);
              const p = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(pid) as any;
              if (!p) return null;
              const entries = sqlite.prepare("SELECT * FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(pid) as any[];
              return { ...p, entries };
            },
            // P1-2:轻量只读入口 —— 只回 playlists 行,不查 playlist_songs(避免把整张
            // 歌单条目跨 VM 编组回插件)。榜单类插件只读 id/name/cover_art/song_count 4 个
            // 标量,用 getMeta 即可,每条省掉一次大查询;get 保留不动(仍需 entries 的照用)。
            getMeta: async (playlistId: string) => {
              const pid = readableId(playlistId);
              const p = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(pid) as any;
              return p || null;
            },
            list: async () => listPluginManagedPlaylists(),
            replaceEntries: async (playlistId: string, entries: any[]) =>
              applyPluginPlaylistWritePolicy({ method: "replaceEntries", pluginId: id, playlistId, entries: entries || [], legacy: legacyGateway }),
            updateCover: async (playlistId: string, coverSongId: string) =>
              applyPluginPlaylistWritePolicy({ method: "updateCover", pluginId: id, playlistId, coverSongId: String(coverSongId ?? ""), legacy: legacyGateway }),
            findBySource: async (sourcePlatform: string, externalId: string) => {
              const p = sqlite.prepare("SELECT * FROM playlists WHERE source_platform = ? AND external_id = ? LIMIT 1").get(String(sourcePlatform), String(externalId)) as any;
              return p || null;
            },
            delete: async (playlistId: string) =>
              applyPluginPlaylistWritePolicy({ method: "delete", pluginId: id, playlistId, legacy: legacyGateway }),
          };
        })(),
        sources: {
          complete: async (opts: any) => completeFromSources(opts || {}),
          completeBatch: async (list: any) => completeBatchFromSources(list),
        },
        plugin: {
          getHostUrl: async () => process.env.DLNA_BASE_URL || "",
          getNetworkAddresses: async () => getNetworkAddresses(),
        },
        fs: makeFsApi(path.dirname(file)),
        command: commandApi,
        net: netApi,
        ws: wsApi,
        jsenv: jsenvApi,
        /** 沙箱销毁时联动清理该插件的宿主侧资源(子环境/常驻进程/socket/WS)。 */
        dispose: () => {
          for (const fn of [() => jsenvApi.disposeAll?.(), () => commandApi.dispose?.(), () => netApi.dispose?.(), () => wsApi.dispose?.()]) {
            try { fn(); } catch { /* ignore */ }
          }
        },
      };

      // ---- 懒加载分支:只登记元数据 + 懒门面,不建 QuickJS ----
      if (lazyEligible) {
        const mid = expectedManifest!.id;
        // id 冲突:内置/已注册插件优先(与下方急加载路径同一判定)。
        if (getPlugin(mid) && !reload) {
          log.warn(`[PLUGIN] 跳过外置插件 ${id}: 与已注册插件 id 冲突`);
          continue;
        }
        if (reload) {
          const prev = externalPlugins.get(mid);
          if (prev) {
            if (prev.impl) {
              try { pluginSandboxes.get(mid)?.dispose(); } catch { /* ignore */ }
              pluginSandboxes.delete(mid);
            }
            externalPlugins.delete(mid);
          } else if (getPlugin(mid)) {
            // 内置插件不可被外置遮蔽。
            log.warn(`[PLUGIN] 跳过外置插件 ${id}: 与内置插件 id 冲突,不可覆盖`);
            continue;
          }
        }
        const rec: ExternalPluginRecord = {
          id: mid,
          dir: path.dirname(file),
          file,
          expected: expectedManifest,
          env,
          initialPerms,
          appVersion,
          lazy: true,
          loaded: false,
          loading: null,
          methods: pluginMethodNames(expectedManifest!).filter((m) => !isSyncPluginMethod(m)),
          lastUsedAt: Date.now(),
        };
        externalPlugins.set(mid, rec);
        externalOwnedIds.add(mid);
        rec.facade = makeLazyImpl(rec);
        registerPlugin(expectedManifest!, rec.facade);
        loaded++;
        (isBatchChildProcess() ? log.debug : log.info)(
          `[PLUGIN] 已登记外置插件 ${mid} (${expectedManifest!.type}, ${expectedManifest!.capabilities.join("/")}) [懒加载,首次调用时建沙箱]`,
        );
        continue;
      }

      // ---- 急加载(index.js 同步契约插件 / 无合法 plugin.json 的老插件)----
      const code = fs.readFileSync(file, "utf8");
      const rec: ExternalPluginRecord = {
        id,
        dir: path.dirname(file),
        file,
        expected: expectedManifest,
        env,
        initialPerms,
        appVersion,
        lazy: false,
        loaded: false,
        loading: null,
        methods: [],
        lastUsedAt: Date.now(),
      };
      const { sandbox, impl } = await loadSandboxedPlugin(id, code, env, expectedManifest);
      if (await finishExternalLoad(rec, sandbox, impl, reload)) loaded++;
    } catch (e: any) {
      log.warn(`[PLUGIN] 加载外置插件 ${id} 失败: ${e?.message || e}`);
    }
  }

  // Only auto-seed when scanning the real data/plugins dir (the boot path); the
  // DB is already ready by then, so a second seed creates rows for the new ids
  // without touching existing ones.
  if (!rootDir && loaded > 0) seedPluginRows();
  return loaded;
}

// ==================== 外置推荐插件受控写接口实现(host.playlists / host.sources) ====================
// 这些实现只在沙箱宿主侧调用(由 sandbox.ts 的 hostAsync 转发),插件只拿到受控的
// host.playlists.* / host.sources.* 表面,无法直接触达 DB,权限在调用点由沙箱门控。

function refreshPluginPlaylistCounts(playlistId: string): void {
  const entries = sqlite.prepare("SELECT * FROM playlist_songs WHERE playlist_id = ?").all(playlistId) as any[];
  let duration = 0, count = 0;
  for (const e of entries) {
    if (e.playable && e.song_id) {
      const song = sqlite.prepare("SELECT duration FROM songs WHERE id = ?").get(e.song_id) as any;
      if (song) { duration += song.duration || 0; count++; }
    } else if (e.external_title) {
      duration += (e.external_duration || 0) / 1000;
      count++;
    }
  }
  sqlite.prepare("UPDATE playlists SET song_count = ?, duration = ?, updated_at = ? WHERE id = ?")
    .run(count, Math.round(duration), new Date().toISOString(), playlistId);
}

/** 按固定 id 创建或增量更新一张歌单(同名刷新覆盖)。entries 为混合条目:
 *  { songId, externalSongId?, externalTitle?, ... } 本地歌曲或外部条目。
 *
 * 2026-12 批量优化(P1):不再 DELETE 全表 + 重插,而是按 external_song_id 优先、
 * song_id 回退做 diff:
 *   - 已有行原地 UPDATE(position/绑定/外部元数据),保留 playlist_songs.id 与上轮绑定;
 *   - 新条目仅 INSERT,消失的条目才 DELETE;
 *   - 命中条目也可携带 external_song_id(平台:id)供下一轮刷新复用;
 *   - 占位条目本轮未命中但上轮已被 auto-match 绑定到库里仍存在的 song_id 时,保留该绑定
 *     (不覆盖回不可播占位),下一轮无需再在线搜索;
 *   - opts.skipAutoMatch=true 时跳过同轮后台 auto-match(插件自己已做过在线补全)。 */
/** 大 upsert 分块阈值默认值(条/块):超过即走影子暂存表分块路径(P2-2,2026-12-29)。 */
export const PLAYLIST_UPSERT_CHUNK_DEFAULT = 500;

/** 分块大小(条/块):MF_PLUGIN_UPSERT_CHUNK 可调,钳制在 100~2000;非法/未设回落默认 500。 */
export function playlistUpsertChunkSize(): number {
  const v = Number(process.env.MF_PLUGIN_UPSERT_CHUNK);
  if (Number.isFinite(v) && v > 0) return Math.min(2000, Math.max(100, Math.floor(v)));
  return PLAYLIST_UPSERT_CHUNK_DEFAULT;
}

/** 单条 upsert 计划(prevId=命中的旧行 id;null=新增行)。 */
interface PlaylistUpsertPlanRow {
  prevId: number | null;
  songId: string | null;
  position: number;
  playable: number;
  externalSongId: string | null;
  externalTitle: string | null;
  externalArtist: string | null;
  externalAlbum: string | null;
  externalDuration: number | null;
  unavailableReason: string | null;
}

/** 清理本歌单遗留的影子暂存行 + 超过 1 小时的僵尸暂存行(崩溃残留)。 */
function purgePlaylistStage(playlistId: string): void {
  try {
    const cutoff = new Date(Date.now() - 3600_000).toISOString();
    sqlite.prepare("DELETE FROM playlist_songs_stage WHERE playlist_id = ? OR created_at < ?").run(playlistId, cutoff);
  } catch {
    /* 清理失败不影响写入(下次 upsert 再清) */
  }
}

/**
 * 影子暂存表分块写入 + 单事务原子切换(P2-2,2026-12-29)。
 *  1) 每块独立短事务写入 playlist_songs_stage,块间 setImmediate 让出事件循环,
 *     期间 playlist_songs 旧行保持原样可读(不出现「半新半旧」);
 *  2) 最后一个短事务把暂存行原子切换进正式表(删落选旧行 → 更新匹配行 → 插入新行 →
 *     清本 token 暂存),任一步失败整事务回滚、旧数据不受影响。
 */
async function applyPlaylistUpsertChunked(
  playlistId: string,
  plan: PlaylistUpsertPlanRow[],
  chunkSize: number,
): Promise<void> {
  const token = `stg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const insStage = sqlite.prepare(
    `INSERT INTO playlist_songs_stage
       (token, playlist_id, prev_row_id, song_id, position, playable, external_song_id,
        external_title, external_artist, external_album, external_duration, unavailable_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertChunk = sqlite.transaction((rows: PlaylistUpsertPlanRow[]) => {
    for (const r of rows) {
      insStage.run(
        token, playlistId, r.prevId, r.songId, r.position, r.playable, r.externalSongId,
        r.externalTitle, r.externalArtist, r.externalAlbum, r.externalDuration, r.unavailableReason,
      );
    }
  });
  for (let i = 0; i < plan.length; i += chunkSize) {
    insertChunk(plan.slice(i, i + chunkSize));
    // 块间让出事件循环:主线程路径下其它请求/定时器不被单张大歌单写死
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const switchTx = sqlite.transaction(() => {
    // 1) 删掉本轮未匹配上的旧行(全量替换语义)
    sqlite.prepare(
      `DELETE FROM playlist_songs
        WHERE playlist_id = ?
          AND id NOT IN (
            SELECT prev_row_id FROM playlist_songs_stage
             WHERE token = ? AND playlist_id = ? AND prev_row_id IS NOT NULL
          )`,
    ).run(playlistId, token, playlistId);
    // 2) 匹配行就地更新(保留原行 id)
    sqlite.prepare(
      `UPDATE playlist_songs AS p
          SET song_id = s.song_id, position = s.position, playable = s.playable,
              external_song_id = s.external_song_id, external_title = s.external_title,
              external_artist = s.external_artist, external_album = s.external_album,
              external_duration = s.external_duration, unavailable_reason = s.unavailable_reason
         FROM playlist_songs_stage AS s
        WHERE s.token = ? AND s.playlist_id = ? AND s.prev_row_id IS NOT NULL AND p.id = s.prev_row_id`,
    ).run(token, playlistId);
    // 3) 新行按 position 顺序插入
    sqlite.prepare(
      `INSERT INTO playlist_songs
         (playlist_id, song_id, position, playable, external_song_id, external_title,
          external_artist, external_album, external_duration, unavailable_reason)
       SELECT playlist_id, song_id, position, playable, external_song_id, external_title,
              external_artist, external_album, external_duration, unavailable_reason
         FROM playlist_songs_stage
        WHERE token = ? AND playlist_id = ? AND prev_row_id IS NULL
        ORDER BY position, seq`,
    ).run(token, playlistId);
    // 4) 清掉本 token 暂存行
    sqlite.prepare("DELETE FROM playlist_songs_stage WHERE token = ?").run(token);
  });
  switchTx();
}

async function upsertPluginPlaylist(playlistId: string, opts: any, sourcePlugin?: string): Promise<any> {
  const now = new Date().toISOString();
  // 缺省名中性化(遗留 "ListenBrainz 推荐" 会把其他插件 replaceEntries 新建的歌单误标成 LB);
  // listenbrainz 插件自身 upsert 恒传 name,不受影响。
  const name = String(opts?.name || "插件歌单");
  const desc = opts?.description || "由插件生成的歌单";
  // 平台标签(前端显示徽标):插件可传 sourcePlatform(如 "netease"/"qq"/"kugou"/"soda")
  // 与 sourceUrl;缺省保持历史默认('listenbrainz' / lb://),向后兼容。
  const sourcePlatform = typeof opts?.sourcePlatform === "string" && opts.sourcePlatform ? String(opts.sourcePlatform) : "listenbrainz";
  const sourceUrl = typeof opts?.sourceUrl === "string" && opts.sourceUrl ? String(opts.sourceUrl) : `lb://${playlistId}`;
  // 远端平台歌单 ID:关键词搜索导入时设置,配合 findBySource 用于去重。
  const externalId = typeof opts?.externalId === "string" && opts.externalId ? String(opts.externalId) : null;
  // 归属插件 id(沙箱 env 闭包传入):前端据此显示「刷新」按钮并精确触发对应插件刷新。
  const plugin = sourcePlugin ? String(sourcePlugin) : null;
  const existing = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId) as any;
  if (!existing) {
    sqlite.prepare(`INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, NULL, ?, ?, ?, ?, 0, ?, ?)`)
      .run(playlistId, name, systemOwnerId(), desc, sourceUrl, sourcePlatform, plugin, externalId, now, now);
  } else {
    sqlite.prepare("UPDATE playlists SET name = ?, comment = ?, source_url = ?, source_platform = ?, source_plugin = ?, external_id = ?, updated_at = ? WHERE id = ?")
      .run(name, desc, sourceUrl, sourcePlatform, plugin, externalId, now, playlistId);
  }

  const entries = Array.isArray(opts?.entries) ? opts.entries : [];
  const prevRows = sqlite.prepare(
    "SELECT id, song_id, playable, external_song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position, id",
  ).all(playlistId) as any[];
  const byExt = new Map<string, any[]>();
  const bySong = new Map<string, any[]>();
  const pushMap = (m: Map<string, any[]>, k: string, row: any) => {
    const arr = m.get(k);
    if (arr) arr.push(row);
    else m.set(k, [row]);
  };
  for (const r of prevRows) {
    if (r.external_song_id) pushMap(byExt, String(r.external_song_id), r);
    if (r.song_id) pushMap(bySong, String(r.song_id), r);
  }
  const used = new Set<number>();
  const take = (m: Map<string, any[]>, key: string): any | null => {
    const arr = m.get(key);
    if (!arr) return null;
    for (const r of arr) {
      if (!used.has(Number(r.id))) {
        used.add(Number(r.id));
        return r;
      }
    }
    return null;
  };
  const songExistsCache = new Map<string, boolean>();
  const songExists = (id: string): boolean => {
    const hit = songExistsCache.get(id);
    if (hit !== undefined) return hit;
    let ok = false;
    try {
      ok = !!sqlite.prepare("SELECT 1 AS ok FROM songs WHERE id = ? LIMIT 1").get(id);
    } catch {
      ok = false;
    }
    songExistsCache.set(id, ok);
    return ok;
  };

  // P2-2(2026-12-29):先纯内存算出「每条条目 → 更新哪行(prevId) / 新增行」计划,
  // 再按规模选写库路径:小批量走原单事务路径(行为零变化);超阈值走影子暂存表分块
  //(applyPlaylistUpsertChunked:块间让出事件循环,最后单事务原子切换,不出现半新半旧)。
  const plan: PlaylistUpsertPlanRow[] = [];
  entries.forEach((e: any, i: number) => {
    if (!e) return;
    let sid: string | null = e.songId != null && String(e.songId).trim() ? String(e.songId) : null;
    let extId: string | null = e.externalSongId != null && String(e.externalSongId).trim() ? String(e.externalSongId) : null;
    const extTitleRaw = e.externalTitle != null ? String(e.externalTitle) : "";
    const extTitle: string | null = extTitleRaw !== "" ? extTitleRaw : null;
    const extArtist: string | null = e.externalArtist != null ? String(e.externalArtist) : null;
    const extAlbum: string | null = e.externalAlbum != null ? String(e.externalAlbum) : null;
    const extDurationNum = e.externalDuration != null ? Number(e.externalDuration) : NaN;
    const extDuration: number | null = Number.isFinite(extDurationNum) ? extDurationNum : null;
    // 旧契约:既无本地 songId 也无外部占位键的条目跳过(保持原有行为)
    if (!sid && !extId && !extTitle) return;

    let prev: any = null;
    if (extId) prev = take(byExt, extId);
    if (!prev && sid) prev = take(bySong, sid);

    if (prev) {
      // 占位条目本轮没有显式 songId:若上一轮已绑定到仍存在的歌曲,保留绑定
      if (!sid && prev.song_id && Number(prev.playable) === 1) {
        const prevSid = String(prev.song_id);
        if (songExists(prevSid)) sid = prevSid;
      }
      // 新条目未带外部键时保留旧外部键(旧插件 {songId} 升级后逐步补齐)
      if (!extId && prev.external_song_id) extId = String(prev.external_song_id);
    }
    const unavailableReason: string | null = sid ? null : (typeof e.unavailableReason === "string" && e.unavailableReason ? e.unavailableReason : "曲库中未找到");
    plan.push({
      prevId: prev ? Number(prev.id) : null,
      songId: sid,
      position: i,
      playable: sid ? 1 : 0,
      externalSongId: extId,
      externalTitle: extTitle,
      externalArtist: extArtist,
      externalAlbum: extAlbum,
      externalDuration: extDuration,
      unavailableReason,
    });
  });

  // 惰性清理遗留暂存行(历史崩溃残留 / 超过 1 小时的僵尸行),避免污染本次判定
  purgePlaylistStage(playlistId);

  const chunkSize = playlistUpsertChunkSize();
  const useChunked = plan.length > chunkSize || prevRows.length > chunkSize;
  if (useChunked) {
    const t0 = Date.now();
    log.warn(
      `[PLUGIN] 歌单 ${playlistId} 条目 ${entries.length} 条(有效 ${plan.length},旧行 ${prevRows.length})超过分块阈值 ${chunkSize},启用分块写入(影子暂存表 + 原子切换)`,
    );
    await applyPlaylistUpsertChunked(playlistId, plan, chunkSize);
    log.warn(`[PLUGIN] 歌单 ${playlistId} 分块写入完成,耗时 ${Date.now() - t0}ms`);
  } else {
    const updStmt = sqlite.prepare(
      `UPDATE playlist_songs
          SET song_id = ?, position = ?, playable = ?, external_song_id = ?, external_title = ?,
              external_artist = ?, external_album = ?, external_duration = ?, unavailable_reason = ?
        WHERE id = ?`,
    );
    const insStmt = sqlite.prepare(
      `INSERT INTO playlist_songs
         (playlist_id, song_id, position, playable, external_song_id, external_title, external_artist, external_album, external_duration, unavailable_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const delStmt = sqlite.prepare("DELETE FROM playlist_songs WHERE id = ?");
    sqlite.transaction(() => {
      for (const r of plan) {
        if (r.prevId != null) {
          updStmt.run(r.songId, r.position, r.playable, r.externalSongId, r.externalTitle, r.externalArtist, r.externalAlbum, r.externalDuration, r.unavailableReason, r.prevId);
        } else {
          insStmt.run(playlistId, r.songId, r.position, r.playable, r.externalSongId, r.externalTitle, r.externalArtist, r.externalAlbum, r.externalDuration, r.unavailableReason);
        }
      }
      for (const prev of prevRows) {
        if (!used.has(Number(prev.id))) delStmt.run(prev.id);
      }
    })();
  }

  refreshPluginPlaylistCounts(playlistId);
  // 封面:插件可传 coverUrl(官方榜单/歌单封面直链),优先下载缓存为歌单封面
  // (ref=pl-<id>,force 每次刷新到最新官方图);失败或未传时回退确定性选取——
  // 优先插件显式指定的 coverSongId;否则宿主自动从歌单自身可播条目中按
  // position 取第一首有封面的歌(歌曲封面 > 专辑封面);都没有则显式清空
  // (避免残留上一次的旧封面,造成「封面不稳定」)。
  let cover: string | null = null;
  const coverUrl = typeof opts?.coverUrl === "string" ? opts.coverUrl.trim() : "";
  if (coverUrl && /^https?:\/\//i.test(coverUrl)) {
    try {
      cover = await cacheRemoteCover(coverUrl, `pl-${playlistId}`, true);
    } catch {
      cover = null;
    }
  }
  if (!cover) {
    cover = firstPlayableCoverFile(playlistId, { preferSongId: opts?.coverSongId ? String(opts.coverSongId) : null });
  }
  sqlite.prepare("UPDATE playlists SET cover_art = ?, updated_at = ? WHERE id = ?").run(cover, now, playlistId);
  // 生成后自动补匹配:仍存在外部(不可播)条目时,后台经已启用在线源再匹配一轮
  // (复用共享宿主服务 matchPlaylistInBackground,与导入歌单 rebuildPlaylistEntries
  // 后的 auto-match 行为一致),成功即导入为可播 web 歌曲。失败不阻塞、不报错。
  // 插件若已自行完成在线补全,可传 skipAutoMatch:true 跳过同轮重复搜索。
  if (opts?.skipAutoMatch !== true) {
    const extCount = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ? AND playable = 0 AND external_title IS NOT NULL AND external_title <> ''",
    ).get(playlistId) as { n: number };
    if ((extCount?.n || 0) > 0) {
      // 阶段 4B:只写待匹配 job,由主进程 worker 限额消费;透传 matchProvider。
      const matchProvider = typeof opts?.matchProvider === "string" && opts.matchProvider ? opts.matchProvider : undefined;
      enqueueAutoMatchJob(playlistId, { matchProvider });
    }
  }
  return sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId);
}

/** 未匹配本地的曲目,经已启用 source 插件(go-music-dl 等)搜索并导入本地库,返回可播 songId。
 *  候选必须通过导入命中门禁(passesImportGate:标题+歌手强制、专辑/时长按配置),
 *  不再盲取搜索第一条——旧逻辑 songs[0] 直接导入是假源混入的第 3 条道。
 *  opts 扩展:album/duration(秒)由调用方插件透传,提供后门禁按全维度核实;
 *  sourceId 指定时只走该单个 source 插件(榜单插件固定 go-music-dl);
 *  source/remoteId(平台 + 平台歌曲 id):先按 songs.fingerprint(`${providerId}:${source}:${remoteId}`)
 *  直查库内已有行,命中直接返回 songId(不搜索、不过门禁);未命中且在线搜索无合格候选时记负缓存,
 *  TTL 内同一平台歌曲 id 不再重复搜索(force:true 绕过负缓存)。 */
/** 选出本次补全可用的在线搜索源（onlySource 为空时用全部已启用 search 插件）。 */
function selectCompleteSources(onlySource: string): { manifest: any; impl: any }[] {
  const selected: { manifest: any; impl: any }[] = [];
  for (const { manifest, impl } of getEnabledByCapability("search")) {
    if (onlySource && manifest.id !== onlySource) continue;
    if (!isStreamSourceAllowed(manifest.id)) continue; // 严格按播放来源优先级列表,列表外插件不参与补全取源
    // 榜单/推荐类插件(recommender)只提供榜单与元数据,自身不是可播源;
    // 即使没显式指定 sourceId,也绝不能把它们当在线补全源导入成 web 歌曲。
    if (String(manifest?.type || "").toLowerCase() === "recommender") continue;
    if (typeof impl?.search !== "function") continue;
    selected.push({ manifest, impl });
  }
  return selected;
}

/** 在搜索结果里按导入门禁过滤并取时长最接近的候选；无合格候选返回 null。 */
function pickBestCompleteCandidate(
  songs: any[],
  manifestId: string,
  target: { title: string; artist: string; wantAlbum: string; wantDuration: number },
): any | null {
  let best: any = null;
  let bestDurDiff = Infinity;
  for (const cand of songs) {
    if (!cand || !cand.id) continue;
    const normalized: any = {
      id: cand.id,
      source: cand.source || manifestId,
      name: cand.name || cand.title || target.title,
      artist: cand.artist || target.artist,
      album: cand.album || "",
      duration: cand.duration || 0,
      cover: cand.cover || "",
      extra: cand.extra || null,
    };
    const gate = passesImportGate(
      { title: target.title, artist: target.artist, album: target.wantAlbum, duration: target.wantDuration > 0 ? target.wantDuration : null },
      normalized,
    );
    if (!gate.ok) continue;
    // 排序:有期望时长取差值最小者;无期望时长取搜索序首位(diff=0 保证首个命中入选)。
    const diff = target.wantDuration > 0 && normalized.duration > 0
      ? Math.abs(normalized.duration - target.wantDuration)
      : 0;
    if (diff < bestDurDiff) { bestDurDiff = diff; best = normalized; }
  }
  return best;
}

async function completeFromSources(opts: any): Promise<{ songId: string | null }> {
  const artist = String(opts?.artist || "").trim();
  const title = String(opts?.title || "").trim();
  if (!artist && !title) return { songId: null };
  const wantAlbum = typeof opts?.album === "string" ? opts.album : "";
  const wantDuration = Number(opts?.duration || 0); // 秒
  const query = [artist, title].filter(Boolean).join(" ");
  // Explicit single-source routing: chart plugins pass sourceId="go-music-dl" so
  // online completion never fans out to every enabled search plugin.
  const onlySource = typeof opts?.sourceId === "string" && opts.sourceId ? opts.sourceId : "";
  const wantSource = typeof opts?.source === "string" ? opts.source.trim() : "";
  const remoteId = opts?.remoteId != null ? String(opts.remoteId).trim() : "";
  const force = opts?.force === true;

  const selected = selectCompleteSources(onlySource);
  if (!selected.length) return { songId: null };

  // 指纹直查 + 负缓存(仅当调用方提供平台与平台歌曲 id)
  const canCache = !!(wantSource && remoteId);
  const cacheScope = onlySource || selected.map((s) => s.manifest.id).join(",");
  const negKey = canCache ? `complete:${cacheScope}:${wantSource}:${remoteId}` : "";
  if (canCache) {
    try {
      const fps = selected.map(({ manifest }) => `${manifest.id}:${wantSource}:${remoteId}`);
      const ph = fps.map(() => "?").join(",");
      const row = sqlite.prepare(`SELECT id FROM songs WHERE fingerprint IN (${ph}) LIMIT 1`).get(...fps) as any;
      if (row?.id) {
        clearSearchNegativeCache(negKey);
        return { songId: String(row.id) };
      }
    } catch { /* 查询失败按未命中继续 */ }
    if (!force && isSearchNegativeCached(negKey)) return { songId: null };
  }

  let sawSearchResponse = false;
  for (const { manifest, impl } of selected) {
    try {
      // 在线源 search 契约是 (config, { query })——config 里含 baseUrl 等;此前
      // 单参 impl.search(query) 把字符串当 config 传,内置 go-music-dl 读不到
      // baseUrl → 补全恒失败 → 歌单全是外部占位。与 matchToOnlineSong 同约定。
      const config = getPluginConfig(manifest.id) || {};
      const res: any = await impl.search(config, { query });
      sawSearchResponse = true;
      const songs: any[] = Array.isArray(res?.songs) ? res.songs : [];
      const best = pickBestCompleteCandidate(songs, manifest.id, { title, artist, wantAlbum, wantDuration });
      if (!best) continue;
      const imp = await importOnlineSongs(manifest.id, [best], { userId: systemOwnerId(), gate: "verified" });
      if (imp?.songs && imp.songs[0]?.id) {
        if (canCache) clearSearchNegativeCache(negKey);
        return { songId: imp.songs[0].id };
      }
    } catch { /* 单源失败跳过,试下一个 */ }
  }
  // 只在确实收到搜索响应(而非全部异常/超时)时记负缓存,避免把瞬时故障放大成 7 天失败
  if (canCache && sawSearchResponse) markSearchNegative(negKey);
  return { songId: null };
}

/** 批量补全(资源优先):搜索串行(不放大上游并发),命中候选按 provider 合并后
 *  只调一次 importOnlineSongs —— 把逐首的指纹/歌手/专辑预载、事务、计数刷新、
 *  封面回填从 N 次压到 1 次。返回与入参等长的 { songId } 数组;失败/无命中为 null。 */
async function completeBatchChunk(list: any[]): Promise<{ songId: string | null }[]> {
  const results: { songId: string | null }[] = list.map(() => ({ songId: null }));
  if (!list.length) return results;

  type ItemState = {
    idx: number; artist: string; title: string; wantAlbum: string; wantDuration: number;
    onlySource: string; wantSource: string; remoteId: string; force: boolean; query: string;
    selected: { manifest: any; impl: any }[]; canCache: boolean; negKey: string;
  };
  const states: ItemState[] = [];
  const stateByIdx = new Map<number, ItemState>();
  for (let i = 0; i < list.length; i++) {
    const opts = list[i] || {};
    const artist = String(opts?.artist || "").trim();
    const title = String(opts?.title || "").trim();
    if (!artist && !title) continue;
    const onlySource = typeof opts?.sourceId === "string" && opts.sourceId ? opts.sourceId : "";
    const selected = selectCompleteSources(onlySource);
    if (!selected.length) continue;
    const wantSource = typeof opts?.source === "string" ? opts.source.trim() : "";
    const remoteId = opts?.remoteId != null ? String(opts.remoteId).trim() : "";
    const canCache = !!(wantSource && remoteId);
    const cacheScope = onlySource || selected.map((s) => s.manifest.id).join(",");
    const st: ItemState = {
      idx: i,
      artist,
      title,
      wantAlbum: typeof opts?.album === "string" ? opts.album : "",
      wantDuration: Number(opts?.duration || 0),
      onlySource,
      wantSource,
      remoteId,
      force: opts?.force === true,
      query: [artist, title].filter(Boolean).join(" "),
      selected,
      canCache,
      negKey: canCache ? `complete:${cacheScope}:${wantSource}:${remoteId}` : "",
    };
    states.push(st);
    stateByIdx.set(i, st);
  }

  // 阶段 1:指纹批量直查 + 负缓存短路(命中直接返回,不搜索)
  // 先把所有可缓存的指纹收集起来按 500 个一组 IN 查询(避免逐条 SELECT 打满 SQLite)。
  const fpsByState = new Map<number, string[]>();
  const allFps = new Set<string>();
  for (const st of states) {
    if (!st.canCache) continue;
    const fps = st.selected.map(({ manifest }) => `${manifest.id}:${st.wantSource}:${st.remoteId}`);
    fpsByState.set(st.idx, fps);
    for (const fp of fps) allFps.add(fp);
  }
  const fpToId = new Map<string, string>();
  const fpList = Array.from(allFps);
  const FP_QUERY_CHUNK = 500;
  for (let off = 0; off < fpList.length; off += FP_QUERY_CHUNK) {
    const chunk = fpList.slice(off, off + FP_QUERY_CHUNK);
    try {
      const ph = chunk.map(() => "?").join(",");
      const rows = sqlite.prepare(`SELECT id, fingerprint FROM songs WHERE fingerprint IN (${ph})`).all(...chunk) as any[];
      for (const row of rows) {
        if (row?.fingerprint && row?.id) fpToId.set(String(row.fingerprint), String(row.id));
      }
    } catch { /* 单块查询失败按未命中继续 */ }
  }
  const pending: ItemState[] = [];
  for (const st of states) {
    if (st.canCache) {
      const fps = fpsByState.get(st.idx) || [];
      let hit: string | undefined;
      for (const fp of fps) {
        const sid = fpToId.get(fp);
        if (sid) { hit = sid; break; }
      }
      if (hit) {
        clearSearchNegativeCache(st.negKey);
        results[st.idx] = { songId: hit };
        continue;
      }
      if (!st.force && isSearchNegativeCached(st.negKey)) continue;
    }
    pending.push(st);
  }

  // 阶段 2:串行搜索(与逐首补全相同上游节奏),批内按 provider+query 复用结果。
  // 连续失败熔断:同一 provider 连续 N 次抛错后,本轮跳过它剩余条目(不写负缓存,
  // 下一轮仍会重试),避免上游宕机/429 时整批空转消耗宿主调用与超时时间。
  const SEARCH_FAIL_STREAK_LIMIT = 5;
  const failStreak = new Map<string, number>();
  const searchCache = new Map<string, any>();
  const candidateGroups = new Map<string, { manifest: any; candidates: Map<string, any> }>();
  const itemHit = new Map<number, { manifestId: string; cand: any }>();
  const toMarkNegative: string[] = [];
  for (const st of pending) {
    let sawSearchResponse = false;
    for (const { manifest, impl } of st.selected) {
      if ((failStreak.get(manifest.id) || 0) >= SEARCH_FAIL_STREAK_LIMIT) continue;
      try {
        const cacheKey = `${manifest.id}\u0000${st.query}`;
        let res = searchCache.get(cacheKey);
        if (!res) {
          const config = getPluginConfig(manifest.id) || {};
          res = await impl.search(config, { query: st.query });
          searchCache.set(cacheKey, res);
        }
        failStreak.set(manifest.id, 0);
        sawSearchResponse = true;
        const songs: any[] = Array.isArray(res?.songs) ? res.songs : [];
        const best = pickBestCompleteCandidate(songs, manifest.id, {
          title: st.title, artist: st.artist, wantAlbum: st.wantAlbum, wantDuration: st.wantDuration,
        });
        if (!best) continue;
        let group = candidateGroups.get(manifest.id);
        if (!group) { group = { manifest, candidates: new Map() }; candidateGroups.set(manifest.id, group); }
        group.candidates.set(`${manifest.id}:${best.source}:${best.id}`, best);
        itemHit.set(st.idx, { manifestId: manifest.id, cand: best });
        break;
      } catch {
        failStreak.set(manifest.id, (failStreak.get(manifest.id) || 0) + 1);
      }
    }
    if (!itemHit.has(st.idx) && st.canCache && sawSearchResponse) toMarkNegative.push(st.negKey);
  }

  // 阶段 3:按 provider 各做一次批量入库(所有候选共用一次预载/事务/计数/封面回填)
  const importedByFp = new Map<string, string>();
  for (const [providerId, group] of candidateGroups) {
    try {
      const imp = await importOnlineSongs(providerId, Array.from(group.candidates.values()), {
        userId: systemOwnerId(), gate: "verified",
      });
      for (const s of imp?.songs || []) {
        if (s?.fingerprint && s?.id) importedByFp.set(s.fingerprint, s.id);
      }
    } catch { /* 整组入库失败:保持 null,不写负缓存 */ }
  }
  for (const [idx, hit] of itemHit) {
    const fp = `${hit.manifestId}:${hit.cand.source}:${hit.cand.id}`;
    const sid = importedByFp.get(fp);
    if (!sid) continue;
    results[idx] = { songId: sid };
    const st = stateByIdx.get(idx);
    if (st?.canCache) clearSearchNegativeCache(st.negKey);
  }
  for (const key of toMarkNegative) markSearchNegative(key);
  return results;
}

const COMPLETE_BATCH_CHUNK = 2000;
export async function completeBatchFromSources(list: any): Promise<{ songId: string | null }[]> {
  const all = Array.isArray(list) ? list : [];
  if (!all.length) return [];
  const out: { songId: string | null }[] = [];
  for (let off = 0; off < all.length; off += COMPLETE_BATCH_CHUNK) {
    out.push(...(await completeBatchChunk(all.slice(off, off + COMPLETE_BATCH_CHUNK))));
  }
  return out;
}
