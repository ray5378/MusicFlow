// 播放器页「按用户手动排序」的纯逻辑。
//
// 这里只做与 Vue/网络无关的数据处理:清洗布局、按保存顺序重排、合并离线槽位、移动元素。
// 抽出来的原因:合并与回滚规则很容易被一次「顺手重构」改坏,而这类退化在界面上表现为
// 「排序偶尔丢几条」,很难靠手测发现 —— 必须由单元测试钉住。

/** 按用户保存的整页顺序:modules = 分区顺序;rows = 每个分区内的设备行顺序。 */
export interface PlayerPageLayout {
  modules: string[];
  rows: Record<string, string[]>;
}

/** 把服务端/本地任意 JSON 清洗成可安全使用的布局:只认字符串,坏值一律丢弃。 */
export function normalizeLayout(raw: unknown): PlayerPageLayout {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const modules = Array.isArray(obj.modules)
    ? obj.modules.filter((x: unknown) => typeof x === "string")
    : [];
  const rows: Record<string, string[]> = {};
  if (obj.rows && typeof obj.rows === "object" && !Array.isArray(obj.rows)) {
    for (const [key, value] of Object.entries(obj.rows as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      rows[key] = value.filter((x): x is string => typeof x === "string");
    }
  }
  return { modules, rows };
}

/** 按保存的 key 顺序排;没记录的保持原有相对顺序接在末尾(稳定排序)。 */
export function sortByOrder<T>(items: T[], order: string[], keyOf: (item: T) => string): T[] {
  const rank = new Map(order.map((key, i) => [key, i]));
  const known = items
    .filter((item) => rank.has(keyOf(item)))
    .sort((a, b) => rank.get(keyOf(a))! - rank.get(keyOf(b))!);
  const rest = items.filter((item) => !rank.has(keyOf(item)));
  return [...known, ...rest];
}

/** 一个分区当前的可见状态(用于收集整页布局)。 */
export interface LayoutModuleSnapshot {
  id: string;
  rowKeys: string[];
  /** 行还没加载成功(loading/error)时为 true:不能用空列表覆盖已存顺序。 */
  skip?: boolean;
}

/**
 * 把当前页面状态收集成可保存的布局。
 * 设备可能暂时离线/拉行失败:离线设备的 key 仍按原位置保留,只有真正消失且被新数据
 * 取代的槽位才让位;新增设备接末尾;加载失败的分区整体跳过,避免一次网络抖动清掉排序。
 */
export function mergeLayout(layout: PlayerPageLayout, modules: LayoutModuleSnapshot[]): PlayerPageLayout {
  const rows: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(layout.rows)) rows[key] = [...list];
  for (const m of modules) {
    if (m.skip) continue;
    const visibleSet = new Set(m.rowKeys);
    const stored = layout.rows[m.id] || [];
    const merged: string[] = [];
    let vi = 0;
    for (const key of stored) {
      if (visibleSet.has(key)) merged.push(m.rowKeys[vi++]);
      else merged.push(key); // 离线/暂未出现:保留原位置
    }
    while (vi < m.rowKeys.length) merged.push(m.rowKeys[vi++]); // 新设备接末尾
    rows[m.id] = merged;
  }
  return { modules: modules.map((m) => m.id), rows };
}

/** 把 fromIndex 处的元素挪到 toIndex;越界或原地不动时返回等值副本(不改原数组)。 */
export function moveItem<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  const next = [...items];
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return next;
  }
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  return next;
}
