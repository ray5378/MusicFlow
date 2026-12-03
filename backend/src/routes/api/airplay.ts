// 自动生成 —— 由 index.ts 物理拆分而来（airplay 域，9 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  apiErrorStatus,
  PERM,
  adminMiddleware,
  apiError,
  canUseRenderer,
  castToAirPlayDevice,
  db,
  deleteAirPlayDeviceRecord,
  deviceQueues,
  eq,
  getAirPlayPeerStatus,
  getDlnaBaseUrl,
  getEventManager,
  getPeerManager,
  getQueueController,
  getQueueManager,
  isAirPlayEnabled,
  listAirPlayDevices,
  permMiddleware,
  rendererGrantParamMiddleware,
  rescanAirPlayDevices,
  setAirPlayAlias,
  setAirPlayDisabled,
  stopAirPlaySession,
} from "./shared.js";
import {
  notifyDeviceDisabled,
  notifyDeviceEnabled,
  notifyPlayerRemoved,
} from "../../services/player/rendererLifecycle.js";
// AP2 PIN 配对:直接引服务模块(shared.ts 只做转发,新出口不必再绕一层)。
import {
  isValidAirPlayPin,
  isAirPlayHiresEligible,
  pairAirPlayDevice,
  type AirPlayPairErrorCode,
} from "../../services/airplay/control.js";
import { setAirPlayHires } from "../../services/airplay/hiresPref.js";
// [C-14/O-03] 按设备 AP2 抖动缓冲深度：设备配置写 airplay_device_state(与音量同表)。
import {
  getAirPlayVolumeState,
  saveAirPlayVolumeState,
} from "../../services/airplay/deviceState.js";
import { setAirPlayEncryptionMode } from "../../services/airplay/encryptionPref.js";
import { setAirPlayRaopPassword } from "../../services/airplay/raopPasswordPref.js";
import { setAirPlayStreamingMode } from "../../services/airplay/streamingPref.js";

/** 配对失败码 → HTTP 状态(用户可读懂的分类:入参/超时/落库/上游)。 */
const AP2_PAIR_HTTP_STATUS: Record<AirPlayPairErrorCode, 400 | 500 | 502 | 504> = {
  "ap2-unsupported": 400, // 设备不支持 AP2(或设备不存在):重试无用,属入参/前置条件错误
  "ap2-pin": 400,         // PIN 错:让用户重新输入
  "ap2-timeout": 504,     // 设备没进配对态 / 不响应:超时
  "ap2-persist": 500,     // 配对通过但凭据写库失败:服务端存储问题
  "ap2-fail": 502,        // 协议/网络失败(上游设备)
};

/** 配对失败码 → 统一错误体里的业务码。 */
const AP2_PAIR_BODY_CODE: Record<AirPlayPairErrorCode, BusinessErrorCode> = {
  "ap2-unsupported": BusinessErrorCode.INVALID_PARAM,
  "ap2-pin": BusinessErrorCode.INVALID_PARAM,
  "ap2-timeout": BusinessErrorCode.UNAVAILABLE,
  "ap2-persist": BusinessErrorCode.INTERNAL,
  "ap2-fail": BusinessErrorCode.UPSTREAM_ERROR,
};

