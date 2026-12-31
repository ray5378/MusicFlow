// ==================== 运行监控巡检引擎 ====================
// 只读探测 + 内存态状态机,绝不修改播放 / 队列 / 缓存状态。
//   - 按需巡检:只检查被至少一条「启用且开启监控告警」的通知订阅的对象;
//   - 全局一份对象检查状态,按「通知 + 对象」记录是否已发过异常与冷却;
//   - 启动宽限期 90s + 全部设备首轮 / MA 重连后基线;
//   - MA 断开时抑制设备级检查与告警,只发「MA 后端断开」;
//   - 同一通知内按物理设备 + 事件去重,多台同轮变化合并为一条;
//   - 告警状态不跨重启保留(全部内存态)。
import { createLogger } from "../../utils/logger.js";
import type { MaDiscoveredDevice } from "../ma/devices.js";
import { aggregateMonitorDevices, type PhysicalDevice } from "./deviceAggregation.js";
import { getMonitorConfig, type MonitorConfig } from "./config.js";
import { checkMaBackend, isMaBackendReady } from "./checkers/maBackend.js";
import { checkMaDevice, type DeviceStatusReader } from "./checkers/maDevice.js";
import { checkSourcePlugin } from "./checkers/sourcePlugin.js";
import { checkMediaSource } from "./checkers/mediaSource.js";
import { checkPlatformCredential, readExpiredCredentialPlatforms } from "./checkers/platformCredential.js";
import { checkHaosBackend } from "./checkers/haos.js";
import {
  isValidMonitorTargetId,
  type CheckResult,
  type MonitorCategory,
  type MonitorEvent,
  type MonitorObjectRef,
  type MonitorPayload,
  type MonitorTargetInfo,
} from "./types.js";

const log = createLogger("MONITOR");

export interface MonitorHookView {
  id: string;
  name: string;
  enabled: boolean;
  monitorEnabled: boolean;
  monitorTargets: string[];
}

export interface MonitorSourcePlugin {
  id: string;
  name: string;
  impl: any;
}

export interface MonitorMediaSource {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown> | string;
  enabled?: number | boolean;
}

export interface MonitorDeps {
  getConfig?: () => MonitorConfig;
  getHooks: () => MonitorHookView[];
  getDevices: () => readonly MaDiscoveredDevice[];
  isDeviceDisabled?: (d: MaDiscoveredDevice) => boolean;
  getDeviceAlias?: (d: MaDiscoveredDevice) => string;
  getSourcePlugins: () => MonitorSourcePlugin[];
  getMediaSources: () => MonitorMediaSource[];
  getExpiredCredentials?: () => string[];
  checkMaBackend?: () => Promise<CheckResult>;
  isMaReady?: () => boolean;
  checkHaosBackend?: () => Promise<CheckResult>;
  readDeviceStatus?: DeviceStatusReader;
  send: (hook: MonitorHookView, payload: MonitorPayload) => void | Promise<void>;
  now?: () => number;
  graceMs?: number;
}

interface ObjectState { fails: number; oks: number }
interface SendState { alerted: boolean; lastIssueAt: number; issueCount: number }
interface DeviceEvent extends DeviceAlertEvent {
  fromAll: boolean;
}

function categoryOf(id: string): MonitorCategory | null {
  if (id === "ma-devices:all" || id.startsWith("ma-device:")) return "ma_device";
  if (id.startsWith("source:")) return "source_plugin";
  if (id.startsWith("media:")) return "media_source";
  if (id === "ma:backend") return "ma_backend";
  if (id.startsWith("cookie:")) return "platform_credential";
  if (id === "haos:backend") return "haos_backend";
  return null;
}

