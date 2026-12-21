/** 智能随机/插件副本前端纯逻辑工具(无 DOM 依赖,便于单测)。 */

/** 保存保留期调小触发后端二次确认(409 RETENTION_DECREASE_CONFIRM_REQUIRED)。 */
export function isRetentionDecreaseConfirmError(err: any): boolean {
  const res = err?.response;
  return res?.status === 409 && res?.data?.code === "RETENTION_DECREASE_CONFIRM_REQUIRED";
}

/** 是否插件托管用户副本(类合/固定推荐/漫游/随机歌曲):每日重建会覆盖,可另存为我的歌单。 */
export function isPluginCopyPlaylist(p: any): boolean {
  if (!p) return false;
  if (p.isPluginCopy || p.pluginLogicalId) return true;
  const id = String(p.id || "");
  return /^pl-(kw-|daily-|random-songs)/.test(id);
}

/** 与后端 keysFor/ensureLocalEntryKeys 一致的稳定条目 key(重复曲目按条目区分)。 */
export function queueEntryKeys(items: any[]): string[] {
  const seen = new Map<string, number>();
  return (items || []).map((it: any) => {
    if (typeof it?.entryKey === "string" && it.entryKey) return it.entryKey;
    const base = `q:${it?.songId || it?.id || "x"}`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return `${base}#${n}`;
  });
}

/** 取服务端随机队列回执的起播位置(序列头/当前曲),旧服务端无 shuffleOrder 返回 null。 */
export function serverShuffleStart(resp: any, length: number): { order: number[]; pos: number; currentIndex: number } | null {
  if (!resp || !Array.isArray(resp.shuffleOrder) || resp.shuffleOrder.length !== length) return null;
  const order = resp.shuffleOrder.filter((x: any) => Number.isInteger(x) && x >= 0 && x < length);
  if (order.length !== length || new Set(order).size !== length) return null;
  const pos = Number.isInteger(resp.shufflePos) ? resp.shufflePos : 0;
  const currentIndex = Number.isInteger(resp.currentIndex) ? resp.currentIndex : order[Math.max(0, Math.min(pos, order.length - 1))];
  return { order, pos, currentIndex };
}
