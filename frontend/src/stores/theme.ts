// theme-exempt-file: 浏览器地址栏 theme-color 元值，需与 themes.scss 各皮肤画布顶色一致，运行时写入 meta 必须为字面量
// 外观皮肤：浏览器本地偏好（不跟账号同步），四套皮肤 = 2 套日间 + 2 套夜间。
// 默认「简洁浅白」(light-clean)。首屏防闪由 index.html 内联脚本提前写入
// <html data-theme>；本模块负责运行时切换、持久化与多标签页同步。
import { defineStore } from "pinia";
import { ref } from "vue";

export const THEME_SKINS = [
  "dark-glass",
  "dark-clean",
  "light-clean",
  "light-glass",
] as const;
export type ThemeSkin = (typeof THEME_SKINS)[number];
export const DEFAULT_THEME: ThemeSkin = "light-clean";
export const THEME_STORAGE_KEY = "mf_theme";

// 移动端地址栏 / 浏览器顶栏主题色（与 themes.scss 的 canvas 顶色一致）
const THEME_COLOR: Record<ThemeSkin, string> = {
  "dark-glass": "#211d33",
  "dark-clean": "#16181d",
  "light-clean": "#f4f5f7",
  "light-glass": "#eef1fb",
};

export function normalizeTheme(value: string | null | undefined): ThemeSkin {
  return THEME_SKINS.includes(value as ThemeSkin) ? (value as ThemeSkin) : DEFAULT_THEME;
}

function readStored(): ThemeSkin {
  try {
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

export function applyTheme(skin: ThemeSkin) {
  const root = document.documentElement;
  root.setAttribute("data-theme", skin);
  root.style.colorScheme = skin.startsWith("light") ? "light" : "dark";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_COLOR[skin]);
}

export const useThemeStore = defineStore("theme", () => {
  const skin = ref<ThemeSkin>(readStored());
  let bound = false;

  function setSkin(next: ThemeSkin | string, persist = true) {
    const s = normalizeTheme(next);
    skin.value = s;
    applyTheme(s);
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, s);
      } catch {
        /* 隐私模式/配额不足：仅本次会话生效 */
      }
    }
  }

  // 首帧落地 + 绑定跨标签同步（storage 事件只由其它标签页触发）
  function init() {
    applyTheme(skin.value);
    if (bound) return;
    bound = true;
    window.addEventListener("storage", (e) => {
      if (e.key !== THEME_STORAGE_KEY) return;
      const next = normalizeTheme(e.newValue);
      if (next !== skin.value) setSkin(next, false);
    });
  }

  return { skin, setSkin, init };
});
