// 统一认证失败限流(2027-01-01 安全加固,替代原登录口 5 次锁 24h 的内存 Map)。
//
// 设计目标:
//   - 双维度:按 **IP** 滑动窗口(默认 5 分钟 30 次失败 → 锁 15 分钟)+ 按 **账号**
//     (默认 5 次失败 → 锁 15 分钟,短锁避免被用来长期锁死管理员)。
//   - 所有认证入口共用:JSON 登录口与 /rest、/api 的 JWT / u/t/s / u/p / Basic / ?token=。
//   - 账号锁定与是否命中真实账号无关(不泄漏账号存在性);超限与普通失败对外表现一致
//     (401 Invalid credentials + Retry-After 头),不返回 423 之类可枚举的信号。
//   - 状态仅进程内存(重启清零),多实例各自独立;所有 Map 有上限防内存增长。
import { isTrustProxy } from "../utils/env.js";

export const AUTH_FAIL_WINDOW_MS = 5 * 60 * 1000;
export const AUTH_LOCK_MS = 15 * 60 * 1000;
export const ACCOUNT_MAX_FAILS = 5;
export const IP_MAX_FAILS = 30;
const MAX_ENTRIES = 20_000;

interface AccountEntry {
  failCount: number;
  lockedUntil: number;
  lastAt: number;
}
interface IpEntry {
  times: number[];
  lockedUntil: number;
  lastAt: number;
}

const accountMap = new Map<string, AccountEntry>();
const ipMap = new Map<string, IpEntry>();

function pruneMap(map: Map<string, { lockedUntil: number; lastAt: number }>, now: number): void {
  if (map.size <= MAX_ENTRIES) return;
  for (const [k, v] of map) {
    const expired = v.lockedUntil ? v.lockedUntil <= now : v.lastAt < now - AUTH_FAIL_WINDOW_MS;
    if (expired) map.delete(k);
    if (map.size <= MAX_ENTRIES / 2) break;
  }
}

/** 取客户端 IP:仅当启用 TRUST_PROXY=1 时信任反代头;否则用底层 socket 地址。 */
export function getClientIp(c: any): string {
  try {
    if (isTrustProxy()) {
      const xff = c?.req?.header?.("x-forwarded-for");
      if (xff) return String(xff).split(",")[0].trim() || "unknown";
      const real = c?.req?.header?.("x-real-ip");
      if (real) return String(real).trim() || "unknown";
    }
    const addr = c?.env?.incoming?.socket?.remoteAddress;
    if (addr) return String(addr);
  } catch { /* ignore */ }
  return "local";
}

function accountKey(username: string): string {
  return username.toLowerCase();
}

/** 查询当前是否被限流(只读,不修改窗口)。 */
export function checkAuthBlocked(
  ip: string,
  username?: string | null,
): { blocked: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const ipEntry = ipMap.get(ip);
  if (ipEntry && ipEntry.lockedUntil > now) {
    return { blocked: true, retryAfterSeconds: Math.ceil((ipEntry.lockedUntil - now) / 1000) };
  }
  if (username) {
    const acc = accountMap.get(accountKey(username));
    if (acc && acc.lockedUntil > now) {
      return { blocked: true, retryAfterSeconds: Math.ceil((acc.lockedUntil - now) / 1000) };
    }
  }
  return { blocked: false };
}

/** 记录一次认证失败(IP + 可选账号)。 */
export function recordAuthFailure(ip: string, username?: string | null): void {
  const now = Date.now();
  // IP 维度
  {
    let e = ipMap.get(ip);
    if (!e) { e = { times: [], lockedUntil: 0, lastAt: now }; ipMap.set(ip, e); }
    e.lastAt = now;
    if (e.lockedUntil && e.lockedUntil <= now) { e.lockedUntil = 0; e.times = []; }
    if (!e.lockedUntil || e.lockedUntil <= now) {
      e.times = e.times.filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
      e.times.push(now);
      if (e.times.length >= IP_MAX_FAILS) {
        e.lockedUntil = now + AUTH_LOCK_MS;
        e.times = [];
      }
    }
  }
  // 账号维度
  if (username) {
    const key = accountKey(username);
    let e = accountMap.get(key);
    if (!e) { e = { failCount: 0, lockedUntil: 0, lastAt: now }; accountMap.set(key, e); }
    e.lastAt = now;
    if (e.lockedUntil && e.lockedUntil <= now) { e.failCount = 0; e.lockedUntil = 0; }
    if (!e.lockedUntil) {
      e.failCount += 1;
      if (e.failCount >= ACCOUNT_MAX_FAILS) {
        e.lockedUntil = now + AUTH_LOCK_MS;
        e.failCount = 0;
      }
    }
  }
  pruneMap(ipMap, now);
  pruneMap(accountMap, now);
}

/** 登录成功:清零该账号的失败计数与锁定(IP 窗口按时间自然衰减)。 */
export function resetAuthFailures(username: string): void {
  accountMap.delete(accountKey(username));
}

/** 仅测试使用:清空全部限流状态。 */
export function resetAuthRateLimitForTests(): void {
  accountMap.clear();
  ipMap.clear();
}
