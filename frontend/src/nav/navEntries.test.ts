import { describe, it, expect } from "vitest";
import { buildNavItems, CORE_NAV_ENTRIES, isCoreEntryVisible, pluginEntryLabel } from "./navEntries";
import type { NavPluginEntry, NavVisibilityCtx } from "./navEntries";
import { PERM } from "../utils/perms";

const t = (k: string) => k;
const noPerm: NavVisibilityCtx = { isAdmin: false, hasPerm: () => false };
const admin: NavVisibilityCtx = { isAdmin: true, hasPerm: () => true };
const withPerms = (perms: string[]): NavVisibilityCtx => ({
  isAdmin: false,
  hasPerm: (p) => perms.includes(p),
});
const HAOS: NavPluginEntry = { id: "haos", path: "/haos", icon: "HomeAssistant", title: "HAOS", titleEn: "HAOS", order: 150 };

function build(over: Partial<Parameters<typeof buildNavItems>[0]> = {}) {
  return buildNavItems({
    core: CORE_NAV_ENTRIES,
    pluginEntries: [],
    order: [],
    ctx: admin,
    t,
    lang: "zh-CN",
    ...over,
  });
}

describe("核心导航条目可见性", () => {
  it("无权限普通用户:只见首页与设置", () => {
    expect(build({ ctx: noPerm }).map((i) => i.id)).toEqual(["home", "settings"]);
  });

  it("管理员:全部 18 项可见,顺序为默认位次", () => {
    const ids = build({ ctx: admin }).map((i) => i.id);
    expect(ids).toHaveLength(18);
    expect(ids[0]).toBe("home");
    expect(ids[ids.length - 1]).toBe("settings");
    expect(ids).toContain("admin-plugins");
    expect(ids).toContain("admin-users");
  });

  it("持 RENDERER_USE 普通用户:可见首页/播放器/音频/设置,不含管理项", () => {
    const ids = build({ ctx: withPerms([PERM.RENDERER_USE]) }).map((i) => i.id);
    expect(ids).toEqual(["home", "groups", "audio", "settings"]);
  });

  it("adminOnly 项仅管理员可见;adminOrPerms 中任意一个权限即可", () => {
    const pluginEntry = CORE_NAV_ENTRIES.find((e) => e.id === "admin-plugins")!;
    expect(isCoreEntryVisible(pluginEntry, noPerm)).toBe(false);
    expect(isCoreEntryVisible(pluginEntry, admin)).toBe(true);
    const flows = CORE_NAV_ENTRIES.find((e) => e.id === "flows")!;
    expect(isCoreEntryVisible(flows, withPerms([PERM.FLOW_MANAGE]))).toBe(true);
    expect(isCoreEntryVisible(flows, noPerm)).toBe(false);
  });
});

describe("插件条目合并与顺序", () => {
  it("HAOS 条目默认插在学习(110)与管理项(200)之间", () => {
    const ids = build({ pluginEntries: [HAOS] }).map((i) => i.id);
    const study = ids.indexOf("study");
    expect(ids[study + 1]).toBe("haos");
    expect(ids[study + 2]).toBe("admin-plugins");
  });

  it("插件条目标题按语言取(titleEn 缺省回退 title)", () => {
    expect(pluginEntryLabel(HAOS, "zh-CN")).toBe("HAOS");
    const onlyZh: NavPluginEntry = { id: "x", path: "/x", icon: "Home", title: "演示" };
    expect(pluginEntryLabel(onlyZh, "en-US")).toBe("演示");
    expect(pluginEntryLabel({ ...onlyZh, titleEn: "Demo" }, "en-US")).toBe("Demo");
  });

  it("用户保存的顺序优先:已保存条目按保存顺序排前,其余按默认位次追加", () => {
    const items = build({ pluginEntries: [HAOS], order: ["settings", "haos", "home", "ghost-id"] });
    expect(items.slice(0, 3).map((i) => i.id)).toEqual(["settings", "haos", "home"]);
    expect(items[3].id).toBe("playlists");
    // 保存顺序里的重复项只生效一次
    const dup = build({ order: ["settings", "settings", "home"] });
    expect(dup.filter((i) => i.id === "settings")).toHaveLength(1);
  });

  it("不可见的已保存条目不出现在结果中;插件与核心 id 冲突时核心优先", () => {
    const items = build({ pluginEntries: [{ ...HAOS, id: "home", path: "/dup" }], order: ["home"] });
    expect(items.some((i) => i.path === "/dup")).toBe(false);
    expect(items.filter((i) => i.id === "home")).toHaveLength(1);
  });

  it("插件条目 source=plugin;核心条目带翻译后的标题与图标", () => {
    const items = build({ pluginEntries: [HAOS] });
    const haos = items.find((i) => i.id === "haos")!;
    expect(haos.source).toBe("plugin");
    expect(haos.icon).toBe("HomeAssistant");
    expect(haos.label).toBe("HAOS");
    const home = items.find((i) => i.id === "home")!;
    expect(home.source).toBe("core");
    expect(home.label).toBe("layout.home");
  });
});
