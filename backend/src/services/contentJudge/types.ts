// ==================== 内容确定性判官：类型与共享契约 ====================
// 判官被播放（预取/换源/整曲缓冲）、下载、洗版三条链路共用。
// 这里只放纯类型，避免核心逻辑与配置/插件 manifest 互相循环引用。

export type ContentJudgePurpose = "play" | "download";

export interface ContentJudgeVerdict {
  dead: boolean;
  /** 判死原因（not-audio / too-small-hard / too-small / identity / tagless / preview / unverifiable）；放过时为 undefined。 */
  reason?: string;
  /** 实际时长（秒，能解析出才有）。 */
  actualSec?: number;
  /** 期望时长（秒，>0 才有时长对比档）。 */
  expectedSec?: number;
  /** 实际时长来源：metadata 真值 / 码率推算（两条路径判死线不同，日志可辨）。 */
  via?: "metadata" | "bitrate";
  /** reason=identity 时的标签矛盾明细（期望值 vs 音频内嵌标签）。 */
  identity?: { field: "title" | "artist"; expected: string; actual: string };
  detail?: string;
}

/** 判官期望曲目身份（标题/歌手用于核对音频内嵌标签；专辑不强制）。 */
export interface ContentJudgeExpectation {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
}

export interface ContentJudgeSettings {
  /** 判官总开关：同时作用于播放、下载、洗版。 */
  enabled: boolean;
  /** 无标签音频（标题或歌手标签缺任一）是否允许播放；默认 false（判死 tagless）。 */
  allowTaglessPlayback: boolean;
  /** 无标签音频（标题或歌手标签缺任一）是否允许下载/洗版；默认 false（判死 tagless）。 */
  allowTaglessDownload: boolean;
  /** metadata 真值路径判死线（秒）。 */
  durationDeltaSec: number;
  /** 码率推算路径判死线（秒）。 */
  bitrateDeltaSec: number;
  /** 音频最小合理体积（KB）。 */
  minAudioKB: number;
  /** 起播前完整性预检等待上限（ms，仅播放预检使用）。 */
  precheckWaitMs: number;
}
