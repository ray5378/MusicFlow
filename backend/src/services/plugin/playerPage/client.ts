// 播放器页「客户端」模块(显式内置 playerPage 插件,见 §20.6.2 / §20.6.3)。
//
// 数据 = 本机实例(`pm.listWithQueues()` 经唯一出口 decoratePeersForClient 归一化)。
// 本文件不参与播放解析:manifest 标 playerPageOnly,注册后也不会被 renderer 能力枚举到。
import type {
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPagePlugin,
  PlayerPageRow,
} from "../../../plugins/types.js";

// 运行期依赖一律动态 import:插件实现被 builtins.ts 静态引用,若在此静态 import
// access/peer/playerPrefs,会形成 builtins → 插件 → access → online → builtins 的
// 循环初始化,拿到未完成的 manifest。动态 import 让注册阶段保持纯净。

export const CLIENT_PAGE_PLUGIN_ID = "client-page";

export const clientPageManifest: PluginManifest = {
  id: CLIENT_PAGE_PLUGIN_ID,
  name: "客户端",
  version: "1.0.0",
  type: "playerPage",
  description: "播放器页「客户端」模块:展示同账号下的本机播放器实例,支持改名与隐藏。",
  capabilities: ["playerPage"],
  configSchema: [],
  defaultEnabled: true,
  playerPageOnly: true,
};

const DESKTOP = new Set(["windows", "macos", "linux"]);

function platformKey(platform?: string): string | undefined {
  switch (platform) {
    case "web": return "groups.platformWeb";
    case "android": return "groups.platformAndroid";
    case "windows": return "groups.platformWindows";
    case "ios": return "groups.platformIos";
    case "macos": return "groups.platformMacos";
    case "linux": return "groups.platformLinux";
    default: return undefined;
  }
}

export const clientPagePlugin: PlayerPagePlugin = {
  manifest: clientPageManifest,
  // 本机 / Web / 客户端出流归类到「客户端」通道(B6):通道开关与回退设备都由插件声明。
  pipelineChannel: { key: "http", labelKey: "settings.pipeline.channelHttp", order: 10 },

  modules(): PlayerPageModuleSchema[] {
    return [{
      id: "local",
      titleKey: "groups.clientPlayers",
      noteKey: "groups.clientPlayersNote",
      emptyKey: "groups.noClientPlayers",
      icon: "Monitor",
      order: 10,
      supportsScan: false,
      layout: "list",
      moduleActions: [],
    }];
  },

  async rows(_moduleId: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    const [{ getPeerManager }, { decoratePeersForClient }, { getPeerNameOverride }] = await Promise.all([
      import("../../peer.js"),
      import("../../access.js"),
      import("../../playerPrefs.js"),
    ]);
    const peers = decoratePeersForClient(
      getPeerManager().listWithQueues(),
      ctx.userId,
      ctx.isAdmin,
      ctx.clientId,
      true,
    ) as any[];
    return peers
      .filter((p) => p.kind === "local" && p.platform !== "web")
      .map((p) => {
        const prefKey: string = p.instancePeerId || p.peerId;
        const override = getPeerNameOverride(ctx.userId, prefKey);
        const platform = typeof p.platform === "string" ? p.platform : "";
        const key = platformKey(platform);
        return {
          key: prefKey,
          peerId: prefKey,
          title: override || p.model || p.name || prefKey,
          ...(key ? { subtitleKey: key } : { subtitle: platform }),
          icon: DESKTOP.has(platform) ? "Laptop" : "Smartphone",
          available: p.available !== false,
          renamed: !!override,
          tags: [
            ...(p.available === false ? [{ textKey: "groups.offline", type: "warning" as const }] : []),
            ...(override ? [{ textKey: "groups.renamed", type: "warning" as const }] : []),
            ...(override && p.model ? [{ text: p.model, type: "info" as const }] : []),
          ],
          actions: [{
            key: "rename",
            labelKey: "groups.rename",
            icon: "Pencil",
            clientAction: "rename-peer",
            componentProps: { peerId: prefKey },
            dialog: {
              titleKey: "groups.renameDevice",
              fields: [{
                key: "name", labelKey: "groups.rename", type: "text",
                defaultValue: override || "", maxlength: 50,
                placeholderKey: "groups.renameDevicePlaceholder",
                helpKey: "groups.renameDeviceTip",
              }],
            },
          }],
        };
      });
  },
};
