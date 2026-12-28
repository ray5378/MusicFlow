// 平台账号凭据:盯 daily-rec-platform 经 host.notify 写入的 cookie-expired:* 提醒。
import { sqlite } from "../../../db/index.js";
import type { CheckResult } from "../types.js";
import { redactText } from "../types.js";

export const PLATFORM_NAMES: Record<string, string> = {
  netease: "网易云",
  qq: "QQ",
  kugou: "酷狗",
};

export function readExpiredCredentialPlatforms(): string[] {
  try {
    const rows = sqlite
      .prepare("SELECT key FROM plugin_notices WHERE plugin_id = ? AND key LIKE ?")
      .all("daily-rec-platform", "cookie-expired:%") as Array<{ key: string }>;
    return rows.map((r) => String(r.key).slice("cookie-expired:".length)).filter(Boolean);
  } catch {
    return [];
  }
}

export function checkPlatformCredential(
  platform: string,
  expiredPlatforms?: readonly string[],
): CheckResult {
  const id = `cookie:${platform}`;
  const name = `${PLATFORM_NAMES[platform] || platform}凭据`;
  const expired = expiredPlatforms
    ? expiredPlatforms.includes(platform)
    : readExpiredCredentialPlatforms().includes(platform);
  return expired
    ? { id, name, category: "platform_credential", health: "error", reason: "登录凭据已过期，请重新扫码绑定" }
    : { id, name, category: "platform_credential", health: "ok", reason: "" };
}
