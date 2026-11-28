// ==================== 渲染器设备健康聚合(阶段 5.4 / V19) ====================
//
// 目标:让 `/v1/peers` 与状态接口能区分「离线」「在线但未配置」「插件未加载」。
//
// 设计取舍:
// - 健康查询可能是异步(插件要探设备),但 `/v1/peers` 是高频同步出口 —— 因此
//   读路径只取**缓存**(cached)，过期则后台刷新(schedule)，绝不阻塞列表;
// - 首次调用没有缓存 → 不带 health 字段(纯增量,老客户端无感);
// - 未实现 `getDeviceHealth` / `player.getHealth` 的插件 → 不产生字段(不是假绿)。
import { createRendererPlayer, findRendererPlugin } from "../pluginAccess.js";
import type { RendererPlugin } from "../../plugins/types.js";
import type { RendererHealth } from "./types.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("renderer-health");
const CACHE_TTL_MS = 5_000;

interface CacheEntry {
  health: RendererHealth | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<RendererHealth | null>>();

function keyOf(protocol: string, deviceId: string): string {
  return `${protocol}\u0000${deviceId}`;
}

/**
 * 主动刷新一台设备的健康(异步;供 `/v1/peers` 后台刷新、测试与诊断入口)。
 * - 插件未加载 → 合成 `plugin-not-loaded`(V19 可区分「未加载」);
 * - 插件实现 getDeviceHealth → 优先;
 * - 否则 player.getHealth → 其次;都没有 → null(未知)。
 */
export function refreshRendererHealth(protocol: string, deviceId: string): Promise<RendererHealth | null> {
  const key = keyOf(protocol, deviceId);
  const running = inflight.get(key);
  if (running) return running;
  const task = (async (): Promise<RendererHealth | null> => {
    let health: RendererHealth | null = null;
    const found = findRendererPlugin(protocol);
    if (!found) {
      health = {
        available: false,
        needsSetup: false,
        setupReason: "plugin-not-loaded",
        lastError: null,
      };
    } else {
      const impl = found.impl as RendererPlugin;
      try {
        if (typeof impl.getDeviceHealth === "function") {
          health = await impl.getDeviceHealth(deviceId);
        } else {
          const player = createRendererPlayer(protocol, deviceId);
          const getHealth = player?.getHealth;
          if (typeof getHealth === "function") health = await getHealth.call(player);
        }
      } catch (e: any) {
        log.error(`device health failed protocol=${protocol} deviceId=${deviceId}`, {
          pluginId: found.manifest?.id,
          err: e?.message || e,
        });
        health = {
          available: false,
          needsSetup: false,
          setupReason: "health-error",
          lastError: String(e?.message || e).slice(0, 200),
        };
      }
    }
    cache.set(key, { health, at: Date.now() });
    return health;
  })();
  inflight.set(key, task);
  void task.then(
    () => inflight.delete(key),
    () => inflight.delete(key),
  );
  return task;
}

/** 读缓存(不触发刷新);未缓存/已过期返回 undefined。 */
export function cachedRendererHealth(protocol: string, deviceId: string): RendererHealth | undefined {
  const entry = cache.get(keyOf(protocol, deviceId));
  if (!entry) return undefined;
  if (Date.now() - entry.at > CACHE_TTL_MS) return undefined;
  return entry.health ?? undefined;
}

/** 后台刷新(列表读路径用):缓存新鲜/已有在途任务则跳过。 */
export function scheduleRendererHealthRefresh(protocol: string, deviceId: string): void {
  const key = keyOf(protocol, deviceId);
  const entry = cache.get(key);
  if (entry && Date.now() - entry.at <= CACHE_TTL_MS) return;
  if (inflight.has(key)) return;
  void refreshRendererHealth(protocol, deviceId).catch((e: any) => {
    log.debug(`schedule device health failed protocol=${protocol} deviceId=${deviceId}`, {
      err: e?.message || e,
    });
  });
}

/**
 * 给 peer 行附加 health 字段(唯一出口:`/v1/peers`)。
 * 只处理设备型 peer(kind 即协议);local/group 不附加。
 */
export function attachRendererHealth<T extends { peerId: string; kind?: string }>(
  peers: T[],
): (T & { health?: RendererHealth })[] {
  return peers.map((peer) => {
    const kind = peer.kind;
    if (!kind || kind === "local" || kind === "group") return peer;
    const prefix = `${kind}:`;
    if (!peer.peerId.startsWith(prefix)) return peer;
    const deviceId = peer.peerId.slice(prefix.length);
    if (!deviceId) return peer;
    const health = cachedRendererHealth(kind, deviceId);
    if (health) return { ...peer, health };
    scheduleRendererHealthRefresh(kind, deviceId);
    return peer;
  });
}

/** 测试/诊断用:清空缓存与在途表(不对外暴露 HTTP)。 */
export function resetRendererHealthCache(): void {
  cache.clear();
  inflight.clear();
}
