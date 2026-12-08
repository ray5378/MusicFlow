// ==================== MA 出流凭证:无状态签名 URL(跨进程 / 跨重启) ====================
//
// 【为什么需要】2026-12-08 240 事故:MA 模式下 MF 交给 MA 的流地址是
//   `/rest/membuf/<16B 随机>` / `/rest/dlna/stream/<16B 随机>`
// —— 那都是**进程内存表项**。MF 一重启表就空,而 MA 把 URL 存进队列项并每 10s
// 重试 ⇒ 恒 403 "Invalid or expired token",MA 侧表现为「无法播放」,而且**不会
// 自愈**(MA 不会主动重新向 MF 要地址)。实测证据(digest 一字不差重试 9 次)
// 见 docs/MA渲染器复用-最终迁移方案.md §7.1-G。
//
// 【怎么解】URL 里只放「哪首歌 + 哪台设备」,用 DATA_DIR 下持久化的密钥签名:
//   mem : /rest/membuf/<token>       token = b64url({k:"mem",s:songId}) + "." + hmac
//   cast: /rest/dlna/stream/<token>  token = b64url({k:"cast",s:songId,d:deviceId}) + "." + hmac
// 字节在**请求时**现取(预取命中 → 内存直出;miss → 回源整曲):任何进程(主进程 /
// fork 子进程)都能验签,任何时间都有效。
//
// 【为什么不带过期时间】MA 对「同一队列项」要求流 URL **恒定**:换了标识会被
// PlaybackTracker 判成「PLAYING 且 uri 变 = 换歌」→ 自动 advance(240 真机实锤,
// 见 services/dlna/control.ts::createCastSession 顶端注释)。带 TTL 就必须把
// 时间编进 payload,URL 随时间变化 ⇒ 又把那个 bug 装回来。故 token 只由
// (kind, songId[, deviceId]) 决定,永久稳定;泄露面收敛到「单曲 + 需先拿到 URL」,
// 与既有无鉴权回环端同一信任模型(token 即凭证)。
//
// 【为什么不复用 membuf 的随机 token】随机 token 的生命周期绑在内存条目上,
// 与「URL 跨重启恒定」直接冲突 —— 这是本次事故的根因,不是参数问题。
//
// 密钥复用 utils/env 的持久化 JWT secret(未配置时自动生成在 DB 同目录),
// 与 services/source/smbStream.ts 的无状态 token 同源:两个进程共享同一把,
// 这也是当初 smbstream 从「内存 Map」改成「签名 token」的同一条教训。
import { createHmac, timingSafeEqual } from "node:crypto";
import { getJwtSecret } from "../../utils/env.js";

export type StableStreamKind = "mem" | "cast";

export interface StableStreamPayload {
  kind: StableStreamKind;
  songId: string;
  /** 仅 cast 携带(出流要按 deviceId 取该设备的权威队列 / DSP 通道)。 */
  deviceId?: string;
}

/** 签名前缀:与 smbstream 等其他签名 token 做域隔离,避免一类 token 被当另一类用。 */
const SIG_DOMAIN = "mf-stable-stream-v1|";

function signKey(): Buffer {
  return Buffer.from(getJwtSecret(), "utf8");
}

function sign(body: string): string {
  return createHmac("sha256", signKey()).update(SIG_DOMAIN + body).digest("base64url");
}

/** 铸一枚稳定凭证。同一 (kind, songId[, deviceId]) **恒得同一 token**。 */
export function mintStableStreamToken(
  kind: StableStreamKind,
  songId: string,
  deviceId?: string,
): string {
  const body = Buffer.from(
    JSON.stringify({ k: kind, s: songId, ...(deviceId ? { d: deviceId } : {}) }),
    "utf8",
  ).toString("base64url");
  return `${body}.${sign(body)}`;
}

/** 验签并解出凭证。签名不符 / 结构非法 / kind 不匹配 / cast 缺 deviceId 一律 null。 */
export function resolveStableStreamToken(
  token: string,
  expect?: StableStreamKind,
): StableStreamPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const got = Buffer.from(token.slice(dot + 1), "utf8");
  const want = Buffer.from(sign(body), "utf8");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;

  let raw: any;
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const kind = raw?.k;
  const songId = String(raw?.s || "");
  if ((kind !== "mem" && kind !== "cast") || !songId) return null;
  if (expect && kind !== expect) return null;
  const deviceId = typeof raw?.d === "string" && raw.d ? raw.d : undefined;
  if (kind === "cast" && !deviceId) return null;
  return { kind, songId, ...(deviceId ? { deviceId } : {}) };
}

/** 拼对外地址。⚠️ 必须用调用方传进来的 baseUrl(MA 是独立容器,127.0.0.1 指向它自己),
 *  与旧 mint 里 `prefetchToken + baseUrl` 的同一条约束。 */
export function mintStableMemStreamUrl(baseUrl: string, songId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/rest/membuf/${mintStableStreamToken("mem", songId)}`;
}

/** DLNA 出流的稳定地址(MA 模式下由 MA 拉流并转发给渲染器)。 */
export function mintStableCastStreamUrl(
  baseUrl: string,
  songId: string,
  deviceId: string,
): string {
  return `${baseUrl.replace(/\/+$/, "")}/rest/dlna/stream/${mintStableStreamToken("cast", songId, deviceId)}`;
}
