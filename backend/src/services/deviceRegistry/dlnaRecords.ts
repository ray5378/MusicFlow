// DLNA 设备台账(件记录)读写 —— P2 纯搬迁：原 services/dlna/control.ts 的六个函数
// （setDeviceAlias / setDeviceDisabled / isDeviceDisabled / deleteDeviceRecord /
//  loadPersistedDevices / deviceDisplayName）原样搬入，**函数体一行未改**。
//
// 目的：让「设备台账」脱离待删的 native DLNA 子树，消费方（routes/api/*、index.ts、
// plugin/renderers/dlna.ts）可改从本模块取；control.ts 仍 re-export，旧 import 路径与
// vi.mock 目标继续可用，行为零变化。
//
// 依赖说明（A3 收口时处理）：
//   1. device_list_changed 广播已抽到中立模块 services/deviceEvents.ts（订阅方同处），
//      本文件不再依赖 dlna 子树。
//   2. cast runtime 清理不属台账职责，由 control.ts 通过 setDeviceRuntimeCleanup 注入。
import { sqlite } from "../../db/index.js";
import { cachedDevices } from "./index.js";
import type { DlnaDevice } from "./types.js";
import { emitDeviceListChanged } from "../deviceEvents.js";

function isoNow(): string { return new Date().toISOString(); }

let runtimeCleanup: ((deviceId: string) => void) | null = null;

/** 由 control.ts 在模块初始化时注入：删除设备记录时顺带清掉该设备的 cast runtime。 */
export function setDeviceRuntimeCleanup(fn: ((deviceId: string) => void) | null): void {
  runtimeCleanup = fn;
}

// 从 DB 读回一条设备并构造成 DlnaDevice(供仅存于 DB、尚未进缓存的写操作返回最新状态)。
// 与 loadPersistedDevices 同构图,保证缓存缺失场景下"写后读回"的对象与发现流程加载的一致。
function readDlnaDeviceRow(id: string): DlnaDevice | undefined {
  const row = sqlite.prepare(
    "SELECT id, name, alias, manufacturer, model, last_seen, disabled FROM dlna_devices WHERE id = ?"
  ).get(id) as any;
  if (!row) return undefined;
  return {
    id: row.id,
    name: row.name || "未知设备",
    alias: row.alias || undefined,
    location: "",
    manufacturer: row.manufacturer || undefined,
    model: row.model || undefined,
    lastSeen: row.last_seen ? Date.parse(row.last_seen) || 0 : 0,
    available: false,
    disabled: !!row.disabled,
  };
}

// 设置用户自定义显示名(alias)。空串 = 恢复使用原始名。同步 DB + 内存缓存,
// 并通过 device_list_changed 广播触发 peer reconcile(播放控件/HA 卡片显示名更新)。
// 返回更新后的设备(找不到返回 undefined)。
export function setDeviceAlias(deviceId: string, alias: string): DlnaDevice | undefined {
  if (!cachedDevices.some(d => d.id === deviceId) &&
      !sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId)) return undefined;
  sqlite.prepare("UPDATE dlna_devices SET alias = ?, updated_at = ? WHERE id = ?")
    .run(alias, isoNow(), deviceId);
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) dev.alias = alias || undefined;  // 缓存命中:就地更新显示名
  emitDeviceListChanged(cachedDevices.length);
  // 缓存命中直接返回;仅存于 DB(尚未被 loadPersistedDevices 加载进缓存)的设备写库已成功,
  // 但缓存里没有 → 从 DB 读回最新状态返回,否则调用方拿到 undefined 会按"找不到设备"返回 404
  // (改个名却 404 是反直觉的;DB-only 常见于离线/禁用后仅留记录的设备)。
  return dev ?? readDlnaDeviceRow(deviceId);
}

// 禁用/启用 DLNA 设备:写 DB + 内存缓存,并通过 device_list_changed 广播触发
// peer reconcile(禁用 → 移除 peer,启用 → 重新注册)。返回更新后的设备(找不到返回 undefined)。
// 注意:禁用只负责状态与广播;停止播放/清队列/移除群组成员由路由层(setDisabled 端点)处理。
export function setDeviceDisabled(deviceId: string, disabled: boolean): DlnaDevice | undefined {
  if (!cachedDevices.some(d => d.id === deviceId) &&
      !sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId)) return undefined;
  const now = isoNow();
  // UPSERT:DB 已有行只改 disabled/updated_at(不动 name/alias 等);无行则补一行
  // (边界:设备仅在内存缓存、尚未被发现流程持久化时,禁用动作也必须落库)。
  sqlite.prepare(`
    INSERT INTO dlna_devices (id, name, alias, manufacturer, model, first_seen, last_seen, available, disabled, updated_at)
    VALUES (?, '', '', '', '', ?, ?, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET disabled = excluded.disabled, updated_at = excluded.updated_at
  `).run(deviceId, now, now, disabled ? 1 : 0, now);
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) dev.disabled = disabled;
  emitDeviceListChanged(cachedDevices.length);
  // 同 setDeviceAlias:DB-only 设备写库成功后从 DB 读回返回,避免返回 undefined 被调用方误判 404。
  return dev ?? readDlnaDeviceRow(deviceId);
}

