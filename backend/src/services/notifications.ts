// ==================== 通知与监控 ====================
// 2026-12-28 按「通知与监控」任务文档重写:MA-Only 设备监控,不再 ping 设备 IP,
// 不再使用旧 device_unavailable / device_recovered 口径。
// 2026-12-29 增加通知类型(type: webhook / wecom_bot):所有类型共用同一句纯文本
//   payload.message,由 sendToHook 按类型分派报文格式,保证在不同接收端一样可读;
//   所有实际发出的报文统一加「MusicFlow通知：」前缀标明应用身份。
//   - 每条通知可开启「接收运行监控告警」(默认关闭)并订阅若干监控对象;
//   - 每条通知支持多个通知地址(urls_json),名称/请求头/忽略证书/开关/订阅对象共用;
//   - webhook 发纯文本单行短句(text/plain);wecom_bot 发 JSON msgtype:text,
//     并严格校验 errcode===0(HTTP 200 但 errcode!=0 同样判失败并重试);
//   - 测试连接逐对象独立,全部 MA 设备合并为一次请求,多地址逐地址发送并返回逐条结果;
//   - 每条通知的每个地址独立重试(30s×5)互不影响,队列上限 50(按地址条目计),
//     投递记录逐地址各记一条(含 url 列)。
//   - 最近 20 条投递记录持久化到 notify_deliveries(含 category/object_id/object_name/url)。
import { randomUUID as uuidv4 } from "crypto";
import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";
import { eq } from "drizzle-orm";
import { sqlite } from "../db/index.js";
import { db } from "../db/index.js";
import { mediaSources } from "../db/schema.js";
import { createLogger } from "../utils/logger.js";
import { listRegistered } from "../plugins/registry.js";
import { isMaBackend, loadMaConfig } from "./ma/config.js";
import { getMaClient, getMaDeviceSync } from "./ma/runtime.js";
import { aggregateMonitorDevices } from "./monitor/deviceAggregation.js";
import {
  buildDeviceAlertPayload,
  buildSingleAlertPayload,
  monitorMessage,
  type DeviceAlertEvent,
} from "./monitor/healthMonitor.js";
import { checkMaBackend } from "./monitor/checkers/maBackend.js";
import { isAirPlayDeviceDisabled } from "./deviceRegistry/airplayRecords.js";
import { isDeviceDisabled as isDlnaDeviceDisabled } from "./deviceRegistry/dlnaRecords.js";
import type { MaDiscoveredDevice } from "./ma/devices.js";
import { checkMaDevice } from "./monitor/checkers/maDevice.js";
import { checkSourcePlugin } from "./monitor/checkers/sourcePlugin.js";
import { checkMediaSource } from "./monitor/checkers/mediaSource.js";
import { PLATFORM_NAMES, checkPlatformCredential, readExpiredCredentialPlatforms } from "./monitor/checkers/platformCredential.js";
import {
  isValidMonitorTargetId,
  redactText,
  sanitizeMonitorTargets,
  type CheckResult,
  type MonitorCategory,
  type MonitorEvent,
  type MonitorObjectRef,
  type MonitorPayload,
} from "./monitor/types.js";

const log = createLogger("NOTIFY");

const RETRY_INTERVAL_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 10 * 1000;
const QUEUE_LIMIT = 50;
const MAX_URLS = 20;

export type NotifyType = "webhook" | "wecom_bot";

export interface NotifyHook {
  id: string;
  ownerUserId: string;
  name: string;
  /** 通知类型:webhook(通用纯文本) / wecom_bot(企业微信群机器人 JSON)。 */
  type: NotifyType;
  /** 兼容列/首地址:始终等于 urls[0]。 */
  url: string;
  /** 全部通知地址(至少 1 个)。 */
  urls: string[];
  headers: Record<string, string>;
  ignoreTls: boolean;
  /** @deprecated 旧 AirPlay 设备筛选字段,保留列兼容。 */
  deviceIds: string[];
  /** @deprecated 旧重复上限字段,保留列兼容。 */
  repeatMax: number;
  enabled: boolean;
  monitorEnabled: boolean;
  monitorTargets: string[];
  createdAt: string;
  updatedAt: string;
}

