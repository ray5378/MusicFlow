// ==================== Core plugin: 内容确定性判官(core-content-judge) ====================
// 服务端内置行为插件（config-only，逻辑在核心，强制启用不可停用）：
//   - 统一判定播放（预取/换源/整曲缓冲）、下载、洗版取到的音频内容是否「确定性正确」：
//     非音频错误页、体积异常、内嵌标签身份矛盾、试听片段/截断；
//   - 配置真源在本插件（plugins 表本行 config），插件管理页按 manifest.configSchema 渲染；
//   - 逻辑实现：services/contentJudge/{config,judge}.ts。
//
// 与 core-prefetch 的分工：core-prefetch 只管预取调度（lookahead/concurrency/...）；
// 判官开关、阈值、起播前预检等待全部归本插件。
import type { PluginManifest } from "../../../plugins/types.js";

export const CONTENT_JUDGE_PLUGIN_ID = "core-content-judge";

export const contentJudgeManifest: PluginManifest = {
  id: CONTENT_JUDGE_PLUGIN_ID,
  name: "内容确定性判官",
  version: "1.0.0",
  type: "core",
  description:
    "对播放（预取/换源/整曲缓冲）、下载与洗版统一做内容确定性判定：整曲/落盘文件必须是音频、体积合理、内嵌标签身份一致、无标签音频默认拒绝（可分别配置允许播放/下载）、时长或码率推算不超差，拦截试听片段、假成功错误页、错歌与截断。逻辑在核心，插件行强制启用不可停用；判官总开关与阈值配置在本插件。",
  capabilities: ["contentJudge"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "enabled",
      label: "内容判官总开关",
      type: "switch",
      default: true,
      help: "开启后同时作用于实时播放（预取/换源/整曲缓冲）、下载与洗版；关闭后三处都跳过内容判官（下载仍保留长度/解码等基础校验）",
    },
    {
      key: "allowTaglessPlayback",
      label: "无标签允许播放",
      type: "switch",
      default: false,
      help:
        "【判定】音频内嵌的标题标签或歌手标签缺任意一个（为空）即视为「无标签」；判官无法核对它是不是曲库里的这首歌，只能靠时长（±3 秒）和文件大小判断是否完整。" +
        "【风险】可能把时长相近的错歌、同名翻唱、改词版或伴奏当成目标歌曲播放；无标签文件也更容易是来源不明的转码/拼接音频。" +
        "【开关】关闭（默认）：无标签音频不允许播放，会尝试换下一个源，全部源都无标签则跳过该曲；开启：允许按现有规则（时长/大小/码率通过即可）播放。" +
        "只影响在线播放（预取/换源/整曲缓冲/起播预检），不影响本地文件。即使开启，曲库标题带 Live/Remix/XX版 等版本标注而音频没有标题标签时仍会判死（无法确认版本）。",
    },
    {
      key: "allowTaglessDownload",
      label: "无标签允许下载",
      type: "switch",
      default: false,
      help:
        "【判定】同上：音频内嵌的标题标签或歌手标签缺任意一个（为空）即视为「无标签」；下载前判官无法确认源内容就是目标歌曲，只能核对时长/大小。" +
        "【风险】允许下载可能把错歌、翻唱或剪辑版存进曲库；下载保存时系统会写入曲库标签，写入后文件看起来有标签，但源内容是否正确无法追溯。" +
        "【开关】关闭（默认）：下载和洗版拒绝无标签候选并尝试下一个源，全部候选都无标签则这次下载/洗版失败；开启：允许下载和洗版保存无标签音频。" +
        "与「无标签允许播放」互相独立，可以只开其中一个。即使开启，曲库标题带 Live/Remix/XX版 等版本标注而音频没有标题标签时仍会判死（无法确认版本）。",
    },
    {
      key: "durationDeltaSec",
      label: "时长判死线(秒)",
      type: "number",
      default: 3,
      help: "能读到元数据时长时：实际时长与曲库基准的绝对差超过该值即判不完整（双向，偏长也拦）。范围 1-600，默认 3",
    },
    {
      key: "bitrateDeltaSec",
      label: "码率推算判死线(秒)",
      type: "number",
      default: 10,
      help: "读不到时长的格式（如 ogg）按「文件大小÷码率」推算实际时长；推算是近似值，故用独立判死线。范围 5-1800，默认 10",
    },
    {
      key: "minAudioKB",
      label: "最小文件(KB)",
      type: "number",
      default: 64,
      help: "低于该大小的「音频」高度可疑（多为错误页/占位文件），直接判不完整。范围 8-4096，默认 64",
    },
    {
      key: "precheckWaitMs",
      label: "起播前预检等待(毫秒)",
      type: "number",
      default: 3000,
      help: "起播前等待预取判官结论的上限（0-9000；0 = 关闭）；等待超时则先起播（冷路径取流仍会过判官），绝不卡住起播。默认 3000",
    },
  ],
  i18n: {
    en: {
      name: "Content Determinism Judge",
      description:
        "Unified content-determinism judge for playback (prefetch/fallback/full-buffer), download and lossless upgrade: verifies audio magic, minimum size, embedded tag identity, and duration/bitrate-estimated duration to reject preview clips, fake-success pages, wrong tracks and truncation. Logic lives in the core and the plugin row is forced enabled; switch and thresholds live here.",
      fields: {
        enabled: {
          label: "Enable content judge",
          help: "Applies to playback (prefetch/fallback/full-buffer), download and upgrade; when off all three skip the content judge (download keeps basic length/decode checks).",
        },
        allowTaglessPlayback: {
          label: "Allow playback of tagless audio",
          help:
            "Definition: audio is considered tagless when either its embedded title tag or artist tag is missing/empty; the judge cannot verify it is the library track and can only check duration (±3s) and file size. " +
            "Risk: a wrong track, cover, parody or instrumental with a similar duration may be played; tagless files are also more likely to be unknown transcodes/splices. " +
            "Off (default): tagless audio is rejected for playback, the next source is tried, and the song is skipped if all sources are tagless. On: tagless audio is allowed under the existing duration/size/bitrate rules. " +
            "Affects online playback only (prefetch/fallback/full-buffer/pre-start precheck), not local files. Even when on, a library title with a version marker (Live/Remix/etc.) and no title tag is still rejected because the version cannot be confirmed.",
        },
        allowTaglessDownload: {
          label: "Allow download of tagless audio",
          help:
            "Definition: same as above — audio is tagless when either its embedded title tag or artist tag is missing/empty; before download the judge cannot confirm the source is the target track and can only check duration/size. " +
            "Risk: allowing downloads may save a wrong track, cover or cut into the library; tags are written when saving, so the saved file looks tagged even though the source content could not be verified. " +
            "Off (default): download and lossless upgrade reject tagless candidates and try the next source; if all candidates are tagless the download/upgrade fails. On: tagless audio may be downloaded/upgraded. " +
            "Independent of the playback switch. Even when on, a library title with a version marker (Live/Remix/etc.) and no title tag is still rejected because the version cannot be confirmed.",
        },
        durationDeltaSec: {
          label: "Duration judge threshold (seconds)",
          help: "When metadata duration is available, absolute difference from the library duration beyond this value is rejected (both shorter and longer). Range 1-600, default 3.",
        },
        bitrateDeltaSec: {
          label: "Bitrate-estimate judge threshold (seconds)",
          help: "For containers without a duration (e.g. ogg), duration is estimated from size/bitrate; this separate threshold applies. Range 5-1800, default 10.",
        },
        minAudioKB: {
          label: "Minimum audio size (KB)",
          help: "Audio bytes smaller than this are considered suspicious and rejected. Range 8-4096, default 64.",
        },
        precheckWaitMs: {
          label: "Pre-start precheck wait (ms)",
          help: "Maximum wait for the prefetch verdict before playback starts (0-9000; 0 = off). On timeout playback starts first (the cold path still runs the judge) and never blocks. Default 3000.",
        },
      },
    },
  },
  documentation: `### 内容确定性判官（服务端内置，强制启用）
对播放（预取/换源/整曲缓冲）、下载与洗版统一使用同一套内容判定。原则：**宁愿拿不到，不允许错误通过**（判不出就判死，不靠弱信号放行）：

- **假成功 / 非音频**：sniff 文件头不是音频（MP3 裸帧须通过完整帧头校验）⇒ 判死；
- **体积异常**：小于最小文件（默认 64KB）判 too-small；小于期望时长 × 32kbps 硬地板判 too-small-hard；预取侧对 too-small 仅重试一次，重试仍过小按判死处理；
- **无法核实**：元数据解析失败，或有时长基准却既无时长也无码率 ⇒ 判 unverifiable（fail-closed）；
- **标签身份**：音频内嵌标签存在时，标题（规范化等价，允许剥离说明性括号后缀、保留 Live/Remix/XX版/粤语/翻奏 等版本词；候选标题带曲目号/歌手名前缀时剥离后再比）与歌手必须与期望一致（多歌手按 artists 完整合并后比较；比较前统一转简体并修复 GBK 乱码标签）；专辑不强制；
- **无标签音频**：音频内嵌的标题标签或歌手标签缺任意一个（为空）即视为「无标签」，无法核对身份，只能靠时长/大小判断完整。默认**播放与下载/洗版都拒绝**（判死 tagless），可在本插件配置里分别开启「无标签允许播放」「无标签允许下载」放行；即使开启，期望标题带 Live/Remix/XX版 等版本标注而音频无标题标签仍判死 identity（无法确认版本）。无标签拒绝属于策略拒绝：播放侧不记不可播负缓存、不清库内直链、不登记 URL 冷却，保存本插件配置会清空播放侧缓存使开关立即生效；
- **时长绝对差（双向）**：元数据真值默认 3 秒（多 3 秒、少 3 秒都通过，严格 |实际-基准| ≤ 3）；码率推算路径默认 10 秒；
- **判死动作**：播放侧不登记预取/换源不落库、整曲缓冲显式失败；下载/洗版拒绝该候选并尝试下一候选；不会因内容判死直接永久判死歌曲。

配置真源为插件管理页的本插件配置；旧 core-prefetch 中的判官字段会在升级时一次性迁移到本插件。`,
};

export const contentJudgePlugin = {
  // 纯配置插件：行为由 services/contentJudge/judge.ts 读取本插件配置实现。
  id: CONTENT_JUDGE_PLUGIN_ID,
};
