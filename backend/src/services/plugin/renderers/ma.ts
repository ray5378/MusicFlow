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
      key: "mfSourceUrl",
      label: "MF 音乐源地址（给 MA 用）",
      type: "text",
      required: false,
      default: "",
      help: "MA 通过哪个地址访问 MF 的音乐源。留空 = http://127.0.0.1（端口固定 46400）；可填 http://192.168.10.240 或 https://music.example.com，也可带端口。每次重启会自动检查 MA 中该音乐源是否存在，缺失则自动补建；修改本项保存后会重建音乐源。",
    },
    // ---- 同步/导入选项（对应 MA opensubsonic 的 7 个 library_sync_* 开关） ----
    // MA 默认全部 true；这里逐个显式暴露，默认 false。勾选后建源/更新时写入 MA。
    {
      key: "library_sync_artists",
      label: "同步库艺术家到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的艺术家同步到 MA 库。",
    },
    {
      key: "library_sync_albums",
      label: "同步库专辑到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的专辑同步到 MA 库（专辑艺术家会一并导入）。",
    },
    {
      key: "library_sync_tracks",
      label: "同步库曲目到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的曲目同步到 MA 库（曲目艺术家与专辑会一并导入）。",
    },
    {
      key: "library_sync_playlists",
      label: "同步库歌单到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的歌单同步到 MA 库。",
    },
    {
      key: "library_sync_podcasts",
      label: "同步库播客到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的播客同步到 MA 库。",
    },
    {
      key: "library_sync_radios",
      label: "同步库电台到 MA",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，该音源中已收藏/在库的电台同步到 MA 库。",
    },
    {
      key: "library_sync_back",
      label: "双向同步库增删（回写音源）",
      type: "switch",
      default: false,
      group: "ma-library-sync",
      help: "勾选后，在 MA 库内新增/删除的内容会回写到该音源（2-way sync）。",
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
  ],
  i18n: {
    zh: { groups: { "ma-library-sync": "同步到 MA 的库" } },
    en: { groups: { "ma-library-sync": "Sync to MA library" } },
  },
};

export const maRendererPlugin: RendererPlugin = {
  manifest: maRendererManifest,
  async discover() {
    // 只承载配置：设备由 airplay / dlna / sendspin 三个渲染器插件按 MA 台账输出。
    return [];
  },
};
