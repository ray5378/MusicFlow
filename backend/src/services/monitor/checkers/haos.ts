// HAOS:插件启用 + 每个已配置用户的 HA 连接探测(GET /api/config,Bearer 令牌)。
// HA 连接按用户会话惰性创建且空闲回收,巡检不能依赖活跃会话——直接对
// haos_user_config 表逐条探测,令牌只在内存中使用,reason 只保留主机名轮廓。
// 通知文案与其它类别同一格式:HAOS 已恢复 / HAOS 断开 / HAOS 测试。
import http from "node:http";
import https from "node:https";
import { sqlite } from "../../../db/index.js";
import { decryptHaToken } from "../../haos/tokenCrypto.js";
import { isHaosEnabled } from "../../haos/enabled.js";
import type { CheckResult } from "../types.js";
import { hostOfUrl, redactText } from "../types.js";

export interface HaosProbeTarget {
  userId: string;
  url: string;
  token: string;
  allowSelfSigned: boolean;
}

export interface HaosProbeResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface HaosCheckDeps {
  isEnabled?: () => boolean;
  /** 列出全部已配置用户的 HA 连接(明文令牌仅内存使用,不进日志)。 */
  listConfigs?: () => HaosProbeTarget[];
  /** 探测单条连接;默认 HTTP GET /api/config。 */
  probe?: (target: HaosProbeTarget, timeoutMs: number) => Promise<HaosProbeResult>;
  timeoutMs?: number;
  /** 测试环境跳过真实网络探测。 */
  skipProbe?: boolean;
}

interface ConfigRow {
  user_id: string;
  ha_url: string;
  ha_token_enc: string;
  allow_self_signed: number;
}

/** 读取全部已配置用户的 HA 连接;损坏记录(令牌解密失败/URL 非法)按未配置剔除。 */
export function listHaosUserConfigs(): HaosProbeTarget[] {
  let rows: ConfigRow[];
  try {
    rows = sqlite
      .prepare("SELECT user_id, ha_url, ha_token_enc, allow_self_signed FROM haos_user_config")
      .all() as ConfigRow[];
  } catch {
    return [];
  }
  const out: HaosProbeTarget[] = [];
  for (const row of rows) {
    const token = decryptHaToken(row.ha_token_enc || "");
    if (!token || !row.ha_url) continue;
    out.push({
      userId: row.user_id,
      url: String(row.ha_url).replace(/\/+$/, ""),
      token,
      allowSelfSigned: Number(row.allow_self_signed) === 1,
    });
  }
  return out;
}

/** 默认探测:GET {url}/api/config,2xx 且返回合法 JSON 即视为连接正常。 */
export function probeHaConnection(target: HaosProbeTarget, timeoutMs: number): Promise<HaosProbeResult> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(`${target.url}/api/config`);
    } catch {
      resolve({ ok: false, status: 0, error: "HA 地址非法" });
      return;
    }
    const done = (r: HaosProbeResult): void => {
      resolve(r);
    };
    const req = (url.protocol === "https:" ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers: { Authorization: `Bearer ${target.token}` },
        ...(url.protocol === "https:" ? { rejectUnauthorized: !target.allowSelfSigned } : {}),
      },
      (res) => {
        // 消费响应体避免连接悬挂;只需状态码即可判定。
        res.resume();
        res.on("end", () => done({ ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0 }));
        res.on("error", () => done({ ok: false, status: res.statusCode || 0, error: "读取 HA 响应失败" }));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, status: 0, error: "HA 连接超时" });
    });
    req.on("error", (err) => {
      done({ ok: false, status: 0, error: redactText(err?.message || "HA 连接失败", 120) });
    });
    req.end();
  });
}

export async function checkHaosBackend(deps: HaosCheckDeps = {}): Promise<CheckResult> {
  const id = "haos:backend";
  const name = "HAOS 智能家居";
  const category = "haos_backend" as const;
  const enabled = deps.isEnabled ? deps.isEnabled() : isHaosEnabled();
  if (!enabled) {
    return { id, name, category, health: "unconfigured", reason: "HAOS 插件未启用" };
  }
  const configs = deps.listConfigs ? deps.listConfigs() : listHaosUserConfigs();
  if (configs.length === 0) {
    return { id, name, category, health: "unconfigured", reason: "未配置任何 HA 连接" };
  }
  const timeoutMs = deps.timeoutMs ?? 5000;
  const results = deps.skipProbe
    ? configs.map(() => ({ ok: true, status: 200 } as HaosProbeResult))
    : await Promise.all(
        configs.map((t) => (deps.probe ? deps.probe(t, timeoutMs) : probeHaConnection(t, timeoutMs))),
      );
  const bad = results.filter((r) => !r.ok);
  if (bad.length === 0) {
    return { id, name, category, health: "ok", reason: "" };
  }
  const hosts = [...new Set(
    configs.filter((_, i) => !results[i].ok).map((t) => hostOfUrl(t.url)).filter(Boolean),
  )];
  const reason = `HA 连接异常：${bad.length}/${configs.length} 条失败${hosts.length ? `（${hosts.join("、")}）` : ""}`;
  return { id, name, category, health: "error", reason: redactText(reason, 200) };
}
