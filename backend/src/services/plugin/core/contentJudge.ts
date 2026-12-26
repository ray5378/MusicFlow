// ==================== Core plugin: 内容确定性判官(core-content-judge) ====================
// 服务端内置行为插件（config-only，逻辑在核心，永久启用不可停用/不可关闭）：
//   - 统一判定播放（预取/换源/整曲缓冲）、下载、洗版、标签修复取到的音频内容是否「确定性正确」：
//     非音频错误页、体积异常、内嵌标签身份矛盾、无标签音频、试听片段/截断；
//   - 唯一例外「无标签允许播放」（allowTaglessPlayback，默认打开）：仅放行 purpose=play 的
//     无标签在线音频，且仍必须通过音频头/体积/时长/码率/身份等其余限制；只允许不落盘的内存
//     播放（不写锚点、不写库/URL、不落盘），下载/洗版/歌词封面锚点仍永久拒绝无标签；
//   - 返回真实标签 realTags，作为标签写入/修复与在线歌词/封面的唯一锚点；
//   - 内置歌手别名核对（只认 artist_alias.kind='alias'，默认开启；关闭只会更严格）；
//   - 配置真源在本插件（plugins 表本行 config），插件管理页按 manifest.configSchema 渲染；
//   - 逻辑实现：services/contentJudge/{config,judge,alias,anchor,assetJudge}.ts。
//
// 与 core-prefetch 的分工：core-prefetch 只管预取调度（lookahead/concurrency/...）；
// 判官阈值、起播前预检等待全部归本插件。判官不存在总开关，旧配置里的 enabled /
// allowTaglessDownload 一律忽略并在保存时清理；allowTaglessPlayback 是保留的播放例外。
import type { PluginManifest } from "../../../plugins/types.js";

export const CONTENT_JUDGE_PLUGIN_ID = "core-content-judge";

