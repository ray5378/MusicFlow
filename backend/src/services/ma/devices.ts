// ==================== MA 设备发现 → MusicFlow 设备表 ====================
//
// 只做两件事：
//   1. 把 MA `players/all` 的返回映射成「旧栈设备 id + 协议类型」；
//   2. 在 MA 事件 / 周期兜底时把结果交给注入的 sink（写三张设备表 / peer）。
//
// id 口径与 Python 版验证结果一致（旧栈设备表主键）：
//   - AirPlay：MA `ap<小写 MAC>` → 大写 MAC（旧栈 `_raop` 服务名前缀就是大写 MAC）；
//   - DLNA：MA `uuid:<udn>` → 去掉 `uuid:`（旧栈 SSDP 解析同样剥前缀）；
//   - Sendspin：保留 `spb_...` 原样。
// 不归一会出现「同一台设备两行」：MA 新增一行、旧栈的别名/禁用状态留在另一行。
import type { MaApiClient, MaEvent } from "./client.js";
import type { MaConfig } from "./types.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("MA-Devices");

export type MaDeviceKind = "airplay" | "dlna" | "sendspin";

/** 一条从 MA 映射出来的可播放设备（组播放器不在此列，由 T4 处理）。 */
export interface MaDiscoveredDevice {
  kind: MaDeviceKind;
  /** 旧栈设备表 / peer id 使用的主键。 */
  deviceId: string;
  name: string;
  available: boolean;
  /** MA universal player id：播放时作为 queue_id / player_id 下发。 */
  maPlayerId: string;
  /** MA 原始 output_protocol_id（AirPlay 为 `ap...`、DLNA 为 `uuid:...`）。 */
  protocolId: string;
}

export interface MaDeviceSinks {
  airplay(devices: MaDiscoveredDevice[]): void;
  dlna(devices: MaDiscoveredDevice[]): void;
  sendspin(devices: MaDiscoveredDevice[]): void;
  /** 快照未变化时的心跳刷新（可选）：AirPlay 内存表按 90s 无刷新判离线，
   *  若只在签名变化时写表，MA 清单稳定后设备会被永久标离线（2026-12-08 真机）。 */
  refresh?(devices: MaDiscoveredDevice[]): void;
  /** 每轮对账成功后回调（可选，**含快照未变化的那一轮**）。
   *  唤醒窗口靠它判「目标是否已重新出现在 players/all」，所以两条分支都要调。 */
  synced?(devices: MaDiscoveredDevice[]): void;
}

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
}

