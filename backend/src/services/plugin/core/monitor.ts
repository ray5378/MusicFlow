// ==================== Core plugin: 运行监控(core-monitor) ====================
// 服务端内置行为插件(config-only,强制启用不可停用):提供全局巡检参数与五类总开关;
// 动态订阅对象(每条通知订阅哪些设备/插件/媒体源/凭据)在「通知与监控」页维护。
// 巡检逻辑在 services/monitor/healthMonitor.ts,配置门面在 services/monitor/config.ts。
import type { PluginManifest } from "../../../plugins/types.js";

export const MONITOR_PLUGIN_ID = "core-monitor";

export const monitorManifest: PluginManifest = {
  id: MONITOR_PLUGIN_ID,
  name: "运行监控",
  version: "1.0.0",
  type: "core",
  description:
    "定时体检 MA 设备、音源插件、媒体源、MA 后端与平台凭据,异常与恢复通过「通知与监控」页启用了监控告警的 Webhook 推送。本插件提供全局巡检参数与五类总开关;每条通知订阅哪些具体对象在「通知与监控」页设置。",
  capabilities: ["runtimeMonitor"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "enabled",
      label: "启用运行监控",
      type: "switch",
      default: true,
      help: "关闭后停止全部定时巡检;已有通知通道不受影响。",
    },
    {
      key: "intervalSec",
      label: "巡检间隔(秒)",
      type: "number",
      min: 15,
      max: 600,
      default: 60,
      help: "MA 设备、音源插件、MA 后端与平台凭据的巡检周期(15-600 秒,默认 60)。",
    },
    {
      key: "mediaIntervalSec",
      label: "媒体源巡检间隔(秒)",
      type: "number",
      min: 60,
      max: 3600,
      default: 300,
      help: "WebDAV / SMB / 本地媒体源的巡检周期(60-3600 秒,默认 300);SMB 建连较重,不宜过频。",
    },
    {
      key: "pluginTimeoutSec",
      label: "音源插件自检超时(秒)",
      type: "number",
      min: 3,
      max: 60,
      default: 15,
      help: "单个音源插件 health() 的超时(3-60 秒,默认 15);超时按「未知」处理,不计失败、不触发告警。",
    },
    {
      key: "probeTimeoutSec",
      label: "单项探测超时(秒)",
      type: "number",
      min: 2,
      max: 30,
      default: 5,
      help: "设备状态与媒体源探活的单次超时(2-30 秒,默认 5)。",
    },
    {
      key: "failThreshold",
      label: "异常判定次数",
      type: "number",
      min: 1,
      max: 10,
      default: 2,
      help: "连续失败达到该次数才判定异常并发送告警(1-10,默认 2)。",
    },
    {
      key: "recoverThreshold",
      label: "恢复判定次数",
      type: "number",
      min: 1,
      max: 10,
      default: 2,
      help: "告警态下连续成功达到该次数才判定恢复并发送通知(1-10,默认 2)。",
    },
    {
      key: "cooldownSec",
      label: "同项告警冷却(秒)",
      type: "number",
      min: 0,
      max: 86400,
      default: 300,
      help: "同一通知、同一对象、同一事件的最小重复间隔(0-86400 秒,最长 1 天,默认 300);恢复通知不受冷却阻塞。",
    },
    {
      key: "maxAlerts",
      label: "同项告警次数上限",
      type: "number",
      min: 1,
      default: 5,
      help: "同一通知、同一对象在一个异常周期内最多发送的告警条数(含首次,默认 5,不设上限);恢复通知不计入,恢复后重新计数。",
    },
    {
      key: "monitorDevices",
      label: "监控 MA 设备",
      type: "switch",
      default: true,
      help: "按 MA 上报的在线状态与播放状态监控物理设备(多协议合并为一条)。",
    },
    {
      key: "monitorSourcePlugins",
      label: "监控音源插件",
      type: "switch",
      default: true,
      help: "对已启用且被订阅的音源插件调用 health() 自检。",
    },
    {
      key: "monitorMediaSources",
      label: "监控媒体源",
      type: "switch",
      default: true,
      help: "对 WebDAV / SMB / 本地媒体源复用测试连接逻辑探活。",
    },
    {
      key: "monitorMaBackend",
      label: "监控 MA 后端",
      type: "switch",
      default: true,
      help: "检查 MA 配置完整性、客户端连接与设备同步新鲜度。",
    },
    {
      key: "monitorCredentials",
      label: "监控平台凭据",
      type: "switch",
      default: true,
      help: "检查每日推荐平台账号的登录凭据是否过期。",
    },
  ],
  i18n: {
    en: {
      name: "Runtime Monitor",
      description:
        "Periodically checks MA devices, source plugins, media sources, the MA backend and platform credentials, and pushes issue/recovery alerts through Webhooks enabled for monitoring on the Notifications & Monitoring page. This plugin exposes global tunables and per-category switches; per-notification subscriptions are managed on the Notifications & Monitoring page.",
      fields: {
        enabled: { label: "Enable runtime monitor", help: "Stop all scheduled checks when off; notification hooks remain intact." },
        intervalSec: { label: "Check interval (seconds)", help: "Interval for MA devices, source plugins, MA backend and credentials (15-600s, default 60)." },
        mediaIntervalSec: { label: "Media source interval (seconds)", help: "Interval for WebDAV / SMB / local media sources (60-3600s, default 300); SMB connections are heavier." },
        pluginTimeoutSec: { label: "Source plugin timeout (seconds)", help: "Per-plugin health() timeout (3-60s, default 15); timeouts are treated as unknown, not failures." },
        probeTimeoutSec: { label: "Probe timeout (seconds)", help: "Per-device / per-media-source probe timeout (2-30s, default 5)." },
        failThreshold: { label: "Consecutive failures to alert", help: "Consecutive failures before issuing an alert (1-10, default 2)." },
        recoverThreshold: { label: "Consecutive successes to recover", help: "Consecutive successes before issuing a recovery notice (1-10, default 2)." },
        cooldownSec: { label: "Alert cooldown (seconds)", help: "Minimum repeat interval per notification + object + event (0-86400s, up to 1 day, default 300); recovery is not throttled." },
        maxAlerts: { label: "Max alerts per item", help: "Maximum alert messages sent per notification + object within one fault episode (including the first; default 5, no upper cap); recovery notices are not counted and reset the count." },
        monitorDevices: { label: "Monitor MA devices", help: "Check MA-reported online and playback state per physical device (multi-protocol merged)." },
        monitorSourcePlugins: { label: "Monitor source plugins", help: "Run health() on enabled and subscribed source plugins." },
        monitorMediaSources: { label: "Monitor media sources", help: "Probe WebDAV / SMB / local media sources using the same logic as Test Connection." },
        monitorMaBackend: { label: "Monitor MA backend", help: "Check MA config completeness, client connection and device sync freshness." },
        monitorCredentials: { label: "Monitor platform credentials", help: "Check expired platform account credentials for daily recommendations." },
      },
    },
  },
  documentation: `### 运行监控(服务端内置,强制启用)
全局巡检参数与五类总开关在此配置;每条通知具体订阅哪些对象、逐对象测试连接请在「通知与监控」页操作。
只有被至少一条「启用且开启监控告警」的通知订阅的对象才会被巡检。`,
};

export const monitorPlugin = {
  id: MONITOR_PLUGIN_ID,
};