export const contentJudgeManifest: PluginManifest = {
  id: CONTENT_JUDGE_PLUGIN_ID,
  name: "内容确定性判官",
  version: "1.0.0",
  type: "core",
  description:
    "对播放（预取/换源/整曲缓冲）、下载、洗版与标签修复统一做内容确定性判定：必须是音频、体积合理、内嵌标签身份一致（内置歌手别名核对）、时长或码率推算不超差，并返回真实标签作为标签写入与在线歌词/封面的锚点。唯一例外「无标签允许播放」默认打开：无标签在线音频仍须过其余全部限制，且只允许不落盘的内存播放；下载/洗版仍永久拒绝无标签。判官永久开启不可关闭；逻辑在核心，阈值、例外与别名核对配置在本插件。",
  capabilities: ["contentJudge"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "allowTaglessPlayback",
      label: "无标签允许播放",
      type: "switch",
      default: true,
      help:
        "唯一例外，默认打开：允许内嵌标题/歌手标签缺失的在线网络歌曲通过并播放，最大化更多网络歌曲可播。仍保留多重限制来确保歌曲尽量准确：必须是音频文件头、体积不低于最小文件与期望时长×32kbps 硬地板、元数据可解析、实际时长/码率推算不超差、带 Live/Remix 等版本标注的期望标题无标题仍拒绝、已有标签时标题/歌手/别名必须一致。注意：无标签音频缺少标题/歌手内嵌标签，无法最终确认与曲库曲目完全一致，可能出现错版/串歌/同名误播；因此该例外只用于不落盘的播放（不写真实标签锚点、不写库/缓存 URL、不落盘），下载、洗版与歌词/封面锚点仍永久拒绝无标签，不影响下载确定性。关闭后无标签在线音频播放恢复永久拒绝。",
    },
    {
      key: "allowArtistAlias",
      label: "歌手别名核对",
      type: "switch",
      default: true,
      help:
        "严格歌手匹配失败后，查内置本地别名表（仅 kind='alias' 的实体别名，如 A-Lin ↔ 黄丽玲）再比对；不使用成员关系（乐队↔成员）、不使用近似字，期望的每个歌手 token 都必须命中。同时作用于判官、导入/换源门禁与在线标签补全。关闭只会更严格（退回严格匹配），不会放宽；别名表查询失败按不匹配处理。",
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
        "Unified content-determinism judge for playback (prefetch/fallback/full-buffer), download, lossless upgrade and tag repair: verifies audio magic, minimum size, embedded tag identity (with built-in strict artist-alias check), duration/bitrate-estimated duration; returns real embedded tags as the anchor for tag writes and online lyrics/covers. Sole exception: tagless online playback is allowed by default, still under all other checks, and only as non-persisted in-memory playback; downloads/upgrades still permanently reject tagless audio. The judge is always on and cannot be disabled; thresholds, exception and alias check live here.",
      fields: {
        allowTaglessPlayback: {
          label: "Allow tagless playback",
          help:
            "Sole exception, on by default: allows online songs whose embedded title or artist tag is missing to play, maximizing playable online tracks. Multiple restrictions still apply: audio magic, minimum size and 32kbps hard floor for expected duration, parseable metadata, duration/bitrate-estimated duration within tolerance, expected version-annotated titles still require a title tag, and present tags/aliases must match. Caveat: without embedded tags the audio cannot be fully confirmed against the library track, so wrong versions/mismatched songs may play; the exception is playback-only and never persisted (no real-tag anchor, no DB/URL writes, no disk writes). Downloads, lossless upgrades and lyric/cover anchors still permanently reject tagless audio. Turning it off restores permanent rejection for tagless playback.",
        },
        allowArtistAlias: {
          label: "Artist alias check",
          help:
            "After strict artist matching fails, consult the local alias table (kind='alias' entity aliases only, e.g. A-Lin ↔ 黄丽玲); member relations (band ↔ member) and fuzzy names are never used, and every expected artist token must match. Applies to the judge, import/fallback gate and online tag filler. Turning it off only makes matching stricter; alias lookup failures count as no match.",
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
  documentation: `### 内容确定性判官（服务端内置，永久启用、不可关闭）
对播放（预取/换源/整曲缓冲/远程即播）、下载、洗版与标签修复统一使用同一套内容判定。最高原则：**判官永久开启不可关闭；全部内容信息严格 fail-closed（宁愿拿不到，不允许错误通过）**：

- **不可关闭**：不存在总开关，也不存在环境变量关闭兜底；旧配置里的 enabled / allowTaglessDownload 一律忽略并清理；唯一可配的是默认打开的「无标签允许播放」播放例外（见下）；判官异常、超时、解析失败一律拒绝或跳过，不退回旧逻辑。
- **假成功 / 非音频**：sniff 文件头不是音频（MP3 裸帧须通过完整帧头校验）⇒ 判死；
- **体积异常**：小于最小文件（默认 64KB）判 too-small；小于期望时长 × 32kbps 硬地板判 too-small-hard；
- **无法核实**：元数据解析失败，或有时长基准却既无时长也无码率 ⇒ 判 unverifiable；
- **标签身份**：标题（规范化等价，允许剥离说明性括号后缀、保留 Live/Remix/XX版/粤语/翻奏 等版本词；候选标题带曲目号/歌手名前缀时剥离后再比）与歌手必须与期望一致（多歌手按 artists 完整合并；统一转简体并修复 GBK 乱码标签）；专辑不强制；
- **歌手别名核对（默认开启）**：严格匹配失败后只查本地 artist_alias 表中 kind='alias' 的实体别名（如 A-Lin ↔ 黄丽玲），期望的每个歌手 token 都必须命中；不用 member_of（乐队↔成员）、不用近似字；查询失败按不匹配处理；关闭开关只会更严格。同一开关同时作用于导入/换源门禁与在线标签补全；
- **无标签音频与唯一例外「无标签允许播放」（默认打开）**：内嵌标题标签或歌手标签缺任一（为空）即视为无标签。**下载、洗版仍永久判死（dead:tagless），不受播放开关影响**；仅标签修复用途 repair 允许无标签修复，但必须至少有有效时长或有效身份字段作为锚点，全无锚点按无法核实拒绝。**播放侧唯一例外**：开关打开时（默认），无标签在线音频仍必须通过音频头/最小体积/硬地板/元数据解析/时长或码率推算/（已有标签时的）标题歌手身份与别名等其余全部限制，才允许本次**不落盘**的播放：不写真实标签锚点、不写库/不缓存 URL、不落盘，因此在线歌词/封面与回写链路仍要求完全确定性。**风险提示**：无标签音频缺少标题/歌手内嵌标签，无法保证播放内容与曲库曲目完全一致（可能错版/串歌/同名误播）；此例外只为最大化更多网络歌曲可播放，不会影响下载的确定性。关闭开关后无标签播放恢复永久拒绝。期望标题带 Live/Remix/XX版 等版本标注而音频无标题标签仍判死 identity（即使开关打开）；
- **真实标签 realTags**：判官从音频实际 metadata 提取标题、完整歌手、专辑、专辑艺术家、轨号/总轨数、年份、流派、歌词、是否有封面、实际时长（清洗占位专辑/空值/异常年份轨号），作为标签写入/修复与在线歌词/封面的唯一锚点；
- **时长绝对差（双向）**：元数据真值默认 3 秒；码率推算路径默认 10 秒；
- **判死动作**：非例外死因（含关闭「无标签允许播放」后的无标签）一律普通硬拒绝：播放侧写不可播负缓存、清库内直链、登记 URL 冷却；播放侧不登记预取/换源不落库、整曲缓冲显式失败；下载/洗版拒绝该候选并尝试下一候选；不会因内容判死直接永久判死歌曲。无标签播放例外通过时不写负缓存、不写锚点、不落库/不落盘，仅内存播放/临时缓冲。

配置真源为插件管理页的本插件配置；旧 core-prefetch 中的判官字段会在升级时一次性迁移到本插件。`,
};

export const contentJudgePlugin = {
  // 纯配置插件：行为由 services/contentJudge/judge.ts 读取本插件配置实现。
  id: CONTENT_JUDGE_PLUGIN_ID,
};
