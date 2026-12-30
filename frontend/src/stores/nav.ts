// ==================== 可插拔导航 store(2026-12-30) ====================
// 数据来源:GET /rest/api/v1/nav → { entries: 插件声明的导航条目, order: 本用户保存的顺序 }
// 顺序保存:PUT /rest/api/v1/nav/order { order: string[] }(空数组 = 恢复默认)
// 路由守卫用 ensureLoaded()/hasPluginPath() 判定「插件页面是否可用」;
// 管理端保存插件配置后(MainLayout 监听 mf:plugin-config-saved 事件)调 load(true) 刷新。
import { defineStore } from "pinia";
import { ref } from "vue";
import api from "@/api";

export interface NavPluginEntryDTO {
  id: string;
  path: string;
  icon: string;
  title: string;
  titleEn?: string;
  order?: number;
}

function isValidEntry(e: any): e is NavPluginEntryDTO {
  return !!(
    e &&
    typeof e.id === "string" &&
    e.id &&
    typeof e.path === "string" &&
    e.path.startsWith("/") &&
    typeof e.icon === "string" &&
    e.icon &&
    typeof e.title === "string" &&
    e.title
  );
}

function normalizeOrder(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

export const useNavStore = defineStore("nav", () => {
  /** 插件提供的导航条目(仅启用中的插件;顺序为服务端默认位次)。 */
  const pluginEntries = ref<NavPluginEntryDTO[]>([]);
  /** 本用户保存的条目 id 顺序(空 = 默认顺序)。 */
  const order = ref<string[]>([]);
  /** 是否已成功拉取过(守卫/布局据此避免重复请求)。 */
  const loaded = ref(false);

  let inflight: Promise<void> | null = null;

  async function load(force = false): Promise<void> {
    if (loaded.value && !force) return;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await api.get("/rest/api/v1/nav");
        const d = res.data || {};
        pluginEntries.value = Array.isArray(d.entries) ? d.entries.filter(isValidEntry) : [];
        order.value = normalizeOrder(d.order);
        loaded.value = true;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /** 路由守卫等场景:确保已加载(未加载则请求一次;失败向上抛由调用方处理)。 */
  async function ensureLoaded(): Promise<void> {
    if (!loaded.value) await load();
  }

  /** 当前是否有某个路径对应的插件条目(即插件页面入口是否处于启用状态)。 */
  function hasPluginPath(path: string): boolean {
    return pluginEntries.value.some((e) => e.path === path);
  }

  async function saveOrder(ids: string[]): Promise<void> {
    const clean = normalizeOrder(ids);
    const res = await api.put("/rest/api/v1/nav/order", { order: clean });
    const saved = res.data?.order;
    order.value = Array.isArray(saved) ? normalizeOrder(saved) : clean;
  }

  async function resetOrder(): Promise<void> {
    const res = await api.put("/rest/api/v1/nav/order", { order: [] });
    const saved = res.data?.order;
    order.value = Array.isArray(saved) ? normalizeOrder(saved) : [];
  }

  /** 登出/换账号时清空,避免上一个用户的条目与顺序残留。 */
  function resetLocal(): void {
    pluginEntries.value = [];
    order.value = [];
    loaded.value = false;
    inflight = null;
  }

  return { pluginEntries, order, loaded, load, ensureLoaded, hasPluginPath, saveOrder, resetOrder, resetLocal };
});
