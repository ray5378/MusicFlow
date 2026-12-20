// ==================== Core plugin: 预取与完整性判官(core-prefetch) ====================
// 服务端内置行为插件(端侧零改动,强制启用、不可停用 —— 与 DLNA 渲染器同款):
// config-only,逻辑仍在核心:
//   - 预取调度:services/source/prefetchCache.ts(下一首内存预缓冲,五道闸门);
//   - 完整性判官:prefetchCache.ts 的 judgePrefetchedBuffer(整曲字节判试听片段/
//     假成功/标签身份矛盾/截断),与换源兜底共用 services/source/audioIdentity.ts;
//   - 起播前预检等待:services/player/QueueController.ts(precheckWaitMs)。
//
// 2026-12-20 用户拍板:原「插件管理 → 媒体获取」页手写的预取/判官卡片整张搬进
// 本插件(12 个字段),旧 settings 表键 prefetch.settings 升级时一次性迁移进本插件
// 配置(见 builtins.ts migrateLegacyPrefetchSettings);之后配置真源只有 plugins 表
// 本行 config,媒体获取页不再重复渲染同一张卡片。
//
// 插件行开关强制启用(不可停用);判官自身开关由配置字段 integrityEnabled 控制
// (停用后后台预取照旧跑,只是不判死活、不起播预检)。
import type { PluginManifest } from "../../../plugins/types.js";

export const PREFETCH_PLUGIN_ID = "core-prefetch";

