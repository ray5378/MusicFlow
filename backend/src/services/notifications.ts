// 音流页「通知」:把设备不可用/恢复事件以 webhook 形式发给外部(如 Home Assistant),
// 由接收端触发自动断电重启或提醒。设计要点(2026-12-02 用户确认):
//   - 允许多条通知;每条可自定义名称/地址/请求头/TLS 校验开关,可编辑;
//   - 地址自动补协议并识别 HA 的 /api/webhook/;
//   - 内置条件:AirPlay 设备不可用(不可用=连续 2 次重建失败 / 持续 60s 无健康发送 /
//     none 设备 OPTIONS 探活判死);恢复=恢复健康后连续 60s 正常;
//   - 持续不可用:首次立即发送(不计入上限),之后每 10 分钟重发,次数上限可配
//     (默认 6,0=不限);恢复必发并清零;
//   - 单次发送失败固定 30s 重试,最多 5 次(首次 + 4 次),与 10 分钟提醒链独立;
//   - 只监控当前在播桥路由内的设备(bridgeStats 只会在播路由产生);
//   - 最近 20 条投递记录持久化到 notify_deliveries。
import { randomUUID as uuidv4 } from "crypto";
import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";
import { execFile } from "node:child_process";
import { sqlite } from "../db/index.js";
import { createLogger } from "../utils/logger.js";
import { getSetting, setSetting } from "./settings.js";
// B1 边界：通知核心不直接 import services/airplay/*，数据源由 index.ts 注入。
import { DEVICE_LAST_IP_SETTING_PREFIX, notifyAvailability, notifyDeviceList } from "./notifySources.js";

const log = createLogger("NOTIFY");

/** 10 分钟提醒间隔(固定;用户只可配次数上限)。 */
const REPEAT_INTERVAL_MS = 10 * 60 * 1000;
/** 发送失败重试:固定 30s,最多共 5 次(首次 + 4 次重试)。 */
const RETRY_INTERVAL_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;
/** 单次 HTTP 超时。 */
const SEND_TIMEOUT_MS = 10 * 1000;
/** 恢复判定:健康需持续 60s(与子进程侧一致,主进程再做一次兜底)。 */
const RECOVERY_STABLE_MS = 60 * 1000;

export type NotifyEvent = "unavailable" | "recovered";

export interface NotifyHook {
  id: string;
  ownerUserId: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  ignoreTls: boolean;
  deviceIds: string[];
  repeatMax: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NotifyDelivery {
  id: string;
  hookId: string;
  deviceId: string;
  deviceName: string;
  event: string;
  ok: boolean;
  statusCode: number;
  error: string;
  responseBody: string;
  at: string;
}

export interface SendResult {
  ok: boolean;
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  errorCode: string;
  errorMessage: string;
  elapsedMs: number;
  request: { url: string; method: string; headers: Record<string, string>; body: string };
}

interface HookInput {
  name?: unknown;
  url?: unknown;
  headers?: unknown;
  ignoreTls?: unknown;
  deviceIds?: unknown;
  repeatMax?: unknown;
  enabled?: unknown;
}

function parseJson<T>(raw: string, def: T): T {
  try {
    const v = JSON.parse(raw || "");
    return (v ?? def) as T;
  } catch {
    return def;
  }
}

function rowToHook(r: any): NotifyHook {
  const headers = parseJson<Record<string, string>>(String(r.headers_json || "{}"), {});
  const deviceIds = parseJson<string[]>(String(r.device_ids_json || "[]"), []);
  return {
    id: String(r.id),
    ownerUserId: String(r.owner_user_id || ""),
    name: String(r.name || ""),
    url: String(r.url || ""),
    headers: headers && typeof headers === "object" && !Array.isArray(headers) ? headers : {},
    ignoreTls: r.ignore_tls === 1,
    deviceIds: Array.isArray(deviceIds) ? deviceIds.filter((x) => typeof x === "string") : [],
    repeatMax: Math.max(0, Number(r.repeat_max) || 0),
    enabled: r.enabled === 1,
    createdAt: String(r.created_at || ""),
    updatedAt: String(r.updated_at || ""),
  };
}

/** 地址规范化:缺协议自动补 http://;只允许 http/https。 */
export function normalizeNotifyUrl(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) throw new Error("通知地址不能为空");
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = "http://" + s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("通知地址格式无效");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("只支持 http/https 通知地址");
  }
  return u.toString();
}

