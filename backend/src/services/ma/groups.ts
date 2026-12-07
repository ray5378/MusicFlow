// ==================== MusicFlow 用户组 → MA 群组播放器 ====================
//
// MusicFlow 仍然保存组的定义（名称/成员/组音量），MA 只负责实际的同步播放：
//   - 建组：players/create_group_player(provider="sync_group", members=universal ids)
//   - 改成员：players/cmd/set_members（增删都以 MusicFlow 为准）
//   - 改名：config/players/save
//   - 组音量：players/cmd/group_volume（MA 2.10 组播放器 volume_set 是 no-op）
//   - 删组：players/remove_group_player
//
// 组 id ↔ MA player id 的映射存在 settings（key `ma.group.<groupId>`），不改表结构。
// leader 口径（文档 §2.3）：混合组按 Sendspin → AirPlay 顺序挑在线成员。
import { createLogger } from "../../utils/logger.js";
import { getSetting, setSetting } from "../settings.js";
import { getGroupManager, splitMemberId, type PlayerGroup } from "../group/index.js";
import { isMaBackend } from "./config.js";
import type { MaApiClient } from "./client.js";
import { getMaClient, getMaDeviceSync } from "./runtime.js";
import type { MaDiscoveredDevice } from "./devices.js";

const log = createLogger("MA-Groups");

const MAP_KEY_PREFIX = "ma.group.";
const RESYNC_INTERVAL_MS = 30_000;

type Rec = Record<string, unknown>;

export interface MaGroupMember {
  memberId: string;
  kind: "airplay" | "sendspin";
  deviceId: string;
  maPlayerId: string;
  available: boolean;
}

interface MaGroupMapping {
  playerId: string;
  name: string;
  members: string[];
  volume: number;
}

function mapKey(groupId: string): string {
  return MAP_KEY_PREFIX + groupId;
}

function loadMapping(groupId: string): MaGroupMapping | null {
  const raw = getSetting(mapKey(groupId), "");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MaGroupMapping>;
    if (!parsed || typeof parsed.playerId !== "string" || !parsed.playerId) return null;
    return {
      playerId: parsed.playerId,
      name: typeof parsed.name === "string" ? parsed.name : "",
      members: Array.isArray(parsed.members) ? parsed.members.filter((m): m is string => typeof m === "string") : [],
      volume: Number(parsed.volume ?? 0) || 0,
    };
  } catch {
    return null;
  }
}

function saveMapping(groupId: string, mapping: MaGroupMapping): void {
  setSetting(mapKey(groupId), JSON.stringify(mapping));
}

function clearMapping(groupId: string): void {
  setSetting(mapKey(groupId), "");
}

function playerIdOf(result: unknown): string {
  if (typeof result === "string") return result;
  const obj = result && typeof result === "object" ? (result as Rec) : null;
  if (!obj) return "";
  const id = obj.player_id ?? obj.id;
  return typeof id === "string" ? id : "";
}

/** 组内可映射到 MA 的成员（DLNA/未知成员直接跳过：MA 群组不支持）。 */
export function resolveMaGroupMembers(
  groupId: string,
  devices: readonly MaDiscoveredDevice[] = getMaDeviceSync()?.currentDevices ?? [],
): MaGroupMember[] {
  const group = getGroupManager().get(groupId);
  if (!group) return [];
  const byKey = new Map(devices.map((d) => [`${d.kind}:${d.deviceId}`, d] as const));
  const out: MaGroupMember[] = [];
  for (const memberId of group.memberIds) {
    const ref = splitMemberId(memberId);
    if (!ref || (ref.kind !== "airplay" && ref.kind !== "sendspin")) continue;
    const device = byKey.get(`${ref.kind}:${ref.id}`);
    if (!device) continue;
    out.push({
      memberId,
      kind: ref.kind,
      deviceId: ref.id,
      maPlayerId: device.maPlayerId,
      available: device.available,
    });
  }
  return out;
}

/** 混合组 leader：在线 Sendspin 优先，其次在线 AirPlay（对照文档 §2.3）。 */
export function selectMaGroupLeader(
  groupId: string,
  devices?: readonly MaDiscoveredDevice[],
): MaGroupMember | undefined {
  const members = resolveMaGroupMembers(groupId, devices);
  return (
    members.find((m) => m.kind === "sendspin" && m.available) ??
    members.find((m) => m.kind === "airplay" && m.available)
  );
}

/** 读 MA 组播放器的**真实成员**（universal player id）；读不到返回 null（回退本地映射）。
 *
 *  MA 的 dynamic sync_group 会在成员单机直放/断流时把它暂时移出组，本地 mapping 只是
 *  「上次同步的快照」。对账若拿快照做差集，被移出的成员就永远补不回组 ——
 *  真机表现：混合组里 sendspin 成员收不到流、设备一直 IDLE（2026-12-08）。
 */
async function readMaGroupMembers(client: MaApiClient, playerId: string): Promise<string[] | null> {
  try {
    const player = await client.command<Rec>("players/get", { player_id: playerId });
    for (const key of ["group_members", "group_childs", "members", "member_ids"]) {
      const value = player?.[key];
      if (Array.isArray(value)) return value.map((v) => String(v));
    }
  } catch (err) {
    log.debug("读取 MA 组成员失败，回退本地映射", { playerId, err: String(err) });
  }
  return null;
}