// 设备是否被禁用(内存缓存优先,DB 兜底——用于 cast/控制链路的防绕过校验)。
export function isDeviceDisabled(deviceId: string): boolean {
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) return !!dev.disabled;
  const row = sqlite.prepare("SELECT disabled FROM dlna_devices WHERE id = ?").get(deviceId) as any;
  return !!row?.disabled;
}

// 彻底删除设备:DB 行 + 内存缓存 + cast runtime。队列/peer/群组成员由路由层处理。
// 返回设备之前是否存在。
export function deleteDeviceRecord(deviceId: string): boolean {
  const existed = cachedDevices.some(d => d.id === deviceId) ||
    !!sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId);
  const idx = cachedDevices.findIndex(d => d.id === deviceId);
  if (idx >= 0) cachedDevices.splice(idx, 1);
  try { runtimeCleanup?.(deviceId); } catch { /* runtime 清理失败不影响删除 */ }
  sqlite.prepare("DELETE FROM dlna_devices WHERE id = ?").run(deviceId);
  return existed;
}

// 启动时从 DB 恢复持久化设备(离线设备也在列表中,用户可手动管理)。
// 注意:恢复的设备没有 description 缓存(无 location/control URL),无法立即播放,
// 因此一律按离线处理;等首次 M-SEARCH 扫描或 SSDP alive 到达后再置为在线。
export function loadPersistedDevices(): void {
  const rows = sqlite.prepare(
    "SELECT id, name, alias, manufacturer, model, last_seen, disabled FROM dlna_devices"
  ).all() as any[];
  for (const r of rows) {
    if (cachedDevices.some(d => d.id === r.id)) continue;
    cachedDevices.push({
      id: r.id,
      name: r.name || "未知设备",
      alias: r.alias || undefined,
      location: "",
      manufacturer: r.manufacturer || undefined,
      model: r.model || undefined,
      lastSeen: r.last_seen ? Date.parse(r.last_seen) || 0 : 0,
      available: false,
      disabled: !!r.disabled,
    });
  }
}

// 设备显示名:alias || name(播放控件 / HA 卡片 / 群组页统一用它)。
export function deviceDisplayName(d: DlnaDevice): string {
  return (d.alias || d.name || d.id).trim();
}
// ==================== 台账落库辅助（A3 从 dlna/control.ts 平移，函数体一行未改）====================
// native DLNA 子树删除后，设备行的 upsert / 离线标记仍被 MA→台账同步使用
// （ma/dlnaDeviceView.ts::syncDlnaDevicesFromMa）。放在台账模块里，避免 ma 层反向
// 依赖协议子树；发现流程永不覆盖 disabled（用户手动禁用的设备重发现后依然禁用）。

export function upsertDeviceRow(d: DlnaDevice): void {
  const now = isoNow();
  const existing = sqlite.prepare("SELECT alias, first_seen, disabled FROM dlna_devices WHERE id = ?").get(d.id) as any;
  const alias = existing?.alias || d.alias || "";
  const firstSeen = existing?.first_seen || now;
  sqlite.prepare(`
    INSERT INTO dlna_devices (id, name, alias, manufacturer, model, first_seen, last_seen, available, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      manufacturer = excluded.manufacturer,
      model = excluded.model,
      last_seen = excluded.last_seen,
      available = 1,
      updated_at = excluded.updated_at
  `).run(d.id, d.name, alias, d.manufacturer || "", d.model || "", firstSeen, now, now);
  // Re-attach the preserved alias + disabled flag to the in-memory device.
  d.alias = alias || undefined;
  d.disabled = !!existing?.disabled;
}

export function markDeviceOfflineInDb(deviceId: string): void {
  sqlite.prepare("UPDATE dlna_devices SET available = 0, updated_at = ? WHERE id = ?").run(isoNow(), deviceId);
}
