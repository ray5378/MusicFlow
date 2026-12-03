/** [P1-07] 被其他发送者接管(receiver closed / 拒绝会话)的识别。
 *
 * 对标 MA:cliairplay `[STATUS] receiver_closed` ⇒ `_yield_to_other_sender()`,
 * **不重连、不抢回**,从组/桥退出(stream_session.py 6.9 / 15.8)。
 *
 * 自研客户端拿不到 cliairplay 的 receiver_closed 事件,能拿到的硬证据是:
 *  ① RTSP 状态码:403 Forbidden(接收端已归属另一个控制端;Apple 系常见)、
 *     470 Connection Authorization Required(设备侧已清掉本会话授权);
 *  ② 文本:某些实现会直接上报 "receiver_closed"/"taken over"。
 * 其余 4xx(400/404/405)是本端请求问题、408/5xx/超时是设备故障、453(带宽不足)是
 * 瞬时拥塞 —— 都**不算**接管,不能因此放弃本流。
 */

/** 判为「接管/拒绝」的 RTSP 状态码。 */
export const TAKEOVER_RTSP_STATUSES: ReadonlySet<number> = new Set([403, 470]);

/** 文本判据(兼容不同实现的上报口径)。 */
const TAKEOVER_TEXT = /receiver[\s_-]*(?:closed|taken[\s_-]*over)|taken[\s_-]*over|another\s+(?:sender|controller)/i;

/** 错误 → 是否属于「被接管/被拒绝」类(应 yield,不自动重连)。 */
export function isReceiverTakeoverError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  const e = err as { status?: unknown; message?: unknown };
  if (typeof e.status === "number" && TAKEOVER_RTSP_STATUSES.has(e.status)) return true;
  const msg = typeof e.message === "string" ? e.message : String(err);
  return TAKEOVER_TEXT.test(msg);
}

/** 结构化原因(日志/状态面用;不含敏感信息)。 */
export function takeoverReason(err: unknown): string {
  const e = err as { status?: unknown; message?: unknown } | null;
  const status = typeof e?.status === "number" ? `rtsp-${e.status}` : "";
  const msg = typeof e?.message === "string" ? e.message : String(err ?? "");
  const short = msg.length > 120 ? `${msg.slice(0, 120)}…` : msg;
  return status ? `${status}: ${short}` : short || "receiver-taken-over";
}

/** 给错误消息追加可跨进程传播的接管标记(IPC 只保留 message,status 会丢)。
 *  仅对已判定为接管的错误生效,且不重复追加。 */
export function markTakeoverError<T>(err: T): T {
  if (!isReceiverTakeoverError(err)) return err;
  const e = err as Error;
  if (typeof e?.message === "string" && !/\[receiver-closed\]/.test(e.message)) {
    e.message = `${e.message} [receiver-closed]`;
  }
  return err;
}
