// ==================== 媒体源探活(测试连接 / 运行监控共用) ====================
// WebDAV / SMB / 本地路径的探活逻辑从 routes/api/sources.ts 抽出,
// 保证「测试连接」与「定时巡检」使用同一套判据,不再出现两套实现漂移。
import fs from "node:fs";
import { testWebDAVConnection } from "../../routes/api/shared.js";
import { testSmbConnection } from "./smbClient.js";
import { redactText } from "../monitor/types.js";

export interface MediaSourceRecord {
  id?: string;
  name?: string;
  type: string;
  enabled?: number | boolean;
  config: Record<string, unknown> | string;
}

export interface MediaProbeResult {
  success: boolean;
  message?: string;
  error?: string;
}

function parseConfig(raw: Record<string, unknown> | string): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw || "{}"));
  } catch {
    return {};
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`探测超时(${ms}ms)`)), ms)),
  ]);
}

/** 探活单个媒体源;永不抛错,失败原因已脱敏。 */
export async function probeMediaSource(
  source: MediaSourceRecord,
  timeoutMs = 8000,
): Promise<MediaProbeResult> {
  const cfg = parseConfig(source.config);
  try {
    if (source.type === "webdav") {
      const result = await withTimeout(
        testWebDAVConnection(String(cfg.url || ""), String(cfg.username || ""), String(cfg.password || ""), String(cfg.root_path || "")),
        timeoutMs,
      );
      return result;
    }
    if (source.type === "smb") {
      const result = await withTimeout(testSmbConnection(cfg), timeoutMs);
      if (!result.success) return { success: false, message: "", error: redactText(result.error || "SMB 连接失败") };
      return result;
    }
    if (source.type === "local") {
      const target = String(cfg.path || "");
      if (target && fs.existsSync(target)) return { success: true, message: `路径 ${target} 存在` };
      return { success: false, message: "", error: `本地路径不存在: ${redactText(target || "(未配置)")}` };
    }
    return { success: false, message: "", error: `不支持的媒体源类型: ${source.type}` };
  } catch (e: any) {
    return { success: false, message: "", error: redactText(e?.message || e) };
  }
}
