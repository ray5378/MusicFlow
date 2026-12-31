import fs from "fs";
import path from "path";
import crypto from "crypto";
import { createLogger } from "../utils/logger.js";

// Lazily load a backend/.env file if present (no dotenv dependency).
// Real env vars always take precedence; existing vars are never overwritten.
function loadDotEnv() {
  try {
    const file = path.resolve(process.cwd(), ".env");
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || m[1] in process.env) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

const log = createLogger("FATAL");
export function getDataDir(): string {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), "data");
}

/** 数据库密钥存取适配器：由 db/index.ts 在 SQLite 连接就绪后注入，
 *  避免 env.ts 反向依赖 db 模块形成循环引用。 */
export interface JwtSecretStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

const JWT_SECRET_SETTING_KEY = "security.jwt_secret";
let jwtSecretStore: JwtSecretStore | null = null;
let cachedJwtSecret: string | null = null;

export function registerJwtSecretStore(store: JwtSecretStore): void {
  jwtSecretStore = store;
}

/** 懒读取 JWT 密钥：env `JWT_SECRET`（>=32 字符）优先；否则取/生成 settings.security.jwt_secret。 */
export function getJwtSecret(): string {
  loadDotEnv();
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (cachedJwtSecret) return cachedJwtSecret;
  try {
    if (!jwtSecretStore) throw new Error("数据库尚未就绪，无法读取 JWT 密钥");
    const stored = jwtSecretStore.get(JWT_SECRET_SETTING_KEY);
    if (stored && stored.trim().length >= 32) {
      cachedJwtSecret = stored.trim();
      return cachedJwtSecret;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    jwtSecretStore.set(JWT_SECRET_SETTING_KEY, generated);
    log.info("[SECRET] JWT_SECRET 未配置,已自动生成并保存到数据库 settings.security.jwt_secret");
    cachedJwtSecret = generated;
    return generated;
  } catch (e: any) {
    log.error("无法生成 JWT_SECRET", { err: e.message });
    process.exit(1);
  }
}

/** 数据加密主密钥(密码 AES 密文 `pass_enc`、HAOS 令牌密文共用,各自做域隔离派生)。
 *  env `PASS_ENC_KEY`(>=32 字符)优先;未配置时回退 JWT_SECRET(旧行为,兼容未升级部署)。
 *  与签名密钥分离后:数据库/备份泄露不再同时等于能伪造 JWT。 */
export function getPassEncKey(): string {
  loadDotEnv();
  const key = process.env.PASS_ENC_KEY;
  if (key && key.length >= 32) return key;
  return getJwtSecret();
}

/** 是否信任反向代理传来的客户端 IP 头(X-Forwarded-For / X-Real-IP)。
 *  默认关闭:直连部署时伪造这两个头可绕过按 IP 的限流。反向代理部署设 TRUST_PROXY=1。 */
export function isTrustProxy(): boolean {
  loadDotEnv();
  return process.env.TRUST_PROXY === "1";
}

/** 跨域白名单(2027-01-01 安全加固):env `CORS_ORIGINS` 逗号分隔(如 `https://ha.example.com,http://192.168.10.249:8123`)。
 *  未配置时返回 null —— 由 index.ts 决定兼容策略(反射 Origin 但不放行 cookie 凭据)。 */
export function getCorsOrigins(): string[] | null {
  loadDotEnv();
  const raw = process.env.CORS_ORIGINS;
  if (!raw || !raw.trim()) return null;
  const list = raw.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return list.length ? list : null;
}

export function getPlayHistoryRetentionDays(): number {
  loadDotEnv();
  const raw = process.env.PLAY_HISTORY_RETENTION_DAYS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 3;
}