export function registerAirplay(app: Hono): void {
app.use("/v1/airplay/devices/:deviceId/*", rendererGrantParamMiddleware("airplay"));

// List discovered DLNA renderers (refreshes cache if stale).
// 设备列表按用户授权过滤:管理员返回全部(管理/授权 UI 需要);普通用户只见
// 自己「可控制的设备」(renderer.use + dlna:<id> 授权),避免播放器页泄露全部
// 设备。与 /v1/peers 的 filterPeersByAccess 语义一致。

app.use("/v1/airplay/*", async (c, next) => {
  if (!isAirPlayEnabled()) {
    return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.airplay.disabled"), 409);
  }
  await next();
});

app.get("/v1/airplay/devices", (c) => {
  const user = c.get("user");
  // 与 DLNA 一致:管理员返回全部;普通用户只见自己授权可控的设备(airplay:<id>)。
  // **刻意不拆端点**:未配对的 AP2 设备也出现在同一份列表里(带 ap2Capable=false /
  // ap2Paired=false),否则用户在播放器页看不到设备、也就无从发起配对。
  // ⚠️ 前端「可选择播放器」下拉与群组成员候选**必须**过滤 `selectable === true`
  // (未配对的 AP2 设备可显示但不可选);判据唯一出处 = control.ts::selectableOf。
  let devices = listAirPlayDevices();
  if (user && !user.isAdmin) {
    devices = devices.filter((d) => !d.disabled && canUseRenderer(user.id, false, `airplay:${d.id}`));
  }
  return c.json({ devices });
});

// 主动重扫 AirPlay 设备:立刻重发一次 mDNS(_raop._tcp) 查询,把刚上电、常驻 browser
// 还没捞到的接收端捞进来。与 `POST /v1/dlna/scan` 对齐 —— 两个区块的「扫描」按钮因此
// 语义一致(都真的去发现设备,而不是只重拉一次列表)。
// 播放控制能力:renderer.use。

app.post("/v1/airplay/scan", permMiddleware(PERM.RENDERER_USE), async (c) => {
  const user = c.get("user");
  await rescanAirPlayDevices();
  let devices = listAirPlayDevices();
  if (user && !user.isAdmin) {
    devices = devices.filter((d) => !d.disabled && canUseRenderer(user.id, false, `airplay:${d.id}`));
  }
  return c.json({ devices });
});

// 重命名 AirPlay 设备(自定义显示名 alias)。Body: { alias } — 空串恢复原始名。
// alias 会同步到播放控件 / HA 卡片显示(peer.name = alias || name)。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  if (alias.length > 50) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.nameTooLong"), 400);
  const dev = setAirPlayAlias(deviceId, alias);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  return c.json({ success: true, device: { id: dev.id, alias: dev.alias || "" } });
});

// [C-14/O-03] 设置某台 AP2 设备的抖动缓冲深度(buffer_depth)。
// Body: { latencyMs } —— 0 = 自动(回落 env/AP2_DEFAULT_LATENCY_FRAMES)；
// 250–3000 = 声明给接收端的 latencyMin(与 MA buffer_depth 同量级)。
// 与 alias 分开成端点：避免「只改缓冲」时把 alias 误清零。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/ap2-latency", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const raw = Number((body as any)?.latencyMs);
  const valid = Number.isFinite(raw) && raw >= 0 &&
    (Math.round(raw) === 0 || (raw >= 250 && raw <= 3000));
  if (!valid) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "AP2 缓冲深度必须是 0（自动）或 250–3000ms"), 400);
  }
  const dev = listAirPlayDevices().find((d: any) => d.id === deviceId);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  const latencyMs = Math.round(raw);
  saveAirPlayVolumeState(deviceId, { ap2LatencyMs: latencyMs });
  return c.json({
    success: true,
    device: {
      id: dev.id,
      ap2LatencyMs: getAirPlayVolumeState(deviceId)?.ap2LatencyMs ?? 0,
    },
  });
});

// [P2 D03] 按设备 RAOP 加密模式。
// Body: { mode: "auto" | "on" | "off" }
//   auto = 沿 TXT `et` 判定(旧行为);on = 强制 RSA/AES;off = 强制明文(排障)。
// 仅对 RAOP 出口生效(AP2 自带加密协商,不受影响)。设置在**下一次 RECORD**
// (新播放/重连/重建)生效;暖复用不拆当前会话。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/encryption", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const mode = (body as any)?.mode;
  if (mode !== "auto" && mode !== "on" && mode !== "off") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "encryption 必须是 auto/on/off"), 400);
  }
  const dev = listAirPlayDevices().find((d: any) => d.id === deviceId);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  setAirPlayEncryptionMode(deviceId, mode);
  return c.json({ success: true, device: { id: dev.id, encryption: mode } });
});

// [B08] 按设备 AirPlay 访问密码(TXT `pw=true` 的设备必需)。
// Body: { password: string } —— 空串 = 清除(恢复「未配置」状态)。
// 设置仅用于 RAOP 握手的 401 Digest 认证;下一次建桥/重连生效。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/raop-password", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const password = (body as any)?.password;
  if (typeof password !== "string") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "password 必须是字符串"), 400);
  }
  const dev = listAirPlayDevices().find((d: any) => d.id === deviceId);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  setAirPlayRaopPassword(deviceId, password);
  return c.json({
    success: true,
    device: {
      id: dev.id,
      passwordRequired: dev.passwordRequired,
      passwordConfigured: password.trim().length > 0,
    },
  });
});

