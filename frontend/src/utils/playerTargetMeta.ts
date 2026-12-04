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
  /** 目标级告警(i18n key 列表):如 groups.airplayNoTiming = 不发 timing 的 AP1 设备。 */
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

/** 目标是否能进组队候选(由后端 canGroup 决定,不写死协议)。 */
export function canJoinGroup(p: PeerMetaLike | null | undefined): boolean {
  return peerTargetMeta(p).canGroup;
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

/** 目标是否声明了某个能力位。 */
export function hasTargetCapability(p: PeerMetaLike | null | undefined, cap: string): boolean {
  const caps = peerTargetMeta(p).capabilities;
  return caps.length === 0 || caps.includes(cap);
}