/** 是否 Home Assistant 的 webhook 地址(用于前端提示,不改变行为)。 */
export function isHomeAssistantWebhook(url: string): boolean {
  try {
    return new URL(url).pathname.includes("/api/webhook/");
  } catch {
    return false;
  }
}

function sanitizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || "").trim();
    if (!key || n >= 30) continue;
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
    out[key] = String(v ?? "");
    n += 1;
  }
  return out;
}

function sanitizeDeviceIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const x of raw) {
    if (typeof x === "string" && x.trim() && !ids.includes(x.trim())) ids.push(x.trim());
  }
  return ids.slice(0, 100);
}

function sanitizeRepeatMax(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 6;
  return Math.min(1000, Math.floor(n));
}

export function listNotifyHooks(ownerUserId?: string): NotifyHook[] {
  const rows = ownerUserId
    ? sqlite.prepare("SELECT * FROM notify_hooks WHERE owner_user_id = ? ORDER BY created_at").all(ownerUserId)
    : sqlite.prepare("SELECT * FROM notify_hooks ORDER BY created_at").all();
  return (rows as any[]).map(rowToHook);
}

export function getNotifyHook(id: string): NotifyHook | undefined {
  const r = sqlite.prepare("SELECT * FROM notify_hooks WHERE id = ?").get(id) as any;
  return r ? rowToHook(r) : undefined;
}

