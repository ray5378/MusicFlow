// ==================== Home Theater Set / Stereo Pair 建模(P1-10)====================
//
// 对齐 MA `parse_set_membership()` / `_parse_stereo_pair()` 的**稳定键**语义:
//   - Home Theater(Apple TV + HomePod):`psgid` 存在且 `psgtp=="1"`;
//     `pgmid` = 位置(0=carrier/Apple TV,>0=speaker);`psgsz` = 数量;`gpn` = 房间名。
//     carrier 的 `renders_audio=false` + `silent_member=carrier`(电视不出声但留在组里);
//     `endpoints` 只含 speaker(Apple TV 不被听到)。
//   - Stereo Pair(无 Apple TV 的两台 HomePod):`tsid` 为 pair id,size=2。
//     `endpoints` = 两台;carrier 做一次性决议(本层取 deviceId 最小者,稳定可预测)。
//   - 同时属于 Apple TV set 的 HomePod **归属 set**,不再按 tsid 建 pair。
//
// 本模块只做纯建模(无 I/O/无单例),供 discovery 标注与桥/UI 查询端点。
// 说明:桥按 endpoint 自动展开 transport 属高风险行为,需真机验证 set 语义后再默认启用。

export type AirPlaySetKind = "home-theater" | "stereo-pair";
export type AirPlaySetRole = "carrier" | "speaker";

/** 建模所需的最小设备快照(避免 sets.ts 反向依赖 discovery)。 */
export interface AirPlaySetInput {
  id: string;
  name?: string;
  /** TXT psgid — Apple TV set id(稳定,不随会话变化)。 */
  psgid?: string;
  /** TXT psgtp — set 类型;"1" = Home Theater。 */
  psgtp?: string;
  /** TXT pgmid — set 内位置:0=carrier(Apple TV),>0=speaker。 */
  pgmid?: string;
  /** TXT psgsz — set 成员数量。 */
  psgsz?: string;
  /** TXT gpn — 房间名(播放器显示名优先)。 */
  gpn?: string;
  /** TXT tsid — Stereo Pair id。 */
  tsid?: string;
  available?: boolean;
}

export interface AirPlaySetInfo {
  id: string;
  kind: AirPlaySetKind;
  roomName?: string;
  carrierId: string;
  /** 全部物理成员(含 carrier / silent member)。 */
  members: string[];
  /** 真正出声的端点(carrier 在 Home Theater 中不出声)。 */
  endpoints: string[];
  /** 不出声但保留在组里的成员(Home Theater 默认 = Apple TV)。 */
  silentMemberId?: string;
  /** deviceId → 是否渲染音频。 */
  rendersAudio: Record<string, boolean>;
  /** deviceId → carrier/speaker。 */
  roles: Record<string, AirPlaySetRole>;
}

function posOf(v?: string): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : Number.POSITIVE_INFINITY;
}

/** 从设备快照推导 set/pair(纯函数,单测直测)。 */
export function deriveAirPlaySets(list: AirPlaySetInput[]): AirPlaySetInfo[] {
  const out: AirPlaySetInfo[] = [];
  const used = new Set<string>();

  // ---- 1. Home Theater:psgid + psgtp=="1" ----
  const ht = new Map<string, AirPlaySetInput[]>();
  for (const d of list) {
    if (!d.psgid || String(d.psgtp ?? "") !== "1") continue;
    const arr = ht.get(d.psgid) ?? [];
    arr.push(d);
    ht.set(d.psgid, arr);
  }
  for (const [id, membersRaw] of ht) {
    if (membersRaw.length === 0) continue;
    const members = membersRaw.slice().sort((a, b) => posOf(a.pgmid) - posOf(b.pgmid));
    // carrier = pgmid==0 的 Apple TV;缺 carrier 记录时选位置最小者,保证模型不崩。
    const carrier = members.find((d) => posOf(d.pgmid) === 0) ?? members[0];
    const speakers = members.filter((d) => d.id !== carrier.id);
    const rendersAudio: Record<string, boolean> = {};
    const roles: Record<string, AirPlaySetRole> = {};
    for (const d of members) {
      roles[d.id] = d.id === carrier.id ? "carrier" : "speaker";
      rendersAudio[d.id] = d.id !== carrier.id; // Home Theater: Apple TV 不出声
    }
    for (const d of members) used.add(d.id);
    out.push({
      id,
      kind: "home-theater",
      roomName: carrier.gpn || members.find((d) => d.gpn)?.gpn,
      carrierId: carrier.id,
      members: members.map((d) => d.id),
      endpoints: speakers.map((d) => d.id),
      silentMemberId: carrier.id,
      rendersAudio,
      roles,
    });
  }

  // ---- 2. Stereo Pair:tsid(排除已归 Home Theater 的 HomePod) ----
  const pairs = new Map<string, AirPlaySetInput[]>();
  for (const d of list) {
    if (!d.tsid || used.has(d.id)) continue;
    const arr = pairs.get(d.tsid) ?? [];
    arr.push(d);
    pairs.set(d.tsid, arr);
  }
  for (const [id, membersRaw] of pairs) {
    if (membersRaw.length < 2) continue; // 单边记录不建 pair(等人到齐)
    const members = membersRaw.slice().sort((a, b) => a.id.localeCompare(b.id));
    // MA 的 carrier 决议依赖已存播放器/多声道房间;本层取 id 最小者,稳定且可预期。
    const carrier = members[0];
    const rendersAudio: Record<string, boolean> = {};
    const roles: Record<string, AirPlaySetRole> = {};
    for (const d of members) {
      roles[d.id] = d.id === carrier.id ? "carrier" : "speaker";
      rendersAudio[d.id] = true; // 立体声对两台都出声
    }
    out.push({
      id,
      kind: "stereo-pair",
      roomName: members.find((d) => d.gpn)?.gpn,
      carrierId: carrier.id,
      members: members.map((d) => d.id),
      endpoints: members.map((d) => d.id),
      rendersAudio,
      roles,
    });
  }

  return out;
}

/** 查找某设备所属 set(同一 deviceId 只归一个 set;Home Theater 优先)。 */
export function setForDevice(list: AirPlaySetInput[], deviceId: string): AirPlaySetInfo | undefined {
  return deriveAirPlaySets(list).find((s) => s.members.includes(deviceId));
}