export interface NotifyDelivery {
  id: string;
  hookId: string;
  /** 本次投递使用的通知地址。 */
  url: string;
  deviceId: string;
  deviceName: string;
  event: string;
  ok: boolean;
  statusCode: number;
  error: string;
  responseBody: string;
  category: string;
  objectId: string;
  objectName: string;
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

export interface HookInput {
  name?: unknown;
  type?: unknown;
  url?: unknown;
  urls?: unknown;
  headers?: unknown;
  ignoreTls?: unknown;
  deviceIds?: unknown;
  repeatMax?: unknown;
  enabled?: unknown;
  monitorEnabled?: unknown;
  monitorTargets?: unknown;
}

function parseJson<T>(raw: string, def: T): T {
  try { return (JSON.parse(raw || "") ?? def) as T; } catch { return def; }
}

/** 企业微信群机器人 Webhook 地址（qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...）。 */
export function isWecomBotUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase() === "qyapi.weixin.qq.com" && u.pathname.includes("/cgi-bin/webhook/send");
  } catch {
    return false;
  }
}

export function sanitizeNotifyType(raw: unknown): NotifyType {
  if (raw === undefined || raw === null || raw === "") return "webhook";
  if (raw === "webhook" || raw === "wecom_bot") return raw;
  throw new Error("通知类型只支持 webhook 或 wecom_bot");
}

/** 显式类型优先；未指定时按地址自动识别企业微信机器人，否则默认 webhook。 */
export function detectNotifyType(urls: string[], explicit?: unknown): NotifyType {
  if (explicit !== undefined && explicit !== null && explicit !== "") return sanitizeNotifyType(explicit);
  return urls.some(isWecomBotUrl) ? "wecom_bot" : "webhook";
}

