// ==================== Core plugin: 预取调度(core-prefetch) ====================
// 服务端内置行为插件(端侧零改动,强制启用、不可停用 —— 与 DLNA 渲染器同款):
// config-only,逻辑仍在核心:
//   - 预取调度:services/source/prefetchCache.ts(下一首内存预缓冲,五道闸门);
//   - 预取参数:lookahead / concurrency / budgetRatio / stallSec / entryTtlSec / maxAltSources。
//
// 内容确定性判官已抽离为独立内置插件 core-content-judge（见 core/contentJudge.ts）：
// 判官开关、时长/码率阈值、最小文件、起播前预检等待全部归该插件配置；
// 旧 core-prefetch 里的判官字段由 builtins.ts 一次性迁移过去。
//
// 2026-12-20 用户拍板:原「插件管理 → 媒体获取」页手写的预取/判官卡片整张搬进
// 本插件，旧 settings 表键 prefetch.settings 升级时一次性迁移进本插件配置
// (见 builtins.ts migrateLegacyPrefetchSettings);之后配置真源只有 plugins 表本行 config。
import type { PluginManifest } from "../../../plugins/types.js";

export const PREFETCH_PLUGIN_ID = "core-prefetch";

export const prefetchManifest: PluginManifest = {
  id: PREFETCH_PLUGIN_ID,
  name: "预取调度",
  version: "1.0.0",
  type: "core",
  description:
    "下一首歌曲的内存预取调度:切歌前把下一首整曲取进内存(五道闸门、组内换源)。本插件只提供预取调度参数(lookahead / concurrency / budgetRatio / stallSec / entryTtlSec / maxAltSources);内容确定性判官与起播前预检等待已拆到独立内置插件「内容确定性判官」;预取宽限等待在「媒体获取」页单独配置(默认 120 秒)。预取逻辑本身在核心,强制启用不可停用。",
  capabilities: ["prefetchJudge"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "lookahead",
      label: "预取首数",
      type: "number",
      min: 2,
      max: 5,
      default: 2,
      help: "向前预取的曲目数量（2-5，默认 2）。调高可扩大预取缓冲、减少连续失效音源的起播等待，但增加内存与后台取流开销；调低则相反。",
    },
    {
      key: "concurrency",
      label: "预取并发数",
      type: "number",
      min: 2,
      max: 5,
      default: 2,
      help: "预取并发上限（2-5，默认 2）。调高可并行准备多首、缩短预取耗时，但增加上游压力、带宽竞争与内存占用；调低可降低上游压力，但并发不足会串行排队，单个失效音源可能阻塞后续预取。",
    },
    {
      key: "budgetRatio",
      label: "预算占比",
      type: "number",
      default: 0.5,
      help: "预取最多占用全局缓冲预算的比例(0.1-1),余量留给正在播放的那首。默认 0.5",
    },
    {
      key: "stallSec",
      label: "预取停摆判据(秒)",
      type: "number",
      default: 30,
      help: "后台预取取流停顿超过该时长(5-300 秒)即判定本次预取失败。默认 30",
    },
    {
      key: "entryTtlSec",
      label: "预取缓存有效期(秒)",
      type: "number",
      min: 1800,
      max: 7200,
      default: 1800,
      help: "预取条目在内存中的保留时长(1800-7200 秒);到期仍未播放则自动清除。默认 1800",
    },
    {
      key: "maxAltSources",
      label: "换源候选数",
      type: "number",
      default: 3,
      help: "首选源被判死时,最多再尝试几个同曲多源组内的其他网络源(0-8);0 = 不换源,直接跳过。默认 3",
    },
  ],
  i18n: {
    en: {
      name: "Prefetch Scheduler",
      description:
        "Prefetches the next song into memory before it plays (five gates, sibling source switching). This plugin only exposes prefetch scheduling tunables (lookahead / concurrency / budgetRatio / stallSec / entryTtlSec / maxAltSources); the content determinism judge and pre-start precheck wait now live in the separate built-in Content Determinism Judge plugin; the prefetch grace wait is configured on the Media Fetch page (default 120s). Prefetch logic lives in the core and the plugin is forced enabled.",
      fields: {
        lookahead: {
          label: "Prefetch lookahead",
          help: "Number of upcoming tracks to prefetch (2-5, default 2). Higher: larger prefetch buffer and fewer startup waits on consecutive unavailable sources, at the cost of more memory and background fetching; lower: the opposite.",
        },
        concurrency: {
          label: "Prefetch concurrency",
          help: "Maximum concurrent prefetch tasks (2-5, default 2). Higher: parallel prefetch with shorter total time, but more upstream load, bandwidth contention (shared-bandwidth sources may slow each other), and memory; lower: less upstream load, but serial queuing lets an unavailable source block later prefetches.",
        },
        budgetRatio: {
          label: "Budget ratio",
          help: "Maximum share of the global buffer budget prefetch may use (0.1-1); the rest is left for the currently playing song. Default 0.5.",
        },
        stallSec: {
          label: "Prefetch stall limit (seconds)",
          help: "A background prefetch with no progress for this long fails (5-300s). Default 30.",
        },
        entryTtlSec: {
          label: "Prefetch entry TTL (seconds)",
          help: "How long a prefetched entry stays in memory if unused (1800-7200s). Default 1800.",
        },
        maxAltSources: {
          label: "Alternate sources",
          help: "After the preferred source is rejected, how many sibling network sources to try (0-8); 0 = no switching. Default 3.",
        },
      },
    },
  },
  documentation: `### 预取调度(服务端内置,强制启用)
切歌前在后台把下一首整曲取进内存(五道闸门:同曲去重 / 并发 / 预算 / 单文件上限 / 仅网络源)。

本插件只负责预取调度参数；**内容确定性判官**（假成功、试听片段、标签身份、时长/码率推算）与起播前预检等待已拆到独立内置插件 **内容确定性判官(core-content-judge)**，两处配置分别生效。`,
};

export const prefetchPlugin = {
  // 纯配置插件:行为由 prefetchCache.ts / QueueController.ts 读取本插件配置实现。
  id: PREFETCH_PLUGIN_ID,
};
