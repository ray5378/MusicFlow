// ==================== 播放目标元数据(PlayerTargetMeta) ====================
//
// 目标:切换器 / 播放器页 / 下游选择器只读这份元数据,不再按协议名写分支。
// 契约见 docs/renderer-plugin-migration-plan.md §20.6.1。
//
// 约定:
//   · 五类内置目标(local / group / dlna / airplay / sendspin)在此声明;
//   · 未知协议一律返回**通用 meta**,绝不默认成 DLNA(旧实现的隐式兜底);
//   · capabilities 优先取渲染器插件声明(manifest.playerCapabilities),缺省用协议静态能力。
import { getRendererCapabilities } from "./pluginAccess.js";
import { getSetting } from "./settings.js";

/** 与 services/airplay/ipcProtocol.ts 的 TIMING_CAPABILITY_SETTING_PREFIX 同值。
 *  核心层不得 import 渲染器协议实现(renderer-plugin-boundary B1),故在此保留键名契约;
 *  键只在主进程读写,子进程不碰 DB。 */
const TIMING_CAPABILITY_SETTING_PREFIX = "bridge.timing_capability.";

export interface PlayerTargetMeta {
  /** 协议标识(local / group / dlna / airplay / sendspin / 第三方协议)。 */
  protocol: string;
  /** 显示名 i18n key。 */
  labelKey: string;
  /** MfIcon 名。 */
  icon: string;
  /** 切换器排序:越小越靠前。 */
  order: number;
  /** 能否被遥控。 */
  remote: boolean;
  /** 能否进入组队候选 / 成员勾选。 */
  canGroup: boolean;
  actions: {
    /** 是否支持「扫描」(让插件重新发现设备)。 */
    scan: boolean;
    /** 是否有配对入口(AP2 / Sendspin)。 */
    pair: boolean;
    /** 是否有设备级设置(音频输出等)。 */
    settings: boolean;
  };
  /** 播放能力位(与 manifest / 设备能力同源)。 */
  capabilities: string[];
  /** 目标级告警(i18n key 列表;前端据此显示「不兼容」等提示,不改播放判据)。 */
  warnings: string[];
}

/** 协议静态能力(设备未上报 / 旧插件未声明时使用;仅用于展示,不改变播放判据)。 */
const STATIC_CAPABILITIES: Record<string, string[]> = {
  local: ["play", "pause", "seek", "volume", "next_previous", "accurate_time"],
  group: ["play", "pause", "seek", "volume", "next_previous", "set_members"],
  dlna: ["play", "pause", "seek", "volume", "next_previous"],
  airplay: ["play", "pause", "seek", "volume", "next_previous", "accurate_time"],
  sendspin: ["play", "pause", "seek", "volume", "mute", "next_previous", "set_members", "accurate_time"],
};

/** 五类内置目标的静态声明(不含 capabilities / warnings,两者按设备能力在出口补)。 */
const BUILTIN_META: Record<string, Omit<PlayerTargetMeta, "capabilities" | "warnings">> = {
  local: {
    protocol: "local",
    labelKey: "playerTarget.local",
    icon: "Speaker",
    order: 0,
    remote: true,
    canGroup: false,
    actions: { scan: false, pair: false, settings: false },
  },
  group: {
    protocol: "group",
    labelKey: "playerTarget.group",
    icon: "Box",
    order: 10,
    remote: true,
    canGroup: false,
    actions: { scan: false, pair: false, settings: true },
  },
  dlna: {
    protocol: "dlna",
    labelKey: "playerTarget.dlna",
    icon: "Monitor",
    order: 20,
    remote: true,
    canGroup: false,
    actions: { scan: true, pair: false, settings: true },
  },
  airplay: {
    protocol: "airplay",
    labelKey: "playerTarget.airplay",
    icon: "Airplay",
    order: 30,
    remote: true,
    canGroup: true,
    actions: { scan: true, pair: true, settings: true },
  },
  sendspin: {
    protocol: "sendspin",
    labelKey: "playerTarget.sendspin",
    icon: "Speaker",
    order: 40,
    remote: true,
    canGroup: true,
    actions: { scan: true, pair: true, settings: true },
  },
};

/** 未知协议的通用兜底 —— 不猜测成任何已知协议。 */
export function genericPlayerTargetMeta(kind: string): PlayerTargetMeta {
  const protocol = kind || "unknown";
  return {
    protocol,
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

/**
 * 取目标元数据。
 * @param kind          peer.kind(未知值原样透出为 protocol)
 * @param capabilities  设备级能力位;传 null/undefined 用协议静态能力
 */
export function getPlayerTargetMeta(kind: string, capabilities?: string[] | null): PlayerTargetMeta {
  const base = BUILTIN_META[kind];
  if (!base) return genericPlayerTargetMeta(kind);
  return {
    ...base,
    capabilities: capabilities && capabilities.length > 0
      ? [...capabilities]
      : [...(STATIC_CAPABILITIES[kind] || [])],
    warnings: [],
  };
}

/**
 * 由 peer 行解析元数据(`/v1/peers` 与 WS `peer_snapshot` 的唯一出口用)。
 * 渲染器协议优先读插件声明的能力位;local / group 用静态声明。
 */
export function resolvePeerTargetMeta(kind: string, deviceId: string): PlayerTargetMeta {
  if (!BUILTIN_META[kind]) return genericPlayerTargetMeta(kind);
  if (kind === "local" || kind === "group") return getPlayerTargetMeta(kind);
  const declared = getRendererCapabilities(kind, deviceId);
  const meta = getPlayerTargetMeta(kind, declared);
  // AirPlay 1 设备若已被判定为「不发 timing 心跳」,在元数据上挂告警:
  // 判定由桥首连后落 settings(bridge.timing_capability.<deviceId>),因此重启/换端
  // 仍长期可见(用户要求「首次连接后长期显示」)。仅展示,不改变播放判据。
  if (kind === "airplay" && getSetting(TIMING_CAPABILITY_SETTING_PREFIX + deviceId) === "none") {
    meta.warnings.push("groups.airplayNoTiming");
  }
  return meta;
}

/** 供测试/诊断:全部内置协议。 */
export const BUILTIN_PLAYER_TARGET_PROTOCOLS = Object.keys(BUILTIN_META);
