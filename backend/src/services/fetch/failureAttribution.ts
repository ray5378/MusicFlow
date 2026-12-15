// ==================== 下载/洗版失败归因口径（C1） ====================
//
// 产品口径（2026-12-16 用户定调）：**下载失败要区分是不是源失效；是源失效我们不该管，
// 等上游修复**。因此把失败按责任方分成三类，供任务计数 / 接口聚合 / 告警与死链判定使用：
//
//   - upstream   「上游源失效/取链失败」：源站 404/4xx/5xx、无候选、源返错误页、
//                源域名 DNS 不可达、上游超时/卡流、容器读不出时长……
//                → 只记录/告警，不重试、不绕过门禁、不计入我方失败率 KPI、不触发死链删除。
//   - noEligible 「上游无达标资源（非故障）」：只有低码率/有损、假无损、时长/版本不符、
//                文件过大等 —— 资源存在但不满足下载质量门槛。
//                → 洗版记「无可洗无损」，下载记「无达标资源」，同样不算故障/KPI、不删歌。
//   - local      「我方本机故障」：写标签失败、转码失败、磁盘满、移动/扫描失败、
//                文件完整性校验失败（下载后字节残缺）或未归类 UNKNOWN
//                → 只有这一格进入我方优化清单/KPI，只有这一类才参与死链清理。
//
// 本模块是**纯函数**（不依赖 db），orchestrator / jobStore / routes / 前端展示统一引用，
// 避免各处各写一套错误码清单而漂移。
import type { FetchErrorCode } from "./types.js";

/** 失败责任方：上游源失效 / 上游无达标资源 / 我方本机故障。 */
export type FailureParty = "upstream" | "noEligible" | "local";

/** 上游源失效/取链失败类错误码（不含 BELOW_BAR 等「无达标资源」）。 */
const UPSTREAM_FAILURE_CODES: ReadonlySet<string> = new Set<FetchErrorCode>([
  "NO_CANDIDATE",
  "HTTP_403",
  "HTTP_404",
  "HTTP_410",
  "HTTP_451",
  "HTTP_4XX",
  "HTTP_5XX",
  "FETCH_FAILED",
  "UPSTREAM_UNREACHABLE",
  // 历史数据里 DNS 解析失败曾被误标 SSRF_BLOCKED（2026-12-15 快照 536 次），
  // 统一归入上游不可达；真正的 SSRF 拦截极少且同样不该归我方失败 KPI。
  "SSRF_BLOCKED",
  "SOURCE_INVALID",
  "DURATION_UNKNOWN",
  "TIMEOUT",
  "STALL",
]);

/** 上游无达标资源（资源存在但不满足质量门槛/版本不符）类错误码。 */
const NO_ELIGIBLE_CODES: ReadonlySet<string> = new Set<FetchErrorCode>([
  "BELOW_BAR",
  "FAKE_LOSSLESS",
  "DURATION_MISMATCH",
  "TOO_LARGE",
]);

/**
 * 判定一次失败的责任方。未知/缺失错误码保守归入 `local`（需要人工看清），
 * 避免把未归类问题悄悄算到上游而漏掉我方故障。
 */
export function classifyFailureParty(code?: FetchErrorCode | string | null): FailureParty {
  if (code && UPSTREAM_FAILURE_CODES.has(code)) return "upstream";
  if (code && NO_ELIGIBLE_CODES.has(code)) return "noEligible";
  return "local";
}

export function isUpstreamFailureCode(code?: string | null): boolean {
  return !!code && UPSTREAM_FAILURE_CODES.has(code);
}

export function isNoEligibleCode(code?: string | null): boolean {
  return !!code && NO_ELIGIBLE_CODES.has(code);
}

/** 失败归因的展示文案（前端/日志/接口统一口径）。 */
export function failurePartyLabel(party: FailureParty): string {
  switch (party) {
    case "upstream":
      return "源站失效（等待上游修复）";
    case "noEligible":
      return "无满足门槛资源（无损缺失/版本不符）";
    default:
      return "本机故障";
  }
}
