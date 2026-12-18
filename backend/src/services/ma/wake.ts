// ==================== MA 唤醒窗口（`musicflow/wake`）====================
//
// 背景（2026-12-08 240 真机实测，完整证据链见 mf-ma/ma_host.py 同名注释）：
//   sendspin  aiosendspin `_dial()` 的 `retry_initial_connection` 默认 False
//             （server.py:695/1669）⇒ 设备上电时那次首连失败后拨号任务直接结束；
//             而 URL 已写进 `_mdns_client_urls`、`_mdns_missing_clients` 已 pop
//             ⇒ `_mdns_requery` 的守卫（1597 附近）当场失效，重扫也永久停摆。
//             实测量：mDNS 播报后 MA 6 分钟零动作，最后是被"曲末自动切歌"救回来的。
//   dlna      `poll()` 在 `device is None` 且 `force_poll=False` 时直接 return
//             （player.py:366-370），available 只能靠 300s 的 SSDP 周期翻
//             （controller.py:46）。实测上电 → 3 分 52 秒才 true，全程零日志。
//   airplay   协议子播放器 `available` 恒 true（player.py:137），掉电不翻转，
//             mDNS 的 `Removed` 对未注册的协议播放器是空操作 ⇒ MA 连"需要重连"
//             都不知道。实测上电后 3 分钟零日志。
//   ⇒ 三个协议都缺同一个外部信号：「音流来了，现在就去把设备找回来」。
//
// 分工（契约见 shim 的 `mf_wake`）：
//   MF（本文件）  音流触发时开窗（`ttl_s=180`）；设备出现在 `players/all` 且
//                 available 时发 `ttl_s=0` 提前关窗 —— 省掉后续几轮拨号/SSDP。
//   shim          窗口内固定 5s 节拍拨一次，命中自停、到点自停。
//                 **节拍刻意不放在 MF**：MF 崩了/重启也不会把 MA 留在无限重拨状态。
//
// 兼容：命令由 mf-ma shim 用 `MusicAssistant.register_api_command` 注册。旧镜像没有
// 这个命令 ⇒ `MaApiError code=12`，记一条 warn 后永久降级，绝不因此影响播放。
import { createLogger } from "../../utils/logger.js";
import { MaApiError, type MaApiClient } from "./client.js";
import { getMaClient, getMaDeviceSync } from "./runtime.js";

const log = createLogger("MA-Wake");

export type MaWakeKind = "airplay" | "dlna" | "sendspin";

/** shim 注册的命令名（`mass.register_api_command(WAKE_COMMAND, ...)`）。 */
export const WAKE_COMMAND = "musicflow/wake";

/** 与 shim `WAKE_MAX_TTL_S = 180` 对齐（超长会被 shim 截断，不报错）。 */
const STREAM_TTL_S = 180;
/** AirPlay 的 `available` 不可信 ⇒ 起播时无条件探一次（mDNS 定向查询 + TCP 探活，
 *  在线时实测 2ms 命中即停）。按设备 60s 节流，避免连播时每首一次查询。 */
const AIRPLAY_PROBE_TTL_S = 30;
const AIRPLAY_PROBE_MIN_MS = 60_000;
/** 「重新扫描」的窗口：设备真不在时 shim 会按 5s 节拍连拨 30s，够它发现/上报。 */
const SCAN_TTL_S = 30;
/** 音流等待阶段的成员唤醒窗：与扫描同宽（30s），到期由等待循环下一轮重开。 */
const FLOW_WAIT_TTL_S = 30;
/** 扫描时逐台开窗的上限（airplay/sendspin）。dlna 是 provider 级 SSDP，只开一个。 */
const SCAN_MAX_TARGETS = 8;
/** 异常路径兜底：同时等待上线的目标数上限（正常只有个位数）。 */
const MAX_WINDOWS = 32;

interface WakeWindow {
  kind: MaWakeKind;
  target: string;
  deadlineAt: number;
}

/** 设备台账里本模块关心的字段（不 import devices.ts，避免装配层反向依赖）。 */
export interface MaWakeDeviceView {
  kind: string;
  maPlayerId: string;
  available: boolean;
  /** 协议子播放器 id（AirPlay `ap...` / Sendspin client id）；Sendspin 唤醒窗的
   *  target 是它（shim 的 get_client_url 只认 client id / ws URL），关窗匹配时要用。 */
  protocolId?: string;
  /** 归一后的旧栈设备 id（Sendspin 即 client id）。 */
  deviceId?: string;
}

const windows = new Map<string, WakeWindow>();
const probedAt = new Map<string, number>();
let unsupported = false;

function keyOf(kind: MaWakeKind, target: string): string {
  return `${kind}:${target}`;
}

/** 诊断/测试：当前还在等的窗口。 */
export function activeMaWakes(): Array<{ kind: MaWakeKind; target: string; ttlS: number }> {
  const now = Date.now();
  return Array.from(windows.values())
    .filter((w) => w.deadlineAt > now)
    .map((w) => ({
      kind: w.kind,
      target: w.target,
      ttlS: Math.round((w.deadlineAt - now) / 1000),
    }));
}