export function createNotifyHook(ownerUserId: string, input: HookInput): NotifyHook {
  const now = new Date().toISOString();
  const id = uuidv4();
  const hook: NotifyHook = {
    id,
    ownerUserId: ownerUserId || "",
    name: String(input.name ?? "").trim() || "通知 " + (listNotifyHooks().length + 1),
    url: normalizeNotifyUrl(input.url),
    headers: sanitizeHeaders(input.headers),
    ignoreTls: input.ignoreTls === true || input.ignoreTls === 1 || input.ignoreTls === "1",
    deviceIds: sanitizeDeviceIds(input.deviceIds),
    repeatMax: sanitizeRepeatMax(input.repeatMax),
    enabled: input.enabled === undefined ? true : !!(input.enabled === true || input.enabled === 1 || input.enabled === "1"),
    createdAt: now,
    updatedAt: now,
  };
  sqlite.prepare(
    `INSERT INTO notify_hooks
     (id, owner_user_id, name, url, headers_json, ignore_tls, device_ids_json, repeat_max, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    hook.id, hook.ownerUserId, hook.name, hook.url, JSON.stringify(hook.headers),
    hook.ignoreTls ? 1 : 0, JSON.stringify(hook.deviceIds), hook.repeatMax, hook.enabled ? 1 : 0,
    hook.createdAt, hook.updatedAt,
  );
  log.info(`[notify] 新建通知: id=${hook.id} name=${hook.name} url=${hook.url} devices=${hook.deviceIds.length || "all"}`);
  return hook;
}

export function updateNotifyHook(id: string, input: HookInput): NotifyHook | undefined {
  const cur = getNotifyHook(id);
  if (!cur) return undefined;
  const next: NotifyHook = {
    ...cur,
    name: input.name === undefined ? cur.name : (String(input.name).trim() || cur.name),
    url: input.url === undefined ? cur.url : normalizeNotifyUrl(input.url),
    headers: input.headers === undefined ? cur.headers : sanitizeHeaders(input.headers),
    ignoreTls: input.ignoreTls === undefined
      ? cur.ignoreTls
      : (input.ignoreTls === true || input.ignoreTls === 1 || input.ignoreTls === "1"),
    deviceIds: input.deviceIds === undefined ? cur.deviceIds : sanitizeDeviceIds(input.deviceIds),
    repeatMax: input.repeatMax === undefined ? cur.repeatMax : sanitizeRepeatMax(input.repeatMax),
    enabled: input.enabled === undefined
      ? cur.enabled
      : !!(input.enabled === true || input.enabled === 1 || input.enabled === "1"),
    updatedAt: new Date().toISOString(),
  };
  sqlite.prepare(
    `UPDATE notify_hooks SET name=?, url=?, headers_json=?, ignore_tls=?, device_ids_json=?,
       repeat_max=?, enabled=?, updated_at=? WHERE id=?`,
  ).run(
    next.name, next.url, JSON.stringify(next.headers), next.ignoreTls ? 1 : 0,
    JSON.stringify(next.deviceIds), next.repeatMax, next.enabled ? 1 : 0, next.updatedAt, id,
  );
  return next;
}

export function deleteNotifyHook(id: string): boolean {
  const res = sqlite.prepare("DELETE FROM notify_hooks WHERE id = ?").run(id);
  sqlite.prepare("DELETE FROM notify_deliveries WHERE hook_id = ?").run(id);
  return (res?.changes ?? 0) > 0;
}

export function listNotifyDeliveries(hookId: string, limit = 20): NotifyDelivery[] {
  const rows = sqlite.prepare(
    "SELECT * FROM notify_deliveries WHERE hook_id = ? ORDER BY at DESC, rowid DESC LIMIT ?",
  ).all(hookId, Math.max(1, Math.min(100, limit)));
  return (rows as any[]).map((r) => ({
    id: String(r.id),
    hookId: String(r.hook_id),
    deviceId: String(r.device_id || ""),
    deviceName: String(r.device_name || ""),
    event: String(r.event || ""),
    ok: r.ok === 1,
    statusCode: Number(r.status_code) || 0,
    error: String(r.error || ""),
    responseBody: String(r.response_body || ""),
    at: String(r.at || ""),
  }));
}

function recordDelivery(
  hookId: string,
  deviceId: string,
  deviceName: string,
  event: string,
  res: Pick<SendResult, "ok" | "statusCode" | "errorCode" | "errorMessage" | "body">,
): void {
  const error = res.ok ? "" : [res.errorCode, res.errorMessage].filter(Boolean).join(": ");
  sqlite.prepare(
    `INSERT INTO notify_deliveries
     (id, hook_id, device_id, device_name, event, ok, status_code, error, response_body, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    uuidv4(), hookId, deviceId, deviceName, event, res.ok ? 1 : 0,
    res.statusCode || 0, error.slice(0, 1000), String(res.body || "").slice(0, 4000),
    new Date().toISOString(),
  );
  // 每条通知只保留最近 20 条记录。
  sqlite.prepare(
    `DELETE FROM notify_deliveries WHERE hook_id = ? AND rowid NOT IN
       (SELECT rowid FROM notify_deliveries WHERE hook_id = ? ORDER BY at DESC, rowid DESC LIMIT 20)`,
  ).run(hookId, hookId);
}

/** 设备信息(通知报文/测试下拉用)。 */
export interface NotifyDevice {
  id: string;
  name: string;
  host: string;
  port: number;
  available: boolean;
}

export function listNotifyDevices(): NotifyDevice[] {
  return notifyDeviceList().map((d) => ({
    id: d.id,
    name: d.displayName || d.name || d.id,
    host: d.host || "",
    port: d.port || 0,
    available: !!d.available,
  }));
}

function resolveDevice(deviceId: string): NotifyDevice {
  const d = listNotifyDevices().find((x) => x.id === deviceId);
  if (!d) throw new Error(`找不到 AirPlay 设备: ${deviceId}`);
  return d;
}

/** 报文契约(version=1;source=musicflow;test=true 仅测试接口)。 */
export function buildNotifyPayload(
  hook: Pick<NotifyHook, "id" | "name">,
  device: NotifyDevice,
  event: NotifyEvent,
  test = false,
): Record<string, unknown> {
  const unavailable = event === "unavailable";
  return {
    version: 1,
    source: "musicflow",
    ...(test ? { test: true } : {}),
    event: unavailable ? "device_unavailable" : "device_recovered",
    message: unavailable
      ? `AirPlay 设备不可用:${device.name}`
      : `AirPlay 设备已恢复:${device.name}`,
    device: {
      id: device.id,
      name: device.name,
      peerId: `airplay:${device.id}`,
      host: device.host,
      port: device.port,
    },
    notification: { id: hook.id, name: hook.name },
    at: new Date().toISOString(),
  };
}

/** POST JSON,返回完整请求/响应/错误信息(测试弹窗直接展示)。 */
export function postNotifyJson(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  ignoreTls: boolean,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<SendResult> {
  const body = JSON.stringify(payload);
  const u = new URL(url);
  const reqHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    "User-Agent": "MusicFlow-Notify/1",
    ...headers,
  };
  const started = Date.now();
  const request = { url: u.toString(), method: "POST", headers: reqHeaders, body };
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: Omit<SendResult, "request" | "elapsedMs">) => {
      if (settled) return;
      settled = true;
      resolve({ ...r, request, elapsedMs: Date.now() - started });
    };
    const mod = u.protocol === "https:" ? https : http;
    let req: http.ClientRequest;
    try {
      req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: "POST",
          headers: reqHeaders,
          ...(u.protocol === "https:" ? { rejectUnauthorized: !ignoreTls } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            if (size < 64 * 1024) {
              chunks.push(c);
              size += c.length;
            }
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode || 0;
            const rh: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v !== undefined) rh[k] = Array.isArray(v) ? v.join(", ") : String(v);
            }
            done({
              ok: status >= 200 && status < 300,
              statusCode: status,
              statusText: res.statusMessage || "",
              headers: rh,
              body: text,
              errorCode: status >= 200 && status < 300 ? "" : `HTTP_${status}`,
              errorMessage: status >= 200 && status < 300 ? "" : `接收端返回 HTTP ${status}`,
            });
          });
          res.on("error", (e: any) => done({
            ok: false, statusCode: 0, statusText: "", headers: {}, body: "",
            errorCode: String(e?.code || ""), errorMessage: String(e?.message || e), 
          }));
        },
      );
    } catch (e: any) {
      done({
        ok: false, statusCode: 0, statusText: "", headers: {}, body: "",
        errorCode: String(e?.code || ""), errorMessage: String(e?.message || e),
      });
      return;
    }
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(new Error(`请求超时(${timeoutMs}ms)`)); } catch { /* ignore */ }
    });
    req.on("error", (e: any) => done({
      ok: false, statusCode: 0, statusText: "", headers: {}, body: "",
      errorCode: String(e?.code || ""), errorMessage: String(e?.message || e),
    }));
    req.end(body);
  });
}