// [P2 C02/C03] 按设备桥协议偏好:auto / raop / ap2-realtime / ap2-compat。
//   auto = 既有判据(AP2 能力 + 已配对 ⇒ realtime,否则 raop);强制值用于排障与个例。
//   ap2-realtime 需设备具备 AP2 能力、非 AP2-only 且已配对,否则写入无意义 ⇒ 400。
//   ap2-compat = AP2 的 RAOP 兼容流(RAOP 传输 + et∋4 时 auth-setup),无额外前提。
// 设置在**下一次建桥/重连**生效;当前会话不因切换而重建。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/streaming-mode", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const mode = (body as any)?.mode;
  if (mode !== "auto" && mode !== "raop" && mode !== "ap2-realtime" && mode !== "ap2-compat") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "streaming mode 必须是 auto/raop/ap2-realtime/ap2-compat"), 400);
  }
  const dev = listAirPlayDevices().find((d: any) => d.id === deviceId);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  if (mode === "ap2-realtime" && (!dev.ap2Capable || dev.ap2Only || !dev.ap2Paired)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "该设备不支持 AP2 realtime(需 AP2 能力、非 AP2-only 且已配对)"), 400);
  }
  setAirPlayStreamingMode(deviceId, mode);
  return c.json({ success: true, device: { id: dev.id, streamingMode: mode } });
});

// [C04 后续] 按设备 24bit hires 开关(桥 PCM s16le → s24le)。
// Body: { enabled: boolean } —— 仅 AP2 realtime(AP2 能力 + 已配对)可开启;
// 其它设备开启返回 400(关闭始终允许,用于清掉历史值)。
// 设置在**下一次建桥/重连**生效;当前桥不因切换而重建。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/hires", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const enabled = (body as any)?.enabled;
  if (typeof enabled !== "boolean") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "hires 必须是 boolean"), 400);
  }
  const dev = listAirPlayDevices().find((d: any) => d.id === deviceId);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  const supported = isAirPlayHiresEligible(deviceId);
  if (enabled && !supported) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "该设备不支持 24bit hires(需 AP2 realtime 且已配对)"), 400);
  }
  setAirPlayHires(deviceId, enabled);
  return c.json({ success: true, device: { id: dev.id, hires: enabled, hiresSupported: supported } });
});

// 删除 AirPlay 设备(通常删除离线的)。同时清理:设备队列、peer、DB 记录。
// 管理播放器能力:renderer.manage。

app.delete("/v1/airplay/devices/:deviceId", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  // 1. 停止并清空设备队列(如果有),并删除持久化队列行。
  try { getQueueController().clear(deviceId); } catch { /* ignore */ }
  db.delete(deviceQueues).where(eq(deviceQueues.deviceId, deviceId)).run();
  // 2. 移除 peer(播放控件 / HA 卡片不再出现)。
  getPeerManager().removeAirPlayPeer(deviceId);
  // 3. 停止活动会话。
  try { await stopAirPlaySession(deviceId); } catch { /* ignore */ }
  // 4. 删除缓存 + DB 记录。
  const existed = deleteAirPlayDeviceRecord(deviceId);
  if (!existed) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  // 阶段 5.4:通知 provider 释放该设备的播放器/会话(未实现 = 零调用)。
  notifyPlayerRemoved("airplay", deviceId);
  return c.json({ success: true });
});

// 禁用/启用 AirPlay 设备。禁用后:从所有流转播放的入口消失(peer 移除)、
// 停止播放并清空队列、不可投屏;启用则恢复。
// 管理播放器能力:renderer.manage。

app.put("/v1/airplay/devices/:deviceId/disabled", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({}));
  const disabled = !!body.disabled;
  if (disabled) {
    // 1. 停止并清空设备队列(如果有),并删除持久化队列行。
    try { getQueueController().clear(deviceId); } catch { /* ignore */ }
    db.delete(deviceQueues).where(eq(deviceQueues.deviceId, deviceId)).run();
    // 2. 停止活动会话。
    try { await stopAirPlaySession(deviceId); } catch { /* ignore */ }
  }
  const dev = setAirPlayDisabled(deviceId, disabled);
  if (!dev) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.deviceNotFound"), 404);
  // 阶段 5.4:设备启用/停用各通知 provider 一次(未实现 = 零调用)。
  if (disabled) notifyDeviceDisabled("airplay", deviceId);
  else notifyDeviceEnabled("airplay", deviceId);
  // 3. 立即同步 AirPlay peer 列表(与 DLNA 禁用一致:禁用→移除 peer 并推
  //    peer_unavailable;启用→重新注册),否则隐藏的设备会一直留在 HA 卡片/切换器。
  getPeerManager().reconcileAirPlayPeers();
  // 4. 广播设备列表变化(WS → 卡片/Web 刷新)。
  getEventManager().emitDeviceListChanged(listAirPlayDevices().length);
  return c.json({ success: true, disabled, device: { id: dev.id, disabled: !!dev.disabled } });
});

