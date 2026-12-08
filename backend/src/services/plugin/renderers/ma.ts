// ==================== Music Assistant（MA）渲染后端插件 ====================
//
// 把「MA 地址 / Token / 控制模式」从环境变量搬到 Web 插件页，并随发版内置。
//
// 本插件只承载配置，不提供设备：AirPlay / DLNA / Sendspin 的设备发现、推流与
// 控制全部由 MA 完成，三个协议渲染器插件按 MA 设备台账输出播放器。
// 未配置（baseUrl 或 token 为空、或控制模式为 off）时运行时不会启动，
// 三个播放器页模块保持为空，页面提示用户到本插件配置。
import type { PluginManifest, RendererPlugin } from "../../../plugins/types.js";

export const MA_RENDERER_ID = "ma-renderer";

export const maRendererManifest: PluginManifest = {
  id: MA_RENDERER_ID,
  name: "Music Assistant 渲染后端",
  version: "1.0.0",
  type: "renderer",
  description:
    "接入 Music Assistant（MA）：AirPlay / DLNA / Sendspin 的发现、推流与控制统一交给 MA。未配置时播放器页保持为空。",
  capabilities: ["renderer"],
  // 不声明可发现协议：设备由三个协议渲染器插件按 MA 台账输出。
  protocols: [],
  playerCapabilities: [],
  defaultEnabled: true,
  // 配置表单完全由 configSchema 驱动（前端零改动）；Token 用 text 类型，保存后明文回显。
  configSchema: [
    {
      key: "baseUrl",
      label: "MA 地址",
      type: "url",
      required: true,
      default: "",
      help: "Music Assistant 的地址，例如 http://192.168.10.240:8095（与 MF 同机可用 http://127.0.0.1:8095）。",
    },
    {
      key: "token",
      label: "MA Token",
      type: "text",
      required: true,
      default: "",
      help: "Music Assistant → 设置 → 简介 → 创建和管理用于外部集成的API令牌。明文保存并直接回显，保存后自动重连。",
    },
    {
      key: "control",
      label: "控制模式",
      type: "select",
      default: "on",
      options: [
        { label: "启用（可控制设备）", value: "on" },
        { label: "只读对账（不控制设备）", value: "observe" },
        { label: "关闭", value: "off" },
      ],
      help: "on = 正常播放与控制；observe = 只同步设备台账；off = 完全不连接 MA。",
    },
    {
      key: "allowlist",
      label: "设备白名单（可选）",
      type: "text",
      default: "",
      help: "限制可操作的 MA player id，逗号分隔；留空 = 全部设备。",
    },
    {
      key: "sendspinPort",
      label: "MA Sendspin 端口",
      type: "number",
      default: 8927,
      help: "MA 的 Sendspin 服务端口；MusicFlow 代发 _sendspin-server._tcp 时使用。",
    },
  ],
};

export const maRendererPlugin: RendererPlugin = {
  manifest: maRendererManifest,
  async discover() {
    // 只承载配置：设备由 airplay / dlna / sendspin 三个渲染器插件按 MA 台账输出。
    return [];
  },
};