/** 确保该 MusicFlow 组在 MA 里存在并和成员/名称/组音量一致；返回 MA 组 player id。
 *
 * 每次播放/音量操作都会调用：已存在时只做差异命令（无变化时零命令）。
 * 成员以 MusicFlow 为准（双向 diff），因为用户编辑组一定经过 GroupManager。 */
export async function ensureMaGroupPlayer(groupId: string): Promise<string> {
  const group = getGroupManager().get(groupId);
  if (!group) throw new Error(`组不存在: ${groupId}`);
  const client = getMaClient();
  if (!client) throw new Error("MA 未连接，无法控制群组");

  const members = resolveMaGroupMembers(groupId);
  if (members.length === 0) {
    throw new Error(`组内没有 MA 可识别的 AirPlay/Sendspin 成员: ${groupId}`);
  }
  const desired = members.map((m) => m.maPlayerId);
  const saved = loadMapping(groupId);

  if (saved) {
    if (saved.name !== group.name) {
      await client
        .command("config/players/save", { player_id: saved.playerId, values: { name: group.name } })
        .catch((err: unknown) => log.warn("MA 组改名失败", { groupId, err: String(err) }));
    }
    // 差集基准必须是 MA 组当前真实成员（对齐 Python `_reconcile_group` 的 desired - actual）。
    // 成员被 MA 移出组后，靠 mapping.members 永远算不出 add，组会一直缺成员。
    const currentMembers = (await readMaGroupMembers(client, saved.playerId)) ?? saved.members;
    // 离线成员不下发（对齐 Python `_resolve_ma_members(require_available=True)`）：
    // set_members 带不可用成员会被 MA 整条拒绝，连可加的成员也一起失败。
    const availableOf = new Map(members.map((m) => [m.maPlayerId, m.available]));
    const add = desired.filter(
      (id) => !currentMembers.includes(id) && availableOf.get(id) !== false,
    );
    const remove = saved.members.filter((id) => !desired.includes(id));
    if (add.length > 0 || remove.length > 0) {
      await client.command("players/cmd/set_members", {
        target_player: saved.playerId,
        player_ids_to_add: add,
        player_ids_to_remove: remove,
      });
    }
    if (saved.volume !== group.volume) {
      await client
        .command("players/cmd/group_volume", { player_id: saved.playerId, volume_level: group.volume })
        .catch((err: unknown) => log.warn("MA 组音量同步失败", { groupId, err: String(err) }));
    }
    saveMapping(groupId, {
      playerId: saved.playerId,
      name: group.name,
      members: desired,
      volume: group.volume,
    });
    return saved.playerId;
  }

  const created = await client.command("players/create_group_player", {
    provider: "sync_group",
    name: group.name,
    members: desired,
    dynamic: true,
  });
  const groupPlayerId = playerIdOf(created);
  if (!groupPlayerId) throw new Error("MA 创建组未返回 player_id");
  await client
    .command("players/cmd/group_volume", { player_id: groupPlayerId, volume_level: group.volume })
    .catch((err: unknown) => log.warn("MA 组初始音量设置失败", { groupId, err: String(err) }));
  saveMapping(groupId, {
    playerId: groupPlayerId,
    name: group.name,
    members: desired,
    volume: group.volume,
  });
  log.info("MA 群组已创建", { groupId, maPlayerId: groupPlayerId, members: desired.length });
  return groupPlayerId;
}

/** 删除 MusicFlow 组时同步删掉 MA 组（旧版命令回退）。 */
export async function removeMaGroupPlayer(groupId: string): Promise<void> {
  const saved = loadMapping(groupId);
  if (!saved) return;
  const client = getMaClient();
  if (client) {
    try {
      await client.command("players/remove_group_player", { player_id: saved.playerId });
    } catch {
      await client
        .command("players/remove", { player_id: saved.playerId })
        .catch((err: unknown) => log.warn("MA 删除组失败", { groupId, err: String(err) }));
    }
  }
  clearMapping(groupId);
}

/** 启动组同步：初始全量 + GroupManager 事件 + 30s 兜底（MA/设备晚就绪）。
 *  返回停止函数（测试/优雅退出用）。 */
export function startMaGroupSync(): () => void {
  if (!isMaBackend()) return () => {};
  const gm = getGroupManager();
  const syncOne = (groupId: string): void => {
    void ensureMaGroupPlayer(groupId).catch((err: unknown) => {
      log.debug("MA 群组同步跳过", { groupId, err: String(err) });
    });
  };

  const onCreated = (group: PlayerGroup): void => syncOne(group.id);
  const onUpdated = (group: PlayerGroup): void => syncOne(group.id);
  const onDeleted = (groupId: string): void => {
    void removeMaGroupPlayer(groupId);
  };

  gm.on("group_created", onCreated);
  gm.on("group_updated", onUpdated);
  gm.on("group_deleted", onDeleted);

  const timer = setInterval(() => {
    for (const group of gm.list()) syncOne(group.id);
  }, RESYNC_INTERVAL_MS);
  timer.unref?.();

  for (const group of gm.list()) syncOne(group.id);

  return () => {
    gm.off("group_created", onCreated);
    gm.off("group_updated", onUpdated);
    gm.off("group_deleted", onDeleted);
    clearInterval(timer);
  };
}