/** 测试连接:按所选设备/事件构造完整报文并真实发送(不写入记录)。 */
export async function testNotifyHook(input: HookInput & { deviceId?: unknown; event?: unknown }): Promise<{
  result: SendResult;
  payload: Record<string, unknown>;
  detected: { homeAssistant: boolean; normalizedUrl: string };
  devicePing: { ip: string; reachable: boolean };
}> {
  const url = normalizeNotifyUrl(input.url);
  const headers = sanitizeHeaders(input.headers);
  const ignoreTls = input.ignoreTls === true || input.ignoreTls === 1 || input.ignoreTls === "1";
  const deviceId = String(input.deviceId ?? "").trim();
  if (!deviceId) throw new Error("请选择要测试的设备");
  const device = resolveDevice(deviceId);
  const event: NotifyEvent = input.event === "recovered" ? "recovered" : "unavailable";
  const hook = { id: "test", name: String(input.name ?? "").trim() || "测试通知" };
  const payload = buildNotifyPayload(hook, device, event, true);
  // 同时回传设备存活信息(IP 为连接时记录值),便于用户确认触发条件不会被误判。
  const ip = resolveNotifyDeviceIp(deviceId);
  const reachable = await pingHost(ip);
  const result = await postNotifyJson(url, headers, payload, ignoreTls);
  log.info(
    `[notify] 测试发送: url=${url} device=${deviceId} event=${event} ping=${ip || "-"}/${reachable} ok=${result.ok} status=${result.statusCode} err=${result.errorCode || "-"}`,
  );
  return {
    result,
    payload,
    detected: { homeAssistant: isHomeAssistantWebhook(url), normalizedUrl: url },
    devicePing: { ip, reachable },
  };
}

/** 单次事件发送(失败自动 30s×5 重试,与提醒链独立)。导出便于回归测试。 */
export function dispatchNotifyEvent(hook: NotifyHook, device: NotifyDevice, event: NotifyEvent): void {
  let attempt = 0;
  const run = async () => {
    attempt += 1;
    const payload = buildNotifyPayload(hook, device, event, false);
    const res = await postNotifyJson(hook.url, hook.headers, payload, hook.ignoreTls);
    recordDelivery(hook.id, device.id, device.name, event === "unavailable" ? "unavailable" : "recovered", res);
    if (res.ok) {
      log.info(`[notify] 发送成功: hook=${hook.name} device=${device.name} event=${event} attempt=${attempt} status=${res.statusCode}`);
      return;
    }
    log.warn(`[notify] 发送失败: hook=${hook.name} device=${device.name} event=${event} attempt=${attempt}/${MAX_ATTEMPTS} err=${res.errorCode || res.statusCode}: ${res.errorMessage}`);
    if (attempt < MAX_ATTEMPTS) {
      const t = setTimeout(() => { void run(); }, RETRY_INTERVAL_MS);
      t.unref?.();
    }
  };
  void run();
}

