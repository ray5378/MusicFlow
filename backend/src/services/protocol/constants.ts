// P4-a：从 services/sendspin/contentDemand.ts 平移的纯工具常量（零依赖、零 IO）。
// 原位置 re-export 兼容；MA-only 下 airplay 锚点校准仍需要它。
// 遵循用户铁律：保留 MA 出处注释（对标 MA playback.py:90 ANCHOR_REBASE_SIGNIFICANT_US）。

/**
 * 游标偏离（落后或超前）超过这个量 ⇒ 判定「追不上/遥不可及」，直接跳到 now。
 *
 * MA 对照（2026-11-24 对齐）：取 MA `ANCHOR_REBASE_SIGNIFICANT_US` 的 500ms ——
 * MA 的语义是「锚点移动超过 500ms 才算显著偏移，才值得立即发布时间线/重锚」；
 * 小于它的偏差 MA 选择容忍并自然追赶。我们同语义：≤500ms 的落后仍在窗口余量
 * 内可自然补齐，不值得跳（跳=丢内容）；>500ms 才触发重锚 + warn 日志。
 */
// 对标 MA playback.py:90 ANCHOR_REBASE_SIGNIFICANT_US（值 500_000，语义=锚点移动
//   超 500ms 才算显著偏移、立即发布时间线/重锚；player.py:2708 同口径过滤）。
// 我们：500_000，**直接采纳**（2026-11-24 从 1s 收紧到 500ms）—— 语义完全同构。
export const CURSOR_JUMP_BEHIND_US = 500_000;
