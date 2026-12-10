// AirPlay 设备台账(件记录)读写 —— L3-b-1 纯搬迁：原 services/airplay/control.ts 的
// 六个台账函数（wireAirPlayPersistence / loadPersistedAirPlayDevices / setAirPlayAlias /
// setAirPlayDisabled / deleteAirPlayDeviceRecord / isAirPlayDeviceDisabled）与它们私有的
// 两个落库辅助（upsertAirPlayDeviceRow / upsertFromDb）原样搬入，**函数体语义未改**。
//
// 目的：让「设备台账」脱离待删的 native AirPlay 传输子树。消费方（routes/api/*、
// index.ts、plugin/renderers/airplay.ts）后续可改从本模块取；control.ts 仍 re-export，
// 旧 import 路径与 vi.mock 目标继续可用，行为零变化。
//
// ⚠️ 依赖方向（B1 边界守卫要求，见 docs/renderer-plugin-migration-plan.md §4.2b）：
//   本模块位于 deviceRegistry（中立层），**不得静态引用 airplay 协议子树的值导出**。
//   设备发现/内存 map 与持久化 hook 一律由 control.ts 通过 setAirPlayDeviceAccess
//   注入（与 dlnaRecords 的 setDeviceRuntimeCleanup 同款依赖反转）；类型仍用
//   `import type`（守卫放行类型导入）。
import { sqlite } from "../../db/index.js";
import type { AirPlayDevice } from "../airplay/discovery.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("airplay-records");

function isoNow(): string { return new Date().toISOString(); }

/** control.ts 注入的 native 侧能力（发现流程的内存 map + 持久化 hook）。 */
export interface AirPlayDeviceAccess {
  get(deviceId: string): AirPlayDevice | undefined;
  addPersisted(dev: AirPlayDevice): void;
  remove(deviceId: string): void;
  setPersist(fn: ((d: AirPlayDevice, online: boolean) => AirPlayDevice) | null): void;
}

let access: AirPlayDeviceAccess | null = null;

/** 由 control.ts 在模块初始化时注入（单向依赖：native → 台账，台账不反向 import）。 */
export function setAirPlayDeviceAccess(a: AirPlayDeviceAccess | null): void {
  access = a;
}

function requireAccess(where: string): AirPlayDeviceAccess {
  if (!access) throw new Error(`AirPlay 设备台账未接线（${where}）：control.ts 启动时应调用 setAirPlayDeviceAccess`);
  return access;
}

let runtimeCleanup: ((deviceId: string) => void) | null = null;

/** 由 control.ts 在模块初始化时注入：删除设备记录时顺带清掉该设备的 cast runtime
 *  （内存音量态 / 最近一次投屏 / 持久化音量），否则只增不删会踩内存红线。 */
export function setAirPlayRuntimeCleanup(fn: ((deviceId: string) => void) | null): void {
  runtimeCleanup = fn;
}

function upsertAirPlayDeviceRow(d: AirPlayDevice, online: boolean): AirPlayDevice {
  const now = isoNow();
  const existing = sqlite.prepare("SELECT alias, first_seen, disabled FROM airplay_devices WHERE id = ?").get(d.id) as any;
  const alias = existing?.alias || d.alias || "";
  const firstSeen = existing?.first_seen || now;
  sqlite.prepare(`
    INSERT INTO airplay_devices (id, name, alias, first_seen, last_seen, available, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      last_seen = excluded.last_seen,
      available = excluded.available,
      updated_at = excluded.updated_at
  `).run(d.id, d.name, alias, firstSeen, now, online ? 1 : 0, now);
  // Re-attach preserved alias + disabled to the in-memory device (discovery keeps
  // the user's rename/disable across restarts and re-discovery).
  d.alias = alias || undefined;
  d.disabled = !!existing?.disabled;
  return d;
}

/** 持久化 hook 注册:发现流程每次 alive 时把设备写库(保留 alias/disabled)。 */
export function wireAirPlayPersistence(): void {
  requireAccess("wireAirPlayPersistence").setPersist(upsertAirPlayDeviceRow);
}

/** 启动时从 DB 恢复持久化 AirPlay 设备(离线设备也在列表中可管理)。
 *  之前的 mDNS 设备仍在内存 map 中则不动;否则以离线态入列,等 mDNS alive 后置在线。 */
export function loadPersistedAirPlayDevices(): void {
  const a = requireAccess("loadPersistedAirPlayDevices");
  const rows = sqlite.prepare(
    "SELECT id, name, alias, last_seen, disabled FROM airplay_devices"
  ).all() as any[];
  for (const r of rows) {
    if (a.get(r.id)) continue;
    pushPersistedRow(a, r);
  }
}