interface DeviceNotifyState {
  down: boolean;
  downSince: number;
  lastSentAt: number;
  /** 已发送的 10 分钟提醒次数(首次立即通知不计入)。 */
  sentCount: number;
  lastRecoveredAtMs: number;
  /** true = 首次判定不可用时 ping 不通(用户主动关机/断电),已抑制通知;
   *  之后每 60s 复查 ping,能 ping 通但音频仍不可用 ⇒ 才是真故障,恢复通知链。 */
  suppressed: boolean;
  lastPingAt: number;
}

/** 设备 IP 解析:优先取 mDNS 发现到的最新地址(DHCP 换 IP 后会随设备重新广播更新),
 *  发现列表里没有该设备时回落到连接时记录的最近可达 IP。
 *  两者不一致时顺手刷新持久化值,保证重启/离线期间也有可用地址。 */
export function resolveNotifyDeviceIp(deviceId: string): string {
  const recorded = getSetting(DEVICE_LAST_IP_SETTING_PREFIX + deviceId, "");
  const discovered = notifyDeviceList().find((d) => d.id === deviceId)?.host || "";
  if (discovered && discovered !== recorded) {
    try { setSetting(DEVICE_LAST_IP_SETTING_PREFIX + deviceId, discovered); } catch { /* ignore */ }
  }
  return discovered || recorded;
}

/** 单次 ICMP ping(约 2s 超时)。 */
export function pingHost(ip: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!ip) return resolve(false);
    execFile("ping", ["-c", "1", "-W", "2", ip], { timeout: 3500 }, (err) => {
      // 容器缺 ping 时不能把所有通知都抑制掉:记一条告警并按「可达」放行。
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        log.warn("[notify] 容器内没有 ping 命令,跳过存活判定(建议安装 iputils-ping)");
        return resolve(true);
      }
      resolve(!err);
    });
  });
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
const states = new Map<string, DeviceNotifyState>();

/** 单轮扫描(导出便于单测)。
 *
 *  2026-12-02 追加用户要求:**发送「设备不可用」前必须 ping 得通**。
 *  设备被用户主动关机/拔电时,桥会话同样会判不可用 —— 若直接发 webhook,
 *  接收端(HA)会误以为故障并自动开机。因此:
 *    - 首次判定不可用但 ping 不通 ⇒ 判定为「主动关机」,不发送并标记 suppressed;
 *    - suppressed 期间每 60s 复查 ping,能 ping 通且仍不可用 ⇒ 才是真故障,开始通知;
 *    - 10 分钟提醒前也复查 ping,中途被关机则停止提醒。
 *  IP 来源 = bridgePrepare 连接时写入 settings 的最近可达 IP。 */