function rowToHook(r: any): NotifyHook {
  const headers = parseJson<Record<string, string>>(String(r.headers_json || "{}"), {});
  const deviceIds = parseJson<string[]>(String(r.device_ids_json || "[]"), []);
  const monitorTargets = parseJson<string[]>(String(r.monitor_targets_json || "[]"), []);
  const rawUrls = parseJson<unknown>(String(r.urls_json || "[]"), []);
  const urls: string[] = [];
  if (Array.isArray(rawUrls)) {
    for (const x of rawUrls) {
      if (typeof x === "string" && x.trim() && !urls.includes(x)) urls.push(x);
    }
  }
  const legacyUrl = String(r.url || "");
  if (urls.length === 0 && legacyUrl) urls.push(legacyUrl);
  return {
    id: String(r.id),
    ownerUserId: String(r.owner_user_id || ""),
    name: String(r.name || ""),
    type: r.type === "wecom_bot" ? "wecom_bot" : "webhook",
    url: urls[0] || legacyUrl,
    urls,
    headers: headers && typeof headers === "object" && !Array.isArray(headers) ? headers : {},
    ignoreTls: r.ignore_tls === 1,
    deviceIds: Array.isArray(deviceIds) ? deviceIds.filter((x) => typeof x === "string") : [],
    repeatMax: Math.max(0, Number(r.repeat_max) || 0),
    enabled: r.enabled === 1,
    monitorEnabled: r.monitor_enabled === 1,
    monitorTargets: sanitizeMonitorTargets(monitorTargets),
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
  try { u = new URL(s); } catch { throw new Error("通知地址格式无效"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("只支持 http/https 通知地址");
  }
  return u.toString();
}

/** 规范化地址数组:跳过空行、去重,至少 1 个、最多 20 个。 */
export function normalizeNotifyUrls(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
  const out: string[] = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (!s) continue;
    const u = normalizeNotifyUrl(s);
    if (!out.includes(u)) out.push(u);
    if (out.length >= MAX_URLS) break;
  }
  if (out.length === 0) throw new Error("至少填写一个通知地址");
  return out;
}

export function isHomeAssistantWebhook(url: string): boolean {
  try { return new URL(url).pathname.includes("/api/webhook/"); } catch { return false; }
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

function flag(raw: unknown): boolean {
  return raw === true || raw === 1 || raw === "1" || raw === "true";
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
  const urls = normalizeNotifyUrls(input.urls !== undefined ? input.urls : input.url);
  const hook: NotifyHook = {
    id: uuidv4(),
    ownerUserId: ownerUserId || "",
    name: String(input.name ?? "").trim() || "通知 " + (listNotifyHooks().length + 1),
    type: detectNotifyType(urls, input.type),
    url: urls[0],
    urls,
    headers: sanitizeHeaders(input.headers),
    ignoreTls: flag(input.ignoreTls),
    deviceIds: sanitizeDeviceIds(input.deviceIds),
    repeatMax: sanitizeRepeatMax(input.repeatMax),
    enabled: input.enabled === undefined ? true : flag(input.enabled),
    monitorEnabled: flag(input.monitorEnabled),
    monitorTargets: sanitizeMonitorTargets(input.monitorTargets),
    createdAt: now,
    updatedAt: now,
  };
  sqlite.prepare(
    `INSERT INTO notify_hooks
     (id, owner_user_id, name, type, url, urls_json, headers_json, ignore_tls, device_ids_json, repeat_max,
      monitor_enabled, monitor_targets_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    hook.id, hook.ownerUserId, hook.name, hook.type, hook.url, JSON.stringify(hook.urls), JSON.stringify(hook.headers),
    hook.ignoreTls ? 1 : 0, JSON.stringify(hook.deviceIds), hook.repeatMax,
    hook.monitorEnabled ? 1 : 0, JSON.stringify(hook.monitorTargets), hook.enabled ? 1 : 0,
    hook.createdAt, hook.updatedAt,
  );
  log.info(`[notify] 新建通知: id=${hook.id} name=${hook.name} type=${hook.type} urls=${hook.urls.length} monitor=${hook.monitorEnabled} targets=${hook.monitorTargets.length}`);
  return hook;
}

export function updateNotifyHook(id: string, input: HookInput): NotifyHook | undefined {
  const cur = getNotifyHook(id);
  if (!cur) return undefined;
  let urls = cur.urls.length ? cur.urls : [cur.url];
  if (input.urls !== undefined) urls = normalizeNotifyUrls(input.urls);
  else if (input.url !== undefined) urls = [normalizeNotifyUrl(input.url)];
  const next: NotifyHook = {
    ...cur,
    name: input.name === undefined ? cur.name : (String(input.name).trim() || cur.name),
    type: input.type === undefined ? cur.type : sanitizeNotifyType(input.type),
    url: urls[0],
    urls,
    headers: input.headers === undefined ? cur.headers : sanitizeHeaders(input.headers),
    ignoreTls: input.ignoreTls === undefined ? cur.ignoreTls : flag(input.ignoreTls),
    deviceIds: input.deviceIds === undefined ? cur.deviceIds : sanitizeDeviceIds(input.deviceIds),
    repeatMax: input.repeatMax === undefined ? cur.repeatMax : sanitizeRepeatMax(input.repeatMax),
    enabled: input.enabled === undefined ? cur.enabled : flag(input.enabled),
    monitorEnabled: input.monitorEnabled === undefined ? cur.monitorEnabled : flag(input.monitorEnabled),
    monitorTargets: input.monitorTargets === undefined ? cur.monitorTargets : sanitizeMonitorTargets(input.monitorTargets),
    updatedAt: new Date().toISOString(),
  };
  sqlite.prepare(
    `UPDATE notify_hooks SET name=?, type=?, url=?, urls_json=?, headers_json=?, ignore_tls=?, device_ids_json=?,
       repeat_max=?, monitor_enabled=?, monitor_targets_json=?, enabled=?, updated_at=? WHERE id=?`,
  ).run(
    next.name, next.type, next.url, JSON.stringify(next.urls), JSON.stringify(next.headers), next.ignoreTls ? 1 : 0,
    JSON.stringify(next.deviceIds), next.repeatMax, next.monitorEnabled ? 1 : 0,
    JSON.stringify(next.monitorTargets), next.enabled ? 1 : 0, next.updatedAt, id,
  );
  return next;
}

export function deleteNotifyHook(id: string): boolean {
  dropQueue(id);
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
    url: String(r.url || ""),
    deviceId: String(r.device_id || ""),
    deviceName: String(r.device_name || ""),
    event: String(r.event || ""),
    ok: r.ok === 1,
    statusCode: Number(r.status_code) || 0,
    error: String(r.error || ""),
    responseBody: String(r.response_body || ""),
    category: String(r.category || ""),
    objectId: String(r.object_id || ""),
    objectName: String(r.object_name || ""),
    at: String(r.at || ""),
  }));
}

function recordDelivery(
  hookId: string,
  payload: MonitorPayload,
  url: string,
  res: Pick<SendResult, "ok" | "statusCode" | "errorCode" | "errorMessage" | "body">,
): void {
  const error = res.ok ? "" : [res.errorCode, res.errorMessage].filter(Boolean).join(": ");
  const obj = payload.object || payload.objects?.[0] || payload.devices?.[0];
  const objectId = obj?.id || (payload.scope === "all_devices" ? "ma-devices:all" : "");
  const objectName = obj?.name || (payload.scope === "all_devices" ? "全部 MA 设备" : "");
  sqlite.prepare(
    `INSERT INTO notify_deliveries
     (id, hook_id, url, device_id, device_name, event, ok, status_code, error, response_body,
      category, object_id, object_name, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    uuidv4(), hookId, url, objectId, objectName, payload.event, res.ok ? 1 : 0,
    res.statusCode || 0, redactText(error, 1000), String(res.body || "").slice(0, 4000),
    payload.category, objectId, objectName, new Date().toISOString(),
  );
  sqlite.prepare(
    `DELETE FROM notify_deliveries WHERE hook_id = ? AND rowid NOT IN
       (SELECT rowid FROM notify_deliveries WHERE hook_id = ? ORDER BY at DESC, rowid DESC LIMIT 20)`,
  ).run(hookId, hookId);
}

/** 构造监控报文(单对象与多设备合并两种形态;仅内部状态/测试展示用,对外只发 message 纯文本)。 */
export function buildMonitorPayload(
  hook: Pick<NotifyHook, "id" | "name">,
  event: MonitorEvent,
  category: MonitorCategory,
  status: "ok" | "error" | "unknown",
  message: string,
  opts: {
    object?: MonitorObjectRef;
    objects?: MonitorObjectRef[];
    devices?: MonitorObjectRef[];
    reason?: string;
    scope?: "all_devices";
    test?: boolean;
    at?: string;
  } = {},
): MonitorPayload {
  return {
    version: 1,
    source: "musicflow",
    event,
    category,
    ...(opts.test ? { test: true } : {}),
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.object ? { object: opts.object } : {}),
    ...(opts.objects ? { objects: opts.objects } : {}),
    ...(opts.devices ? { devices: opts.devices } : {}),
    status,
    ...(opts.reason ? { reason: redactText(opts.reason) } : {}),
    message: redactText(message, 500),
    notification: { id: hook.id, name: hook.name },
    at: opts.at || new Date().toISOString(),
  };
}

/** 所有对外通知统一携带的应用身份前缀。 */
export const NOTIFY_MESSAGE_PREFIX = "MusicFlow通知：";

/** 统一报文文案：单行纯文本 + 应用身份前缀（幂等，不重复加前缀）。 */
export function formatNotifyMessage(message: unknown): string {
  const body = String(message ?? "").replace(/[\r\n]+/g, " ").trim();
  if (!body) return NOTIFY_MESSAGE_PREFIX;
  return body.startsWith(NOTIFY_MESSAGE_PREFIX) ? body : `${NOTIFY_MESSAGE_PREFIX}${body}`;
}

/** 统一 POST 发送原始报文，返回完整请求/响应/错误信息。 */
function postNotifyRaw(
  url: string,
  headers: Record<string, string>,
  body: string,
  ignoreTls: boolean,
  timeoutMs: number,
): Promise<SendResult> {
  const u = new URL(url);
  const reqHeaders: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "User-Agent": "MusicFlow-Notify/2",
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
            if (size < 64 * 1024) { chunks.push(c); size += c.length; }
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

/** POST 纯文本单行短句(Content-Type: text/plain),返回完整请求/响应/错误信息。 */
export function postNotifyText(
  url: string,
  headers: Record<string, string>,
  message: string,
  ignoreTls: boolean,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<SendResult> {
  return postNotifyRaw(url, headers, formatNotifyMessage(message), ignoreTls, timeoutMs);
}

/** POST 企业微信群机器人 JSON 报文(msgtype:text),严格校验 errcode===0。 */
export async function postWecomBotText(
  url: string,
  message: string,
  ignoreTls = false,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<SendResult> {
  const body = JSON.stringify({ msgtype: "text", text: { content: formatNotifyMessage(message) } });
  const r = await postNotifyRaw(url, { "Content-Type": "application/json; charset=utf-8" }, body, ignoreTls, timeoutMs);
  if (!r.ok) return r;
  let parsed: any = null;
  try { parsed = JSON.parse(r.body); } catch { /* ignore */ }
  const code = parsed && typeof parsed === "object" ? Number(parsed.errcode) : NaN;
  if (!Number.isFinite(code) || code !== 0) {
    const invalid = !Number.isFinite(code);
    return {
      ...r,
      ok: false,
      errorCode: invalid ? "WECOM_INVALID_RESPONSE" : `WECOM_${code}`,
      errorMessage: invalid ? "企业微信响应格式无效" : String(parsed.errmsg || `企业微信返回错误 ${code}`),
    };
  }
  return r;
}

/** 按通知类型统一分派发送:所有类型共用同一句带身份前缀的纯文本。 */
export function sendToHook(
  hook: Pick<NotifyHook, "type" | "headers" | "ignoreTls">,
  url: string,
  message: string,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<SendResult> {
  return hook.type === "wecom_bot"
    ? postWecomBotText(url, message, hook.ignoreTls, timeoutMs)
    : postNotifyText(url, hook.headers, message, hook.ignoreTls, timeoutMs);
}

// ==================== 每通知按地址独立重试的发送队列 ====================
interface QueuedItem { payload: MonitorPayload; url: string; attempt: number; nextAt: number }
const queues = new Map<string, QueuedItem[]>();
const pumping = new Set<string>();

function dropQueue(hookId: string): void {
  queues.delete(hookId);
}

function hookUrls(hook: Pick<NotifyHook, "url" | "urls">): string[] {
  if (Array.isArray(hook.urls) && hook.urls.length) return hook.urls;
  return hook.url ? [hook.url] : [];
}

/** 入队监控告警;每条通知的每个地址独立发送/重试(30s×5),互不影响,队列上限 50 丢最旧。 */
export function enqueueMonitorPayload(
  hook: Pick<NotifyHook, "id" | "name" | "type" | "url" | "urls" | "headers" | "ignoreTls">,
  payload: MonitorPayload,
): void {
  const urls = hookUrls(hook);
  if (urls.length === 0) return;
  const q = queues.get(hook.id) || [];
  for (const url of urls) {
    if (q.length >= QUEUE_LIMIT) {
      const dropped = q.shift();
      log.warn(`[notify] 队列已满(${QUEUE_LIMIT}),丢弃最旧告警: hook=${hook.name} url=${dropped?.url} event=${dropped?.payload.event}`);
    }
    q.push({ payload, url, attempt: 0, nextAt: 0 });
  }
  queues.set(hook.id, q);
  void pumpQueue(hook);
}

function pumpQueue(
  hook: Pick<NotifyHook, "id" | "name" | "type" | "url" | "urls" | "headers" | "ignoreTls">,
): void {
  if (pumping.has(hook.id)) return;
  pumping.add(hook.id);
  const step = async () => {
    const q = queues.get(hook.id);
    if (!q || q.length === 0) { pumping.delete(hook.id); return; }
    const now = Date.now();
    const idx = q.findIndex((it) => it.nextAt <= now);
    if (idx < 0) {
      const nextAt = Math.min(...q.map((it) => it.nextAt));
      const t = setTimeout(() => {
        pumping.delete(hook.id);
        void pumpQueue(hook);
      }, Math.max(50, nextAt - now));
      t.unref?.();
      pumping.delete(hook.id);
      return;
    }
    const item = q.splice(idx, 1)[0];
    item.attempt += 1;
    const res = await sendToHook(hook, item.url, item.payload.message);
    recordDelivery(hook.id, item.payload, item.url, res);
    if (res.ok) {
      log.info(`[notify] 发送成功: hook=${hook.name} url=${item.url} event=${item.payload.event} category=${item.payload.category} status=${res.statusCode}`);
    } else {
      log.warn(`[notify] 发送失败: hook=${hook.name} url=${item.url} event=${item.payload.event} attempt=${item.attempt}/${MAX_ATTEMPTS} err=${res.errorCode || res.statusCode}: ${redactText(res.errorMessage)}`);
    }
    if (!res.ok && item.attempt < MAX_ATTEMPTS) {
      item.nextAt = Date.now() + RETRY_INTERVAL_MS;
      q.push(item);
    }
    void step();
  };
  void step();
}

// ==================== 逐对象测试连接 ====================
export interface MonitorTestRequest {
  hookId?: unknown;
  type?: unknown;
  url?: unknown;
  urls?: unknown;
  headers?: unknown;
  ignoreTls?: unknown;
  name?: unknown;
  targetId: unknown;
  /** 传 "ok" / "error" 时发送手动模拟成功/失败信号,不执行真实探测。 */
  simulate?: unknown;
}

export interface MonitorTestResponse {
  ok: boolean;
  payload?: MonitorPayload;
  /** 真正对外发送的带应用身份前缀的报文文本。 */
  sentMessage?: string;
  /** 逐地址发送结果(与请求 urls 顺序一致)。 */
  results?: SendResult[];
  /** 首个地址的发送结果(兼容字段)。 */
  result?: SendResult;
  details?: Array<{ id: string; name: string; status: string; reason: string }>;
  detected?: { homeAssistant: boolean; normalizedUrl: string; type?: NotifyType };
  error?: string;
}

function resolveTestHook(input: MonitorTestRequest): {
  notification: { id: string; name: string };
  type: NotifyType;
  urls: string[];
  headers: Record<string, string>;
  ignoreTls: boolean;
} {
  let saved: NotifyHook | undefined;
  if (input.hookId) {
    saved = getNotifyHook(String(input.hookId));
    if (!saved) throw new Error("通知通道不存在");
  }
  let urls: string[];
  if (input.urls !== undefined) {
    urls = normalizeNotifyUrls(input.urls);
  } else if (input.url !== undefined) {
    urls = [normalizeNotifyUrl(input.url)];
  } else if (saved) {
    urls = hookUrls(saved);
    if (urls.length === 0) throw new Error("通知地址不能为空");
  } else {
    throw new Error("通知地址不能为空");
  }
  const headers = input.headers !== undefined ? sanitizeHeaders(input.headers) : (saved?.headers || {});
  const ignoreTls = input.ignoreTls !== undefined ? flag(input.ignoreTls) : !!saved?.ignoreTls;
  return {
    notification: { id: saved?.id || "test", name: String(input.name || saved?.name || "测试通知") },
    type: input.type !== undefined ? sanitizeNotifyType(input.type) : (saved?.type ?? detectNotifyType(urls, undefined)),
    urls, headers, ignoreTls,
  };
}

async function sendPayloadToUrls(
  hook: { type: NotifyType; urls: string[]; headers: Record<string, string>; ignoreTls: boolean },
  payload: MonitorPayload,
): Promise<SendResult[]> {
  return Promise.all(hook.urls.map((url) => sendToHook(hook, url, payload.message)));
}

function maDeviceDisabled(d: MaDiscoveredDevice): boolean {
  if (d.kind === "airplay") return isAirPlayDeviceDisabled(d.deviceId);
  if (d.kind === "dlna") return isDlnaDeviceDisabled(d.deviceId);
  return false;
}

function maReadyForTest(): boolean {
  return isMaBackend() && !!getMaClient()?.connected && (getMaDeviceSync()?.lastSyncTime ?? 0) > 0;
}

function categoryOfTarget(targetId: string): MonitorCategory | null {
  if (targetId === "ma-devices:all" || targetId.startsWith("ma-device:")) return "ma_device";
  if (targetId.startsWith("source:")) return "source_plugin";
  if (targetId.startsWith("media:")) return "media_source";
  if (targetId === "ma:backend") return "ma_backend";
  if (targetId.startsWith("cookie:")) return "platform_credential";
  return null;
}

/** 逐对象独立测试连接:真实检查一次 + 向通知全部地址各发一条 monitor_test 短句(不进状态机/冷却/投递记录)。 */
export async function testMonitorTarget(input: MonitorTestRequest): Promise<MonitorTestResponse> {
  const simulate = input.simulate === "ok" || input.simulate === "error" ? input.simulate : null;
  if (input.simulate !== undefined && !simulate) throw new Error("模拟信号类型必须为 ok 或 error");
  if (simulate) return simulateMonitorTarget(input, simulate);
  const targetId = String(input.targetId ?? "").trim();
  if (!targetId) throw new Error("请选择要测试的监控对象");
  const hook = resolveTestHook(input);
  const detected = {
    homeAssistant: hook.type === "webhook" && isHomeAssistantWebhook(hook.urls[0]),
    normalizedUrl: hook.urls[0],
    type: hook.type,
  };
  const category = categoryOfTarget(targetId);
  if (!category) throw new Error("无效的监控对象 ID");

  // 完全禁用的单台设备:直接回「已禁用」,不投递假离线报文(与真实巡检同源)。
  if (targetId.startsWith("ma-device:")) {
    const devId = targetId.slice("ma-device:".length);
    const { disabledIds } = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], {
      isDisabled: maDeviceDisabled,
    });
    if (disabledIds.has(devId)) {
      return { ok: false, error: "设备已禁用，未发送测试报文", detected };
    }
  }

  // 设备类测试必须有 MA 连接,不发假的设备离线报文。
  if (category === "ma_device" && !maReadyForTest()) {
    return { ok: false, error: "MA 未连接/未配置，无法读取设备状态", detected };
  }

  let payload: MonitorPayload;
  const details: Array<{ id: string; name: string; status: string; reason: string }> = [];

  if (targetId === "ma-devices:all") {
    const devices = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], {
      isDisabled: maDeviceDisabled,
    }).active;
    if (devices.length === 0) {
      return { ok: false, error: "当前无 MA 设备", detected };
    }
    const results = await Promise.all(devices.map(async (d) => {
      const r = await checkMaDevice(d, d.id, d.name, { timeoutMs: 5000 });
      details.push({ id: r.id, name: r.name, status: r.health, reason: r.reason });
      return {
        id: r.id, name: r.name, status: (r.health === "ok" ? "ok" : "error") as "ok" | "error",
        ...(r.reason ? { reason: r.reason } : {}), scope: "device" as const,
      };
    }));
    const online = results.filter((r) => r.status === "ok").length;
    const offline = results.length - online;
    payload = buildMonitorPayload(hook.notification, "monitor_test", "ma_device", offline ? "error" : "ok",
      `MA 设备 测试：共 ${results.length} 台，在线 ${online}，离线 ${offline}`,
      { test: true, scope: "all_devices", devices: results, objects: results,
        reason: offline ? `${offline} 台设备离线` : undefined });
  } else {
    let r: CheckResult;
    if (category === "ma_device") {
      const devId = targetId.slice("ma-device:".length);
      const devices = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], { isDisabled: maDeviceDisabled }).active;
      const dev = devices.find((d) => d.id === devId) || null;
      r = await checkMaDevice(dev, devId, dev?.name || devId, { timeoutMs: 5000 });
    } else if (category === "source_plugin") {
      const pluginId = targetId.slice("source:".length);
      const p = listRegistered().find((x) => x.manifest.id === pluginId);
      r = p
        ? await checkSourcePlugin(pluginId, p.manifest.name, p.impl, 15_000)
        : { id: targetId, name: pluginId, category, health: "unconfigured", reason: "插件未启用或不存在" };
    } else if (category === "media_source") {
      const sourceId = targetId.slice("media:".length);
      const row = db.select().from(mediaSources).where(eq(mediaSources.id, sourceId)).get();
      r = row
        ? await checkMediaSource({ id: row.id, name: row.name, type: row.type, config: row.config || "{}" }, 8000)
        : { id: targetId, name: sourceId, category, health: "unconfigured", reason: "媒体源不存在" };
    } else if (category === "ma_backend") {
      r = await checkMaBackend();
    } else {
      r = checkPlatformCredential(targetId.slice("cookie:".length), readExpiredCredentialPlatforms());
    }
    details.push({ id: r.id, name: r.name, status: r.health, reason: r.reason });
    const status: "ok" | "error" | "unknown" = r.health === "ok" ? "ok" : r.health === "error" ? "error" : "unknown";
    const obj: MonitorObjectRef = {
      id: r.id, name: r.name, status,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(category === "ma_device" ? { scope: "device" } : {}),
    };
    payload = buildMonitorPayload(hook.notification, "monitor_test", category, status,
      monitorMessage("monitor_test", r, status),
      { test: true, object: obj, reason: r.reason });
  }

  const results = await sendPayloadToUrls(hook, payload);
  const ok = results.every((r) => r.ok);
  log.info(`[notify] 测试发送: target=${targetId} urls=${results.length} ok=${ok} results=${results.map((r) => `${r.request.url}:${r.ok ? "ok" : (r.errorCode || r.statusCode)}`).join(",")}`);
  return { ok, payload, sentMessage: formatNotifyMessage(payload.message), results, result: results[0], details, detected };
}