/** 统一短句文案：<类别> <名> <状态>（对外只发这一句纯文本）。 */
export function monitorMessage(
  event: MonitorEvent,
  result: Pick<CheckResult, "id" | "name" | "category" | "reason">,
  _status: "ok" | "error" | "unknown",
): string {
  const recovered = event === "monitor_recovered";
  const issue = event === "monitor_issue";
  const suffix = recovered ? "已恢复" : issue ? "" : "测试";
  if (result.category === "ma_backend") {
    return recovered ? "MA 后端 已恢复" : issue ? "MA 后端 断开" : "MA 后端 测试";
  }
  if (result.category === "haos_backend") {
    return recovered ? "HAOS 已恢复" : issue ? "HAOS 断开" : "HAOS 测试";
  }
  if (result.category === "platform_credential") {
    return `${result.name} ${recovered ? "已恢复" : issue ? "已过期" : "测试"}`;
  }
  if (result.category === "source_plugin") {
    const n = result.name || result.id.slice("source:".length);
    return `音源插件 ${n} ${recovered ? "已恢复" : issue ? "异常" : "测试"}`;
  }
  if (result.category === "media_source") {
    return `媒体源 ${result.name} ${recovered ? "已恢复" : issue ? "连接失败" : "测试"}`;
  }
  // ma_device：全部 MA 设备兜底对象不带重复名称
  if (result.id === "ma-devices:all" || result.name === "全部 MA 设备") {
    return `MA 设备 ${recovered ? "已恢复" : issue ? "掉线" : (suffix || "测试")}`;
  }
  return `MA 设备 ${result.name} ${recovered ? "已恢复" : issue ? "掉线" : "测试"}`;
}

/** 多设备合并文案：同状态合并名称（MA 设备 A、B 掉线），混合状态逐台以「；」分隔。 */
export function deviceAlertMessage(events: readonly DeviceAlertEvent[]): string {
  const down = events.filter((e) => e.status === "error");
  const ok = events.filter((e) => e.status === "ok");
  if (down.length > 0 && ok.length > 0) {
    return events.map((e) => `MA 设备 ${e.name} ${e.status === "error" ? "掉线" : "已恢复"}`).join("；");
  }
  if (down.length > 0) return `MA 设备 ${down.map((e) => e.name).join("、")} 掉线`;
  return `MA 设备 ${ok.map((e) => e.name).join("、")} 已恢复`;
}

export interface DeviceAlertEvent {
  id: string;
  name: string;
  status: "ok" | "error";
  reason: string;
}

/** 单对象真实告警报文(手动模拟信号复用同一构造器,字段与文案完全一致)。 */
export function buildSingleAlertPayload(
  hook: Pick<MonitorHookView, "id" | "name">,
  result: CheckResult,
  event: "monitor_issue" | "monitor_recovered",
  extra: { simulated?: true; at?: string } = {},
): MonitorPayload {
  const status: "ok" | "error" = event === "monitor_issue" ? "error" : "ok";
  return {
    version: 1,
    source: "musicflow",
    event,
    ...(extra.simulated ? { simulated: true as const } : {}),
    category: result.category,
    object: {
      id: result.id,
      name: result.name,
      status,
      reason: result.reason || undefined,
      scope: result.category === "ma_device" ? "device" : undefined,
      kind: typeof result.meta?.kind === "string" ? result.meta.kind : undefined,
    },
    status,
    reason: result.reason || undefined,
    message: monitorMessage(event, result, status),
    notification: { id: hook.id, name: hook.name },
    at: extra.at || new Date().toISOString(),
  };
}

/** 按物理设备合并的真实告警报文(手动模拟信号复用同一构造器,字段与文案完全一致)。 */
export function buildDeviceAlertPayload(
  hook: Pick<MonitorHookView, "id" | "name">,
  events: readonly DeviceAlertEvent[],
  extra: { simulated?: true; at?: string } = {},
): MonitorPayload {
  const isIssue = events.some((e) => e.status === "error");
  const base: MonitorPayload = {
    version: 1,
    source: "musicflow",
    event: isIssue ? "monitor_issue" : "monitor_recovered",
    ...(extra.simulated ? { simulated: true as const } : {}),
    category: "ma_device",
    status: isIssue ? "error" : "ok",
    message: deviceAlertMessage(events),
    notification: { id: hook.id, name: hook.name },
    at: extra.at || new Date().toISOString(),
  };
  if (events.length === 1) {
    const e = events[0];
    return {
      ...base,
      object: { id: e.id, name: e.name, status: e.status, reason: e.reason || undefined, scope: "device" },
    };
  }
  const objects: MonitorObjectRef[] = events.map((e) => ({
    id: e.id, name: e.name, status: e.status, reason: e.reason || undefined, scope: "device",
  }));
  return { ...base, scope: "all_devices", objects };
}

