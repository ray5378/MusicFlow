// 设备列表变更广播（协议无关中立模块，P2 从 dlna/eventing.ts 抽出）。
//
// 为什么抽：设备台账（deviceRegistry/dlnaRecords.ts）要发「设备列表变了」，
// 但它不该 import 待删的 native DLNA 子树（守卫 check-renderer-plugin-boundary 的 B1 硬拦截）。
// 语义与原来完全一致：同一个进程级 EventEmitter + 同一事件名 + 同一载荷（deviceCount）。
//
// 订阅方：services/peer.ts（DLNA peer reconcile）、services/ws/index.ts（WS 广播）。
// EventManager.emitDeviceListChanged 保留为转发方法，旧调用点（routes/api/*）零改动。
import { EventEmitter } from "events";

export const deviceEvents = new EventEmitter();
deviceEvents.setMaxListeners(50);

export function emitDeviceListChanged(deviceCount: number): void {
  deviceEvents.emit("device_list_changed", deviceCount);
}