export const prefetchManifest: PluginManifest = {
  id: PREFETCH_PLUGIN_ID,
  name: "预取与完整性判官",
  version: "1.0.0",
  type: "core",
  description:
    "下一首歌曲的内存预取与完整性判官:切歌前把下一首整曲取进内存(五道闸门、组内换源),并在登记/出流前用整曲字节判定试听片段、假成功、标签身份矛盾与截断(时长绝对差:元数据默认 8 秒、码率推算默认 15 秒;有标签时强校验标题+歌手,专辑不强制)。本插件提供全部可调参数,预取与判官逻辑本身在核心,强制启用不可停用。",
  capabilities: ["prefetchJudge"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "lookahead",
      label: "预取首数",
      type: "number",
      default: 1,
      help: "切歌时向前预取几首;1 = 只预取下一首。范围 1-5,默认 1",
    },
    {
      key: "concurrency",
      label: "预取并发数",
      type: "number",
      default: 1,
      help: "同时进行的预取任务数;1 = 串行(天翼等共享带宽的网盘源建议保持 1,并发只会一起变慢)。范围 1-4,默认 1",
    },
    {
      key: "budgetRatio",
      label: "预算占比",
      type: "number",
      default: 0.5,
      help: "预取最多占用全局缓冲预算的比例(0.1-1),余量留给正在播放的那首。默认 0.5",
    },
    {
      key: "deadlineSec",
      label: "单曲预取超时(秒)",
      type: "number",
      default: 120,
      help: "单首后台预取的总取流时长上限(10-600 秒),超过即放弃本次预取。默认 120",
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
      default: 600,
      help: "预取条目在内存中的保留时长(60-3600 秒);到期仍未播放则自动清除。默认 600",
    },
    {
      key: "maxAltSources",
      label: "换源候选数",
      type: "number",
      default: 3,
      help: "首选源被判死时,最多再尝试几个同曲多源组内的其他网络源(0-8);0 = 不换源,直接跳过。默认 3",
    },
    {
      key: "integrityEnabled",
      label: "完整性判定开关",
      type: "switch",
      default: true,
      help: "识别试听片段、假成功、标签身份矛盾并换源/跳过;关闭后后台预取照旧运行,只是不判死活、不做起播前预检",
    },
    {
      key: "integrityDeltaSec",
      label: "时长判死线(秒)",
      type: "number",
      default: 8,
      help: "能读到元数据时长时:实际时长与曲库基准的绝对差超过该值即判不完整(双向,偏长也拦)。范围 1-600,默认 8",
    },
    {
      key: "integrityBitrateDeltaSec",
      label: "码率推算判死线(秒)",
      type: "number",
      default: 15,
      help: "读不到时长的格式(如 ogg)按「文件大小÷码率」推算实际时长;推算是近似值,故用独立判死线。范围 5-1800,默认 15",
    },
    {
      key: "minAudioKB",
      label: "最小文件(KB)",
      type: "number",
      default: 64,
      help: "低于该大小的「音频」高度可疑(多为错误页/占位文件),直接判不完整。范围 8-4096,默认 64",
    },
    {
      key: "precheckWaitMs",
      label: "起播前预检等待(毫秒)",
      type: "number",
      default: 3000,
      help: "起播前完整性预检等待预取结论的上限(0-9000;0 = 关闭);超时/判不出则放行,绝不卡住起播。默认 3000",
    },
  ],
  i18n: {
    en: {
      name: "Prefetch & Integrity Judge",
      description:
        "Prefetches the next song into memory and judges integrity from the full audio bytes before registration/streaming: preview clips, fake-success error pages, tag identity mismatches and truncation (absolute duration delta: metadata default 8s, bitrate-approximation default 15s; title+artist strongly checked when tags exist, album not required). This plugin exposes all tunables; the logic lives in the core and the plugin is forced enabled.",
      fields: {
        lookahead: {
          label: "Prefetch lookahead",
          help: "How many upcoming songs to prefetch; 1 = next song only. Range 1-5, default 1.",
        },
        concurrency: {
          label: "Prefetch concurrency",
          help: "Concurrent prefetch tasks; 1 = serial (recommended for shared-bandwidth sources). Range 1-4, default 1.",
        },
        budgetRatio: {
          label: "Budget ratio",
          help: "Maximum share of the global buffer budget prefetch may use (0.1-1); the rest is left for the currently playing song. Default 0.5.",
        },
        deadlineSec: {
          label: "Prefetch deadline (seconds)",
          help: "Total fetch time limit for one background prefetch (10-600s). Default 120.",
        },
        stallSec: {
          label: "Prefetch stall limit (seconds)",
          help: "A background prefetch with no progress for this long fails (5-300s). Default 30.",
        },
        entryTtlSec: {
          label: "Prefetch entry TTL (seconds)",
          help: "How long a prefetched entry stays in memory if unused (60-3600s). Default 600.",
        },
        maxAltSources: {
          label: "Alternate sources",
          help: "After the preferred source is rejected, how many sibling network sources to try (0-8); 0 = no switching. Default 3.",
        },
        integrityEnabled: {
          label: "Enable integrity judge",
          help: "Detect preview clips, fake-success pages and tag identity mismatches; when off, background prefetch still runs without judging or precheck.",
        },
        integrityDeltaSec: {
          label: "Duration judge threshold (seconds)",
          help: "When metadata duration is available, the absolute difference from the library duration beyond this value is rejected (both shorter and longer). Range 1-600, default 8.",
        },
        integrityBitrateDeltaSec: {
          label: "Bitrate-estimate judge threshold (seconds)",
          help: "For containers without a duration (e.g. ogg), duration is estimated from size/bitrate; this separate threshold applies. Range 5-1800, default 15.",
        },
        minAudioKB: {
          label: "Minimum audio size (KB)",
          help: "Audio bytes smaller than this are considered suspicious and rejected. Range 8-4096, default 64.",
        },
        precheckWaitMs: {
          label: "Pre-start precheck wait (ms)",
          help: "Maximum wait for the prefetch verdict before playback starts (0-9000; 0 = off). Timeouts pass through and never block playback. Default 3000.",
        },
      },
    },
  },
  documentation: `### 预取与完整性判官(服务端内置,强制启用)
切歌前在后台把下一首整曲取进内存(五道闸门:同曲去重 / 并发 / 预算 / 单文件上限 / 仅网络源),登记前与出流前用**整曲字节**跑完整性判官:

- **试听片段 / 假成功 / 截断**:sniff 非音频、最小文件、32kbps 硬下界;
- **时长绝对差(双向)**:元数据真值默认 **8 秒**;码率推算路径(ogg 等)默认 **15 秒**;
- **标签身份**:音频内嵌标签存在时,标题(规范化等价,允许剥离说明性括号后缀、保留 Live/Remix 等版本词)与歌手必须与期望一致;专辑不强制;标签缺失放行;
- **判死动作**:不登记预取 + 记无源负缓存;若命中的候选 URL 就是库内持久化的 songs.url,清掉该赃直链,下次播放重新换源。

组内换源:首选源判死后尝试同曲多源组内其他网络源;全部判死才把队列行标无源。判官与换源兜底共用同一套身份判定(services/source/audioIdentity.ts)。插件行强制启用;判官开关由配置字段 integrityEnabled 控制。`,
};

export const prefetchPlugin = {
  // 纯配置插件:行为由 prefetchCache.ts / QueueController.ts 读取本插件配置实现。
  id: PREFETCH_PLUGIN_ID,
};
