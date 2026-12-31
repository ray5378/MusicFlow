// 统一认证失败限流(2027-01-01 安全加固,替代原登录口 5 次锁 24h 的内存 Map)。
//
// 设计目标:
//   - 双维度:按 **IP** 滑动窗口(默认 5 分钟 30 次失败 → 锁 15 分钟)+ 按 **账号**
//     (默认 5 次失败 → 锁 15 分钟,短锁避免被用来长期锁死管理员)。
//   - IP 维度只在登录口(handleLogin)计数:普通受保护接口的缺凭据 401(未登录页面首屏、
//     扫描器探测)不计入,否则一次首屏几十个 401 就能把出口 IP 锁死,且攻击者可借跨站
//     请求刷 401 锁死用户 IP。
//   - 账号维度同时用于登录口与 OpenSubsonic/Basic 口令校验失败(防绕过登录口爆破口令)。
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
  return username ? checkAccountBlocked(username) : { blocked: false };
}

/** 仅查询账号维度是否被锁(供受保护接口的 u/t/s、Basic 分支使用,不看 IP 锁)。 */
export function checkAccountBlocked(username: string): { blocked: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const acc = accountMap.get(accountKey(username));
  if (acc && acc.lockedUntil > now) {
    return { blocked: true, retryAfterSeconds: Math.ceil((acc.lockedUntil - now) / 1000) };
  }
  return { blocked: false };
}

function bumpIpFailure(ip: string, now: number): void {
  let e = ipMap.get(ip);
  if (!e) { e = { times: [], lockedUntil: 0, lastAt: now }; ipMap.set(ip, e); }
  e.lastAt = now;
  if (e.lockedUntil && e.lockedUntil <= now) { e.lockedUntil = 0; e.times = []; }
  if (!e.lockedUntil) {
    e.times = e.times.filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
    e.times.push(now);
    if (e.times.length >= IP_MAX_FAILS) {
      e.lockedUntil = now + AUTH_LOCK_MS;
      e.times = [];
    }
  }
}

function bumpAccountFailure(username: string, now: number): void {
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

/** 记录一次登录失败(IP + 账号双维度;仅登录口使用)。 */
export function recordAuthFailure(ip: string, username?: string | null): void {
  const now = Date.now();
  bumpIpFailure(ip, now);
  if (username) bumpAccountFailure(username, now);
  pruneMap(ipMap, now);
  pruneMap(accountMap, now);
}

/** 记录一次口令校验失败(仅账号维度,不动 IP 窗口;供受保护接口的 u/t/s、Basic 分支)。 */
export function recordAccountFailure(username: string): void {
  const now = Date.now();
  bumpAccountFailure(username, now);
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