// AP2 PIN 配对(播放器页「配对」按钮的唯一后端入口)。
//
// 为什么需要它:未配对的 AP2 设备**不得进组、不得出现在可选择播放器**(用户规则 1),
// 但设备本身仍留在设备列表里(带 ap2Paired=false),用户在这里输入设备屏幕上显示的
// 4 位码完成 HAP pair-setup,凭据落库后该设备才变 selectable。
//
// 权限:与重命名/禁用/删除一致 —— 管理播放器能力 renderer.manage(配对属设备管理动作)。
// body: { pin: "1234" } —— 非 4 位数字直接 400,不进入配对流程。
// 失败映射:ap2-unsupported/ap2-pin → 400、ap2-timeout → 504、ap2-persist → 500、
//           ap2-fail → 502;文案可直接展示(见 AP2_PAIR_MESSAGES)。
// 失败体额外带 `ap2Code: <AirPlayPairErrorCode>`(见下方 return 处注释)。
// 成功:200 { ok:true, ap2Paired:true } —— **不自动起播**。

app.post("/v1/airplay/devices/:deviceId/pair", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const deviceId = c.req.param("deviceId")!;
  const body = await c.req.json().catch(() => ({} as any));
  const rawPin = (body as any)?.pin;
  // 兼容前端直接传数字(1234):统一成字符串再校验,避免「能看见但填不进去」。
  const pin = typeof rawPin === "string" ? rawPin.trim() : typeof rawPin === "number" ? String(rawPin) : "";
  if (!isValidAirPlayPin(pin)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "PIN 必须是设备屏幕上显示的 4 位数字"), 400);
  }
  const result = await pairAirPlayDevice(deviceId, pin);
  if (result.ok) {
    return c.json({ ok: true, ap2Paired: true }, 200);
  }
  // `ap2Code` 是**纯增量**字段(不改 HTTP 状态映射、不改 error 文案):
  //   - `code` 只有 INVALID_PARAM 一档同时覆盖 ap2-pin 与 ap2-unsupported,前端
  //     光看它分不清「验证码填错(可重试)」和「这台设备根本不支持 AP2(重试无用)」;
  //   - `error` 文案由 apiError 按请求语言(x-mf-lang)本地化,前端不能拿它做分支。
  // 前端读 `body.ap2Code` 决定交互(重新输入 PIN / 隐藏配对入口 / 提示稍后重试)。
  return c.json(
    { ...apiError(AP2_PAIR_BODY_CODE[result.code], result.message), ap2Code: result.code },
    AP2_PAIR_HTTP_STATUS[result.code],
  );
});

app.get("/v1/airplay/active", (c) => {
  const active = getQueueManager().activeDevices().map((a) => ({
    deviceId: a.deviceId,
    snapshot: { ...a.snapshot, currentMedia: getAirPlayPeerStatus(a.deviceId).media },
  }));
  return c.json({ active });
});

app.post("/v1/airplay/cast", async (c) => {
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  const { songId, deviceId } = body as any;
  if (!songId || !deviceId) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsSongIdAndDeviceId"), 400);
  if (!canUseRenderer(user?.id ?? "", !!user?.isAdmin, `airplay:${deviceId}`)) {
    return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.renderer.controlForbidden"), 403);
  }
  try {
    await castToAirPlayDevice({
      songId, deviceId,
      baseUrl: getDlnaBaseUrl(c),
    });
    return c.json({ success: true, message: "已投放到 AirPlay 设备" });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.cast.airplayFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// ==================== Sendspin 客户端与配对管理 ====================
//
// - clients:在线连接一览(配对态/批准态/legacy 标记,供前端设备页)
// - pairing/*:三种配对法的服务端编排(static/dynamic 码输入、pairing token、取消)
// - approve/unpair:未配对批准管理与配对解除
// 配对与审批属管理操作,统一 adminMiddleware;clients 列表沿用全局登录鉴权。
}
