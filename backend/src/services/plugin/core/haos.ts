// ==================== Core plugin: HAOS 内置智能家居控制台(haos) ====================
// config-only 内置插件:只承载配置面(HA 地址 / 长期访问令牌 / 自签证书开关),
// 连接、实体同步、动作代理、摄像头 HLS 代理与仪表板存储都在 services/haos/ 下。
// 恒启用、不可卸载;页面能否使用由 haos.use / haos.manage 两个权限位控制。
import type { PluginManifest } from "../../../plugins/types.js";

export const HAOS_PLUGIN_ID = "haos";

const DOC_ZH = `### HAOS（内置智能家居控制台）
在插件管理 → HAOS 填写 Home Assistant 地址与长期访问令牌后，左侧菜单会出现 **HAOS** 入口（需管理员授予 \`haos.use\` 权限）。

- **连接方式**：MusicFlow 后端与 Home Assistant 建立 WebSocket 长连接（实时推送实体状态），所有控制请求与摄像头 HLS 实时流都由后端代理，令牌不会下发到浏览器。
- **仪表板**：一套全局仪表板，可建多个视图；桌面端 12 列栅格可拖拽/缩放/避让，手机端单列并支持基本编辑；支持磁贴、实体列表、标题、按钮、摄像头 5 种卡片，覆盖全部 HA 实体域。
- **权限**：\`haos.use\` 可打开页面、查看与控制实体；\`haos.manage\` 可编辑仪表板；默认都不授予，管理员始终可用。
- **不做**：不读写 HA 自带的 Lovelace 仪表板配置；摄像头只走 HLS 实时流（无快照兜底、无 WebRTC/PTZ）；不上传图片图标（使用 MDI 图标，命名与 HA 的 \`mdi:\` 一致）。

保存 \`haUrl\` / \`haToken\` 后立即按新配置重连，无需重启容器。`;

const DOC_EN = `### HAOS (built-in smart home console)
Fill in the Home Assistant URL and a long-lived access token under Plugins → HAOS; an **HAOS** entry then appears in the left menu (requires the \`haos.use\` permission granted by an admin).

- **Connection**: the MusicFlow backend keeps a WebSocket connection to Home Assistant (real-time entity updates) and proxies all control requests and camera HLS streams; the token never reaches the browser.
- **Dashboard**: one global dashboard with multiple views; desktop uses a 12-column grid with drag/resize/collision push, mobile falls back to a single column with basic editing; 5 card types (tile, entities, heading, button, camera) cover every HA entity domain.
- **Permissions**: \`haos.use\` opens the page and controls entities; \`haos.manage\` edits the dashboard; both default to off and admins always have access.
- **Not included**: reading/writing HA's own Lovelace dashboard config; camera snapshot fallback, WebRTC or PTZ; image icon upload (icons use MDI names matching HA's \`mdi:\`).

Saving \`haUrl\` / \`haToken\` reconnects immediately with the new config without restarting the container.`;

export const haosManifest: PluginManifest = {
  id: HAOS_PLUGIN_ID,
  name: "HAOS",
  version: "1.0.0",
  type: "core",
  description:
    "接入 Home Assistant：填写 HA 地址与长期访问令牌后，在 MusicFlow 内提供类似 Lovelace 的可编辑智能家居控制台（左侧菜单 HAOS 页面）。",
  capabilities: ["haos"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "haUrl",
      label: "Home Assistant 地址",
      type: "url",
      required: true,
      default: "",
      help:
        "Home Assistant 的访问地址，例如 http://192.168.10.249:8123；支持 http/https/ws/wss，末尾斜杠会被自动忽略。只连接一个 HA 实例。",
    },
    {
      key: "haToken",
      label: "长期访问令牌",
      type: "password",
      required: true,
      default: "",
      help:
        "Home Assistant「个人资料 → 安全 → 长期访问令牌」里创建的令牌。只保存在 MusicFlow 服务端，不会下发到浏览器；HA 断开后会自动重连。",
    },
    {
      key: "haAllowSelfSigned",
      label: "允许自签/无效 HTTPS 证书",
      type: "switch",
      default: false,
      help: "仅当 HA 使用 https 且证书为自签/无效时打开；只影响本插件到 HA 的连接。",
    },
  ],
  i18n: {
    en: {
      name: "HAOS",
      description:
        "Connect to Home Assistant: fill in the HA URL and a long-lived access token to get an editable Lovelace-style smart home dashboard inside MusicFlow (HAOS page in the left menu).",
      fields: {
        haUrl: {
          label: "Home Assistant URL",
          help:
            "Home Assistant base URL, e.g. http://192.168.10.249:8123. Supports http/https/ws/wss; a trailing slash is ignored. Only one HA instance is supported.",
        },
        haToken: {
          label: "Long-lived access token",
          help:
            "Create it in Home Assistant under Profile → Security → Long-lived access tokens. It is stored on the MusicFlow server only and never sent to the browser; the connection reconnects automatically.",
        },
        haAllowSelfSigned: {
          label: "Allow self-signed/invalid HTTPS certificates",
          help: "Turn on only when HA uses https with a self-signed/invalid certificate. Affects this plugin's connection to HA only.",
        },
      },
      documentation: DOC_EN,
    },
  },
  documentation: DOC_ZH,
};

export const haosPlugin = {
  id: HAOS_PLUGIN_ID,
};
