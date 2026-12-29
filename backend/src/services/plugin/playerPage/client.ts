// 播放器页「客户端」模块：内置 playerPage 插件。
//
// 展示当前账号下的本机播放器实例（桌面端 / 移动端，不含网页端），每台一行，
// 支持重命名与「显示/隐藏」（每用户偏好，由壳渲染）。
// 数据来自 peer 管理器的 listWithQueues()，经 decoratePeersForClient 统一归一化与可见性过滤。
// 本插件只提供播放器页模块，不参与播放解析：manifest 标 playerPageOnly，
// 不会被渲染器能力枚举或播放目标解析选中。
import type {
  PluginManifest,
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPagePlugin,
  PlayerPageRow,
} from "../../../plugins/types.js";

// 运行期依赖一律动态 import：builtins.ts 静态引用本插件，若在顶层静态 import
// access/peer/playerPrefs，会形成 builtins → 插件 → access → online → builtins 的
// 循环初始化，注册阶段会拿到未完成的 manifest。入口处保持零重量级依赖。

export const CLIENT_PAGE_PLUGIN_ID = "client-page";

export const clientPageManifest: PluginManifest = {
  id: CLIENT_PAGE_PLUGIN_ID,
  name: "客户端",
  version: "1.0.0",
  type: "playerPage",
  description: "播放器页「客户端」分区：列出同账号下的本机播放器实例（桌面端 / 移动端，不含网页端），支持重命名与显示/隐藏。",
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
  // 本机 / 网页 / 客户端播放统一归入「客户端」HTTP 出流通道；通道开关与回退设备由插件声明。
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
    // 只保留同账号的本机播放器实例（网页端不在本分区展示）。
    return peers
      .filter((p) => p.kind === "local" && p.platform !== "web")
      .map((p) => {
        // 改名偏好按实例 ID 存（无实例 ID 时用 peerId）。
        const prefKey: string = p.instancePeerId || p.peerId;
        const override = getPeerNameOverride(ctx.userId, prefKey);
        const platform = typeof p.platform === "string" ? p.platform : "";
        const key = platformKey(platform);
        return {
          key: prefKey,
          peerId: prefKey,
          // 显示名优先取用户自定名称，其次机型名 / 上报名称。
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
