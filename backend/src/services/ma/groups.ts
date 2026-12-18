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
import { MaApiError, type MaApiClient } from "./client.js";
import { getMaClient, getMaDeviceSync } from "./runtime.js";
import type { MaDiscoveredDevice } from "./devices.js";

const log = createLogger("MA-Groups");

const MAP_KEY_PREFIX = "ma.group.";
const RESYNC_INTERVAL_MS = 30_000;

/** 同组 ensure 单飞：状态轮询/起播/组对账并发进来时共享同一次对账，不叠发命令。 */
const ensureInflight = new Map<string, Promise<string>>();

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
  /** 与 members 一一对应的 MusicFlow 成员 id：删除只认「用户改组」，
   *  设备离线/MA 暂时不可见绝不自动删（旧映射没有该字段）。 */
  pairs?: { memberId: string; maPlayerId: string }[];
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
    const pairs = Array.isArray(parsed.pairs)
      ? parsed.pairs
          .filter((p): p is { memberId: string; maPlayerId: string } =>
            !!p && typeof p.memberId === "string" && typeof p.maPlayerId === "string")
          .map((p) => ({ memberId: p.memberId, maPlayerId: p.maPlayerId }))
      : undefined;
    return {
      playerId: parsed.playerId,
      name: typeof parsed.name === "string" ? parsed.name : "",
      members: Array.isArray(parsed.members) ? parsed.members.filter((m): m is string => typeof m === "string") : [],
      pairs,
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

/** 取该 MusicFlow 组在 MA 里对应的 player id（仅读 mapping，不存在返回 null，不建组）。
 *  用于「清 MA 组队列」这类只读场景：不想因为一次清理动作顺手创建组。 */
export function getMaGroupPlayerId(groupId: string): string | null {
  return loadMapping(groupId)?.playerId ?? null;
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

/** 该 MA 组播放器当前是否真实存在（`players/get` 能取到）。
 *
 *  背景（2026-12-08 240 真机）：MA 容器重建 / 数据丢失后，dynamic sync_group 全部消失、
 *  universal player id 也全部重新生成；而 MusicFlow 的 `ma.group.<groupId>` 里仍留着
 *  旧的 `playerId`（如 syncgroup_kxcv4pbp）。旧实现无条件信任 mapping、直接 set_members，
 *  MA 每秒拒绝一次（`Player syncgroup_xxx is not available`），组播永远起不来。
 *
 *  语义区分：
 *   - `MaApiError`（业务错误）：player 不存在 / 不可用 ⇒ 返回 false，调用方重建成新组；
 *   - 连接错误：状态未知 ⇒ 向上抛，绝不在网络抖动时误删 mapping。
 */
async function maGroupExists(client: MaApiClient, playerId: string): Promise<boolean> {
  try {
    const player = await client.command<Rec>("players/get", { player_id: playerId });
    const id = player && typeof player === "object" ? String((player as Rec).player_id ?? "") : "";
    return id === playerId;
  } catch (err) {
    if (err instanceof MaApiError) return false;
    throw err;
  }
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

// ── 僵尸组清理（「以 MusicFlow 为准」的收尾动作，2026-12-10）──────────────────
//
// 现场：MA 容器重建 → settings 丢失 → MF 判定旧组不存在并新建 amzkmtzh；
// 但旧 settings 随后从 /data/settings.json.backup 恢复，旧组 ybwwk6ib 复活。
// MF 只丢映射、从不删组 ⇒ MA 里两个同名「全屋」并存，两者都含同一台设备时互相抢流，
// MF 读到的是串台进度（2026-12-10 诊断被带偏，见 docs/切歌静默-修复方案.md §4.7）。
//
// 判据三重限定，宁漏勿错：
//   1. provider === "sync_group"：只碰组播放器，绝不碰单机 player；
//   2. player_id 不在任何 MF 组的现行 mapping 里：在用的绝不删；
//   3. display_name 与某个 MF 组同名：不同名视为用户在 MA 里自建，不动。
const ZOMBIE_SWEEP_INTERVAL_MS = 10 * 60_000;

interface MaPlayerSummary {
  player_id?: string;
  provider?: string;
  display_name?: string;
  name?: string;
}

/** 扫描并删除「与 MusicFlow 组同名、但没有任何组映射到它」的 MA sync_group；返回删除数量。 */
export async function sweepZombieMaGroups(client: MaApiClient): Promise<number> {
  const groups = getGroupManager().list();
  if (groups.length === 0) return 0;
  let players: unknown;
  try {
    players = await client.command("players/all", {});
  } catch (err) {
    log.debug("扫描 MA 播放器失败，跳过僵尸组清理", { err: String(err) });
    return 0;
  }
  if (!Array.isArray(players)) return 0;

  // 「有人认领」的集合：包含已失效 mapping 的值也无妨 —— 失效组本身不存在，
  // 而刚建的新组在 saveMapping 之前有极短窗口，这里宁可漏删也不误删。
  const owned = new Set<string>();
  for (const g of groups) {
    const m = loadMapping(g.id);
    if (m?.playerId) owned.add(m.playerId);
  }
  const knownNames = new Set(groups.map((g) => g.name));

  let removed = 0;
  for (const raw of players as MaPlayerSummary[]) {
    if (!raw || raw.provider !== "sync_group") continue;
    const pid = typeof raw.player_id === "string" ? raw.player_id : "";
    if (!pid || owned.has(pid)) continue;
    const name = String(raw.display_name ?? raw.name ?? "");
    if (!knownNames.has(name)) continue;
    log.warn("清理 MA 僵尸组（与 MusicFlow 组同名但无映射）", { playerId: pid, name });
    try {
      await client.command("players/remove_group_player", { player_id: pid });
      removed += 1;
    } catch (err) {
      log.warn("清理 MA 僵尸组失败", { playerId: pid, err: String(err) });
    }
  }
  return removed;
}

/** 确保该 MusicFlow 组在 MA 里存在并和成员/名称/组音量一致；返回 MA 组 player id。
 *
 * 每次播放/音量操作都会调用：已存在时只做差异命令（无变化时零命令）。
 * 成员以 MusicFlow 为准（双向 diff），因为用户编辑组一定经过 GroupManager。
 * 同组并发调用走单飞（共享同一轮对账），避免状态轮询/起播/组对账叠发命令。 */
export function ensureMaGroupPlayer(groupId: string): Promise<string> {
  const existing = ensureInflight.get(groupId);
  if (existing) return existing;
  let p: Promise<string>;
  p = ensureMaGroupPlayerInner(groupId).finally(() => {
    if (ensureInflight.get(groupId) === p) ensureInflight.delete(groupId);
  });
  ensureInflight.set(groupId, p);
  return p;
}

async function ensureMaGroupPlayerInner(groupId: string): Promise<string> {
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

  if (saved && (await maGroupExists(client, saved.playerId))) {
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
    // 注意：不做「被拒成员冷却」—— 成员随时可能从 AUX/DLNA 切回 AirPlay 变成可并组，
    // 冷却会吞掉这段实时性；重复下发由下面的单飞 + 只读轮询不走 ensure 收敛。
    const availableOf = new Map(members.map((m) => [m.maPlayerId, m.available]));
    const add = desired.filter(
      (id) => !currentMembers.includes(id) && availableOf.get(id) !== false,
    );
    // 删除只认「用户从 MusicFlow 组里移除了该成员」：设备离线 / MA 台账暂时看不到
    // 都属于设备状态变化，**不能**动 MA 组的成员（否则组会在成员掉线/回归时反复变更）。
    const wantedMemberIds = new Set(group.memberIds);
    const remove = saved.pairs
      ? saved.pairs.filter((p) => !wantedMemberIds.has(p.memberId)).map((p) => p.maPlayerId)
      : // 旧映射没有 pairs：按老口径对一次账，本次保存后即写入 pairs（一次性迁移）。
        saved.members.filter((id) => !desired.includes(id));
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
    const nextPairs = members.map((m) => ({ memberId: m.memberId, maPlayerId: m.maPlayerId }));
    const needSave =
      saved.name !== group.name ||
      saved.volume !== group.volume ||
      saved.members.length !== desired.length ||
      saved.members.some((id, i) => id !== desired[i]) ||
      JSON.stringify(saved.pairs) !== JSON.stringify(nextPairs);
    if (needSave) {
      saveMapping(groupId, {
        playerId: saved.playerId,
        name: group.name,
        members: desired,
        pairs: nextPairs,
        volume: group.volume,
      });
    }
    return saved.playerId;
  }

  // 旧 mapping 指向的 MA 组已不存在（MA 重建/配置丢失）：丢掉失效映射，重建。
  if (saved) {
    log.warn("MA 组已失效，重建映射", {
      groupId,
      stalePlayerId: saved.playerId,
      reason: "MA 中该 sync_group 不存在（容器重建/配置丢失）",
    });
    clearMapping(groupId);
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
    pairs: members.map((m) => ({ memberId: m.memberId, maPlayerId: m.maPlayerId })),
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

/** MA 设备台账变化（如 HiVi 从 AUX 切回 AirPlay、设备重新上线）→ 尽快对一次组员。
 *  这样「仍在用户组里、且重新在线」的设备可以立刻回到 MA 组继续跟播，
 *  不必等 30s 兜底；1.5s 去抖，设备快照签名变化才会触发，不会空转。 */
let resyncTimer: NodeJS.Timeout | null = null;
export function resyncMaGroups(debounceMs = 1500): void {
  if (!isMaBackend() || resyncTimer) return;
  resyncTimer = setTimeout(() => {
    resyncTimer = null;
    for (const group of getGroupManager().list()) {
      void ensureMaGroupPlayer(group.id).catch(() => {});
    }
  }, debounceMs);
  resyncTimer.unref?.();
}

/** 启动组同步：初始全量 + GroupManager 事件 + 30s 兜底（MA/设备晚就绪）。
 *  幂等：重复调用不会重复注册事件/定时器（插件页保存后热重连会再次调用）。
 *  返回停止函数（测试/优雅退出用）。 */
let groupSyncStop: (() => void) | null = null;

export function startMaGroupSync(): () => void {
  if (!isMaBackend()) return () => {};
  if (groupSyncStop) return groupSyncStop;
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

  // 僵尸组清理：启动 15s 后一次（等 MA 台账稳定），之后每 10 分钟一次。
  // 覆盖「MA 从 settings.json.backup 恢复导致旧组复活」这条路径 —— 那条路径下
  // MF 不会重建组，只有靠定期扫描才能发现多出来的同名组。
  const sweepZombies = (): void => {
    const client = getMaClient();
    if (!client) return;
    void sweepZombieMaGroups(client).catch(() => {});
  };
  const firstSweep = setTimeout(sweepZombies, 15_000);
  firstSweep.unref?.();
  const sweepTimer = setInterval(sweepZombies, ZOMBIE_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  groupSyncStop = () => {
    gm.off("group_created", onCreated);
    gm.off("group_updated", onUpdated);
    gm.off("group_deleted", onDeleted);
    clearInterval(timer);
    clearTimeout(firstSweep);
    clearInterval(sweepTimer);
  };
  return groupSyncStop;
}

/** 停止组同步（热重连 / 优雅退出）：解绑事件、清 30s 定时器与待执行的去抖对账。 */
export function stopMaGroupSync(): void {
  groupSyncStop?.();
  groupSyncStop = null;
  if (resyncTimer) {
    clearTimeout(resyncTimer);
    resyncTimer = null;
  }
}