export class MonitorEngine {
  private statuses = new Map<string, CheckResult>();
  private objectState = new Map<string, ObjectState>();
  private sendState = new Map<string, SendState>();
  private allDevicesBaseline = new Map<string, boolean>();
  private baselineReady = false;
  private maReadyPrev: boolean | null = null;
  private bufferingHistory = new Map<string, { position: number; stalled: number }>();
  private lastMediaCheckAt = new Map<string, number>();
  private startedAt: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: MonitorDeps) {
    this.startedAt = this.now();
  }

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
  private get graceUntil(): number { return this.startedAt + (this.deps.graceMs ?? 90_000); }

  /** 清空全部内存态(测试用;等价于进程重启语义)。 */
  reset(): void {
    this.statuses.clear();
    this.objectState.clear();
    this.sendState.clear();
    this.allDevicesBaseline.clear();
    this.baselineReady = false;
    this.maReadyPrev = null;
    this.bufferingHistory.clear();
    this.lastMediaCheckAt.clear();
    this.startedAt = this.now();
    this.stop();
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      void this.runCycle().catch((e) => {
        log.warn("[monitor] 巡检异常", { err: e instanceof Error ? e.message : String(e) });
      });
    };
    // 启动后先等 1 个周期再首轮,给 MA 首轮同步留时间;intervalSec 变更热生效。
    // 链式自调度:每轮回调先把 this.timer 置空(当前 timer 已触发),再重读配置挂下一个 timer。
    // 任何时刻只允许存在 1 个 timer——禁止在回调里对旧 timer 未清理时直接 setInterval,
    // 否则回调每触发一次定时器数就翻倍(1→2→4→…→2^n),约 20 分钟即可把 V8 堆撑爆。
    const arm = (ms: number) => {
      this.timer = setTimeout(() => {
        this.timer = null;
        arm(this.getConfig().intervalSec * 1000);
        tick();
      }, ms);
      this.timer.unref?.();
    };
    const intervalMs = this.getConfig().intervalSec * 1000;
    arm(intervalMs);
    log.info("[monitor] 巡检服务已启动", { intervalSec: intervalMs / 1000, graceMs: this.deps.graceMs ?? 90_000 });
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private getConfig(): MonitorConfig {
    return this.deps.getConfig ? this.deps.getConfig() : getMonitorConfig();
  }

  private deviceView() {
    return aggregateMonitorDevices(this.deps.getDevices(), {
      isDisabled: this.deps.isDeviceDisabled,
      aliasOf: this.deps.getDeviceAlias,
    });
  }

  /** 供 /v1/monitor/status 与页面展示的当前状态。 */
  getStatus(): { statuses: MonitorTargetInfo[]; activeHooks: number; inGrace: boolean } {
    const hooks = this.deps.getHooks().filter((h) => h.enabled && h.monitorEnabled);
    const subscribed = new Set<string>();
    for (const h of hooks) for (const t of h.monitorTargets) if (isValidMonitorTargetId(t)) subscribed.add(t);
    const view = this.deviceView();
    const deviceNameById = new Map(view.all.map((d) => [`ma-device:${d.id}`, d.name]));
    return {
      statuses: [...subscribed].map((id) => {
        const r = this.statuses.get(id);
        const disabled = id.startsWith("ma-device:") && view.disabledIds.has(id.slice("ma-device:".length));
        return {
          id,
          name: r?.name || deviceNameById.get(id) || this.fallbackName(id),
          category: categoryOf(id) || "ma_device",
          status: r ? r.health : "unchecked",
          reason: disabled ? "设备已禁用" : (r?.reason || undefined),
          checkedAt: r ? new Date(this.now()).toISOString() : undefined,
          ...(disabled ? { disabled: true } : {}),
        };
      }),
      activeHooks: hooks.length,
      inGrace: this.now() < this.graceUntil,
    };
  }

  private fallbackName(id: string): string {
    if (id === "ma-devices:all") return "全部 MA 设备";
    if (id === "ma:backend") return "MA 后端";
    if (id === "haos:backend") return "HAOS 智能家居";
    const p = this.deps.getSourcePlugins().find((s) => s.id === id.slice("source:".length));
    if (p) return p.name;
    const m = this.deps.getMediaSources().find((s) => s.id === id.slice("media:".length));
    if (m) return m.name;
    return id;
  }

  private sendStateKey(hookId: string, objectId: string): string {
    return `${hookId}::${objectId}`;
  }

  /** 单对象状态机:返回本轮是否应发 issue / recovered。 */
  private evaluate(hook: MonitorHookView, result: CheckResult, cfg: MonitorConfig): "issue" | "recovered" | null {
    const key = this.sendStateKey(hook.id, result.id);
    const st = this.objectState.get(result.id) || { fails: 0, oks: 0 };
    const snd = this.sendState.get(key) || { alerted: false, lastIssueAt: 0, issueCount: 0 };
    let event: "issue" | "recovered" | null = null;
    const now = this.now();

    if (result.health === "error") {
      st.fails += 1;
      st.oks = 0;
      const cooldownMs = cfg.cooldownSec * 1000;
      if (
        st.fails >= cfg.failThreshold &&
        now >= this.graceUntil &&
        (!snd.alerted || now - snd.lastIssueAt >= cooldownMs) &&
        snd.issueCount < cfg.maxAlerts
      ) {
        snd.alerted = true;
        snd.lastIssueAt = now;
        snd.issueCount += 1;
        event = "issue";
        if (snd.issueCount >= cfg.maxAlerts) {
          log.info("[monitor] 同项告警达到次数上限", {
            notification: hook.id,
            object: result.id,
            limit: cfg.maxAlerts,
          });
        }
      }
    } else if (result.health === "ok") {
      st.oks += 1;
      st.fails = 0;
      // 从未发过异常的对象不发恢复;恢复不受冷却与次数上限阻塞,恢复后计数清零。
      if (snd.alerted && st.oks >= cfg.recoverThreshold) {
        snd.alerted = false;
        snd.issueCount = 0;
        event = "recovered";
      }
    }
    this.objectState.set(result.id, st);
    this.sendState.set(key, snd);
    return event;
  }

  private async emitSingle(
    hook: MonitorHookView,
    result: CheckResult,
    event: "monitor_issue" | "monitor_recovered",
  ): Promise<void> {
    await this.deps.send(hook, buildSingleAlertPayload(hook, result, event, { at: new Date(this.now()).toISOString() }));
  }

  /** 执行一轮完整巡检。异常全部捕获,不影响播放。 */
  async runCycle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const cfg = this.getConfig();
      if (!cfg.enabled) return;
      const hooks = this.deps.getHooks().filter((h) => h.enabled && h.monitorEnabled);
      if (hooks.length === 0) {
        this.statuses.clear();
        this.baselineReady = false;
        return;
      }
      const subscribed = new Set<string>();
      for (const h of hooks) {
        for (const t of h.monitorTargets) if (isValidMonitorTargetId(t)) subscribed.add(t);
      }
      const categoryEnabled: Record<MonitorCategory, boolean> = {
        ma_device: cfg.monitorDevices,
        source_plugin: cfg.monitorSourcePlugins,
        media_source: cfg.monitorMediaSources,
        ma_backend: cfg.monitorMaBackend,
        platform_credential: cfg.monitorCredentials,
        haos_backend: cfg.monitorHaos,
      };
      const hasDeviceTarget = [...subscribed].some((id) => categoryOf(id) === "ma_device");
      const hasBackendTarget = subscribed.has("ma:backend");

      // ---- 1. MA 后端前置检查 ----
      let maResult: CheckResult | null = null;
      let maReady = false;
      if (hasBackendTarget || hasDeviceTarget) {
        maResult = this.deps.checkMaBackend
          ? await this.deps.checkMaBackend()
          : await checkMaBackend({ maxSyncAgeMs: Math.max(120_000, cfg.intervalSec * 2 * 1000) });
        this.statuses.set("ma:backend", maResult);
        maReady = maResult.health === "ok" && (
          this.deps.isMaReady ? this.deps.isMaReady() : isMaBackendReady()
        );
        if (this.maReadyPrev !== null && this.maReadyPrev !== maReady) {
          // MA 断开或重连后重建设备基线
          this.baselineReady = false;
          this.allDevicesBaseline.clear();
        }
        this.maReadyPrev = maReady;
        if (hasBackendTarget) {
          for (const h of hooks) {
            if (!h.monitorTargets.includes("ma:backend")) continue;
            const ev = this.evaluate(h, maResult, cfg);
            if (ev === "issue") await this.emitSingle(h, maResult, "monitor_issue");
            else if (ev === "recovered") await this.emitSingle(h, maResult, "monitor_recovered");
          }
        }
      }

      // ---- 2. 设备检查(MA 断开时抑制) ----
      if (categoryEnabled.ma_device && hasDeviceTarget) {
        if (!maReady) {
          // 不累计失败、不发离线;状态标记为未知(完全禁用设备由 getStatus 标「已禁用」)
          const disabledIds = this.deviceView().disabledIds;
          for (const id of subscribed) {
            if (categoryOf(id) !== "ma_device") continue;
            if (id.startsWith("ma-device:") && disabledIds.has(id.slice("ma-device:".length))) continue;
            this.statuses.set(id, {
              id, name: id === "ma-devices:all" ? "全部 MA 设备" : this.fallbackName(id),
              category: "ma_device", health: "unknown", reason: "MA 后端未连接，设备检查已暂停",
            });
          }
        } else {
          await this.runDeviceChecks(hooks, subscribed, cfg);
        }
      }

      // ---- 3. 其余三类检查(并发执行) ----
      const tasks: Promise<void>[] = [];
      if (categoryEnabled.source_plugin) {
        const plugins = this.deps.getSourcePlugins();
        for (const id of subscribed) {
          if (categoryOf(id) !== "source_plugin") continue;
          const pluginId = id.slice("source:".length);
          const p = plugins.find((x) => x.id === pluginId);
          tasks.push((async () => {
            const r = p
              ? await checkSourcePlugin(p.id, p.name, p.impl, cfg.pluginTimeoutSec * 1000)
              : { id, name: this.fallbackName(id), category: "source_plugin" as const, health: "unconfigured" as const, reason: "音源插件未启用或不存在" };
            this.statuses.set(id, r);
            for (const h of hooks) {
              if (!h.monitorTargets.includes(id)) continue;
              const ev = this.evaluate(h, r, cfg);
              if (ev === "issue") await this.emitSingle(h, r, "monitor_issue");
              else if (ev === "recovered") await this.emitSingle(h, r, "monitor_recovered");
            }
          })());
        }
      }
      if (categoryEnabled.media_source) {
        const sources = this.deps.getMediaSources();
        for (const id of subscribed) {
          if (categoryOf(id) !== "media_source") continue;
          // 媒体源按 mediaIntervalSec 独立节流,其余四类按 intervalSec。
          const last = this.lastMediaCheckAt.get(id) ?? -Infinity;
          if (this.now() - last < cfg.mediaIntervalSec * 1000) continue;
          this.lastMediaCheckAt.set(id, this.now());
          const sourceId = id.slice("media:".length);
          const s = sources.find((x) => x.id === sourceId);
          tasks.push((async () => {
            const r = s
              ? await checkMediaSource(s, cfg.probeTimeoutSec * 1000)
              : { id, name: this.fallbackName(id), category: "media_source" as const, health: "unconfigured" as const, reason: "媒体源不存在" };
            this.statuses.set(id, r);
            for (const h of hooks) {
              if (!h.monitorTargets.includes(id)) continue;
              const ev = this.evaluate(h, r, cfg);
              if (ev === "issue") await this.emitSingle(h, r, "monitor_issue");
              else if (ev === "recovered") await this.emitSingle(h, r, "monitor_recovered");
            }
          })());
        }
      }
      if (categoryEnabled.platform_credential) {
        const expired = this.deps.getExpiredCredentials
          ? this.deps.getExpiredCredentials()
          : readExpiredCredentialPlatforms();
        for (const id of subscribed) {
          if (categoryOf(id) !== "platform_credential") continue;
          const platform = id.slice("cookie:".length);
          const r = checkPlatformCredential(platform, expired);
          this.statuses.set(id, r);
          for (const h of hooks) {
            if (!h.monitorTargets.includes(id)) continue;
            const ev = this.evaluate(h, r, cfg);
            if (ev === "issue") await this.emitSingle(h, r, "monitor_issue");
            else if (ev === "recovered") await this.emitSingle(h, r, "monitor_recovered");
          }
        }
      }
      if (categoryEnabled.haos_backend && subscribed.has("haos:backend")) {
        tasks.push((async () => {
          const r = this.deps.checkHaosBackend
            ? await this.deps.checkHaosBackend()
            : await checkHaosBackend({ timeoutMs: cfg.probeTimeoutSec * 1000 });
          this.statuses.set("haos:backend", r);
          for (const h of hooks) {
            if (!h.monitorTargets.includes("haos:backend")) continue;
            const ev = this.evaluate(h, r, cfg);
            if (ev === "issue") await this.emitSingle(h, r, "monitor_issue");
            else if (ev === "recovered") await this.emitSingle(h, r, "monitor_recovered");
          }
        })());
      }
      await Promise.all(tasks);
    } finally {
      this.running = false;
    }
  }

  private async runDeviceChecks(
    hooks: MonitorHookView[],
    subscribed: Set<string>,
    cfg: MonitorConfig,
  ): Promise<void> {
    const view = this.deviceView();
    const byId = new Map<string, PhysicalDevice>();
    for (const d of view.active) byId.set(d.id, d);
    const disabledIds = view.disabledIds;
    const hasAll = subscribed.has("ma-devices:all");
    const results = new Map<string, CheckResult>();

    // 完全禁用的历史订阅:不巡检、不告警、清空旧状态机记录,保留订阅以便重新启用后自动恢复。
    for (const id of subscribed) {
      if (!id.startsWith("ma-device:")) continue;
      const devId = id.slice("ma-device:".length);
      if (!disabledIds.has(devId)) continue;
      this.statuses.delete(id);
      this.objectState.delete(id);
      for (const hook of hooks) this.sendState.delete(this.sendStateKey(hook.id, id));
      this.bufferingHistory.delete(devId);
      this.allDevicesBaseline.delete(devId);
    }

    // 检查 all 范围展开后的每台物理设备 + 每个显式订阅的单台设备(去重)。
    const targets = new Set<string>();
    if (hasAll) for (const d of byId.values()) targets.add(`ma-device:${d.id}`);
    for (const id of subscribed) {
      if (id.startsWith("ma-device:") && !disabledIds.has(id.slice("ma-device:".length))) targets.add(id);
    }
    await Promise.all([...targets].map(async (id) => {
      const devId = id.slice("ma-device:".length);
      const dev = byId.get(devId) || null;
      const r = await checkMaDevice(dev, devId, this.fallbackName(id), {
        timeoutMs: cfg.probeTimeoutSec * 1000,
        readStatus: this.deps.readDeviceStatus,
        bufferingHistory: this.bufferingHistory,
      });
      results.set(id, r);
    }));
    for (const [id, r] of results) this.statuses.set(id, r);
    if (hasAll) {
      const vals = [...results.values()];
      const bad = vals.filter((r) => r.health === "error");
      this.statuses.set("ma-devices:all", {
        id: "ma-devices:all", name: "全部 MA 设备", category: "ma_device",
        health: bad.length ? "error" : "ok",
        reason: bad.length ? `${bad.length} 台设备异常` : "",
      });
    }

    // 全部设备首轮(或 MA 重连后首轮)建立基线,不补发当前已离线设备;
    // 显式订阅的单台设备不做基线,本轮仍按真实状态判定。
    const graceOver = this.now() >= this.graceUntil;
    const baselineCycle = hasAll && !this.baselineReady && graceOver;
    if (baselineCycle) {
      for (const [id, r] of results) {
        this.allDevicesBaseline.set(id.slice("ma-device:".length), r.health === "ok");
      }
      this.baselineReady = true;
    }
    if (!graceOver) return;

    // 按「通知 + 物理设备」去重并评估状态机。
    for (const hook of hooks) {
      const allSubscribed = hook.monitorTargets.includes("ma-devices:all");
      const singleSet = new Set(hook.monitorTargets.filter((t) => t.startsWith("ma-device:")));
      const events: DeviceEvent[] = [];
      const seen = new Set<string>();
      const consider = (id: string, fromAll: boolean) => {
        if (seen.has(id)) return;
        const r = results.get(id);
        if (!r) return;
        const ev = this.evaluate(hook, r, cfg);
        seen.add(id);
        if (ev === "issue" || ev === "recovered") {
          events.push({
            id: r.id,
            name: r.name,
            status: ev === "issue" ? "error" : "ok",
            reason: r.reason || "",
            fromAll,
          });
        }
      };
      if (allSubscribed && !baselineCycle) for (const id of results.keys()) consider(id, true);
      for (const id of singleSet) consider(id, false);
      if (events.length === 0) continue;
      await this.deps.send(hook, buildDeviceAlertPayload(hook, events, { at: new Date(this.now()).toISOString() }));
    }
  }
}

let singleton: MonitorEngine | null = null;

/** 装配层注入真实依赖并启动服务(幂等)。 */
export function startHealthMonitor(deps: MonitorDeps): MonitorEngine {
  if (singleton) return singleton;
  singleton = new MonitorEngine(deps);
  singleton.start();
  return singleton;
}

export function getHealthMonitor(): MonitorEngine | null {
  return singleton;
}

export function stopHealthMonitor(): void {
  singleton?.stop();
  singleton = null;
}
