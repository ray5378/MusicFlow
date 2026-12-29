// HAOS 实体选择器过滤逻辑(纯函数)。
import type { HaArea, HaEntity } from "./types";

export const UNASSIGNED_AREA = "__unassigned__";

export interface HaosEntityFilterOptions {
  query: string;
  domain: string;
  area: string;
  showHiddenDisabled: boolean;
}

/** 实体是否可见(隐藏/禁用默认过滤;启用"显示已隐藏/已禁用"后全部显示)。 */
export function isEntitySelectable(entity: HaEntity, showHiddenDisabled: boolean): boolean {
  if (showHiddenDisabled) return true;
  return !entity.hidden && !entity.disabled;
}

/** 选择器过滤:搜索名称/entity_id/区域名(忽略大小写)+ 域筛选 + 区域筛选 + 隐藏/禁用开关。 */
export function filterEntities(
  entities: HaEntity[],
  areas: HaArea[],
  options: HaosEntityFilterOptions,
): HaEntity[] {
  const q = options.query.trim().toLowerCase();
  const areaNameById = new Map(areas.map((a) => [a.area_id, a.name]));
  return entities.filter((e) => {
    if (!isEntitySelectable(e, options.showHiddenDisabled)) return false;
    if (options.domain && e.domain !== options.domain) return false;
    if (options.area) {
      if (options.area === UNASSIGNED_AREA) {
        if (e.area_id) return false;
      } else if (e.area_id !== options.area) {
        return false;
      }
    }
    if (!q) return true;
    const areaName = (e.area_name || (e.area_id ? areaNameById.get(e.area_id) : "") || "").toLowerCase();
    return e.name.toLowerCase().includes(q) || e.entity_id.toLowerCase().includes(q) || areaName.includes(q);
  });
}

/** 当前可选实体中实际存在的域(按字母排序)。 */
export function listAvailableDomains(entities: HaEntity[], showHiddenDisabled: boolean): string[] {
  const set = new Set<string>();
  for (const e of entities) {
    if (isEntitySelectable(e, showHiddenDisabled)) set.add(e.domain);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** 只保留在实体集合中出现的区域(按名称排序),供区域下拉使用。 */
export function listAvailableAreas(entities: HaEntity[], areas: HaArea[]): HaArea[] {
  const used = new Set<string>();
  for (const e of entities) {
    if (e.area_id) used.add(e.area_id);
  }
  return areas.filter((a) => used.has(a.area_id)).sort((a, b) => a.name.localeCompare(b.name));
}
