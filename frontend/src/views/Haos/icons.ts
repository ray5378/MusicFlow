// HAOS MDI 图标懒加载模块:仅在进入 HAOS 页、首次渲染图标时加载全量 MDI 数据
// (@iconify-json/mdi,与 HA 的 mdi: 命名一致),不进入主包首屏。
import { ref } from "vue";

export const haosIconsLoaded = ref(false);
export const haosIconsError = ref("");

interface RawIconEntry {
  body?: string;
  parent?: string;
}
interface RawIconData {
  icons?: Record<string, RawIconEntry>;
  aliases?: Record<string, RawIconEntry>;
}

const RECENT_KEY = "haos_recent_icons";
const MAX_RECENT = 20;

let pathsByName: Map<string, string[]> | null = null;
let sortedNames: string[] = [];
let loadPromise: Promise<void> | null = null;

function extractPaths(body: string): string[] {
  const out: string[] = [];
  const re = /<path[^>]*\sd="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push(m[1]);
  return out;
}

function resolveBody(data: RawIconData, name: string): string | null {
  let cur: string | undefined = name;
  const seen = new Set<string>();
  for (let depth = 0; depth < 6 && cur; depth++) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const icon = data.icons?.[cur];
    if (icon?.body) return icon.body;
    const alias: RawIconEntry | undefined = data.aliases?.[cur];
    if (!alias) return null;
    if (alias.body) return alias.body;
    cur = alias.parent;
  }
  return null;
}

function stripPrefix(icon: string): string {
  return icon.startsWith("mdi:") ? icon.slice(4) : icon.startsWith("mdi-") ? icon.slice(4) : icon;
}

/** 加载全量 MDI 图标数据(幂等;失败允许下次重试)。 */
export function ensureIconsLoaded(): Promise<void> {
  if (haosIconsLoaded.value) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const mod: any = await import("@iconify-json/mdi/icons.json?raw");
      const raw: string = typeof mod === "string" ? mod : mod?.default ?? "";
      const data = JSON.parse(raw) as RawIconData;
      const map = new Map<string, string[]>();
      const names: string[] = [];
      const allNames = new Set<string>([...Object.keys(data.icons ?? {}), ...Object.keys(data.aliases ?? {})]);
      for (const n of allNames) {
        const body = resolveBody(data, n);
        if (body) {
          map.set(n, extractPaths(body));
          names.push(n);
        }
      }
      pathsByName = map;
      sortedNames = names.sort((a, b) => a.localeCompare(b));
      haosIconsLoaded.value = true;
      haosIconsError.value = "";
    } catch (e: any) {
      haosIconsError.value = String(e?.message || e);
      loadPromise = null;
    }
  })();
  return loadPromise;
}

/** 取 MDI 图标的 path d 列表(支持 mdi:xxx / mdi-xxx / xxx);未加载或不存在返回 null。 */
export function getIconPaths(icon: string): string[] | null {
  if (!icon || !pathsByName) return null;
  const key = stripPrefix(icon.trim());
  return pathsByName.get(key) ?? null;
}

export function hasMdiIcon(icon: string): boolean {
  return !!getIconPaths(icon);
}

export function getAllMdiNames(): string[] {
  return sortedNames;
}

export function getRecentIcons(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.startsWith("mdi:")).slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export function pushRecentIcon(icon: string): void {
  if (typeof localStorage === "undefined" || !icon.startsWith("mdi:")) return;
  const next = [icon, ...getRecentIcons().filter((x) => x !== icon)].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式/配额满时忽略 */
  }
}
