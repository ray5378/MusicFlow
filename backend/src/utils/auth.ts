import jwt from "jsonwebtoken";
import md5 from "md5";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getJwtSecret } from "./env.js";

/** JWT 签发者:所有本服务签出的 token(会话/媒体票据)统一带 iss,校验时强制要求。 */
export const JWT_ISSUER = "ND";

export interface TokenOptions {
  /** users.token_version:改密/重置后递增,旧 token 立即失效。缺省按 0 处理(兼容旧测试)。 */
  tokenVersion?: number;
  /** jsonwebtoken 的 expiresIn 语法,默认 24h。 */
  expiresIn?: string;
}

/** 签发会话 JWT(typ=session)。 */
export function generateToken(
  userId: string,
  username: string,
  isAdmin: boolean,
  opts: TokenOptions = {},
): string {
  return jwt.sign(
    {
      uid: userId,
      sub: username,
      adm: isAdmin,
      iss: JWT_ISSUER,
      tv: opts.tokenVersion ?? 0,
      typ: "session",
    },
    getJwtSecret(),
    { expiresIn: (opts.expiresIn ?? "24h") as any, algorithm: "HS256" },
  );
}

/** 签发短时可再生媒体票据(typ=media):只允许访问封面/音频流等只读媒体端点。
 *  用途:Flutter/浏览器里无法带请求头的 <img>/播放器 URL,不能把账号级 u/t/s
 *  或会话 JWT 塞进 URL —— 改为短 TTL(默认 1 小时)、仅限媒体路径的票据。 */
export function generateMediaTicket(
  userId: string,
  username: string,
  isAdmin: boolean,
  opts: TokenOptions = {},
): string {
  return jwt.sign(
    {
      uid: userId,
      sub: username,
      adm: isAdmin,
      iss: JWT_ISSUER,
      tv: opts.tokenVersion ?? 0,
      typ: "media",
    },
    getJwtSecret(),
    { expiresIn: (opts.expiresIn ?? "1h") as any, algorithm: "HS256" },
  );
}

/** 校验 JWT:签名/算法/签发者/过期时间全部收敛到这一处。失败返回 null。 */
export function verifyJwt(token: string): any | null {
  if (!token) return null;
  try {
    return jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
    }) as any;
  } catch {
    return null;
  }
}

export function md5Hash(str: string): string {
  return md5(str);
}

/** 恒定时间字符串比较(长度不同直接 false,不泄漏前缀匹配信息)。 */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// ==================== 密码存储 v2(scrypt,带版本参数与随机盐) ====================
//
// 格式:`scrypt$N$r$p$<saltHex>$<hashHex>`;N=16384 r=8 p=1 keylen=64。
// 登录时先验 v2;v2 缺失(存量用户/其他代码直接写入的测试行)回退旧 MD5 校验,
// 验过后在登录成功路径惰性写入 v2。见 routes/auth/index.ts 与 routes/api/users.ts。
export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export function hashPasswordV2(plain: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(plain, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPasswordV2(plain: string, stored: string): boolean {
  try {
    const parts = String(stored || "").split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    if (N < 1024 || N > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return false;
    const salt = Buffer.from(parts[4], "hex");
    const expected = Buffer.from(parts[5], "hex");
    if (!salt.length || !expected.length) return false;
    const actual = scryptSync(plain, salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** 校验登录口令:有 password_v2 只认 scrypt;否则回退旧 MD5(password+subsonicSalt)。
 *  needsUpgrade=true 表示这次命中旧 MD5,登录成功后应补写 password_v2。 */
export function verifyPasswordRecord(
  plain: string,
  user: { password?: string | null; subsonicSalt?: string | null; passwordV2?: string | null },
): { ok: boolean; needsUpgrade: boolean } {
  if (user.passwordV2) {
    return { ok: verifyPasswordV2(plain, user.passwordV2), needsUpgrade: false };
  }
  const legacy = md5Hash(String(plain ?? "") + String(user.subsonicSalt ?? ""));
  return { ok: safeEqual(legacy, String(user.password ?? "")), needsUpgrade: true };
}

// 常见弱口令黑名单(小写比较)+ 长度/重复字符规则。返回 null = 通过。
const WEAK_PASSWORDS = new Set([
  "12345678", "123456789", "1234567890", "87654321", "11111111", "00000000",
  "password", "password1", "password123", "passw0rd", "p@ssw0rd", "qwerty123",
  "qwertyuiop", "abc12345", "abcd1234", "admin123", "admin888", "iloveyou",
  "1qaz2wsx", "1q2w3e4r", "q1w2e3r4", "letmein1", "welcome1", "changeme",
  "a1234567", "aa123456", "woaini520", "woaini1314", "zhangsan", "taobao123",
]);

/** 密码强度校验:null=通过;否则返回错误类别("empty" | "tooWeak")。 */
export function passwordStrengthError(plain: unknown): "empty" | "tooWeak" | null {
  if (typeof plain !== "string" || plain.length === 0) return "empty";
  if (plain.length < 8) return "tooWeak";
  if (/^(.)\1+$/.test(plain)) return "tooWeak";
  if (WEAK_PASSWORDS.has(plain.toLowerCase())) return "tooWeak";
  return null;
}
