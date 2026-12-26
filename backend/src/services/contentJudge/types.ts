// ==================== 内容确定性判官：类型与共享契约 ====================
// 判官被在线播放（预取/换源/整曲缓冲）、下载、洗版、标签修复、歌词/封面生命周期共用。
// 最高原则：判官永久开启不可关闭；全部在线内容信息 fail-closed（宁愿拿不到，不能错误通过）。

export type ContentJudgePurpose = "play" | "download" | "repair";

/** 从音频实际 metadata 解析出的真实标签（判官通过后供写入/修复/歌词封面锚点使用）。 */
export interface ContentJudgeRealTags {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNo: number | null;
  trackTotal: number | null;
  year: number | null;
  genre: string;
  lyric: string;
  hasCover: boolean;
  durationSec: number | null;
}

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
  /** 判官从音频实际读到的真实标签；判死时仅供诊断，写入链路仅在 dead=false 时使用。 */
  realTags?: ContentJudgeRealTags;
}

/** 判官期望曲目身份（标题/歌手用于核对音频内嵌标签；专辑不强制）。 */
export interface ContentJudgeExpectation {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
}

export interface ContentJudgeSettings {
  /** 歌手别名核对（默认 true；只认 kind='alias'，期望歌手全部命中；关闭只会更严格）。 */
  allowArtistAlias: boolean;
  /** metadata 真值路径判死线（秒）。 */
  durationDeltaSec: number;
  /** 码率推算路径判死线（秒）。 */
  bitrateDeltaSec: number;
  /** 音频最小合理体积（KB）。 */
  minAudioKB: number;
  /** 起播前完整性预检等待上限（ms，仅播放预检使用）。 */
  precheckWaitMs: number;
}
