// ==================== 运行监控统一契约 ====================
// 五类适配器只认本契约;监控主流程不感知具体插件/协议实现。

export type MonitorCategory =
  | "ma_device"
  | "source_plugin"
  | "media_source"
  | "ma_backend"
  | "platform_credential"
  | "haos_backend";

export type MonitorEvent = "monitor_issue" | "monitor_recovered" | "monitor_test";

export type CheckHealth = "ok" | "error" | "unknown" | "unconfigured";

/** 统一体检项契约。 */
export interface MonitorChecker {
  category: MonitorCategory;
  /** 执行单项检查;不得抛错,超时/异常由适配器转成 CheckResult。 */
  check(): Promise<CheckResult>;
}

export interface CheckResult {
  /** 检查对象稳定 ID,如 ma-device:xxx / source:go-music-dl / media:uuid / ma:backend / cookie:netease */
  id: string;
  name: string;
  category: MonitorCategory;
  health: CheckHealth;
  /** 已脱敏的原因摘要;ok 时为空。 */
  reason: string;
  /** 附加展示字段(如物理设备协议、设备状态快照)。 */
  meta?: Record<string, unknown>;
}

/** 订阅目标清单中的一项。 */
export interface MonitorTargetInfo {
  id: string;
  name: string;
  category: MonitorCategory;
  status: "ok" | "error" | "unknown" | "unconfigured" | "unchecked";
  reason?: string;
  checkedAt?: string;
  /** 设备/凭据等附加说明。 */
  hint?: string;
  /** 该物理设备全部协议已禁用:不巡检、不告警,但保留订阅。 */
  disabled?: boolean;
}

export interface MonitorObjectRef {
  id: string;
  name: string;
  status?: CheckHealth;
  reason?: string;
  scope?: "device" | "all_devices";
  kind?: string;
}

/** 监控报文(单对象与多设备合并两种形态)。 */
export interface MonitorPayload {
  version: 1;
  source: "musicflow";
  event: MonitorEvent;
  category: MonitorCategory;
  test?: true;
  /** 手动模拟成功/失败信号:复用真实告警 event 结构,仅标记来源以便接收端区分。 */
  simulated?: true;
  scope?: "all_devices";
  object?: MonitorObjectRef;
  objects?: MonitorObjectRef[];
  devices?: MonitorObjectRef[];
  status: "ok" | "error" | "unknown";
  reason?: string;
  message: string;
  notification: { id: string; name: string };
  at: string;
}

/** 脱敏:去掉 URL userinfo、密码、Token、Bearer 与查询串,只保留主机名与路径轮廓。 */
export function redactText(input: unknown, maxLen = 400): string {
  let s = String(input ?? "");
  // URL userinfo: scheme://user:pass@host
  s = s.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g, "$1***@");
  // Bearer token 与常见 key=secret 形式
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  s = s.replace(/(token|password|passwd|secret|api[_-]?key|authorization|cookie)\s*[:=]\s*["']?(?:Bearer\s+)?[^\s,"'&;]+/gi, "$1=***");
  // 裸 URL 查询串(常含签名 token)
  s = s.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s?#]+)\?[^\s]*/g, "$1?<redacted>");
  if (s.length > maxLen) s = s.slice(0, maxLen) + "…";
  return s;
}

/** 仅保留主机(含端口),不带账号密码与查询串。 */
export function hostOfUrl(raw: unknown): string {
  try {
    const u = new URL(String(raw ?? ""));
    return u.host || "";
  } catch {
    return "";
  }
}

/** 订阅目标 ID 前缀合法性校验(不做存在性校验)。 */
export const MONITOR_TARGET_PREFIXES = [
  "ma-devices:all",
  "ma-device:",
  "source:",
  "media:",
  "ma:backend",
  "cookie:",
  "haos:backend",
] as const;

export function isValidMonitorTargetId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const s = id.trim();
  if (!s || s.length > 200) return false;
  return MONITOR_TARGET_PREFIXES.some((p) => s === p || s.startsWith(p));
}

export function sanitizeMonitorTargets(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    if (isValidMonitorTargetId(x)) {
      const s = x.trim();
      if (!out.includes(s)) out.push(s);
    }
  }
  return out.slice(0, 200);
}
