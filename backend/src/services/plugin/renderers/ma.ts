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
  // 配置页顶部的运行时信息面板：显示 MA 连接状态、设备数，以及 MA 侧 /mf/version
  // 的版本号/commit/MA 上游版本/shim 补丁命中情况（见 runtimeInfo()）。
  runtimeInfo: true,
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
  /**
   * 配置页「运行时信息」面板：把 MF-MA 版本页（`/mf/version?format=json`）的内容
   * 拉过来直显，用户不必另开浏览器标签。
   *
   * 数据来源分两层：
   *   ① MF 侧状态（连接是否就绪、设备/组数量）—— 进程内直接读，永远可用；
   *   ② MA 侧版本（MF-MA 版本/commit、MA 上游版本、shim 补丁状态）—— HTTP 拉
   *      `/mf/version?format=json`。**旧版 mf-ma（无版本页）会 404**，此时只显示
   *      ①，并给一条提示，不视为错误。
   *
   * 绝不 throw：失败写成一条信息返回，让面板始终可读（契约见 RendererPlugin.runtimeInfo）。
   */
  async runtimeInfo() {
    const info: Record<string, string | number | boolean> = {};
    try {
      const { getMaClient, getMaDeviceSync, isMaDeviceSyncEnabled } = await import(
        "../../ma/runtime.js"
      );
      const { getMaConfig, isMaConfigured } = await import("../../ma/configStore.js");

      const cfg = getMaConfig();
      info["配置状态"] = isMaConfigured() ? "已配置" : "未配置（请填写地址与 Token）";
      info["MA 地址"] = cfg.url || "—";
      info["控制模式"] = cfg.control;

      const client = getMaClient();
      const sync = getMaDeviceSync();
      if (!isMaDeviceSyncEnabled() || !client) {
        info["连接状态"] = "未连接";
        return info;
      }
      info["连接状态"] = client.connected ? "已连接" : "连接中";
      const devices = sync?.currentDevices ?? [];
      info["设备数量"] = devices.length;
      info["设备明细"] = devices.length
        ? devices
            .slice(0, 12)
            .map((d) => `${d.kind}:${d.name || d.deviceId}${d.available ? "" : "(离线)"}`)
            .join("、") + (devices.length > 12 ? ` 等 ${devices.length} 台` : "")
        : "—";

      // ② MA 侧版本页（mf-ma shim 注入；官方 MA 镜像没有该路由 → 404 可容忍）
      const base = (cfg.url || "").replace(/\/+$/, "");
      if (!base) return info;
      try {
        const res = await fetch(`${base}/mf/version?format=json`, {
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          const v = (await res.json()) as Record<string, unknown>;
          if (v.mf_ma_version) info["MF-MA 版本"] = String(v.mf_ma_version);
          if (v.mf_ma_commit_short) info["MF-MA Commit"] = String(v.mf_ma_commit_short);
          if (v.mf_ma_build_date) info["MF-MA 构建时间"] = String(v.mf_ma_build_date);
          if (v.ma_version) info["MA 版本"] = String(v.ma_version);
          const targets = v.shim_targets as Record<string, unknown> | undefined;
          if (targets && typeof targets === "object") {
            const keys = Object.keys(targets);
            const okCount = keys.filter((k) => targets[k] === true).length;
            info["shim 补丁"] = `${okCount}/${keys.length} 已生效`;
          }
        } else if (res.status === 404) {
          info["MF-MA 版本"] = "该 MA 未提供版本页（可能非 mf-ma 镜像或版本过旧）";
        } else {
          info["MF-MA 版本"] = `获取失败（HTTP ${res.status}）`;
        }
      } catch (e: any) {
        info["MF-MA 版本"] = `获取失败：${e?.name === "TimeoutError" ? "超时" : e?.message || e}`;
      }
    } catch (e: any) {
      info["错误"] = e?.message || String(e);
    }
    return info;
  },
};
