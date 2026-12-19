// ==================== 播放目标元数据(前端只读视图) ====================
//
// 契约见 docs/renderer-plugin-migration-plan.md §20.6.1。
// 后端 `/v1/peers` 每行带 `meta`(WS `peer_snapshot` 同步);前端消费方一律读它,
// 不再按 `kind` 写协议分支。
//
// 与客户端 / HA 卡片不同,Web 与服务端**同仓同版本发版**(§20.9.3/20.9.4),
// 因此这里没有协议兜底表:meta 缺失时只落「通用 meta」,绝不猜测协议。
// 协议差异只允许出现在后端 `services/playerTargetMeta.ts`。
export interface PlayerTargetMeta {
  protocol: string;
  labelKey: string;
  icon: string;
  order: number;
  remote: boolean;
  canGroup: boolean;
  actions: { scan: boolean; pair: boolean; settings: boolean };
  capabilities: string[];
  /** 目标级告警(i18n key 列表)。当前无内置生产者，保留协议位供渲染器插件扩展。 */
  warnings: string[];
}

interface PeerMetaLike {
  kind?: string;
  meta?: Partial<PlayerTargetMeta> | null;
}

/** 通用兜底:不猜协议,只保证字段完整(与服务端 generic meta 同形)。 */
function genericTargetMeta(kind: string): PlayerTargetMeta {
  return {
    protocol: kind || "unknown",
    labelKey: "playerTarget.generic",
    icon: "Speaker",
    order: 1000,
    remote: true,
    canGroup: false,
    actions: { scan: false, pair: false, settings: false },
    capabilities: [],
    warnings: [],
  };
}

/** 取 peer 的元数据:只认服务端下发的 `meta`,缺失时落通用 meta。 */
export function peerTargetMeta(p: PeerMetaLike | null | undefined): PlayerTargetMeta {
  const m = p?.meta;
  if (m && typeof m.protocol === "string" && typeof m.labelKey === "string") {
    return {
      protocol: m.protocol,
      labelKey: m.labelKey,
      icon: m.icon || "Speaker",
      order: typeof m.order === "number" ? m.order : 1000,
      remote: m.remote !== false,
      canGroup: m.canGroup === true,
      actions: {
        scan: m.actions?.scan === true,
        pair: m.actions?.pair === true,
        settings: m.actions?.settings === true,
      },
      capabilities: Array.isArray(m.capabilities) ? [...m.capabilities] : [],
      warnings: Array.isArray(m.warnings) ? [...m.warnings] : [],
    };
  }
  return genericTargetMeta(p?.kind || "");
}

/**
 * 是否为「服务端 cast 目标」:非本机实例 + 可被遥控。
 * Flows 目标选择、歌单「播放到设备」、播放器控制等下游统一用它,
 * 不再写 `dlna:/airplay:/sendspin:/group:` 前缀判断(新协议由 meta.remote 自动纳入)。
 * 本机实例(local)永远不是 cast 目标 —— 那是客户端身份,不是可投送设备。
 */
export function isCastTarget(p: PeerMetaLike | null | undefined): boolean {
  if (!p || p.kind === "local") return false;
  return peerTargetMeta(p).remote;
}

/**
 * 是否为「状态与出流都由服务端本进程负责」的单设备目标 —— 即音效页里的
 * 「音色 / 输出采样率」能真正生效的对象。
 *
 * 2026-12-09(MA-Only 收口):出流只有一条路 —— MA 拉 `/rest/membuf/<token>` 取
 * 原始字节,解码 / 滤镜 / 编码全在 MA 的 output plan 里做(`providers/airplay` 与
 * `providers/sendspin/playback.py` 都调 `get_player_output_plan()`),因此音色对
 * AirPlay / DLNA / Sendspin 单设备一样生效。
 *   · 组:组挂到 MA syncgroup 的 leader 上,本端口径未覆盖,先不放进选择器
 *     (免得用户配了不生效);
 *   · local(本机实例)永远不在其中:它自己解码播放,不经过服务端出流管道。
 *
 * 协议字面量只允许出现在本文件(B10 守卫的唯一白名单),页面一律调这个判据。
 */
export function isServerPipelinePeer(p: PeerMetaLike | null | undefined): boolean {
  if (!p || p.kind === "local") return false;
  const proto = peerTargetMeta(p).protocol;
  // [B 方案 2026-12-10] Sendspin 也归 MA 的 output plan
  // （MA `providers/sendspin/playback.py` 同样调 `get_player_output_plan()`），
  // 音色在它身上一样生效 —— 不再剔除。仍剔除 group：组要挂到 MA syncgroup 的
  // leader 上，本端口径未覆盖，先不放进选择器（免得用户配了不生效）。
  return proto !== "group";
}

/** 目标是否声明了某个能力位。 */
export function hasTargetCapability(p: PeerMetaLike | null | undefined, cap: string): boolean {
  const caps = peerTargetMeta(p).capabilities;
  return caps.length === 0 || caps.includes(cap);
}

/** 流转播放选择器行所需的最小字段(peer 行 + meta)。 */
export interface SwitcherPeerLike extends PeerMetaLike {
  peerId?: string;
  available?: boolean;
}

/**
 * 「流转播放」选择器是否展示该行(与 HA 卡片同口径:只列在线的播放目标)。
 *   · 在线(available !== false)的设备/客户端 → 展示;
 *   · 离线的设备 / 别的本机实例 → 隐藏;
 *   · 例外两处恒展示:①「自己那条」本机(ownPeerId,Web 播放器 UI 的落点);
 *     ② 群组(容器,成员全离线/空组也要能点进去管理成员)。
 * 数据层 peers 仍保留离线行(管理页照常显示「离线」),只在这里收窄选择器视图。
 */
export function isVisibleInSwitcher(p: SwitcherPeerLike | null | undefined, ownPeerId: string): boolean {
  if (!p) return false;
  if (ownPeerId && p.peerId === ownPeerId) return true;
  if (peerTargetMeta(p).protocol === "group") return true;
  return p.available !== false;
}
