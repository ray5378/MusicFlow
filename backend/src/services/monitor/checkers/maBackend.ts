// MA 后端:配置完整 / client.connected / 设备同步新鲜度。
// /mf/version 仅辅助展示,404 或超时不判故障。
import { isMaBackend, loadMaConfig } from "../../ma/config.js";
import { getMaClient, getMaDeviceSync } from "../../ma/runtime.js";
import type { CheckResult } from "../types.js";
import { redactText } from "../types.js";

export interface MaBackendCheckDeps {
  isConfigured?: () => boolean;
  isConnected?: () => boolean;
  lastSyncTime?: () => number;
  maxSyncAgeMs?: number;
  now?: () => number;
  /** 版本页探测可注入;测试环境可关闭,避免真实网络请求。 */
  versionFetch?: typeof fetch;
  skipVersionProbe?: boolean;
}

export async function checkMaBackend(deps: MaBackendCheckDeps = {}): Promise<CheckResult> {
  const id = "ma:backend";
  const name = "MA 后端";
  const category = "ma_backend" as const;
  const configured = deps.isConfigured ? deps.isConfigured() : isMaBackend();
  if (!configured) {
    return { id, name, category, health: "unconfigured", reason: "MA 后端未配置" };
  }
  const connected = deps.isConnected
    ? deps.isConnected()
    : !!getMaClient()?.connected;
  if (!connected) {
    return { id, name, category, health: "error", reason: "MA 后端断开：客户端未连接" };
  }
  const last = deps.lastSyncTime
    ? deps.lastSyncTime()
    : (getMaDeviceSync()?.lastSyncTime ?? 0);
  const now = deps.now ? deps.now() : Date.now();
  const maxAge = deps.maxSyncAgeMs ?? 120_000;
  if (!last || now - last > maxAge) {
    return {
      id,
      name,
      category,
      health: "error",
      reason: `MA 设备同步超时：${last ? Math.round((now - last) / 1000) + " 秒" : "尚未成功同步"}未刷新`,
    };
  }
  // 辅助探测版本页(404 / 超时可容忍,不单独触发告警)。
  if (deps.skipVersionProbe) return { id, name, category, health: "ok", reason: "" };
  const cfg = loadMaConfig();
  const base = String(cfg.url || "").replace(/\/+$/, "");
  if (base) {
    try {
      const fetcher = deps.versionFetch || fetch;
      const res = await fetcher(`${base}/mf/version?format=json`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const v = (await res.json()) as Record<string, unknown>;
        return {
          id, name, category, health: "ok", reason: "",
          meta: { version: typeof v.mf_ma_version === "string" ? v.mf_ma_version : "" },
        };
      }
      // 404 是旧版 mf-ma 正常情况,其它错误仅记录信息,不判故障。
      return {
        id, name, category, health: "ok", reason: "",
        meta: { versionNote: res.status === 404 ? "未提供版本页" : `版本页 HTTP ${res.status}` },
      };
    } catch (e: any) {
      return {
        id, name, category, health: "ok", reason: "",
        meta: { versionNote: `版本页${e?.name === "TimeoutError" ? "超时" : "不可达"}` },
      };
    }
  }
  return { id, name, category, health: "ok", reason: "" };
}

/** 判断 MA 后端是否可用(设备监控的前置闸门)。 */
export function isMaBackendReady(deps: MaBackendCheckDeps = {}): boolean {
  const r = deps as { configured?: boolean; connected?: boolean; syncFresh?: boolean };
  if ("configured" in r && "connected" in r && "syncFresh" in r) {
    return !!(r.configured && r.connected && r.syncFresh);
  }
  return checkMaBackendSync(deps);
}

function checkMaBackendSync(deps: MaBackendCheckDeps): boolean {
  const configured = deps.isConfigured ? deps.isConfigured() : isMaBackend();
  if (!configured) return false;
  const connected = deps.isConnected ? deps.isConnected() : !!getMaClient()?.connected;
  if (!connected) return false;
  const last = deps.lastSyncTime ? deps.lastSyncTime() : (getMaDeviceSync()?.lastSyncTime ?? 0);
  const now = deps.now ? deps.now() : Date.now();
  return last > 0 && now - last <= (deps.maxSyncAgeMs ?? 120_000);
}

export function maBackendReason(result: CheckResult): string {
  return redactText(result.reason);
}
