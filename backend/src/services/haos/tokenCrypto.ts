// ==================== HAOS 用户令牌加密存储 ====================
// 令牌只落库密文(AES-256-GCM),密钥由现有 JWT_SECRET 派生,不引入新依赖。
// 任何响应体/日志都不输出令牌明文;密钥轮换会使旧密文失效,对应用户需重填令牌。
import crypto from "node:crypto";
import { getJwtSecret } from "../../utils/env.js";

const PREFIX = "enc:v1:";
const IV_LEN = 12;
const TAG_LEN = 16;

function deriveKey(): Buffer {
  return crypto.createHash("sha256").update(`mf-haos-token:${getJwtSecret()}`).digest();
}

/** 加密长期访问令牌;空串返回空串(表示未设置)。 */
export function encryptHaToken(plain: string): string {
  if (!plain) return "";
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString("base64");
}

/** 解密长期访问令牌;密文损坏/密钥不匹配/非本版本格式均返回空串(视为未配置)。 */
export function decryptHaToken(stored: string): string {
  if (!stored || !stored.startsWith(PREFIX)) return "";
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
    if (raw.length <= IV_LEN + TAG_LEN) return "";
    const iv = raw.subarray(0, IV_LEN);
    const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
    const enc = raw.subarray(IV_LEN + TAG_LEN);
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
