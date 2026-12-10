// ==================== MA 组静音 provider ====================
//
// 2026-12-10 用户反馈两件事，根因都在这一层：
//   ① 「组静音开关时需要对群组各个在线播放器独自处理」；
//   ② 「HA 卡片 / 客户端的静音开关不回显」。
//
// MA 侧的实测结论（240 真机，syncgroup_amzkmtzh / GGMM + esp32-player2）：
//   · **组 player 自己没有静音态**：syncgroup 的 `players/get` 里
//     `volume_level: null` / `volume_muted: null`；静音只存在**成员**上
//     ⇒ 组回显必须从成员派生。这正是旧 `getGroupStatus()` 恒返回 `muted: false`
//     的根因（HA 卡片与客户端因此永远显示「未静音」）。
//   · **MA 的组命令对本仓的 sync group 无效**：`players/cmd/group_volume_mute`
//     （music_assistant/controllers/players/volume.py:173）内部走
//     `_mute_group_members`（同文件:595），它先按
//     `child_player.mute_control == PLAYER_CONTROL_NONE` 过滤成员。本仓的 sync
//     group 由 MF 注册、成员是 universal_player 的同步子角色，实测该判据把两个
//     成员全跳过：命令返回 OK，但两人 `volume_muted` 仍是 false，设备一点没静音。
//   · **逐成员 `players/cmd/volume_mute {player_id: <MA 成员 id>, muted}` 有效**：
//     240 实测 GGMM(up9d600654) 与 esp32-player2(upeb103a93) 都 false→true→false
//     往返成功；且该命令在成员「处于组内」时会自动打 MUTE_LOCK
//     （volume.py:230 `if muted and self._is_in_group(...)`），正好保留 MA 官方
//     「组音量变化不得自动解除静音」的语义。
// ⇒ 所以按用户要求的「逐个在线播放器独自处理」实现：**逐成员单发 + 回读确认**。
//
// 本文件的边界：
//   · 写：`setMaGroupMuted` 只对**在线成员**逐个 `players/cmd/volume_mute`，
//     然后回读确认（MA 的 provider→controller 状态传播有几十毫秒延迟，命令返回
//     OK 不等于 `volume_muted` 已翻转 —— 首次实测即栽在这里）。
//   · 读：`readMaGroupMuted` = 所有在线成员都 muted ⇒ true；无在线成员回 null
//     （调用方回 false，与「空组没有可静音对象」一致）。
//
// 依赖纪律（同 ma/playerVolume.ts）：顶层只 import runtime 这条轻链；
// ma/groups（会带出 group/index 重链）一律动态 import，避免加载环。
import { getMaClient } from "./runtime.js";

type Rec = Record<string, unknown>;

/** 组静音下发结果。`ok` = 实际达到目标态的在线成员数（回读确认，不冒充成功）。 */
export interface MaGroupMuteResult {
  ok: number;
  total: number;
}

type Commandable = { command: <T>(cmd: string, args?: Rec) => Promise<T> };

async function onlineMembers(groupId: string) {
  const { resolveMaGroupMembers } = await import("./groups.js");
  return resolveMaGroupMembers(groupId).filter((m) => m.available);
}

/** 读单个 MA player 是否静音；读不到返回 null（不冒充）。 */
async function mutedOf(client: Commandable, playerId: string): Promise<boolean | null> {
  try {
    const p = await client.command<Rec>("players/get", { player_id: playerId });
    if (p.available === false) return null;
    return p.volume_muted === true;
  } catch {
    return null;
  }
}

/** 组是否整体静音：所有在线成员都 muted ⇒ true。
 *  无在线成员 / 全部读不到 ⇒ null（调用方回 false）。 */
export async function readMaGroupMuted(groupId: string): Promise<boolean | null> {
  const members = await onlineMembers(groupId);
  if (members.length === 0) return null;
  const client = getMaClient();
  if (!client) return null;
  const states = await Promise.all(members.map((m) => mutedOf(client as Commandable, m.maPlayerId)));
  const valid = states.filter((v): v is boolean => typeof v === "boolean");
  if (valid.length === 0) return null;
  return valid.every(Boolean);
}

const CONFIRM_RETRY = 5;
const CONFIRM_GAP_MS = 250;

/** 回读确认：命令返回 OK ≠ `volume_muted` 已翻转（MA 是 provider 异步 update_state）。
 *  最多 3 次、间隔 200ms；全部达到目标态即提前返回。 */
async function countAtTarget(client: Commandable, ids: string[], muted: boolean): Promise<number> {
  let ok = 0;
  for (let i = 0; i < CONFIRM_RETRY; i++) {
    const states = await Promise.all(ids.map((id) => mutedOf(client, id)));
    ok = states.filter((v) => v === muted).length;
    if (ok === ids.length) return ok;
    if (i < CONFIRM_RETRY - 1) await new Promise((r) => setTimeout(r, CONFIRM_GAP_MS));
  }
  return ok;
}

/** 组静音写。返回 null = MA 未连接（调用方按失败处理）。
 *
 *  **逐在线成员单发**（用户要求「各个在线播放器独自处理」），并对每个成员回读确认；
 *  不走 `players/cmd/group_volume_mute` —— 240 实测它对 MF 注册的 sync group 是
 *  空操作（成员 `mute_control=NONE` 被跳过，见文件头）。 */
export async function setMaGroupMuted(groupId: string, muted: boolean): Promise<MaGroupMuteResult | null> {
  const client = getMaClient();
  if (!client) return null;
  const members = await onlineMembers(groupId);
  if (members.length === 0) return { ok: 0, total: 0 };

  // 逐个并发下发：单成员失败不连累其余（路由层按 applied/total 汇报）。
  let delivered = 0;
  await Promise.all(members.map(async (m) => {
    try {
      await client.command("players/cmd/volume_mute", { player_id: m.maPlayerId, muted });
      delivered += 1;
    } catch { /* 失败由回读统计体现，不在此中断其它成员 */ }
  }));
  // 全员下发都抛错才算失败（→ 路由 502）。命令已接受、只是状态还没传播回来的，
  // 不能按失败报 —— 那是误报（240 实测 esp32 的 set_player_mute 要等设备 ACK）。
  if (delivered === 0) return { ok: 0, total: members.length };

  const confirmed = await countAtTarget(client as Commandable, members.map((m) => m.maPlayerId), muted);
  return { ok: confirmed, total: members.length };
}