function pushPersistedRow(a: AirPlayDeviceAccess, r: any): void {
  const dev: AirPlayDevice = {
    id: r.id,
    name: r.name || "未知 AirPlay 设备",
    alias: r.alias || undefined,
    disabled: !!r.disabled,
    host: "",
    port: 0,
    supportsRsa: false,
    supportsAp2: false, // 持久化行不含能力:mDNS 的 `_airplay` 记录到了才标
    lastSeen: r.last_seen ? Date.parse(r.last_seen) || 0 : 0,
    available: false,
  };
  // Push into the device map so the peer list / manage page see it.
  try {
    a.addPersisted(dev);
  } catch (e) {
    log.error("恢复持久化 AirPlay 设备失败", { deviceId: dev.id, err: (e as Error)?.message || e });
  }
}

/** 设置用户自定义显示名(alias)。空串 = 恢复原始名。同步 DB + 内存缓存,并立即
 *  触发 airplay peer reconcile(播放控件 / HA 卡片显示名更新)。返回更新后设备。 */
export function setAirPlayAlias(deviceId: string, alias: string): AirPlayDevice | undefined {
  const d = requireAccess("setAirPlayAlias").get(deviceId);
  const inDb = !!sqlite.prepare("SELECT 1 FROM airplay_devices WHERE id = ?").get(deviceId);
  if (!d && !inDb) return undefined;
  sqlite.prepare("UPDATE airplay_devices SET alias = ?, updated_at = ? WHERE id = ?")
    .run(alias, isoNow(), deviceId);
  if (d) d.alias = alias || undefined;
  // 动态 import 避免循环依赖(renderers/airplay → control → peer → dlna/...)。
  import("../peer.js").then(({ getPeerManager }) => {
    getPeerManager().reconcileAirPlayPeers();
  }).catch((e) => {
    log.error("重命名后 AirPlay peer reconcile 失败", { deviceId, err: (e as Error)?.message || e });
  });
  return d;
}

/** 禁用/启用 AirPlay 设备:写 DB + 内存缓存,并重新 reconcile peer(禁用 → 移除 peer,
 *  启用 → 重新注册)。停止播放/清队列由路由层处理。返回更新后设备。 */
export function setAirPlayDisabled(deviceId: string, disabled: boolean): AirPlayDevice | undefined {
  const d = requireAccess("setAirPlayDisabled").get(deviceId);
  const inDb = !!sqlite.prepare("SELECT 1 FROM airplay_devices WHERE id = ?").get(deviceId);
  if (!d && !inDb) return undefined;
  const now = isoNow();
  sqlite.prepare(`
    INSERT INTO airplay_devices (id, name, alias, first_seen, last_seen, available, disabled, updated_at)
    VALUES (?, '', '', ?, ?, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET disabled = excluded.disabled, updated_at = excluded.updated_at
  `).run(deviceId, now, now, disabled ? 1 : 0, now);
  if (d) d.disabled = disabled;
  import("../peer.js").then(({ getPeerManager }) => {
    getPeerManager().reconcileAirPlayPeers();
  }).catch((e) => {
    log.error("禁用/启用后 AirPlay peer reconcile 失败", { deviceId, err: (e as Error)?.message || e });
  });
  return d;
}

/** 彻底删除 AirPlay 设备:DB 行 + 内存缓存。队列 / peer 由路由层处理。 */
export function deleteAirPlayDeviceRecord(deviceId: string): boolean {
  const a = requireAccess("deleteAirPlayDeviceRecord");
  const existed = !!a.get(deviceId) ||
    !!sqlite.prepare("SELECT 1 FROM airplay_devices WHERE id = ?").get(deviceId);
  sqlite.prepare("DELETE FROM airplay_devices WHERE id = ?").run(deviceId);
  // 清理该设备的内存态(音量/最近一次投屏),防止只增不删(内存红线)。
  // 永久删除 = 这台设备从没配置过:持久音量/静音一并清掉,避免设备重新被发现时
  // 带着旧设置"复活"(与 sendspin 解绑清整行同语义)。
  try { runtimeCleanup?.(deviceId); } catch { /* runtime 清理失败不影响删除 */ }
  // Phase 6a 凭据契约:hap_credentials 是 airplay_devices 的列,随本行 DELETE
  // 一并消失 —— 设备被删除即自动「清凭据回到配对窗」,无需额外清理;6a 的
  // pairingContract 只负责另一条失效路径(verify 连续失败 N 次)。
  try {
    a.remove(deviceId);
  } catch (e) {
    log.error("删除 AirPlay 设备内存缓存失败", { deviceId, err: (e as Error)?.message || e });
  }
  return existed;
}

/** AirPlay 设备是否被禁用(内存优先,DB 兜底 —— 用于 cast / 控制链路防绕过校验)。 */
export function isAirPlayDeviceDisabled(deviceId: string): boolean {
  const d = access?.get(deviceId);
  if (d) return !!d.disabled;
  const row = sqlite.prepare("SELECT disabled FROM airplay_devices WHERE id = ?").get(deviceId) as any;
  return !!row?.disabled;
}