export async function notifyMonitorTickOnce(): Promise<void> {
  const now = Date.now();
  const hooks = listNotifyHooks().filter((h) => h.enabled && h.url);
  const avail = notifyAvailability();
  if (!hooks.length) return;
  const devices = new Map(listNotifyDevices().map((d) => [d.id, d]));
  // 同一轮内多 hook 共用同一设备的 ping 结果,避免重复探活。
  const pingCache = new Map<string, Promise<boolean>>();
  const alive = (deviceId: string): Promise<boolean> => {
    let p = pingCache.get(deviceId);
    if (!p) {
      p = pingHost(resolveNotifyDeviceIp(deviceId));
      pingCache.set(deviceId, p);
    }
    return p;
  };
  const evaluate = async (hook: NotifyHook, deviceId: string) => {
    const row = avail[deviceId];
    if (!row) return;
    const key = `${hook.id}:${deviceId}`;
    const st = states.get(key);
    if (row.availability === "unavailable") {
      if (!st) {
        const reachable = await alive(deviceId);
        if (!reachable) {
          states.set(key, {
            down: true, downSince: now, lastSentAt: 0, sentCount: 0,
            lastRecoveredAtMs: 0, suppressed: true, lastPingAt: now,
          });
          log.info(`[notify] 设备不可用但 ping 不通: hook=${hook.name} device=${deviceId} ip=${resolveNotifyDeviceIp(deviceId) || "-"} ⇒ 判为用户主动关机,不发送通知`);
          return;
        }
        states.set(key, {
          down: true, downSince: now, lastSentAt: now, sentCount: 0,
          lastRecoveredAtMs: 0, suppressed: false, lastPingAt: now,
        });
        const dev = devices.get(deviceId);
        if (dev) dispatchNotifyEvent(hook, dev, "unavailable");
        log.warn(`[notify] 设备不可用(ping 通): hook=${hook.name} device=${deviceId}(首次通知已发送,之后每 10 分钟提醒)`);
        return;
      }
      if (st.down && st.suppressed) {
        if (now - st.lastPingAt < 60_000) return;
        st.lastPingAt = now;
        const reachable = await alive(deviceId);
        if (!reachable) return;
        // 设备恢复网络但仍不可用 ⇒ 真实卡死,开始通知。
        st.suppressed = false;
        st.lastSentAt = now;
        const dev = devices.get(deviceId);
        if (dev) dispatchNotifyEvent(hook, dev, "unavailable");
        log.warn(`[notify] 设备恢复网络但仍不可用: hook=${hook.name} device=${deviceId} ⇒ 判定真实故障,开始通知`);
        return;
      }
      if (now - st.lastSentAt >= REPEAT_INTERVAL_MS && (hook.repeatMax === 0 || st.sentCount < hook.repeatMax)) {
        const reachable = await alive(deviceId);
        if (!reachable) {
          st.suppressed = true;
          st.lastPingAt = now;
          log.info(`[notify] 持续不可用但 ping 不通: hook=${hook.name} device=${deviceId} ⇒ 疑似用户关机,停止提醒`);
          return;
        }
        st.lastSentAt = now;
        st.sentCount += 1;
        const dev = devices.get(deviceId);
        if (dev) dispatchNotifyEvent(hook, dev, "unavailable");
        log.warn(`[notify] 持续不可用提醒: hook=${hook.name} device=${deviceId} 第 ${st.sentCount}/${hook.repeatMax || "∞"} 次`);
      }
      return;
    }
    // availability = ok
    if (!st?.down) return;
    // 从未发过不可用通知(判定为用户主动关机)⇒ 恢复时也不发恢复通知,避免打扰。
    if (st.suppressed) { states.delete(key); return; }
    if (st.lastRecoveredAtMs === (row.recoveredAtMs || 0)) return;
    if (row.recoveredAtMs > 0 && row.healthyForMs >= RECOVERY_STABLE_MS) {
      st.lastRecoveredAtMs = row.recoveredAtMs;
      const dev = devices.get(deviceId);
      if (dev) dispatchNotifyEvent(hook, dev, "recovered");
      states.delete(key);
      log.info(`[notify] 设备恢复: hook=${hook.name} device=${deviceId}(恢复通知已发送)`);
    }
  };
  for (const hook of hooks) {
    if (hook.deviceIds.length === 0) {
      await Promise.all(Object.keys(avail).map((deviceId) => evaluate(hook, deviceId)));
    } else {
      await Promise.all(hook.deviceIds.map((deviceId) => evaluate(hook, deviceId)));
    }
  }
}

/** 幂等启动(10s 一轮;bridgeStats 2s 一路,延迟足够小)。 */
export function startNotifyMonitor(intervalMs = 10_000): void {
  if (timer !== null) return;
  timer = setInterval(() => {
    // ping 是异步的,上一轮未结束就跳过本轮,避免并发重复发送。
    if (ticking) return;
    ticking = true;
    void notifyMonitorTickOnce()
      .catch((e: any) => {
        log.warn(`[notify] 扫描失败(下轮重试): ${e?.message || e}`);
      })
      .finally(() => { ticking = false; });
  }, intervalMs);
  timer.unref?.();
  log.info("[notify] 设备通知监控已启动");
}

export function stopNotifyMonitor(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

/** 测试复位。 */
export function resetNotifyMonitorForTest(): void {
  stopNotifyMonitor();
  states.clear();
}
