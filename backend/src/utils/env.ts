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

export function getPlayHistoryRetentionDays(): number {
  loadDotEnv();
  const raw = process.env.PLAY_HISTORY_RETENTION_DAYS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 3;
}