/** 旧 shim 没有该命令时置位，之后所有调用静默跳过。 */
export function isMaWakeUnsupported(): boolean {
  return unsupported;
}

/** 停 MA 运行时 / 测试复位。只清本地登记：shim 侧窗口按自身 TTL 到期收回，
 *  连接已断时也发不出 `ttl_s=0`，不必假装成功。
 *  `unsupported` 一并复位：热重连时 MA 可能已换成带唤醒命令的新镜像。 */
export function resetMaWakes(): void {
  windows.clear();
  probedAt.clear();
  unsupported = false;
}

function isUnsupportedError(err: unknown): boolean {
  if (!(err instanceof MaApiError)) return false;
  if (err.code === 12 || err.code === "12") return true;
  return /invalid or unsupported command|unknown command/i.test(err.message);
}

/** 下发一次窗口指令（ttlS>0 开窗/续期，ttlS=0 关窗）。失败一律吞掉：
 *  唤醒是"锦上添花"，绝不能让播放路径 500。 */
async function pushWindow(
  client: MaApiClient,
  kind: MaWakeKind,
  target: string,
  ttlS: number,
): Promise<boolean> {
  if (unsupported) return false;
  try {
    const result = await client.command<{ ok?: boolean; error?: string }>(WAKE_COMMAND, {
      proto: kind,
      target,
      ttl_s: ttlS,
    });
    if (result && result.ok === false) {
      log.warn("唤醒窗口指令被拒", { kind, target, ttlS, reason: result.error ?? "" });
      return false;
    }
    return true;
  } catch (err) {
    if (isUnsupportedError(err)) {
      unsupported = true;
      log.warn("MA shim 未提供唤醒命令（mf-ma 镜像过旧），本次起禁用唤醒窗口", {
        command: WAKE_COMMAND,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    log.debug("唤醒窗口指令失败", {
      kind,
      target,
      ttlS,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** 开窗（已在拨的目标不重复下发）。`trigger` 只用于日志归因。 */
async function openWindow(
  kind: MaWakeKind,
  target: string,
  ttlS: number,
  trigger: "stream" | "scan" | "flow",
): Promise<boolean> {
  if (unsupported) return false;
  const wanted = String(target || "").trim();
  if (!wanted) return false;
  const client = getMaClient();
  if (!client) return false;

  const key = keyOf(kind, wanted);
  const now = Date.now();
  const existing = windows.get(key);
  if (existing && existing.deadlineAt > now) return true;

  if (!(await pushWindow(client, kind, wanted, ttlS))) return false;
  windows.set(key, { kind, target: wanted, deadlineAt: now + ttlS * 1000 });
  // 上限兜底：极端情况下（大量设备同时掉线）挤掉最早的登记，shim 侧仍会到点自停。
  while (windows.size > MAX_WINDOWS) {
    const oldest = windows.keys().next().value;
    if (!oldest) break;
    windows.delete(oldest);
  }
  log.info("唤醒窗口已开启", { kind, target: wanted, ttlS, trigger });
  return true;
}

/**
 * 音流触发点：为某个 MA 播放器开一个唤醒窗口。
 *
 * `target` 传 **MA player id**（universal player 的 `up...` 或协议子播放器的
 * `ap...` / `uuid:...` / sendspin client id）——shim 会按 `protocol_parent_id`
 * 自己找协议子播放器，MF 不需要知道子 id。
 *
 * `probe=true` 用于 AirPlay：`available` 恒 true 不可信，起播时无条件探一次。
 * 返回是否真的开了窗口（诊断用，调用方忽略即可）。
 */
export async function wakeOnStreamStart(
  kind: MaWakeKind,
  target: string,
  options: { probe?: boolean } = {},
): Promise<boolean> {
  if (unsupported) return false;
  const wanted = String(target || "").trim();
  if (!wanted) return false;

  if (options.probe === true) {
    const key = keyOf(kind, wanted);
    const now = Date.now();
    const last = probedAt.get(key) ?? 0;
    if (now - last < AIRPLAY_PROBE_MIN_MS) return false;
    probedAt.set(key, now);
    return openWindow(kind, wanted, AIRPLAY_PROBE_TTL_S, "stream");
  }

  // MA 已认为这台设备在线 ⇒ 走原生链路，不掺和（省掉无谓的定向查询/重拨）。
  const view = getMaDeviceSync()?.currentDevices?.find(
    (d) => d.kind === kind && d.maPlayerId === wanted,
  );
  if (view?.available) return false;
  return openWindow(kind, wanted, STREAM_TTL_S, "stream");
}

/** 音流等待阶段的成员保活唤醒窗：30s 一窗，活跃期内幂等（同一窗口不重复下发），
 *  到期后由等待循环下一轮重开 —— 直到设备上线（syncMaWakes 会发 ttl_s=0 提前关窗）
 *  或音流超时。
 *
 *  与 wakeOnStreamStart 的区别：
 *  - **不走 60s 探测节流**：等待循环要持续覆盖「设备 40s 后才上电」的场景，60s 节流
 *    会让 30s 窗口到期后空窗 30s；
 *  - AirPlay 无论快照 available 与否都开窗（`available` 恒 true 不可信，必须定向探活）；
 *  - Sendspin 按协议侧 client id 开窗（shim 的 `get_client_url` 只认 client id /
 *    ws URL，传 universal `up...` 会被 shim 判「无法解析」直接关窗），快照已在线时跳过。
 */
export async function wakeOnFlowWait(kind: MaWakeKind, target: string): Promise<boolean> {
  if (unsupported) return false;
  const wanted = String(target || "").trim();
  if (!wanted) return false;
  if (kind !== "airplay") {
    const view = getMaDeviceSync()?.currentDevices?.find(
      (d) =>
        d.kind === kind &&
        (d.maPlayerId === wanted || d.protocolId === wanted || d.deviceId === wanted),
    );
    if (view?.available) return false;
  }
  return openWindow(kind, wanted, FLOW_WAIT_TTL_S, "flow");
}

/**
 * 播放器页「重新扫描」：让 MA 真的去发现一次，而不是只重拉本地台账。
 *
 * - dlna：shim 的 tick 是 provider 级 SSDP（`run_provider_discovery`），开一个代表
 *   窗口就覆盖全部设备；多开只会让 5s 节拍重复发 M-SEARCH。
 * - airplay：定向查询是逐设备的（mDNS 定向查询 + TCP 探活），逐台开。
 * - sendspin：每个 client 一条拨号，逐台开。
 *
 * 返回开出的窗口数（0 = 旧 shim 或 MA 未连接，调用方退回只拉台账）。
 */
export async function wakeOnScan(kind: MaWakeKind, ttlS = SCAN_TTL_S): Promise<number> {
  if (unsupported) return 0;
  const devices = getMaDeviceSync()?.currentDevices ?? [];
  const targets = Array.from(
    new Set(devices.filter((d) => d.kind === kind).map((d) => d.maPlayerId).filter(Boolean)),
  );
  if (targets.length === 0) return 0;
  const picked = kind === "dlna" ? targets.slice(0, 1) : targets.slice(0, SCAN_MAX_TARGETS);
  let opened = 0;
  for (const target of picked) {
    if (await openWindow(kind, target, ttlS, "scan")) opened += 1;
  }
  return opened;
}

/**
 * 扫描后的观察窗口：shim 的第一拍是立即执行的（SSDP 一轮约 4s，airplay 约 1.5s），
 * 轮询台账直到数量变化或超时 —— 有变化说明发现了新设备，不必让按钮一直转。
 * `countNow` 由调用方给（各协议自己的内存表长度）。
 */
export async function waitForScanResult(
  countNow: () => number,
  timeoutMs = 5000,
  stepMs = 1000,
): Promise<number> {
  const base = countNow();
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, stepMs));
    await getMaDeviceSync()?.syncNow();
    const now = countNow();
    if (now !== base) return now;
  }
  return countNow();
}

/**
 * 播放器页「扫描」的统一入口：开窗 → 轮询台账（最多 5s，有新设备就提前返回）。
 * 旧 shim（无唤醒命令）或台账为空时退回老行为：只重拉一次台账。
 */
export async function rescanWithWake(
  kind: MaWakeKind,
  countNow: () => number,
  timeoutMs = 5000,
): Promise<number> {
  const opened = await wakeOnScan(kind);
  if (opened === 0) {
    await getMaDeviceSync()?.syncNow();
    return countNow();
  }
  return waitForScanResult(countNow, timeoutMs);
}

/**
 * 设备台账每次对账后调用：目标重新出现在 `players/all` 且 available ⇒ 提前关窗。
 * 到期的登记只做本地清理（shim 自己也会到点收回拨号任务）。
 */
export function syncMaWakes(devices: readonly MaWakeDeviceView[]): void {
  if (windows.size === 0) return;
  const now = Date.now();
  for (const [key, win] of Array.from(windows)) {
    if (win.deadlineAt <= now) {
      windows.delete(key);
      continue;
    }
    const online = devices.some(
      (d) =>
        d.kind === win.kind &&
        d.available &&
        (d.maPlayerId === win.target || d.protocolId === win.target || d.deviceId === win.target),
    );
    if (!online) continue;
    windows.delete(key);
    void closeWindow(win);
  }
}

async function closeWindow(win: WakeWindow): Promise<void> {
  const client = getMaClient();
  if (!client) return;
  if (!(await pushWindow(client, win.kind, win.target, 0))) return;
  log.info("设备已上线，唤醒窗口提前关闭", { kind: win.kind, target: win.target });
}
