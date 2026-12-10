// ==================== MA 组静音 provider ====================
//
// 2026-12-10 用户反馈两件事，根因都在这一层：
//   ① 「组静音开关时需要对群组各个在线播放器独自处理」；
//   ② 「HA 卡片 / 客户端的静音开关不回显」。
//
// MA 侧的真相（ma-ref 实证）：
//   · **组 player 自己没有静音态**：syncgroup 的 `players/get` 里
//     `volume_level: null` / `volume_muted: null`（240 实测 syncgroup_amzkmtzh）；
//     静音存在**成员**的 `volume_muted` 上 ⇒ 组回显必须从成员派生，
//     这正是旧 `getGroupStatus()` 恒返回 `muted: false` 的原因。
//   · **MA 提供了专门的组静音命令**：`players/cmd/group_volume_mute
//     { player_id, muted }`（music_assistant/controllers/players/volume.py:173），
//     内部 `_mute_group_members()`（同文件:595）逐个 mute 成员，并对组内成员打
//     MUTE_LOCK（防「组音量变化自动解除静音」）。这是 MA 官方语义，本仓直接接上，
//     不再自己按成员重跑一遍 —— 那样会漏掉 mute lock，且 MA 模式下 sendspin 成员
//     没有 native 会话（旧路径假成功）。
//
// 本文件的边界：
//   · 写：优先对 MA syncgroup 下发一次 group_volume_mute；**未被该 MA 组覆盖的**
//     在线成员（MF 组刚加人 / MA 尚未重建组的窗口）再补单机 `volume_mute`。
//   · 读：`readMaGroupMuted` = 所有**在线成员**都 muted ⇒ true；无在线成员回 null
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

async function onlineMembers(groupId: string) {
  const { resolveMaGroupMembers } = await import("./groups.js");
  return resolveMaGroupMembers(groupId).filter((m) => m.available);
}

/** 读单个 MA player 是否静音；读不到返回 null（不冒充）。 */
async function mutedOf(client: { command: <T>(cmd: string, args?: Rec) => Promise<T> }, playerId: string): Promise<boolean | null> {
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
  const states = await Promise.all(members.map((m) => mutedOf(client as any, m.maPlayerId)));
  const valid = states.filter((v): v is boolean => typeof v === "boolean");
  if (valid.length === 0) return null;
  return valid.every(Boolean);
}

/** 组静音写。返回 null = MA 未连接（调用方按失败处理）。
 *
 *  ① 有 MA 组映射 → 先发一次 `players/cmd/group_volume_mute`（MA 逐成员 mute + 锁）；
 *  ② 组内没有的在线成员 → 补单机 `players/cmd/volume_mute`；
 *  ③ 回读所有在线成员，`ok` 只统计真正达到目标态的成员（不把「命令返回 200」
 *     当成「设备已静音」——MA 对不支持 mute 的成员是静默跳过的）。 */
export async function setMaGroupMuted(groupId: string, muted: boolean): Promise<MaGroupMuteResult | null> {
  const client = getMaClient();
  if (!client) return null;
  const members = await onlineMembers(groupId);
  if (members.length === 0) return { ok: 0, total: 0 };
  const { getMaGroupPlayerId } = await import("./groups.js");
  const groupPlayerId = getMaGroupPlayerId(groupId);

  const covered = new Set<string>();
  if (groupPlayerId) {
    try {
      const group = await client.command<Rec>("players/get", { player_id: groupPlayerId });
      // 组命令上线前先取成员清单：group_volume_mute 只覆盖此刻在 MA 组里的成员。
      const kids = Array.isArray(group.group_members) ? group.group_members.map(String) : [];
      await client.command("players/cmd/group_volume_mute", { player_id: groupPlayerId, muted });
      for (const k of kids) covered.add(k);
    } catch {
      // 组命令失败（组刚被 MA 删/尚未建）→ 全员走单机兜底，不整体报错。
    }
  }

  const rest = members.filter((m) => !covered.has(m.maPlayerId));
  if (rest.length > 0) {
    await Promise.all(rest.map(async (m) => {
      try {
        await client.command("players/cmd/volume_mute", { player_id: m.maPlayerId, muted });
      } catch { /* 单成员失败由下方回读统计体现 */ }
    }));
  }

  // 回读确认：命令成功 ≠ 设备已静音（不支持 mute 的成员 MA 会跳过）。
  const after = await Promise.all(members.map((m) => mutedOf(client as any, m.maPlayerId)));
  const ok = after.filter((v) => v === muted).length;
  return { ok, total: members.length };
}