function firstString(data: Rec, ...keys: string[]): string {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function playerIdOf(player: Rec): string {
  return firstString(player, "player_id", "id", "playerId");
}

/** `airplay` / `dlna` / `sendspin` / `group` / 其它。 */
export function protocolKindOf(domain: string): MaDeviceKind | "group" | "unknown" {
  const text = (domain || "").toLowerCase();
  for (const kind of ["airplay", "dlna", "sendspin"] as const) {
    if (text.includes(kind)) return kind;
  }
  if (text.includes("group")) return "group";
  return "unknown";
}

/** 把 MA 协议 id 归一成旧栈设备表主键（见文件头）。 */
export function canonicalDeviceId(protocolId: string, kind: MaDeviceKind): string {
  if (kind === "airplay") {
    const withPrefix = /^ap([0-9a-fA-F]{12})$/.exec(protocolId);
    if (withPrefix) return withPrefix[1].toUpperCase();
    if (/^[0-9a-fA-F]{12}$/.test(protocolId)) return protocolId.toUpperCase();
  }
  if (kind === "dlna" && /^uuid:/i.test(protocolId)) {
    return protocolId.slice(5);
  }
  return protocolId;
}

function protocolsOf(player: Rec): Rec[] {
  const value = player.output_protocols;
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((v): v is Rec => v !== null);
}

/** 无 `output_protocols` 的旧版 MA：退化为按 player 的 provider 判断协议。 */
function playerProviderDomain(player: Rec): string {
  const provider = player.provider;
  if (typeof provider === "string") return provider;
  const obj = asRecord(provider);
  if (obj) return firstString(obj, "domain", "instance_id", "id");
  return firstString(player, "provider_id", "providerId", "provider_domain");
}

function playersList(result: unknown): Rec[] {
  if (Array.isArray(result)) return result.map(asRecord).filter((v): v is Rec => v !== null);
  const obj = asRecord(result);
  if (!obj) return [];
  for (const key of ["players", "items", "data"]) {
    const value = obj[key];
    if (Array.isArray(value)) return value.map(asRecord).filter((v): v is Rec => v !== null);
  }
  return [obj];
}

function allowlisted(item: MaDiscoveredDevice, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true;
  const candidates = new Set([
    item.maPlayerId,
    item.protocolId,
    item.deviceId,
  ]);
  for (const raw of allowlist) {
    const want = raw.trim();
    if (!want) continue;
    if (candidates.has(want)) return true;
    for (const candidate of candidates) {
      if (candidate.toLowerCase() === want.toLowerCase()) return true;
    }
  }
  return false;
}

/** MA `players/all` 结果 → 设备列表（已按 kind+deviceId 去重并稳定排序）。 */
export function listDiscoveredDevices(
  result: unknown,
  allowlist: readonly string[] = [],
): MaDiscoveredDevice[] {
  const byKey = new Map<string, MaDiscoveredDevice>();
  for (const player of playersList(result)) {
    const ptype = String(player.type ?? "").toLowerCase();
    if (ptype === "group") continue; // 组播放器由 T4 单独同步
    const maPlayerId = playerIdOf(player);
    if (!maPlayerId) continue;
    const name = firstString(player, "display_name", "name") || maPlayerId;
    const playerAvailable = player.available !== false;
    const protocols = protocolsOf(player);

    if (protocols.length === 0) {
      const kind = protocolKindOf(playerProviderDomain(player));
      if (kind !== "airplay" && kind !== "dlna" && kind !== "sendspin") continue;
      byKey.set(`${kind}:${maPlayerId}`, {
        kind,
        deviceId: maPlayerId,
        name,
        available: playerAvailable,
        maPlayerId,
        protocolId: "",
      });
      continue;
    }

    for (const protocol of protocols) {
      const protocolId = firstString(protocol, "output_protocol_id");
      if (!protocolId) continue;
      const kind = protocolKindOf(String(protocol.protocol_domain ?? ""));
      if (kind !== "airplay" && kind !== "dlna" && kind !== "sendspin") continue;
      const deviceId = canonicalDeviceId(protocolId, kind);
      byKey.set(`${kind}:${deviceId}`, {
        kind,
        deviceId,
        name,
        available: playerAvailable && protocol.available !== false,
        maPlayerId,
        protocolId,
      });
    }
  }

  const list = Array.from(byKey.values()).filter((item) => allowlisted(item, allowlist));
  list.sort((a, b) => (a.kind === b.kind ? (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0) : a.kind < b.kind ? -1 : 1));
  return list;
}

const SYNC_DEBOUNCE_MS = 300;
const PERIODIC_SYNC_MS = 60_000;
/** MA 设备旋钮 / MA UI 连转时会连发 player_updated，按 peerId 合并后再广播，
 *  避免把 WS 与 HA 事件通道刷爆（150ms 是「人手一次调节」的经验窗）。 */
const VOLUME_SYNC_DEBOUNCE_MS = 150;
const PLAYER_EVENTS = new Set([
  "player_added",
  "player_updated",
  "player_removed",
  "player_config_updated",
]);

/**
 * 把 MA 设备变化推给 MusicFlow 的三张设备表 / peer 层。
 *
 * 事件只作为「尽快同步」的触发器：真正的事实来源始终是一次完整的 `players/all`。
 * 这样 `player_updated`（可能很频繁）不会造成增量状态漂移，重复结果也不会反复
 * 触发 sink（签名相同直接跳过）。
 */
export class MaDeviceSync {
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private lastSignature = "";
  /** 最近一次成功 players/all 对账的毫秒时间戳(运行监控判同步新鲜度)。 */
  private lastSyncAt = 0;
  private stopped = false;
  private syncing: Promise<void> | null = null;
  /** 最近一次成功对账的设备快照：播放器工厂用它把旧栈设备 id 反查成 MA player id。 */
  private devices: MaDiscoveredDevice[] = [];
  /** ② MA 外部音量变更回灌：待广播队列（peerId → 事件带来的权威 patch）+ 合并定时器。 */
  private volumeTimer: NodeJS.Timeout | null = null;
  private pendingVolume = new Map<string, { volume?: number; muted?: boolean }>();
  /** 上次已广播的音量面：同一值不重复推，避免写后广播与事件回灌双发。 */
  private lastVolume = new Map<string, { volume: number; muted: boolean }>();

  constructor(
    private readonly client: MaApiClient,
    private readonly cfg: MaConfig,
    private readonly sinks: MaDeviceSinks,
  ) {}

  async start(): Promise<void> {
    if (this.stopped) return;
    this.client.onEvent((event) => this.onEvent(event));
    this.timer = setInterval(() => {
      void this.safeSync("periodic");
    }, PERIODIC_SYNC_MS);
    this.timer.unref?.();

    try {
      await this.client.connect();
    } catch (err) {
      // `on` 模式：MA 是硬依赖，交给调用方失败退出；`observe` 只读验证允许先空列表，
      // 客户端自身的重连 + 周期同步会继续补。
      if (this.cfg.control === "on") {
        this.stop();
        throw err;
      }
      log.warn("MA 连接失败，observe 模式等待重连", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    await this.safeSync("start");
  }

  /** 最近一次成功对账的设备（只读快照）。 */
  get currentDevices(): readonly MaDiscoveredDevice[] {
    return this.devices;
  }

  /** 最近一次成功同步时间(ms);0 = 尚未成功同步。 */
  get lastSyncTime(): number {
    return this.lastSyncAt;
  }

  /** 立即拉一次 `players/all`；并发调用共享同一轮结果。 */
  async syncNow(): Promise<void> {
    if (this.stopped) return;
    if (this.syncing) return this.syncing;
    this.syncing = this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = null;
    }
    if (this.volumeTimer) {
      clearTimeout(this.volumeTimer);
      this.volumeTimer = null;
    }
    this.pendingVolume.clear();
    this.client.onEvent(null);
  }

  private async doSync(): Promise<void> {
    const result = await this.client.command("players/all");
    const devices = listDiscoveredDevices(result, this.cfg.allowlist);
    this.lastSyncAt = Date.now();
    // 唤醒窗口对账放在签名判定之前：设备重新上线会改签名走上面那条，但「窗口到期
    // 清理」这类空转也要发生，否则登记表会一直挂着过期条目。
    this.sinks.synced?.(devices);
    const signature = JSON.stringify(devices);
    if (signature === this.lastSignature) {
      // 快照没变也要刷一次 AirPlay 内存表的 lastSeen：该表 90s 不刷新就判离线，
      // 而签名不变时不会再走 sink ⇒ 设备会永久显示掉线。
      this.sinks.refresh?.(devices);
      return;
    }
    this.devices = devices;
    this.sinks.airplay(devices.filter((d) => d.kind === "airplay"));
    this.sinks.dlna(devices.filter((d) => d.kind === "dlna"));
    this.sinks.sendspin(devices.filter((d) => d.kind === "sendspin"));
    // sink 全部成功后才记住签名：任一写表失败时下一轮还会重试，而不是被跳过。
    this.lastSignature = signature;
    // [B 方案 2026-12-10] 台账变了（设备上线/离线、或 MA 容器重建导致 universal id
    // 全部重生成）⇒ 把存量音色重推一遍。签名不变时不触发，所以不是热路径开销。
    // 动态 import 规避 ma/devices → ma/dsp → ma/player → ma/runtime 的初始化环。
    void import("./dsp.js")
      .then((m) => m.syncAllDspToMa())
      .catch(() => {});
  }

  private async safeSync(label: string): Promise<void> {
    try {
      await this.syncNow();
    } catch (err) {
      log.warn(`MA 设备同步失败(${label})`, {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private onEvent(event: MaEvent): void {
    if (this.stopped) return;
    // ② 音量变化是「必须实时回显」的事件：先单独走回灌，不等 300ms 的设备表同步。
    if (event.event === "player_updated") this.onPlayerUpdated(event);
    if (!PLAYER_EVENTS.has(event.event)) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.safeSync(event.event);
    }, SYNC_DEBOUNCE_MS);
    this.debounce.unref?.();
  }

  /** ② MA 侧改了音量（设备旋钮 / MA UI / 别的客户端）→ 反查 MF peerId → WS 广播。
   *  一个 MA universal player 可能同时映射多个协议设备（如 AirPlay + DLNA），
   *  全部回灌。事件 data 带 volume_level/volume_muted 时直接用；缺失字段在
   *  flush 时按统一读入口 `readPeerVolume` 补（MA live → 本地兜底）。 */
  private onPlayerUpdated(event: MaEvent): void {
    const data = asRecord(event.data);
    const maPlayerId = (data ? playerIdOf(data) : "") || event.object_id || "";
    if (!maPlayerId) return;
    const hits = this.devices.filter((d) => d.maPlayerId === maPlayerId);
    if (hits.length === 0) return;
    const patch: { volume?: number; muted?: boolean } = {};
    if (data && typeof data.volume_level === "number") patch.volume = data.volume_level;
    if (data && typeof data.volume_muted === "boolean") patch.muted = data.volume_muted;
    for (const d of hits) this.pendingVolume.set(`${d.kind}:${d.deviceId}`, { ...patch });
    if (this.volumeTimer) clearTimeout(this.volumeTimer);
    this.volumeTimer = setTimeout(() => {
      this.volumeTimer = null;
      void this.flushVolume();
    }, VOLUME_SYNC_DEBOUNCE_MS);
    this.volumeTimer.unref?.();
  }

  /** 合并窗口到点后一次性回灌；值与上次已广播的比对，相同则跳过（写后广播与
   *  事件回灌天然会各来一次，去重避免 WS/HA 事件通道无谓刷新）。 */
  private async flushVolume(): Promise<void> {
    const pending = new Map(this.pendingVolume);
    this.pendingVolume.clear();
    if (pending.size === 0) return;
    try {
      // 动态 import 规避 ma/devices → ma/peerVolumeView → peer → group → ma/player
      // → ma/runtime → ma/devices 的加载环（peerVolumeView 本身不静态指回本文件）。
      const { broadcastPeerVolume, readPeerVolume } = await import("./peerVolumeView.js");
      for (const [peerId, patch] of pending) {
        let volume = patch.volume;
        let muted = patch.muted;
        if (volume === undefined || muted === undefined) {
          const snap = await readPeerVolume(peerId);
          volume ??= snap.volume;
          muted ??= snap.muted;
        }
        const v = Math.max(0, Math.min(100, Math.round(volume)));
        const m = !!muted;
        const prev = this.lastVolume.get(peerId);
        if (prev && prev.volume === v && prev.muted === m) continue;
        this.lastVolume.set(peerId, { volume: v, muted: m });
        broadcastPeerVolume(peerId, { volume: v, muted: m });
      }
    } catch (err) {
      log.warn("MA 音量事件回灌失败", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