function simulatedNameOf(targetId: string, category: MonitorCategory): string {
  if (targetId === "ma-devices:all") return "全部 MA 设备";
  if (category === "ma_device") {
    const devId = targetId.slice("ma-device:".length);
    const devices = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], { isDisabled: maDeviceDisabled }).all;
    return devices.find((d) => d.id === devId)?.name || devId;
  }
  if (category === "source_plugin") {
    const pluginId = targetId.slice("source:".length);
    return listRegistered().find((x) => x.manifest.id === pluginId)?.manifest.name || pluginId;
  }
  if (category === "media_source") {
    const sourceId = targetId.slice("media:".length);
    return db.select().from(mediaSources).where(eq(mediaSources.id, sourceId)).get()?.name || sourceId;
  }
  if (category === "ma_backend") return "MA 后端";
  const platform = targetId.slice("cookie:".length);
  const label = PLATFORM_NAMES[platform];
  return label ? `${label}凭据` : platform;
}

/** 手动模拟成功/失败信号:与真实告警共用报文构造器(仅多 simulated=true 标记),不探测、不写投递记录/状态机。 */
async function simulateMonitorTarget(
  input: MonitorTestRequest,
  simulate: "ok" | "error",
): Promise<MonitorTestResponse> {
  const targetId = String(input.targetId ?? "").trim();
  if (!targetId) throw new Error("请选择要测试的监控对象");
  if (!isValidMonitorTargetId(targetId)) throw new Error("无效的监控对象 ID");
  const hook = resolveTestHook(input);
  const detected = {
    homeAssistant: hook.type === "webhook" && isHomeAssistantWebhook(hook.urls[0]),
    normalizedUrl: hook.urls[0],
    type: hook.type,
  };
  const category = categoryOfTarget(targetId);
  if (!category) throw new Error("无效的监控对象 ID");

  const event: "monitor_issue" | "monitor_recovered" = simulate === "ok" ? "monitor_recovered" : "monitor_issue";
  const status: "ok" | "error" = simulate;
  const details: Array<{ id: string; name: string; status: string; reason: string }> = [];
  let payload: MonitorPayload;

  if (targetId === "ma-devices:all") {
    const devices = aggregateMonitorDevices(getMaDeviceSync()?.currentDevices || [], { isDisabled: maDeviceDisabled }).active;
    const events: DeviceAlertEvent[] = devices.map((d) => ({
      id: `ma-device:${d.id}`, name: d.name, status, reason: "",
    }));
    if (events.length > 0) {
      payload = buildDeviceAlertPayload(hook.notification, events, { simulated: true });
      for (const e of events) details.push({ id: e.id, name: e.name, status: e.status, reason: "" });
    } else {
      // 无设备清单时按单对象口径发一条,文案仍沿用真实设备告警的「MA 设备 掉线/已恢复」。
      payload = buildSingleAlertPayload(hook.notification, {
        id: "ma-devices:all", name: "全部 MA 设备", category: "ma_device", health: status, reason: "",
      }, event, { simulated: true });
      details.push({ id: "ma-devices:all", name: "全部 MA 设备", status, reason: "" });
    }
  } else {
    const name = simulatedNameOf(targetId, category);
    payload = buildSingleAlertPayload(hook.notification, {
      id: targetId, name, category, health: status, reason: "",
    }, event, { simulated: true });
    details.push({ id: targetId, name, status, reason: "" });
  }

  const results = await sendPayloadToUrls(hook, payload);
  const ok = results.every((r) => r.ok);
  log.info(`[notify] 模拟信号发送: target=${targetId} simulate=${simulate} urls=${results.length} ok=${ok} results=${results.map((r) => `${r.request.url}:${r.ok ? "ok" : (r.errorCode || r.statusCode)}`).join(",")}`);
  return { ok, payload, sentMessage: formatNotifyMessage(payload.message), results, result: results[0], details, detected };
}
