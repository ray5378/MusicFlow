// ==================== 后台任务上下文(2026-12-24) ====================
//
// 用途:让宿主 HTTP 层(plugins/discovery.ts)识别当前请求是否来自后台任务
// (自动匹配 / 预取 / 其它后台批量工作),从而对后台请求施加更温和的按 host
// 节流(串行 + 最小间隔),避免后台任务把插件上游打到 429。
//
// 约束:
//   - 仅通过 AsyncLocalStorage 传播,不改变插件协议 / 插件调用参数;
//   - 未包裹的调用(播放前台、手动搜索等)默认非后台,保持原行为;
//   - 嵌套调用取最外层 kind;异步边界由 Node ALS 自动传播。

import { AsyncLocalStorage } from "node:async_hooks";

export type BackgroundTaskKind = "auto-match" | "prefetch";

interface BackgroundTaskStore {
  kind: BackgroundTaskKind;
}

const als = new AsyncLocalStorage<BackgroundTaskStore>();

/** 当前是否处于后台任务上下文。 */
export function isBackgroundTask(): boolean {
  return !!als.getStore();
}

/** 当前后台任务类型;非后台返回 null。 */
export function currentBackgroundTask(): BackgroundTaskKind | null {
  return als.getStore()?.kind ?? null;
}

/** 在后台任务上下文中执行 fn(支持同步/异步返回值,ALS 自动传播到 await 链)。 */
export function runAsBackgroundTask<T>(kind: BackgroundTaskKind, fn: () => T): T {
  return als.run({ kind }, fn);
}
