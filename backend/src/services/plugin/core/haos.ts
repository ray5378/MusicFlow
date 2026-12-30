// ==================== Core plugin: HAOS 内置智能家居控制台(haos) ====================
// 恒启用、不可卸载的入口插件:不承载全局配置面。
// 每个用户在 HAOS 页面自行填写 HA 地址/长期访问令牌/自签开关,
// 连接、实体同步、动作代理、摄像头 HLS 代理与仪表板存储都在 services/haos/ 下按用户隔离。
import type { PluginManifest } from "../../../plugins/types.js";

export const HAOS_PLUGIN_ID = "haos";

const DOC_ZH = `### HAOS（内置智能家居控制台）
所有登录用户左侧菜单均可见 **HAOS** 入口，无需管理员授权。首次打开时在自己的 **HA 连接设置** 中填写 Home Assistant 地址与自己的长期访问令牌即可使用。

- **连接方式**：每个用户与自己的 Home Assistant 建立独立 WebSocket 长连接（实时推送实体状态），所有控制请求与摄像头 HLS 实时流都由后端按当前用户令牌代理，令牌加密保存于服务端、不会下发到浏览器。
- **权限**：能看到哪些实体、能控制哪些设备完全由该用户自己的 HA 令牌在 Home Assistant 中的权限决定；用户之间配置、实体快照、实时推送、仪表板互不影响。
- **仪表板**：每人一份独立仪表板，可建多个视图；桌面端 12 列栅格可拖拽/缩放/避让，手机端单列并支持基本编辑；支持磁贴、实体列表、标题、按钮、摄像头 5 种卡片，覆盖全部 HA 实体域。
- **不做**：不读写 HA 自带的 Lovelace 仪表板配置；摄像头只走 HLS 实时流（无快照兜底、无 WebRTC/PTZ）；不上传图片图标（使用 MDI 图标，命名与 HA 的 \`mdi:\` 一致）。`;

const DOC_EN = `### HAOS (built-in smart home console)
The **HAOS** entry is visible to every signed-in user without admin grants. On first open, enter your own Home Assistant URL and long-lived access token in **HA connection settings**.

- **Connection**: each user maintains an independent WebSocket connection to their Home Assistant (real-time entity updates); all control requests and camera HLS streams are proxied with that user's token, which is encrypted on the server and never sent to the browser.
- **Permissions**: visible entities and allowed controls are determined solely by the user's own token permissions in Home Assistant; configurations, snapshots, live pushes and dashboards are isolated per user.
- **Dashboard**: an independent dashboard per user with multiple views; desktop uses a 12-column grid with drag/resize/collision push, mobile falls back to a single column with basic editing; 5 card types (tile, entities, heading, button, camera) cover every HA entity domain.
- **Not included**: reading/writing HA's own Lovelace dashboard config; camera snapshot fallback, WebRTC or PTZ; image icon upload (icons use MDI names matching HA's \`mdi:\`).`;

export const HAOS_ENABLED_CONFIG_KEY = "haosEnabled";

export const haosManifest: PluginManifest = {
  id: HAOS_PLUGIN_ID,
  name: "HAOS",
  version: "1.1.0",
  type: "core",
  description:
    "接入 Home Assistant：每位用户在 HAOS 页面自行填写 HA 地址与长期访问令牌，在 MusicFlow 内获得独立的 Lovelace 风格智能家居控制台。",
  capabilities: ["haos"],
  defaultEnabled: true,
  // 插件配置面(管理后台「插件管理 → HAOS → 配置」):
  //  haosEnabled 是管理员全局开关,默认关闭;打开后左侧导航才出现 HAOS 入口,
  //  /v1/haos/* 与 /ws/haos 才放行。每用户 HA 地址/令牌仍在 HAOS 页面各自填写。
  configSchema: [
    {
      key: HAOS_ENABLED_CONFIG_KEY,
      label: "启用 HAOS 智能家居控制台",
      type: "switch",
      default: false,
      help: "打开后左侧导航栏才会出现「HAOS」标题与页面入口；关闭后入口隐藏、HAOS 接口与实时通道不可用（各用户已保存的连接配置与仪表板保留，重新打开即可恢复）。",
    },
  ],
  // 可插拔导航:HAOS 菜单条目的标题/图标/路由由插件自己声明,核心不写死。
  navEntry: {
    id: HAOS_PLUGIN_ID,
    path: "/haos",
    icon: "HomeAssistant",
    title: "HAOS",
    i18n: { en: { title: "HAOS" } },
    configSwitch: HAOS_ENABLED_CONFIG_KEY,
    order: 150,
  },
  i18n: {
    en: {
      name: "HAOS",
      description:
        "Connect to Home Assistant: each user enters their own HA URL and long-lived access token to get an independent Lovelace-style smart home dashboard inside MusicFlow.",
      documentation: DOC_EN,
      fields: {
        [HAOS_ENABLED_CONFIG_KEY]: {
          label: "Enable HAOS smart home console",
          help: "When enabled, the HAOS title and page entry appear in the left navigation. When disabled, the entry is hidden and all HAOS APIs / live channels are unavailable (per-user connection settings and dashboards are kept and restored when re-enabled).",
        },
      },
    },
  },
  documentation: DOC_ZH,
};

export const haosPlugin = {
  id: HAOS_PLUGIN_ID,
};
