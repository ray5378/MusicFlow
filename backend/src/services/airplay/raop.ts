// ==================== RAOP (AirPlay v1) transport ====================
//
// AirPlay v1 (RAOP) client, ported to TypeScript from music-assistant's
// libraop (`src/raop_client.c` + `src/rtsp_client.c`). MA drives RAOP through
// the C binary cliraop; we reimplement the same protocol semantics natively so
// the renderer stays a self-contained built-in plugin:
//
//   - RTSP handshake over TCP:5000 — ANNOUNCE (SDP) → SETUP → RECORD.
//   - RSA-OAEP (aeskey encrypted with the device's public key) + AES-128-CBC
//     audio payload, exactly like `crypto = (encryption||auth) && et ∋ '1'`.
//   - RTP packets: audio type 0x60/0xE0 (first), sync type 0x94/0xD4, NTP-
//     aligned rtptime, device-initiated NTP timing replies, loss retransmit.
//   - Codec: raw ALAC (pcm_to_alac_raw), the default cliraop stream format —
//     a ~40-line bit-packing, no native ALAC encoder required.
//
// This module is protocol-only (no ffmpeg, no state) so it can be unit-tested
// and reused by services/airplay/control.ts.
import * as net from "net";
import * as dgram from "dgram";
import { existsSync } from "node:fs";
import { publicEncrypt, createPublicKey, randomBytes, constants, createCipheriv, generateKeyPairSync, createHash } from "crypto";
import { ntpFromHostUs, ntpToHostUs, nowUs } from "../../utils/hostClock.js";
import { audibleAtUs, ntpToRtpMod, sendAtUs } from "./bridgeMath.js";
import {
  MD_DELAY_STARTUP_SAMPLES,
  MD_DELAY_SWITCH_SAMPLES,
  MD_PROGRESS_AUDIBLE_DELAY_MS,
  MD_PROGRESS_KEEPALIVE_MS,
  encodeMetadata,
  formatProgressLine,
  type AirPlayMetadata,
} from "./metadata.js";
import {
  BRIDGE_REBASE_LAG_US,
  BRIDGE_REBASE_PERSIST_MS,
  BRIDGE_RESUME_REBASE_US,
  RAOP_SAFETY_MS,
} from "./rates.js";
import { rtspUrlHost } from "./hostAddr.js";
import type { AirPlayEncryptionMode } from "./encryptionMode.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("RAOP");

/** 抓包验收辅助开关(见 bindUdp 的落日志点):仅当标记文件存在时输出 —— 容器内
 *  `touch/rm /app/backend/data/.raop-keylog` 即可开关,无需重启、无需改 compose。 */
function raopKeyLogEnabled(): boolean {
  const p = process.env.MF_RAOP_KEY_LOG || "/app/backend/data/.raop-keylog";
  try { return existsSync(p); } catch { return false; }
}

export const SAMPLE_RATE = 44100;
export const SAMPLE_SIZE = 16;
export const CHANNELS = 2;
export const CHUNK_LEN = 352;              // frames per RTP packet (DEFAULT_FRAMES_PER_CHUNK)
export const PCM_BYTES_PER_CHUNK = CHUNK_LEN * CHANNELS * (SAMPLE_SIZE / 8); // 1408
export const RAOP_LATENCY_MIN = 11025;     // frames (libraop's LATENCY_MIN)
export const NTP_EPOCH_DELTA = 2208988800; // seconds 1970→1900

/** [C03] AP2 RAOP-compat：MFi 设备（TXT `et` 含 `4`）在 RTSP 通道上报 X25519 公钥。
 *  与 libraop `rtspcl_auth_setup` 同语义：body = `0x01` + 32B X25519 公钥，
 *  设备响应内容不使用；失败是 best-effort（不阻断后续 ANNOUNCE）。 */
export function buildAuthSetupBody(): Buffer {
  const { publicKey } = generateKeyPairSync("x25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const body = Buffer.alloc(33);
  body[0] = 0x01;
  der.copy(body, 1, der.length - 32);
  return body;
}

/** [B08] RAOP 访问密码:设备对 ANNOUNCE 等请求回 401 时随 `WWW-Authenticate` 下发。
 *  只保留本仓 Digest 计算需要的字段。 */
export interface DigestChallenge {
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
  stale?: boolean;
}

const md5hex = (s: string): string => createHash("md5").update(s, "utf8").digest("hex");

/** 解析 `WWW-Authenticate: Digest realm="...", nonce="..."`;非 Digest 或缺 nonce ⇒ null。 */
export function parseDigestChallenge(header: string | undefined): DigestChallenge | null {
  if (!header) return null;
  const text = header.trim();
  if (!/^digest\b/i.test(text)) return null;
  const rest = text.slice(text.indexOf(" ") + 1);
  const fields: Record<string, string> = {};
  // key=value(值可带双引号);足够解析标准挑战,不做转义逗号的极端处理。
  // ⚠️ 用 \x22 表示双引号:守卫的 stripComments 不识别正则字面量,正则里出现裸双引号
  //    会被它当成字符串起点,把本文件后续注释也一起吞进字符串,导致桥接守卫假红。
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:\x22([^\x22]*)\x22|([^,\s]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) fields[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  if (!fields.nonce) return null;
  return {
    realm: fields.realm ?? "",
    nonce: fields.nonce,
    qop: fields.qop,
    opaque: fields.opaque,
    algorithm: fields.algorithm,
    stale: fields.stale === "true",
  };
}

/**
 * RFC 2617 Digest `Authorization` 头。
 *
 * 只实现 `qop=auth` / 无 qop 两种(RAOP 接收端实际报的形态);若设备只报
 * `auth-int`,退回无 qop 公式 —— 带正文的请求用 auth-int 时哈希口径不同,
 * 宁可按旧式挑战重试,也不发一个必然算错的 response。
 */
export function buildDigestAuthorization(
  challenge: DigestChallenge,
  opts: { method: string; uri: string; password: string; username?: string },
): string {
  const username = opts.username ?? "iTunes";
  const { realm, nonce, opaque, algorithm } = challenge;
  const offered = (challenge.qop ?? "").split(",").map((s) => s.trim().toLowerCase());
  const qop = offered.includes("auth") ? "auth" : undefined;
  const cnonce = randomBytes(8).toString("hex");
  const nc = "00000001";
  let ha1 = md5hex(`${username}:${realm}:${opts.password}`);
  if ((algorithm ?? "").toLowerCase() === "md5-sess") ha1 = md5hex(`${ha1}:${nonce}:${cnonce}`);
  const ha2 = md5hex(`${opts.method}:${opts.uri}`);
  const response = qop
    ? md5hex(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5hex(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${opts.uri}"`,
    `response="${response}"`,
  ];
  if (algorithm) parts.push(`algorithm=${algorithm}`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (opaque) parts.push(`opaque="${opaque}"`);
  return "Digest " + parts.join(", ");
}

/** 单条 RTSP 请求的默认超时(常规操作)。 */
export const RTSP_TIMEOUT_MS = 10_000;
/** 清理类请求(TEARDOWN/FLUSH)的超时:设备不答也必须尽快放行,否则新 cast 被拖着。 */
export const RTSP_CLEANUP_TIMEOUT_MS = 2_500;
/** 握手(ANNOUNCE→SETUP→RECORD)的**总预算**。
 *
 *  三步各自 10s 串起来 = 30s,正好撞上 QueueController 的 cast 30s 硬顶 —— 真机实测
 *  HiVi 一次流转就在这 30s 上崩(2026-10-21)。健康握手实测约 1s,给 8s 足够宽松,
 *  超时则快速失败、交给上层重投,而不是把整个 cast 拖死。 */
/** RTSP 保活周期(ms)。AirPlay 1 标准心跳约 2s，但 MA/libraop 的实现与这些
 *  2014 代设备实际验证过的节奏是 25s（`raop_client.c` MS2NTP(25000)）。
 *  2026-12-03 实测 2s 对 GGMM 的重建风暴无影响，故对齐 MA 收回 25s。
 *  OPTIONS 必须发在**同一条**控制连接上(新开连接不带 Session,设备不认)。
 *  设备侧 RTSP 空闲超时通常 15~60s，25s 在验证过的安全区间内。 */
export const RAOP_RTSP_KEEPALIVE_MS = 25_000;

export const HANDSHAKE_BUDGET_MS = 8_000;
/** 握手期间单步的最小等待(预算快耗尽时也要给设备一个响应的机会)。 */
export const RTSP_STEP_MIN_MS = 1_500;

/** 重传缓冲最多保留多少个已发 RTP 包(供设备 0x55 重传请求补发)。
 * 设备侧 WiFi 空口会一次丢掉 ~240 个连续包(实测 1.92s 音频,见
 * docs/播放监控-多维度监控台使用手册.md 与 240 真机取证);旧值 128 包只覆盖 1.02s,
 * 补不到更早的包 ⇒ 设备缓冲(约 1.0s)被抽干 ⇒ 曲中失声数秒后自愈。
 * 2048 包 = 2048 * 352 / 44100 ≈ 16.4s,内存约 2048 * 1428B ≈ 2.9MB/会话,可忽略。
 */
export const AUDIO_BACKLOG_MAX_PACKETS = 2048;

/** 允许的档位(用户可选)。2048 为默认,4096 给极端丢包环境。
 * 内存代价:包大小约 1428B ⇒ 4096 档约 5.9MB/会话,仍在可接受范围。
 */
export const AUDIO_BACKLOG_ALLOWED_PACKETS = [512, 1024, 2048, 4096, 8192] as const;

/**
 * 解析重传缓冲档位(环境变量 MF_BRIDGE_RAOP_BACKLOG_PACKETS)。
 * - 未设置 / 非法 ⇒ 默认档 AUDIO_BACKLOG_MAX_PACKETS(2048)
 * - 不在档位表内 ⇒ 取「不小于它」的最小档,并打 WARN(不静默吞)
 * - 超过最大档 ⇒ 钳到最大档
 */
export function resolveAudioBacklogMaxPackets(): number {
  const raw = Number(process.env.MF_BRIDGE_RAOP_BACKLOG_PACKETS ?? "");
  const allowed = AUDIO_BACKLOG_ALLOWED_PACKETS as unknown as number[];
  const maxTier = allowed[allowed.length - 1];
  if (!Number.isFinite(raw) || raw <= 0) return AUDIO_BACKLOG_MAX_PACKETS;
  if (allowed.includes(raw)) return raw;
  if (raw > maxTier) return maxTier;
  return allowed.find((v) => v >= raw) ?? maxTier;
}

// ---------------------------------------------------------------------------
// 4.11.10 空口加固:重传请求去重 / 限速 / 过期判据
//
// 240 实测(2026-11-04 00:16:05–00:16:37):共享 AP 空口突发丢包时,设备在 20s 内
// 发出 ~1550 次 0x55 请求(平时 1–26 次/10s,约 500 倍)。旧实现「来一条请求就整段
// 立即逐包补发」⇒ 答复包又走同一条拥塞空口,把单次丢包放大成 20–30s 的连锁风暴。
//
// MA/libraop 的对应机制做在**接收端**([raop_streamer.c] `RESEND_TO=150ms` 去重 +
// 连续缺口合并);我们的接收端是设备固件改不了,故搬到发送端替设备做:
//   - 去重:同一 seq 在 `RAOP_LOSS_DEDUP_MS` 内不重复补发(风暴里大量重复请求同一段);
//   - 限速:每设备 token bucket(`RAOP_LOSS_RATE_PPS` 包/s),把空口带宽留给恢复;
//   - 过期:请求 seq 落后已发位置超过 `RAOP_LOSS_STALE_PACKETS` 时判设备已放弃该段,
//     不再补发(对应 libraop 的 `too many missing frames` 前跳)。
// 默认 400 包/s ≈ 3.2s 音频/s,高于 125 包/s 的正常消费率,不会饿死合法补发。
// ---------------------------------------------------------------------------

/** 同一 seq 的重传去重窗口(ms;对齐 libraop 接收端 RESEND_TO=150)。 */
export const RAOP_LOSS_DEDUP_MS = 150;
/** 每设备重传答复速率上限(包/s)。0/非法 ⇒ 用默认值。 */
export const RAOP_LOSS_RATE_PPS = 400;
/** 请求 seq 落后已发位置超过该包数即视为过期(375 包 ≈ 3s 音频)。
 *  ⚠️ 必须明显大于一次真实空口突发(实测 240 包 ≈ 1.9s)与设备缓冲深度
 *  (raopHoldFrames 默认 2s ≈ 250 包),否则会把「还能抢救的爆发」误判成过期,
 *  反而复现 4.10.6 修掉的曲中失声。 */
export const RAOP_LOSS_STALE_PACKETS = 375;

export function resolveLossDedupMs(): number {
  // ⚠️ Number("") === 0:未设置时必须先判空,否则默认窗口会被静默改成 0(去重失效)。
  const raw = process.env.MF_BRIDGE_RAOP_LOSS_DEDUP_MS?.trim();
  if (raw === undefined || raw === "") return RAOP_LOSS_DEDUP_MS;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : RAOP_LOSS_DEDUP_MS;
}

export function resolveLossRatePps(): number {
  const raw = process.env.MF_BRIDGE_RAOP_LOSS_RATE_PPS?.trim();
  if (raw === undefined || raw === "") return RAOP_LOSS_RATE_PPS;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : RAOP_LOSS_RATE_PPS;
}

export function resolveLossStalePackets(): number {
  const raw = process.env.MF_BRIDGE_RAOP_LOSS_STALE_PACKETS?.trim();
  if (raw === undefined || raw === "") return RAOP_LOSS_STALE_PACKETS;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : RAOP_LOSS_STALE_PACKETS;
}

/** 按方法 + 握手剩余预算选超时:清理请求永远短;握手请求受总预算约束。 */
export function rtspTimeoutFor(method: string, remainingHandshakeMs: number | null): number {
  if (method === "TEARDOWN" || method === "FLUSH") return RTSP_CLEANUP_TIMEOUT_MS;
  if (remainingHandshakeMs === null) return RTSP_TIMEOUT_MS;
  return Math.max(RTSP_STEP_MIN_MS, Math.min(RTSP_TIMEOUT_MS, remainingHandshakeMs));
}

/** [P1-07] 带 RTSP 状态码的错误:消息文本与旧版逐字节一致(既有日志/断言不受影响),
 *  新增 `status`/`method` 供「被接管(403/470)⇒ yield」识别。 */
export class RaopRtspError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly method: string,
    /** 回包头(小写键);401 的 `www-authenticate` 挑战从这里取。 */
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "RaopRtspError";
  }
}

/** 推流节拍健康度(可观测指标,由 `RaopPlayer.realtimeStats` 暴露)。 */
export interface RaopRealtimeStats {
  /** 已发出的 RTP 音频包数。 */
  chunks: number;
  /** 因解码/调度跟不上墙钟而「立即补发」(而非按节拍等待)的次数 —— 越大说明事件循环被拖累越重。 */
  reanchors: number;
  /** 相邻两次发包的最大间隔(ms)。chunkDurMs ≈ 7.98ms,远超即说明节拍被打断过。 */
  maxGapMs: number;
  /** 本次 `stream()` 已运行时长(ms)。 */
  elapsedMs: number;
  /** 接收端请求重传(RTP loss)的次数。 */
  lossRequests: number;
  /** 设备请求补发的包总数(0x55 里 n 的累加)。 */
  lossRequestedPackets: number;
  /** 实际补发出去的包数。 */
  lossResentPackets: number;
  /** 补不到 / 请求未来包 / 过期放弃 的包数(沿用旧口径:都属"这次请求没补上";
   *  去重与限速是「主动推迟」,设备会再请,单列不摊进 miss)。 */
  lossMissPackets: number;
  /** 设备请求"服务端尚未产生"的包的累计数。 */
  lossFuturePackets: number;
  /** 因「同一 seq 在去重窗口内已补过」而跳过的包数。 */
  lossDedupPackets: number;
  /** 因「重传速率预算耗尽」而跳过的包数(设备会再请,预算恢复后补)。 */
  lossThrottledPackets: number;
  /** 因「请求包已落后设备可消费窗口太久」而主动放弃的包数。 */
  lossStalePackets: number;
}

// ---------------------------------------------------------------------------
// NTP / timestamp helpers (mirror libraop macros)
// ---------------------------------------------------------------------------
export function ntpNow(): bigint {
  // Monotonic NTP: libraop anchors everything on gettime_us() (monotonic), and
  // the device only ever consumes NTP *differences*, so the epoch is arbitrary
  // as long as it never jumps. Using the wall clock here would let an NTP daemon
  // step corrupt the (rtp_remote - remote) deltas the receiver relies on.
  // Phase 1:统一时钟源 —— 与 sendspin/clock 的 nowUs() 同为 host 单调 µs
  // (CLOCK_MONOTONIC,跨进程同源),sendspin 的 tsUs 与 RAOP NTP 可直接比较。
  // ⚠️ 纪元 = 机器开机时长(44.1k 下 2^32/rate ≈ 27.05h 就回绕)⇒ 转 RTP 必须
  // 显式截断(RECORD 处 MAJ-10,唯一出处 bridgeMath.ntpToRtpMod)。
  return ntpFromHostUs(nowUs());
}

/** Wall-clock NTP (seconds since 1900) as 64-bit (32s/32f). */
export function ntpFromDate(d: Date): bigint {
  const sec = BigInt(Math.floor(d.getTime() / 1000) + NTP_EPOCH_DELTA);
  const frac = (BigInt(Math.floor(((d.getTime() % 1000) + 1000) % 1000)) << 32n) / 1000n;
  return (sec << 32n) | frac;
}

export function ts2ntp(ts: number, rate: number): bigint {
  const ntp = ((BigInt(ts) << 16n) / BigInt(rate)) << 16n;
  return ntp;
}

/** 设备 timing 请求里的 ref 时间(设备时钟,host 单调 NTP 域)→ 相对我们的偏移
 *  (µs,正 = 设备领先)。[P1-04] 跨成员失步检测的数据源。
 *
 *  ⚠️ 口径:设备收到我们的 timing 应答后会把时钟对齐到我们下发的 `ntpNow()`
 *  (host 单调纪元),因此 ref 时间可直接与 `nowUs()` 相减;误差 = 设备发送→我们
 *  收到的单向网络延迟(同 LAN ≤ 数 ms,远小于 30ms 判定阈值)。
 *  若设备并未对齐我们的时钟(仍用 1900 纪元的墙钟时间),差值会是数十年量级 ⇒
 *  返回 null(不参与跨成员比较,避免把「域不同」误报成失步)。 */
export function raopDeviceClockOffsetUs(devNtp: bigint, ourUs: bigint): number | null {
  if (devNtp <= 0n || ourUs <= 0n) return null;
  const diff = ntpToHostUs(devNtp) - ourUs;
  const LIMIT = 86_400_000_000n; // 24h:超出即视为无效/不同时钟域
  if (diff > LIMIT || diff < -LIMIT) return null;
  return Number(diff);
}

export function ntp2ts(ntp: bigint, rate: number): number {
  return Number(((ntp >> 16n) * BigInt(rate)) >> 16n);
}

export function ms2ts(ms: number, rate: number): number {
  return Math.floor((ms * rate) / 1000);
}

export function ts2ms(ts: number, rate: number): number {
  return Math.floor((ts * 1000) / rate);
}

export function ntpToMs(ntp: bigint): number {
  return Number((ntp >> 32n) * 1000n + (((ntp & 0xffffffffn) * 1000n) >> 32n));
}

/** Session base timeline: RTP timestamp that file-time 0 maps to. Set once at
 *  RECORD time; every later in-place seek re-anchors `startTs` on top of it so
 *  position (headTs − baseTs)/rate always equals the *content* position. */
export function seekStartTs(baseTs: number, seekSec: number, sampleRate: number, chunkLen: number): number {
  const targetFrames = Math.max(0, Math.round(seekSec * sampleRate));
  const aligned = targetFrames - (targetFrames % chunkLen);
  return (baseTs + aligned) >>> 0;
}

/** Content position in seconds of the chunk sequence starting at `startTs`
 *  (anchored on `baseTs`) after `idx` chunks have been sent. */
export function seekPositionSec(baseTs: number, startTs: number, idx: number, chunkLen: number, sampleRate: number): number {
  return ts2ms(((startTs + idx * chunkLen - baseTs) >>> 0), sampleRate) / 1000;
}

// ---------------------------------------------------------------------------
// RAW ALAC encoder — verbatim port of libcodecs `pcm_to_alac_raw`.
// Input: interleaved stereo signed-16-le. Output: the exact packed lossless
// bitstream MA's cliraop pushes by default (codec = RAOP_ALAC_RAW).
// ---------------------------------------------------------------------------
export function pcmToAlacRaw(sample: Buffer, frames: number, bsize: number): Buffer {
  const out = Buffer.alloc(bsize * 4 + 16 + 1, 0);
  let p = 0;
  const b = (bsize & 0x80000000) >>> 31;
  const readU16 = (i: number) => sample.readUInt16LE(i);
  out[p++] = 1 << 5;
  out[p++] = 0;
  out[p++] = (1 << 4) | (1 << 1) | b;
  out[p++] = ((bsize & 0x7f800000) << 1) >>> 24;
  out[p++] = ((bsize & 0x007f8000) << 1) >>> 16;
  out[p++] = ((bsize & 0x00007f80) << 1) >>> 8;
  out[p] = ((bsize & 0x0000007f) << 1) & 0xff;
  out[p] |= (readU16(0) & 0x8000) >> 15;
  p++;

  let count = Math.min(frames, bsize) - 1;
  for (let i = 0; i < count; i++) {
    const l = readU16(i * 4);
    const r = readU16(i * 4 + 2);
    out[p++] = (l & 0x7f80) >>> 7;
    out[p++] = ((l & 0x007f) << 1) | ((r & 0x8000) >>> 15);
    out[p++] = (r & 0x7f80) >>> 7;
    out[p++] = ((r & 0x007f) << 1) | ((readU16((i + 1) * 4) & 0x8000) >>> 15);
  }
  const i = count;
  const l0 = readU16(i * 4);
  const r0 = readU16(i * 4 + 2);
  out[p++] = (l0 & 0x7f80) >>> 7;
  out[p++] = ((l0 & 0x007f) << 1) | ((r0 & 0x8000) >>> 15);
  out[p++] = (r0 & 0x7f80) >>> 7;
  out[p++] = (r0 & 0x007f) << 1;

  count = (bsize - frames) * 4;
  while (count-- > 0) out[p++] = 0;

  out[p - 1] |= 1;
  out[p] = (7 >> 1) << 6;
  return out.subarray(0, p + 1);
}

// ---------------------------------------------------------------------------
// Encryption helpers
// ---------------------------------------------------------------------------
const WELL_KNOWN_AIRPORT_N_B64 =
  "59dE8qLieItsH1WgjrcFRKj6eUWqi+bGLOX1HL3U3GhC/j0Qg90u3sG/1CUtwC5vOYvfDm" +
  "FI6oSFXi5ELabWJmT2dKHzBJKa3k9ok+8t9ucRqMd6DZHJ2YCCLlDRKSKv6kDqnw4UwP" +
  "dpOMXziC/AMj3Z/lUVX1G7WSHCAWKf1zNS1eLvqr+boEjXuBOitnZ/bDzPHrTOZz0Dew0" +
  "uowxf/+sG+NCK3eQJVxqcaJ/vEHKIVd2M+5qL71yJQ+87X6oV3eaYvt3zWZYD6z5vYTc" +
  "rtij2VZ9Zmni/UAaHqn9JdsBWLUEpVviYnhimNVvYFZeCXg/IdTQ+x4IRdiXNv5hEew==";

/** Build an RSA public key for aieve's AirPlay encrypted-audio path.
 *  Prefers the device's mDNS `pk` TXT (SPKI DER or raw modulus); falls back to
 *  the well-known shared AirPort public key embedded in libraop. */
export function resolveRsaPublicKey(pkBase64?: string): Buffer {
  if (pkBase64) {
    const der = Buffer.from(pkBase64, "base64");
    if (der.length > 0) {
      try {
        createPublicKey({ key: der, format: "der", type: "spki" });
        return der;
      } catch {
        // try as raw modulus (256B) with e=65537
        if (der.length === 256) {
          try {
            return createPublicKey({
              key: {
                kty: "RSA",
                alg: "RSA-OAEP",
                ext: true,
                n: der.toString("base64url"),
                e: Buffer.from("010001", "hex").toString("base64url"),
              },
              format: "jwk",
            }).export({ format: "der", type: "spki" });
          } catch {
            /* fall through */
          }
        }
      }
    }
  }
  const mod = Buffer.from(WELL_KNOWN_AIRPORT_N_B64, "base64");
  return createPublicKey({
    key: {
      kty: "RSA",
      ext: true,
      n: mod.toString("base64url"),
      e: Buffer.from("010001", "hex").toString("base64url"),
    },
    format: "jwk",
  }).export({ format: "der", type: "spki" });
}

/** RSA-OAEP encrypt `data` with a DER SPKI public key → ciphertext. */
export function rsaOaepEncrypt(pubDer: Buffer, data: Buffer): Buffer {
  const key = createPublicKey({ key: pubDer, format: "der", type: "spki" });
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING }, data);
}

/** AES-128-CBC encrypt `data` (encrypts whole 16-byte blocks, last partial
 *  block left untouched — mirrors libraop's raopcl_encrypt behaviour). */
export function aesCbcEncrypt(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const n = Math.floor(data.length / 16) * 16;
  if (n === 0) return data;
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  cipher.setAutoPadding(false);
  const enc = Buffer.concat([cipher.update(data.subarray(0, n)), cipher.final()]);
  return Buffer.concat([enc, data.subarray(n)]);
}

export interface RaopSession {
  session: string;
  audioPort: number;   // server_port from SETUP (audio destination)
  controlPort: number; // control_port from SETUP (sync / loss-detect destination)
  timingPort: number;  // timing_port from SETUP (our reply destination)
}

export interface RaopConnectOptions {
  host: string;
  port?: number; // RTSP port, default 5000
  /** mDNS TXT `pk` (base64) if the device advertises one. */
  pk?: string;
  /** mDNS TXT `et` — enable RSA encryption when it contains "1". */
  et?: string;
  /** Force RSA encryption path even if the device doesn't advertise it. */
  forceRsa?: boolean;
  /** P2 D03:auto = 沿旧行为(et 含 1);on/off = 按用户设置强制。
   *  设备 et 缺失但实际支持 RSA 时用 on;排障时用 off。 */
  encryptionMode?: AirPlayEncryptionMode;
  sampleRate?: number;
  /** 设备标识,**仅用于日志定位**(2026-10-30 D 组)。
   *  240 上多台 AirPlay 成员的 NTP 回包会混进同一条 `timing reply` 序列,日志不带
   *  deviceId 就没法按设备量"心跳静默",线上因此算错过一次。 */
  deviceId?: string;
  /** [P1-01] DACP 遥控身份:接收端回传 Active-Remote,主进程据此路由按键。
   *  主进程按 deviceId 生成稳定值;桥会话随 bridgePrepare 下发(子进程不碰 DB)。 */
  activeRemote?: string;
  /** [P1-01] DACP-ID(16 位 hex),必须与 `_dacp._tcp` 的 DbId 一致。 */
  dacpId?: string;
  /** [B08] AirPlay 访问密码(设备 TXT `pw=true` 时必填):401 后用 Digest 认证重发。
   *  空/缺省 = 不做认证(旧行为:401 直接失败)。 */
  password?: string;
}

export type PcmProducer = (ctx?: { audibleAtUs: bigint }) => Promise<Buffer | null>;

/** 桥接锚点(§3.3/MAJ-09:四字段必须一起写;由 bridgeMath.computeBridgeAnchors 产出,
 *  BridgeSession 用首帧 tsUs 与 RECORD 协商 L 组装)。 */
export interface RaopBridgeAnchor {
  /** RTP base(32 位回绕安全、352 对齐;baseTs/startTs/headTs 三者同值)。 */
  baseTs: number;
  startTs: number;
  headTs: number;
  /** = ntpFromHostUs(A′ − L);A′ = A + 重采样群延迟补偿(MIN-01,computeBridgeAnchors 内)。 */
  startNtp: bigint;
  /** 补偿后的映射锚点 A′(host µs):接收端播放 RTP baseTs 的时刻。 */
  anchorUsShifted: bigint;
  /** 送包节拍基准(host µs,**不含成员补偿**,含重采样群延迟)。
   *  群组同内容同步(2026-11-01):节拍必须全组同源 —— 同内容在各成员的同刻送包
   *  时刻一致,抓包才能「同一时刻包内音频内容一致」;成员补偿只出现在 RTP/NTP 映射
   *  (anchorUsShifted)⇒ 只有该设备出声时刻平移。缺省(旧调用方)回落 anchorUsShifted。 */
  beatAnchorUs?: bigint;
  /** 内容首样本应可听时刻 A(host µs,组时间线域;对齐/漂移换算基准)。 */
  anchorUs: bigint;
  /** L(帧;RECORD 协商,不得为 0 —— 接收端保持缓冲深度,§3.3)。 */
  latencyFrames: number;
  /** 输出采样率(AP1 = 44100;48k 直通协议 = 48000)。 */
  rate: number;
  /** 用户 seek/next/prev 换代：允许新流 RTP ts **回拨**（MA 实测回拨 1.588–1.695s）。
   *  缺省 false = 保持旧行为（强制前跳到上一包之后，禁止时间轴后退）。 */
  allowTsRewind?: boolean;
  /** 用户手动 next/prev 的**显式**回拨量（帧；>0 = 已由 BridgeSession 判定为手动）。
   *  与 `allowTsRewind` 的区别：这里以「上一包 ts」为基准精确落点
   *  `newTs = lastSentTs + 352 − R`，复现基线「seq +1、ts 回拨 1.588–1.695s」；
   *  只下移 RTP ts，`startNtp` 不变 ⇒ **可听时刻不变**。 */
  rewindFrames?: number;
}

// ---------------------------------------------------------------------------
// RTSP request builder
// ---------------------------------------------------------------------------
/**
 * 设备侧**保持深度**下限(毫秒)。SYNC 包 offset 4 广播 `headTs − latencyFrames`,
 * 设备据此决定「收下多少音频才开始出声」—— 即它的 jitter buffer 深度(= 锚点公式的 L)。
 *
 * 为什么需要可调(2026-10-31 根因):
 *  - HiVi(MUZO 固件)**从不回 Audio-Latency**(bridgeCalib.ts 实测 90 分钟 0 条),
 *    于是 `latencyFrames` 只能停在缺省 1s(44100 帧),保持深度 = 1.0s;
 *  - 空口一次连续丢包实测 ≈240 个 RTP 包 ≈ **1.92s > 1.0s** ⇒ 设备必然被抽干
 *    ⇒ 曲中失声约 2s 后自愈。重传缓冲(2048 包/16.4s)只保证「补得到」,
 *    不保证「补得及」—— 要在设备饿死前补上,只能让它手里多握一些。
 *  - 本文件既有注释已写明该故障形态:too-small value ⇒ "periodic total silence
 *    while progress keeps advancing",与真机签名逐字吻合。
 *
 * 缺省 **2000ms**（2026-10-31 对齐 MA 实测：设备侧 `ts_head − ts_player ≡ 2.000s`）。
 * 1s 是 v4.10.x 及更早的历史值；2s 同时覆盖「空口 240 包 ≈1.92s」的最坏空洞。
 * 下限 1000ms 不可再降(会周期性跑空);上限 8000ms 纯防御(端到端延迟线性增加)。
 * 代价:端到端延迟随该值增加,组内一致故不破坏同步。
 */
export function raopHoldMs(): number {
  const v = Number(process.env.MF_BRIDGE_RAOP_HOLD_MS);
  // 缺省 2000ms（对齐 MA 实测：设备侧 ts_head − ts_player ≡ 2.000s）；显式设值仍以设值为准，
  // 下限 1000ms 不可再降（会周期性跑空），上限 8000ms 纯防御。
  if (!Number.isFinite(v)) return 2000;
  if (v < 1000) return 1000;
  return v > 8000 ? 8000 : v;
}

/** hold 毫秒 → 帧(按会话采样率换算,44.1k / 48k 通用)。 */
export function raopHoldFrames(sampleRate: number): number {
  return Math.max(1, Math.round((raopHoldMs() / 1000) * sampleRate));
}

/**
 * exp4 实验开关(全部缺省关闭 = 现行为):桥 RECORD→首包段对齐 solo 语义。
 *  - MF_BRIDGE_RAOP_CONNECT_PRIME:RECORD 后立即灌静音包(无 SYNC),把「设备见到
 *    RTP 流」的间隔压到 solo 量级,验证 MUZO/Linkplay 是否因长静默期拒绝渲染。
 *  - MF_BRIDGE_RAOP_FIRST_SYNC_NOW:首包时刻 startNtp=now(与 solo 同语义),
 *    验证接收端对 anchor−L 映射的接受度;只动 NTP 锚,RTP 节拍/pacing 不变。
 */
export function raopBridgeConnectPrimeEnabled(): boolean {
  const v = process.env.MF_BRIDGE_RAOP_CONNECT_PRIME;
  return v === "1" || v === "true";
}

export function raopBridgeFirstSyncNowEnabled(): boolean {
  const v = process.env.MF_BRIDGE_RAOP_FIRST_SYNC_NOW;
  return v === "1" || v === "true";
}

/** S1/S3 探测结果。reachable=false 时两状态码恒 null。 */
export interface RaopProbeResult {
  reachable: boolean;
  optionsStatus: number | null;
  teardownStatus: number | null;
  detail: string;
}

/** 打开一条一次性 RTSP 探测连接(不建 UDP、不做加密协商、不留会话状态)。 */
async function openProbeSocket(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection({ host, port }, () => resolve(s));
    s.once("error", (e) => reject(e));
    setTimeout(() => reject(new Error("RTSP connect timeout")), timeoutMs).unref();
  });
}

/** 单请求往返:解析首个 \r\n\r\n 前的状态行(RTSP 响应可能带 interleaved 二进制,
 *  只认 `RTSP/1.0 <code>`)。超时/出错/对端直断都按 null 回(不抛,探测永不抛)。 */
function probeRoundtrip(sock: net.Socket, req: string, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const done = (v: number | null): void => {
      if (settled) return;
      settled = true;
      sock.off("data", onData);
      sock.off("error", onErr);
      resolve(v);
    };
    const onData = (c: Buffer): void => {
      buf += c.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const m = buf.slice(0, idx).match(/^RTSP\/1\.0 (\d{3})/);
      done(m ? parseInt(m[1], 10) : null);
    };
    const onErr = (): void => done(null);
    sock.on("data", onData);
    sock.once("error", onErr);
    setTimeout(() => done(null), timeoutMs).unref();
    sock.write(req, "latin1");
  });
}

/** 探测请求行:头与 sendRtsp 同契约 —— 请求行必须带 RTSP/1.0 版本段(漏了设备回 400)。 */
function probeRequest(method: string, url: string, cseq: number): string {
  return `${method} ${url} RTSP/1.0\r\nCSeq: ${cseq}\r\nUser-Agent: iTunes/7.6.2 (Windows; N;)\r\n\r\n`;
}

/** P1(2026-11-03):**只读**健康探测 —— 单发 OPTIONS,**绝不 TEARDOWN**。
 *
 *  只用于"会话到底死没死"的仲裁:有状态码应答(200/4xx 皆可)= RTSP 通道活着。
 *  ⚠️ 绝不可复用 `raopTeardownProbe`:它会盲发 TEARDOWN,实测能把合法在线会话真杀掉
 *  (tests/airplay/raopProbe.test.ts「S3 防误杀」一节)。 */
export async function raopOptionsProbe(
  host: string,
  port: number,
  timeoutMs = 3_000,
): Promise<{ reachable: boolean; status: number | null; detail: string }> {
  let sock: net.Socket;
  try {
    sock = await openProbeSocket(host, port, timeoutMs);
  } catch (e) {
    return { reachable: false, status: null, detail: `TCP connect: ${(e as Error)?.message || e}` };
  }
  try {
    const status = await probeRoundtrip(sock, probeRequest("OPTIONS", `rtsp://${rtspUrlHost(host)}:${port}/`, 1), timeoutMs);
    return status === null
      ? { reachable: false, status: null, detail: "OPTIONS 无响应(TCP 活但 RTSP 层哑)" }
      : { reachable: true, status, detail: "ok" };
  } finally {
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

/** 探测判定(纯函数):OPTIONS 拿到状态码即"通道活着" ⇒ **绝不**做破坏性重连。
 *  只有 TCP/RTSP 无响应,或 5xx(服务端自己报错)才算会话已不可救。 */
export function optionsProbeSaysAlive(r: { reachable: boolean; status: number | null }): boolean {
  return r.reachable && r.status !== null && r.status < 500;
}

/** S1/S3:独立 RAOP 探测连接 —— 新 RTSP socket 上 OPTIONS + TEARDOWN(**无
 *  session 也发**,设备回 454 无害),把僵死半开会话在重握手前请掉。
 *  绝不复用 RaopPlayer:不建 UDP 通道、不做加密协商、不留状态 —— 纯一次性连接。
 *  OPTIONS 不答(TCP 活但 RTSP 层哑)按不可达处理:重试握手也只会空耗 12s 预算。
 *  ⚠️ 只用于**已判定要重连**的清理路径;健康仲裁请用 `raopOptionsProbe`。 */
export async function raopTeardownProbe(host: string, port: number, timeoutMs = 6_000): Promise<RaopProbeResult> {
  const fail = (detail: string): RaopProbeResult => ({ reachable: false, optionsStatus: null, teardownStatus: null, detail });
  let sock: net.Socket;
  try {
    sock = await openProbeSocket(host, port, timeoutMs);
  } catch (e) {
    return fail(`TCP connect: ${(e as Error)?.message || e}`);
  }
  const url = `rtsp://${rtspUrlHost(host)}:${port}/`;
  try {
    const optionsStatus = await probeRoundtrip(sock, probeRequest("OPTIONS", url, 1), timeoutMs);
    if (optionsStatus === null) return fail("OPTIONS 无响应(TCP 活但 RTSP 层哑)");
    const teardownStatus = await probeRoundtrip(sock, probeRequest("TEARDOWN", url, 2), timeoutMs);
    return {
      reachable: true,
      optionsStatus,
      teardownStatus,
      detail: teardownStatus === null ? "TEARDOWN 无响应(可能已直接断开)" : "ok",
    };
  } finally {
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

/** 桥出口 streamBridge 的结束原因(v4.9.7)。
 *  - `producer`:producer() 返回 null —— 即 `pullChunk` 的 `closed || streamAborted`
 *    分支,**曲目播完 / 上层主动停流**都走这里。⚠️ 绝不可当成设备断连去重连。
 *  - `send`:sendChunk 返 false(会话已销毁 / 无 audio socket)—— 设备侧断连。
 *  - `destroy`:`destroying` 被置位(主动销毁)。
 *  - `stopped`:`streaming` 被外部置 false(flush / 换代)。 */
export type BridgeStreamEndReason = "producer" | "send" | "destroy" | "stopped";

/** [T-05] RAOP FLUSH 设备回执(MA `[STATUS] flushed head_unix_ms` 的等价观测)。
 *  RAOP 没有独立的 `flushed` 动词:RTSP FLUSH 的 2xx 应答即「已冲刷」,
 *  head 由本地 NTP 映射算出(设备若回报 `Audio-Latency` 一并记录)。 */
export interface FlushAck {
  /** 收到回执的墙钟(epoch ms)。 */
  atMs: number;
  /** RTSP 状态码。 */
  status: number;
  /** 回执对应的 RTP seq / 冻结 head(与请求 RTP-Info 同值)。 */
  seq: number;
  rtptime: number;
  /** 冻结 head 的可听 host µs(null = 会话尚无 NTP 锚)。 */
  headHostUs: number | null;
  /** 设备回报的 audio-latency(帧);响应无该头 = null。 */
  latencyFrames: number | null;
  /** 发出 → 回执的往返耗时(ms)。 */
  rttMs: number;
}

export class RaopPlayer {
  opts: RaopConnectOptions & { host: string; port: number; sampleRate: number };
  private rsa = false;
  private aesKey = randomBytes(16);
  private aesIv = randomBytes(16);
  private ssrc = randomBytes(4).readUInt32BE(0);
  private seq = (Math.random() * 0xffff) | 0;
  /** 上一包发出时的 headTs(模 2^32);-1 = 尚未发过包。跨曲重锚(L1/L2)判时间线前跳用。 */
  private lastSentTs = -1;
  /** 握手总预算的截止时刻(epoch ms;0 = 不在握手阶段)。见 rtspTimeoutFor。 */
  private handshakeDeadline = 0;
  private headTs = 0;
  private startTs = 0;
  /** `startTs` 对应的真实 NTP 时刻(内容时间线 → 墙钟的锚点)。
   *
   *  为什么必须单独记(2026-10-21 230 测试床实锤):seek 走"完整重建"后,`startTs`
   *  会被重锚成 `baseTs + seekSec*rate`(内容位置),而 RTP→NTP 的换算若仍用
   *  `ts2ntp(headTs)`,SYNC 包就会把"30 秒处的内容"标成"未来 30 秒才播" ——
   *  shairport 实测日志 `Check packet from buffer … 31.08 seconds ahead` /
   *  `crazy time interval of -30.08 seconds`,接收端因此一直等这个时间点,
   *  表现就是**拖动进度后彻底无声**(HiVi 用户反馈同症状)。
   *  正确做法:RTP 时间线只负责包间连续性,NTP 锚点 = 真正开始推流的墙钟时刻。 */
  private startNtp = 0n;
  /** 本会话累计的运行中补偿平移(µs;retimeByUs 累加,诊断用 —— 不参与任何换算)。 */
  private retimeUs = 0;
  private baseTs = 0; // RTP ts of file-time 0 (fixed at RECORD; seek re-anchors startTs on it)
  // libraop default latency_frames = 1s of frames (cliraop passes MS2TS(1000,sr));
  // the device derives its RTP hold depth mostly from this sync field, and a
  // too-small value makes it run dry → periodic total silence while progress
  // keeps advancing. Updated from the RECORD reply's Audio-Latency when present.
  // 2026-10-31:缺省仍 1s,但可用 MF_BRIDGE_RAOP_HOLD_MS 抬高(见 raopHoldMs)。
  private latencyFrames = raopHoldFrames(SAMPLE_RATE);
  private started = false;
  private paused = false;
  private cseq = 0;
  /** RTSP 保活定时器(见 RAOP_RTSP_KEEPALIVE_MS)。 */
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  /** 正在等响应的 RTSP 请求数:保活要避开,防止抢走别人等的响应包。 */
  private rtspInFlight = 0;
  /** [T-05] FLUSH 回执等待在途(见 flush());在途时新 FLUSH 仍立即下发,不叠加等待者。 */
  private flushInFlight = false;
  /** [T-05] 最近一次 FLUSH 的设备回执(null = 尚未收到 / 超时 / 未发过)。 */
  lastFlushAck: FlushAck | null = null;
  private sid: string;
  private clientInstance: string;
  private challenge: string;
  private session: string | null = null;
  /** [P1-01] 本会话的 DACP 身份(RAOP 请求头;接收端遥控命令回传 Active-Remote)。 */
  private activeRemote: string;
  private dacpId: string;
  /** [B08] 本会话的访问密码(Digest 认证用;空 = 不认证)。 */
  private password: string;
  /** [B08] 设备下发的 Digest 挑战(首次 401 解析后缓存,后续请求复用)。 */
  private authChallenge: DigestChallenge | null = null;

  private socket: net.Socket | null = null;
  private ctrlSocket: dgram.Socket | null = null;
  private timeSocket: dgram.Socket | null = null;
  private audioSocket: dgram.Socket | null = null;
  private localIp = "";
  private buffered: Buffer[] = [];
  private producer: PcmProducer | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private streaming = false;
  private destroying = false;
  private stats: { chunks: number; maxGapMs: number; reanchors: number; lastSendMs: number; startMs: number } | null = null;
  /** [P1-06] 当前曲目元数据(供 PROGRESS keep-alive 复用;seek/换曲由新 cast 重设)。 */
  private metadata: AirPlayMetadata | null = null;
  /** 已发送进度(秒;MA `_last_progress_sent`):与上次相差 <2s 不重发。 */
  private lastProgressSentSec = Number.NEGATIVE_INFINITY;
  /** 可听时刻后首条 PROGRESS / 25s keep-alive 定时器。 */
  private mdFirstProgressTimer: NodeJS.Timeout | null = null;
  private mdProgressTimer: NodeJS.Timeout | null = null;
  private lossRequests = 0;
  /** [OBS-LOSS] 设备请求补发的包总数 / 实际补发成功的包数 / 补不到的包数 */
  private lossRequestedPackets = 0;
  private lossResentPackets = 0;
  private lossMissPackets = 0;
  /** 本会话生效的重传缓冲档位(构造时读一次,运行期不变)。 */
  readonly backlogMaxPackets = resolveAudioBacklogMaxPackets();
  /** [OBS-LOSS] 重传请求窗口聚合(避免 657 条请求刷屏) */
  private lossWinStartMs = 0;
  private lossWinCount = 0;
  private lossWinMiss = 0;
  private lossWinSeq0 = 0;
  /** [OBS-LOSS] 设备请求了**服务端尚未产生**的包(seq 严格晚于 `this.seq`)的累计包数。
   *
   *  为什么必须和 miss 分开统计(2026-10-31 HiVi 192.168.10.30 抓包取证):
   *  一次爆发 657 条请求里 656 条的 seq 已经超过服务端已发位置(实测超出 +763
   *  到 +25110),即设备一直在要"未来包"。这批包物理上不存在,补发必然 miss,
   *  **且加大重传缓冲对它完全无效**。它与「请求的是旧包、但缓冲太小已被淘汰」
   *  是两类性质不同的故障:后者才是容量问题。混在同一个 miss 计数里会让
   *  「缓冲已经够大了为什么还在 miss」这类判断长期失真。 */
  private lossFuturePackets = 0;
  /** [OBS-LOSS] 本 200ms 聚合窗口内的"未来包请求"数。 */
  private lossWinFuture = 0;

  // ---- 4.11.10 空口加固(见顶部 RAOP_LOSS_* 注释;构造时读一次 env,运行期不变) ----
  private readonly lossDedupMs = resolveLossDedupMs();
  private readonly lossRatePps = resolveLossRatePps();
  private readonly lossStaleWindowPackets = resolveLossStalePackets();
  /** seq → 最近一次实际补发的墙钟 ms(去重窗口判据;超过 MAP_PRUNE 阈值时清理旧项)。 */
  private lossResentAtMs = new Map<number, number>();
  private lossBudgetTokens = 0;
  private lossBudgetAtMs = 0;
  /** 因去重窗口 / 限速预算 / 过期判据而跳过的包数(累计 + 本窗口)。 */
  private lossDedupPackets = 0;
  private lossThrottledPackets = 0;
  private lossStalePackets = 0;
  private lossWinDedup = 0;
  private lossWinThrottled = 0;
  private lossWinStale = 0;
  /** [OBS-LOSS] backlog 当前最小 key(Map 插入序首键);-1 = 空缓冲。
   *
   *  ⚠️ 不能对 16 位 seq 用 `Math.min/max` 求区间:seq 回绕(65535 → 0)之后
   *  `Math.min` 会给出 0、`Math.max` 给出 65535,得到一个看似"覆盖全空间"的
   *  错误区间,反而掩盖「请求 seq 其实不在缓冲里」这一事实。这里改为在
   *  `sendChunk` 里随插入/淘汰同步维护首尾键 —— Map 的插入序等价于
   *  「已发包的单调序号」,天然回绕安全。 */
  private backlogHeadKey = -1;
  /** [OBS-LOSS] backlog 当前最大 key(插入序尾键,即最近一次写入的 seq)。 */
  private backlogTailKey = -1;
  /** 设备最近一次**主动**信号时刻(NTP 请求/重传请求都是设备发起)。
   *  消费停滞看门狗的活性源(2026-10-29):数据面再健康,设备不收包就是假死。 */
  lastDeviceSignalAt = Date.now();
  /** 设备 ctrl 通道最后一次主动信号(重传请求)时刻(v4.9.8 看门狗判据源)。
   *  ⚠️ 与 lastDeviceSignalAt 的区别:后者被 timing 请求一并刷新,而 MUZO 正常播放
   *  时会停发 timing(结构性),不能作 audio 通道活性判据;ctrl 重传请求在正常收包时
   *  持续活跃(240 实证 ~10/s),audio 通道死亡后归零 —— 240 实证 292s 零请求。 */
  lastCtrlSignalAt = Date.now();
  /** 设备 **timing(NTP)心跳**最后时刻 —— 会话是否被设备真正接管的唯一可靠信号。
   *  240 实测(2026-10-29,40 分钟/8 次换歌):健康期恒为 20 次/分钟(每 3s 一次),
   *  从不断流;而设备接收端僵死时**立刻归零且永不恢复**(12:12:38 之后 10 分钟 0 次,
   *  同期服务端推完 3 条流)。v4.9.7「MUZO 正常播放会停发 timing」的结论据此推翻。 */
  lastTimingAt = Date.now();
  /** 设备 timing(NTP)请求的**累计次数**(单调递增;会话重建时随新 player 归零)。
   *  用途:v4.10.1「上一次看门狗重连到底有没有把设备救回来」的唯一可信判据。
   *  ⚠️ 不能用 lastTimingAt 比较 —— 它是**字段初值 = 构造时刻**,而看门狗重连时新 player
   *  恰在 fire 之后构造,`lastTimingAt > lastFireAt` 恒真 ⇒ failedRun 永远归零 ⇒
   *  「连续救不回来就止损」那一级变成死代码(2026-10-30 独立复核发现)。
   *  也不能靠重连后回写 lastTimingAt 代替:那是给 quiet 判据宽限,不代表设备活过来。 */
  timingCount = 0;
  /** [2026-11-25 11:40 B1 设备时钟速率测量] 设备 timing 请求里带自己的时钟读数
   *  (send_time 的低 32 位 ms 计数器)。连续两次的「设备时钟增量 ÷ 我们的墙钟增量」
   *  即设备时钟相对我们的速率比 ⇒ ppm。RAOP 拿不到 t4 所以算不出 NTP offset，
   *  但**速率偏差**足以解释「两台越播越不同步」。窗口 ≥30s 才输出（短窗口噪声大）。 */
  private timingRateBase: { dev: bigint; our: number } | null = null;
  /** [P1-04 跨成员失步]设备 timing 请求 ref 时间推算的时钟偏移(µs,正 = 设备领先;
   *  null = 尚未测到/报文时钟域不同)。BridgeSession 每次 tick 采样并折成「相对本流
   *  起播基线的偏移变化」,主进程再跨组内成员比较。 */
  private deviceClockOffset: number | null = null;
  private deviceClockOffsetAtMs = 0;
  /** 最近一次有效时钟偏移(µs;null = 不可测)。 */
  get deviceClockOffsetUs(): number | null {
    return this.deviceClockOffset;
  }
  /** 最近一次有效偏移的采样时刻(ms;0 = 从未采样)。 */
  get deviceClockOffsetSampleMs(): number {
    return this.deviceClockOffsetAtMs;
  }
  /** 桥接路径 latePackets(§3.3):sendAt 已过期仍「追发但不改 RTP 映射」的包数。
   *  连续过期说明启动 lead 不足 —— 由上层(BridgeSession stats tick)报警/重锚。 */
  private bridgeLatePackets = 0;
  /** [2026-12-02 数据面活性] 设备音频口不可达(ICMP port unreachable → 连接态 UDP
   *  ECONNREFUSED)的发送错误时刻表。与 timing/固件无关:GGMM 实证设备在线、
   *  RTSP 200,但 6000 口已关,数据全丢;这是唯一能揭穿「假 live」的信号。 */
  private audioSendErrAtMs: number[] = [];
  private audioSendErrTotal = 0;
  private audioConnected = false;
  /** 连接建立中 / 连接失败(失败则降级为非连接态发送,绝不牺牲出声)。 */
  private audioConnectPending = false;
  private audioConnectFailed = false;
  /** 连接建立窗口内入队的音频包(正常在握手阶段就完成连接,队列为空)。 */
  private audioPendingSends: Buffer[] = [];
  private audioConnectWaiters: Array<(ok: boolean) => void> = [];

  /** 桥接 pacing 重锚偏移(µs):只把 sendAt 前移,**不动 RTP 映射/内容轴**。
   *  推进者两处(同一语义的两个观测点):
   *   ① `streamBridge` 内的节拍滞后判据(>150ms 且连续 1s);
   *   ② `BridgeSession` stats tick 的内容前沿判据(deltaUs < +1.5s,见 rates.ts)。
   *  每次 `streamBridge` 起始归零(新流 = 新锚点,旧偏移无意义)。 */
  private bridgePacingShiftUs = 0n;
  /** 最近一次 pacing 重锚(任一推动者:raop 节拍判据 / tick 前沿判据)的时刻(ms;0=无)。
   *  供 BridgeSession 做互斥门:同一偏差只允许补偿一次,防两条通道叠加把 shift 顶到上限。 */
  private bridgePacingRebaseAtMs = 0;

  // runtime state for the app layer
  positionSec = 0;
  durationSec = 0;

  constructor(opts: RaopConnectOptions) {
    this.opts = {
      host: opts.host,
      port: opts.port ?? 5000,
      sampleRate: opts.sampleRate ?? SAMPLE_RATE,
      pk: opts.pk,
      et: opts.et,
      forceRsa: opts.forceRsa,
      deviceId: opts.deviceId,
      activeRemote: opts.activeRemote,
      dacpId: opts.dacpId,
      password: opts.password,
    };
    this.activeRemote = opts.activeRemote || String(randomBytes(4).readUInt32BE(0));
    this.dacpId = opts.dacpId || "";
    this.password = (opts.password ?? "").trim();
    this.rsa = opts.encryptionMode === "on"
      ? true
      : opts.encryptionMode === "off"
        ? false
        : (!!opts.forceRsa || !!opts.et?.includes("1"));
    this.sid = String(Math.floor(Math.random() * 1e10)).padStart(10, "0");
    this.clientInstance = (Math.random() * 0xffffffffffffffff).toString(16).padStart(16, "0");
    const chal = randomBytes(16);
    this.challenge = Buffer.from(chal).toString("base64").replace(/=+$/, "");
  }

  get encrypted(): boolean { return this.rsa; }
  get isStreaming(): boolean { return this.streaming; }
  get isPaused(): boolean { return this.paused; }

  /**
   * 推流节拍健康度快照(可观测指标)。
   *
   * 此前 `reanchors` / `maxGapMs` 只在 `stream()` 收尾时打一行日志 —— 只能事后归因,
   * 拿不到趋势,也无法在**播放中**判断「此刻是不是已经被拖垮」。现在它是随时可读的指标:
   * 状态接口读它(`getAirPlayStatus().stream`),会话运行期还会周期打点(log)。
   * 没有进行中的流时返回 null。
   */
  get realtimeStats(): RaopRealtimeStats | null {
    const s = this.stats;
    if (!s) return null;
    return {
      chunks: s.chunks,
      reanchors: s.reanchors,
      maxGapMs: s.maxGapMs,
      elapsedMs: Math.max(0, Date.now() - s.startMs),
      lossRequests: this.lossRequests,
      lossRequestedPackets: this.lossRequestedPackets,
      lossResentPackets: this.lossResentPackets,
      lossMissPackets: this.lossMissPackets,
      lossFuturePackets: this.lossFuturePackets,
      lossDedupPackets: this.lossDedupPackets,
      lossThrottledPackets: this.lossThrottledPackets,
      lossStalePackets: this.lossStalePackets,
    };
  }

  /** 桥接路径 latePackets(§3.3;BridgeSession stats tick 消费)。 */
  get bridgeLateCount(): number {
    return this.bridgeLatePackets;
  }

  /** 距最近一次 pacing 重锚的毫秒数(从未发生过 = Number.MAX_SAFE_INTEGER)。
   *  互斥门用:raop 节拍判据与 tick 前沿判据都推同一个 shift,必须串行化。 */
  get msSinceLastPacingRebase(): number {
    return this.bridgePacingRebaseAtMs === 0
      ? Number.MAX_SAFE_INTEGER
      : Date.now() - this.bridgePacingRebaseAtMs;
  }

  /** 请求把桥接发送节奏参考前移 `us`(µs,只影响 sendAt,不动 RTP 映射树)。
   *  由 `BridgeSession` stats tick 在「内容前沿 deltaUs < BRIDGE_REBASE_MIN_AHEAD_US」
   *  时调用:内容已经贴着墙钟播 ⇒ 主动停喂 `us`,让设备缓冲先排空、前沿重新垫高。
   *  非有限值/≤0 忽略;下一次 `streamBridge` 归零。 */
  requestPacingRebase(us: number): void {
    if (!Number.isFinite(us) || us <= 0) return;
    this.bridgePacingShiftUs += BigInt(Math.round(us));
    this.bridgePacingRebaseAtMs = Date.now();
  }

  /** RECORD 协商的接收端缓冲深度(帧)—— 锚点公式 L 的唯一来源(§3.3:L = latencyFrames/rate
   *  不得归零,接收端保持缓冲深度;RECORD reply 的 Audio-Latency 可抬高,缺省 1s)。 */
  get negotiatedLatencyFrames(): number {
    return this.latencyFrames;
  }

  /** 桥接路径内容跳段(§4.5 欠料超上限 skip / 时间线重锚):RTP 时间线前移 frames 帧。
   *
   *  为什么动 startTs 而不是 baseTs(MAJ-09 语义保持):
   *  - positionSec = (headTs − baseTs)/rate 必须恒等于**内容位置** —— baseTs 是
   *    内容零点的 RTP 锚,永不移动;
   *  - startTs 前移 frames 后,sendSync 的 NTP = startNtp + (headTs − startTs)/rate
   *    恰好把「跳过的 frames」折算进播放头推进 —— 接收端学到的时间线映射
   *    (RTP ↔ 可听时刻)保持自洽,已发包不受影响。
   *  (注:普通重叠裁头不需要本方法 —— 丢弃输出样本后追加流仍连续,RTP 自洽。) */
  bridgeSkipFrames(frames: number): void {
    if (!Number.isFinite(frames) || frames <= 0) return;
    this.startTs = (this.startTs + Math.round(frames)) >>> 0;
  }

  /** 桥接路径**运行中改成员补偿**:把 RTP↔NTP 映射整体平移 `deltaUs`(正 = 内容更晚出声)。
   *
   *  只动 `startNtp`(SYNC 的 NTP = startNtp + (headTs − startTs)),**不动**内容轴、
   *  `baseTs`/`startTs`/`headTs`,也不重发任何音频包 —— 设备按新映射把「已在它缓冲里的
   *  内容」与后续内容一起平移到新的出声时刻。等价于把 `anchorShiftUs` 的增量落到设备侧,
   *  因此 `PUT /groups/:id/delays` 无需拆会话/重建桥(旧实现必须重建才生效)。
   *  立即补发一段 SYNC,避免设备在下一次 1s 定时 SYNC 前仍按旧映射出声。
   *
   *  @returns true = 已生效(流在跑);false = 未起流/正在销毁(调用方按「下次锚定生效」处理)。 */
  retimeByUs(deltaUs: number): boolean {
    if (!this.started || this.destroying) return false;
    if (!Number.isFinite(deltaUs) || deltaUs === 0) return true;
    // µs → NTP tick:每秒 2^32 tick ⇒ 每 µs = 4294.967296 tick(整数量级误差 < 1µs/1000s)。
    this.startNtp += BigInt(Math.round(deltaUs * 4294.967296));
    this.retimeUs += deltaUs;
    this.sendSync(true);
    log.info(`RAOP retime device=${this.opts.deviceId ?? "?"} deltaUs=${deltaUs} totalUs=${this.retimeUs}`);
    return true;
  }

  /** 本会话累计的运行中补偿平移(µs;诊断快照用)。 */
  get bridgeRetimeUs(): number {
    return this.retimeUs;
  }

  private async bindUdp(): Promise<void> {
    // 纯 IPv6 目标必须用 udp6 socket(否则 localIp 是 IPv4、SDP 地址族也错);
    // 现网 IPv4 目标行为逐字节不变。
    const family: "udp4" | "udp6" = net.isIP(this.opts.host) === 6 ? "udp6" : "udp4";
    const mk = (reuse: boolean) =>
      new Promise<dgram.Socket>((res, rej) => {
        const s = dgram.createSocket({ type: family, reuseAddr: reuse });
        s.on("error", rej);
        s.bind(0, () => res(s));
      });
    this.timeSocket = await mk(true);
    this.ctrlSocket = await mk(true);
    this.audioSocket = await mk(false);
    this.audioConnected = false;
    this.audioConnectPending = false;
    this.audioConnectFailed = false;
    this.audioPendingSends = [];
    this.localIp = this.audioSocket.address().address;
    // 临时验收辅助(2026-11-01,抓包「同刻同内容」验收):设备侧音频是 AES-128-CBC
    // 加密的(每设备独立会话密钥),被动抓包无法逐字节比对明文 —— 把本会话的
    // key/iv/ssrc/audio 端口落到日志,离线解密 pcap 做比对。仅当标记文件存在时输出
    // (容器内可运行时 touch/rm,无需重启);不影响任何投递路径。
    if (raopKeyLogEnabled()) {
      log.warn(`[raop-key] dev=${this.opts.deviceId ?? "?"} host=${this.opts.host} lport=${this.audioSocket.address().port} ssrc=${(this.ssrc >>> 0).toString(16)} enc=${this.rsa} key=${this.aesKey.toString("base64")} iv=${this.aesIv.toString("base64")}`);
    }
  }

  /**
   * 发一条 RTSP 请求。
   *
   * ⚠️ 请求行必须是 `METHOD url RTSP/1.0` 三段 —— **版本段不能省**(2026-10-20 定位):
   * 此前只发 `METHOD url`,真机 HiVi H5MKII **容错吸收**了非法请求行,所以一直没暴露;
   * 但标准合规的接收端(如 shairport-sync)会直接回 `RTSP/1.0 400 Bad Request`
   * (对端日志 `msg_handle_line fail` / `can't find an RTSP header`),表现为
   * 「ATV/AirPlay 接收器连不上、一个字都放不出来」。用 230 上的 shairport 做 A/B 实测:
   * 无版本段 → 400;补上 `RTSP/1.0` → ANNOUNCE/SETUP/RECORD 全 200。
   */
  private sendRtsp(method: string, body: string | Buffer | null, contentType: string | null, extra: [string, string][] = [], authRetry = false): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    if (!this.socket) return Promise.reject(new Error("RTSP socket closed"));
    this.rtspInFlight += 1;
    return new Promise((resolve, reject) => {
      // finish() 是普通函数声明(hoisted),其中的 `this` 不指向实例 ⇒ 先捕获。
      const self = this;
      const headers: [string, string][] = [
        ["CSeq", String(++this.cseq)],
        ["User-Agent", "iTunes/7.6.2 (Windows; N;)"],
        ["Client-Instance", this.clientInstance],
        ["Active-Remote", this.activeRemote],
        ...(this.dacpId ? [["DACP-ID", this.dacpId] as [string, string]] : []),
      ];
      if (this.session) headers.push(["Session", this.session]);
      // [B08] 已拿到挑战且配置了密码 ⇒ 本请求带 Digest Authorization。
      if (this.authChallenge && this.password) {
        headers.push(["Authorization", buildDigestAuthorization(this.authChallenge, {
          method,
          uri: this.url,
          password: this.password,
        })]);
      }
      if (extra.length) headers.push(...extra);
      let head = ` ${this.url} RTSP/1.0\r\n`;
      // [C03] body 允许 Buffer(auth-setup 的 0x01+X25519 公钥是二进制);
      // Content-Length 必须按实际字节数,文本仍走 latin1。
      let payload: Buffer = Buffer.alloc(0);
      if (contentType && body !== null) {
        payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1");
        head += `Content-Type: ${contentType}\r\nContent-Length: ${payload.length}\r\n`;
      }
      for (const [k, v] of headers) head += `${k}: ${v}\r\n`;
      head += "\r\n";
      const req = Buffer.concat([Buffer.from(method + head, "latin1"), payload]);

      let buf = "";
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const sock = this.socket;
      if (!sock) { reject(new Error("RTSP socket closed")); return; }
      const onClose = () => bad(new Error(`RTSP ${method} failed: socket closed`));
      const onErr = (e: unknown) => bad(e instanceof Error ? e : new Error(String(e)));
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        this.rtspInFlight = Math.max(0, this.rtspInFlight - 1);
        sock.off("data", onData);
        sock.off("close", onClose);
        sock.off("error", onErr);
      };
      const ok = (v: { status: number; headers: Record<string, string>; body: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      };
      const bad = (e: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("latin1");
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        this.socket?.off("data", onData);
        const rawHeaders = buf.slice(0, idx);
        let headBody = buf.slice(idx + 4);
        const firstLine = rawHeaders.split("\r\n")[0];
        const status = Number(firstLine.split(" ")[1] || 0);
        const headersOut: Record<string, string> = {};
        for (const line of rawHeaders.split("\r\n").slice(1)) {
          const i = line.indexOf(":");
          if (i < 0) continue;
          headersOut[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
        }
        const clen = parseInt(headersOut["content-length"] || "0", 10);
        if (headBody.length < clen) {
          const more = (chunk2: Buffer) => {
            headBody += chunk2.toString("latin1");
            if (headBody.length >= clen) {
              this.socket?.off("data", more);
              finish();
            }
          };
          this.socket?.on("data", more);
          return;
        }
        finish();
        function finish() {
          if (status >= 200 && status < 300) {
            ok({ status, headers: headersOut, body: headBody.slice(0, clen) });
            return;
          }
          // [B08] 401 + 已配置密码 + 本次尚未重试 ⇒ 解析挑战后带 Authorization 重发一次。
          // 与具体方法无关:规范接收端可能在任何一条握手请求上要求认证。
          if (status === 401 && !authRetry && self.password) {
            const challenge = parseDigestChallenge(headersOut["www-authenticate"]);
            if (challenge) {
              self.authChallenge = challenge;
              if (!settled) {
                settled = true;
                cleanup();
                self.sendRtsp(method, body, contentType, extra, true).then(resolve, reject);
              }
              return;
            }
          }
          bad(new RaopRtspError(
            `RTSP ${method} failed: ${firstLine}${headBody ? " — " + headBody.slice(0, 120) : ""}`,
            status,
            method,
            headersOut,
          ));
        }
      };
      sock.on("data", onData);
      sock.write(req);
      const waitMs = rtspTimeoutFor(
        method,
        this.handshakeDeadline > 0 ? this.handshakeDeadline - Date.now() : null,
      );
      timer = setTimeout(() => bad(new Error(`RTSP ${method} timeout(${waitMs}ms)`)), waitMs);
      // ★ 连接在等响应期间被关闭/出错:**必须 reject**,不能只 clearTimeout。
      //   旧实现只 `close → clearTimeout`,Promise 永不 settle ⇒ 子进程里的
      //   stop()/cast() 永久挂起(fork 模式 seek 报 `rpc 超时: cast (25000ms)`)。
      sock.once("close", onClose);
      sock.once("error", onErr);
    });
  }

  /** Fire-and-forget RTSP request: write it and resolve immediately without
   *  waiting for (or parsing) the reply. AirPlay volume SET_PARAMETER must be
   *  non-blocking: many receivers (e.g. HiVi H5MKII) accept it silently while
   *  streaming but never reply, and waiting ties up the HTTP handler (frontend
   *  volume slider stalls for the whole timeout). libraop's raopcl_set_volume
   *  is likewise asynchronous.
   *
   *  请求行同样必须带 `RTSP/1.0` 版本段 —— 与 sendRtsp 同一条契约;漏一处就等于
   *  那条控制指令(FLUSH / TEARDOWN / SET_PARAMETER)被合规接收端 400。 */
  private sendRtspNoWait(method: string, body: string | Buffer | null, contentType: string | null, extra: [string, string][] = []): void {
    if (!this.socket || this.socket.destroyed) return;
    const headers: [string, string][] = [
      ["CSeq", String(++this.cseq)],
      ["User-Agent", "iTunes/7.6.2 (Windows; N;)"],
      ["Client-Instance", this.clientInstance],
      ["Active-Remote", this.activeRemote],
      ...(this.dacpId ? [["DACP-ID", this.dacpId] as [string, string]] : []),
    ];
    if (this.session) headers.push(["Session", this.session]);
    // [B08] 认证挑战已缓存 ⇒ 控制类请求同样带 Digest Authorization。
    if (this.authChallenge && this.password) {
      headers.push(["Authorization", buildDigestAuthorization(this.authChallenge, {
        method,
        uri: this.url,
        password: this.password,
      })]);
    }
    if (extra.length) headers.push(...extra);
    let head = ` ${this.url} RTSP/1.0\r\n`;
    // [P1-06] body 允许 Buffer(DMAP/封面是二进制);文本仍按 latin1 落字节,
    // 保证 Content-Length 与实际写入字节数严格一致(避免 UTF-8 多字节被算成 2x)。
    let payload: Buffer = Buffer.alloc(0);
    if (contentType && body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1");
      head += `Content-Type: ${contentType}\r\nContent-Length: ${payload.length}\r\n`;
    }
    for (const [k, v] of headers) head += `${k}: ${v}\r\n`;
    head += "\r\n";
    this.socket.write(Buffer.concat([Buffer.from(method + head, "latin1"), payload]));
  }

  private sdp(): string {
    const lines = [
      "v=0",
      `o=iTunes ${this.sid} 0 IN ${net.isIP(this.localIp) === 6 ? "IP6" : "IP4"} ${this.localIp}`,
      "s=iTunes",
      `c=IN ${net.isIP(this.opts.host) === 6 ? "IP6" : "IP4"} ${this.opts.host}`,
      "t=0 0",
      "m=audio 0 RTP/AVP 96",
      "a=rtpmap:96 AppleLossless",
      `a=fmtp:96 ${CHUNK_LEN} 0 ${SAMPLE_SIZE} 40 10 14 ${CHANNELS} 255 0 0 ${this.opts.sampleRate}`,
    ];
    if (this.rsa) {
      const pub = resolveRsaPublicKey(this.opts.pk);
      const enc = rsaOaepEncrypt(pub, this.aesKey);
      lines.push(`a=rsaaeskey:${enc.toString("base64").replace(/=+$/, "")}`);
      lines.push(`a=aesiv:${this.aesIv.toString("base64").replace(/=+$/, "")}`);
    }
    return lines.join("\r\n") + "\r\n";
  }

  /** 建会话的**总**上限:bindUdp/建 TCP/三步 RTSP 任何一步卡住都必须失败返回。
   *  只给单步设超时不够 —— 卡在 bindUdp 这类「没有超时」的步骤上时,cast 会一直
   *  悬着并占住设备闸,后续所有流转全部排队(2026-10-21 HiVi 现场)。 */
  async connect(): Promise<RaopSession> {
    const budget = Number(process.env.AIRPLAY_CONNECT_BUDGET_MS) > 0
      ? Number(process.env.AIRPLAY_CONNECT_BUDGET_MS)
      : 12_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`RAOP connect 总超时(${budget}ms)`)), budget);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.doConnect(), timeout]);
    } catch (e) {
      // 半开资源就地收掉:否则下一次 cast 与残留 socket/会话并存。
      try { this.socket?.destroy(); } catch { /* ignore */ }
      try { this.audioSocket?.close(); this.ctrlSocket?.close(); this.timeSocket?.close(); } catch { /* ignore */ }
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async doConnect(): Promise<RaopSession> {
    this.destroying = false;
    const tBind = Date.now();
    await this.bindUdp();
    log.debug(`connect: UDP bind 完成 ${Date.now() - tBind}ms (local=${this.localIp})`);
    const tTcp = Date.now();
    await new Promise<void>((resolve, reject) => {
      const s = net.createConnection({ host: this.opts.host, port: this.opts.port }, () => {
        this.socket = s;
        resolve();
      });
      s.on("error", (e) => reject(e));
      setTimeout(() => reject(new Error("RTSP connect timeout")), 5000).unref();
    });
    log.debug(`connect: RTSP TCP 已连上 ${Date.now() - tTcp}ms`);
    this.url = `rtsp://${rtspUrlHost(this.opts.host)}:${this.opts.port}/${this.sid}`;

    // 握手总预算(见 HANDSHAKE_BUDGET_MS):三步串行,单步 10s 会让 cast 撞上 30s 硬顶。
    const hsBudget = Number(process.env.AIRPLAY_HANDSHAKE_BUDGET_MS) > 0
      ? Number(process.env.AIRPLAY_HANDSHAKE_BUDGET_MS)
      : HANDSHAKE_BUDGET_MS;
    this.handshakeDeadline = Date.now() + hsBudget;
    const hsT0 = Date.now();
    let audioPort = 0;
    let controlPort = 0;
    let timingPort = 0;
    try {
      // [C03] AP2 RAOP-compat：`et` 含 `4` 的 MFi 接收端要求先做 auth-setup
      //（libraop: rtspcl_auth_setup 在 ANNOUNCE 之前）。best-effort：失败仅告警。
      if (this.opts.et?.includes("4")) {
        const tAuth = Date.now();
        try {
          await this.sendRtsp("POST", buildAuthSetupBody(), "application/octet-stream");
          log.debug(`RTSP auth-setup ${Date.now() - tAuth}ms`);
        } catch (e: any) {
          log.warn(`[raop] auth-setup 失败(继续 RAOP): ${e?.message || e}`);
        }
      }
      const tAnnounce = Date.now();
      const announce = await this.sendRtsp("ANNOUNCE", this.sdp(), "application/sdp");
      this.session = announce.headers["session"] || null;
      log.debug(`RTSP ANNOUNCE ${announce.status} ${Date.now() - tAnnounce}ms`);

      // SETUP
      const ctrlPort = this.ctrlSocket!.address().port;
      const timePort = this.timeSocket!.address().port;
      const tSetup = Date.now();
      const setup = await this.sendRtsp("SETUP", null, null, [
        ["Transport", `RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;control_port=${ctrlPort};timing_port=${timePort}`],
      ]);
      log.debug(`RTSP SETUP ${setup.status} ${Date.now() - tSetup}ms`);
      const t = setup.headers["transport"] || "";
      for (const tok of t.split(";")) {
        const [k, v] = tok.split("=");
        if (k === "server_port") audioPort = parseInt(v, 10);
        if (k === "control_port") controlPort = parseInt(v, 10);
        if (k === "timing_port") timingPort = parseInt(v, 10);
      }
      if (!audioPort) throw new Error("RAOP SETUP: no server_port in Transport response");
      if (setup.headers["session"]) this.session = setup.headers["session"];

      // RECORD
      const ntp0 = ntpNow();
      // 🔴 MAJ-10:ntpNow 已是 host 开机纪元(可达 >27h),必须先 ToUint32 截断、
      // 再对齐(顺序反了会残 32 破坏 352 对齐;`>>> 0` 而非 `& 0xFFFFFFFF`——
      // 后者在边界得 −1,负余数让对齐失效)。唯一出处 bridgeMath.ntpToRtpMod。
      this.headTs = ntpToRtpMod(ntp0, this.opts.sampleRate, CHUNK_LEN);
      this.startTs = this.headTs;
      this.baseTs = this.headTs;
      this.startNtp = ntp0;
      const rtpInfo = `seq=${this.seq};rtptime=${this.headTs}`;
      const tRecord = Date.now();
      const record = await this.sendRtsp("RECORD", null, null, [["Range", "npt=0-"], ["RTP-Info", rtpInfo]]);
      log.debug(`RTSP RECORD ${record.status} ${Date.now() - tRecord}ms (握手总耗时 ${Date.now() - hsT0}ms)`);
      // 设备侧 RTSP 空闲超时(~60s)会主动掐会话:RECORD 后开始周期保活。
      this.startRtspKeepalive();
      // libraop: Audio-Latency (frames) from the RECORD reply adjusts the latency
      // the device expects us to honor in sync packets. Ours must be >= 1s of
      // frames, matching what cliraop uses by default (MS2TS(1000, sr)); the
      // device-side rtp hold depth is derived from the sync packet's
      // rtp_timestamp_latency field, so a too-small value underruns and stutters.
      const audioLatency = parseInt(record.headers["audio-latency"] || "", 10);
      if (Number.isFinite(audioLatency) && audioLatency > 0) {
        this.latencyFrames = Math.max(audioLatency, this.opts.sampleRate);
        // [2026-10-31] 保持深度只许**抬高**(MF_BRIDGE_RAOP_HOLD_MS,缺省 1000ms ⇒ 与历史完全一致)。
        // ⚠️ 上面那行必须保持原样:静态守卫 check-airplay-bridge.mjs 按字面量钉死
        //    `Math.max(audioLatency, this.opts.sampleRate)`,语义是「不得下沉归零」。
        //    抬高走下面的独立语句,不改被钉的表达式(2026-10-31 踩过一次:直接改成
        //    raopHoldFrames(...) 让守卫 28/29 转红)。
        const holdFrames = raopHoldFrames(this.opts.sampleRate);
        if (holdFrames > this.latencyFrames) this.latencyFrames = holdFrames;
        log.info(`audio latency: ${audioLatency} frames -> sync latency ${this.latencyFrames} frames (${Math.round(this.latencyFrames / this.opts.sampleRate * 1000)}ms)`);
      }
    } finally {
      this.handshakeDeadline = 0;
    }

    // ---- RTP plumbing ----
    // 音频目的端口只有 SETUP 之后才知道:先写入再建连接态 socket,并等它就绪,
    // 保证任何 sendChunk 都发生在 connect 完成之后(连接态 dgram 在 connect
    // 完成前 send 会同步抛错 —— 4.18.10 全设备断流的根因)。
    this.serverAudioPort = audioPort;
    this.startUdpListeners(controlPort, timingPort);
    await this.audioConnectReady();
    return { session: this.session || "", audioPort, controlPort, timingPort };
  }

  private url = "";

  private startUdpListeners(controlRport: number, timingRport: number): void {
    // Audio send target; a failed socket means the stream dies with it, so log
    // it (the stream loop / session finally will tear everything down).
    // [2026-12-02] 连接态 UDP + 错误分类:设备音频端口关闭时内核回填 ECONNREFUSED
    // (ICMP port unreachable)。这不算致命 socket 错误 —— 计数交给数据面看门狗,
    // 由它按「30s 内 ≥3 次」判会话死并重建,避免单包抖动直接杀流。
    this.audioSocket!.removeAllListeners("error");
    this.audioSocket!.on("error", (e) => {
      const code = String((e as NodeJS.ErrnoException)?.code || "");
      if (code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
        this.noteAudioSendError(code);
        return;
      }
      log.error("audio socket error", { host: this.opts.host, err: (e as Error)?.message || e });
      // 连接尚未建立时的 socket 级错误(如域名解析失败):降级为非连接态发送,
      // 绝不因为拿不到 ICMP 判据就让整条流停摆。
      if (!this.audioConnected) {
        this.audioConnectPending = false;
        this.audioConnectFailed = true;
        this.flushPendingAudioSends();
        this.resolveAudioConnectWaiters(false);
      }
      this.streaming = false;
    });
    this.ensureAudioConnected();
    // Control socket: reply to loss-retransmit requests + periodic sync.
    this.ctrlSocket!.on("message", (msg) => {
      // lost packet request: 4-byte RAOP header + seqno(2) + n(2), type 0x55|0x80
      if (msg.length >= 8 && (msg[1] & 0x7f) === 0x55) {
        this.lastDeviceSignalAt = Date.now();
        this.lastCtrlSignalAt = Date.now();
        const seqno = msg.readUInt16BE(4);
        const n = msg.readUInt16BE(6);
        this.onLoss(seqno, n, controlRport);
      }
      void timingRport;
    });
    // Timing socket: device-initiated NTP → echo back a D3 reply.
    // Layout must mirror libraop's rtp_time_pkt_t (32 bytes):
    //   hdr(4) | dummy(4) | ref_time(8) | recv_time(8) | send_time(8)
    // ref_time echoes the request's send_time (the device stuffs a 32-bit ms
    // counter into its low NTP word) so the device can compute a sane
    // roundtrip (gettime_ms() - reference). recv/send = our current NTP.
    this.timeSocket!.on("message", (msg, rinfo) => {
      this.lastDeviceSignalAt = Date.now();
      this.lastTimingAt = Date.now();
      this.timingCount++;
      const header = msg.subarray(0, 4);
      const reqSendTime = msg.subarray(24, 32);
      const reply = Buffer.alloc(32);
      reply[0] = header[0];
      reply[1] = 0x53 | 0x80;
      reply[2] = header[2];
      reply[3] = header[3];
      reqSendTime.copy(reply, 8);
      const now = ntpNow();
      const sec = Number(now >> 32n);
      const frac = Number(now & 0xffffffffn);
      writeNtp(reply, sec, frac, 16);
      writeNtp(reply, sec, frac, 24);
      this.timeSocket!.send(reply, rinfo.port, rinfo.address);
      log.info(`timing reply dev=${this.opts.deviceId ?? "-"} lport=${this.timeSocket!.address().port} rport=${rinfo.port} ref=${reqSendTime.toString("hex")} ntp=${sec}.${frac.toString(16)}`);
      // [B1] 设备时钟速率测量（2026-11-25 11:46 修正口径）
      // 原始报文实证：ref 是**完整 NTP 时间戳**（高 32 位秒 / 低 32 位分数）——
      // 两台相邻 3s 的差值 = 0x3_00000000 + 1116692 ≈ 3.0003s，除以 2^32 正好 3 秒。
      // 早前取低 4 字节只读了分数部分 ⇒ ppm 荒谬（14 亿）。
      // 用完整 64 位差值：ΔdevSec = Δraw / 2^32，与我们的 Δour 相比即速率比。
      {
        const devRaw = reqSendTime.readBigUInt64BE(0);
        const ourMs = Date.now();
        // [P1-04]设备时钟偏移采样(µs):与 P1-03 的 AP2 clockReady 同源语义,但这里
        // 由设备主动上报 ref 时间;只用于跨成员失步检测,不参与任何发送换算。
        const offUs = raopDeviceClockOffsetUs(devRaw, nowUs());
        if (offUs !== null) {
          this.deviceClockOffset = offUs;
          this.deviceClockOffsetAtMs = ourMs;
        }
        const base = this.timingRateBase;
        if (!base) {
          this.timingRateBase = { dev: devRaw, our: ourMs };
        } else {
          const dDevRaw = devRaw - base.dev;
          const dOur = ourMs - base.our;
          if (dOur >= 30_000 && dDevRaw > 0n) {
            const dDevSec = Number(dDevRaw) / 4294967296;
            const dOurSec = dOur / 1000;
            const ppm = Math.round((dDevSec / dOurSec - 1) * 1e6);
            log.info(
              `[timing-rate] dev=${this.opts.deviceId ?? "-"} windowMs=${dOur} devDeltaSec=${dDevSec.toFixed(6)} ourDeltaSec=${dOurSec.toFixed(3)} ppm=${ppm}`,
            );
            this.timingRateBase = { dev: devRaw, our: ourMs };
          }
        }
      }
    });
  }

  private audioBacklog = new Map<number, Buffer>();

  /** [OBS-LOSS] 设备请求补发但缓冲里已没有(补不到)的包数。 */
  get lossMissCount(): number {
    return this.lossMissPackets;
  }
  /** [OBS-LOSS] 设备请求补发的包总数。 */
  get lossRequestedCount(): number {
    return this.lossRequestedPackets;
  }
  /** [OBS-LOSS] 实际补发成功的包数。 */
  get lossResentCount(): number {
    return this.lossResentPackets;
  }
  /** [OBS-LOSS] 当前重传缓冲里的包数。 */
  get backlogPackets(): number {
    return this.audioBacklog.size;
  }
  /** [OBS-LOSS] 设备请求"未来包"(服务端尚未产生)的累计包数。 */
  get lossFutureCount(): number {
    return this.lossFuturePackets;
  }
  /** [OBS-LOSS] 因去重窗口跳过的累计包数(加固生效量的直接证据)。 */
  get lossDedupCount(): number {
    return this.lossDedupPackets;
  }
  /** [OBS-LOSS] 因重传速率预算耗尽跳过的累计包数。 */
  get lossThrottledCount(): number {
    return this.lossThrottledPackets;
  }
  /** [OBS-LOSS] 因落后可消费窗口太久而放弃的累计包数。 */
  get lossStaleCount(): number {
    return this.lossStalePackets;
  }
  /** [OBS-LOSS] backlog 当前最小 key(回绕安全);空缓冲返回 -1。 */
  get backlogHead(): number {
    return this.backlogHeadKey;
  }
  /** [OBS-LOSS] backlog 当前最大 key(回绕安全);空缓冲返回 -1。 */
  get backlogTail(): number {
    return this.backlogTailKey;
  }
  /** [OBS-LOSS] 当前已发送到的 seq;设备请求超过它即为"未来包"。 */
  get currentSeq(): number {
    return this.seq;
  }
  private backlogSeq = 0;

  /** exp4 实验开关(MF_BRIDGE_RAOP_CONNECT_PRIME):RECORD 后立即向设备灌 n 包
   *  静音(**无 SYNC**),把「RECORD → 设备见到 RTP 流」的间隔从桥的泵预热 6-7s
   *  压到 solo 量级 —— 验证 MUZO/Linkplay 是否因长静默期拒绝渲染主卧 DLNA 停播后
   *  的桥会话。ts 用 RECORD 协商的 startTs 起点(与真流时间线无关,真流 startTs
   *  由锚点重写);发完复位 started ⇒ 真·首包仍带 marker 位(libraop 语义);
   *  seq 连续不清零(设备侧重序缓冲按 seq 走)。仅实验用,缺省关闭。 */
  primeSilence(count: number, session?: RaopSession): boolean {
    // ★ 端口必须在**本函数内**应用:connect()/doConnect 只把端口装进返回的
    //   RaopSession,player 自身要到 stream()/streamBridge() 才写回。prime 在
    //   connect 后立即调用时 serverAudioPort 仍为 0 ⇒ dgram 抛
    //   "Port should be > 0 and < 65536. Received type number (0)",整段 prime 被吞
    //   (240 实证 14:11:57 / 14:13:16)。这里与 stream() 同语义自行应用。
    if (session?.audioPort) this.serverAudioPort = session.audioPort;
    if (session?.controlPort) this.serverControlPort = session.controlPort;
    if (count <= 0) return false;
    if (!this.audioSocket || this.destroying) {
      log.error(`prime silence skipped: audioSocket=${!!this.audioSocket} destroying=${this.destroying}`);
      return false;
    }
    if (!Number.isFinite(this.serverAudioPort) || this.serverAudioPort <= 0 || this.serverAudioPort > 65535) {
      log.error(`prime silence skipped: unresolved RTP target port=${this.serverAudioPort}(doConnect/RECORD 未完成?)`);
      return false;
    }
    const savedHead = this.headTs;
    const zeros = Buffer.alloc(CHUNK_LEN * 4);
    this.headTs = this.startTs >>> 0;
    try {
      for (let i = 0; i < count; i++) {
        if (!this.sendChunk(zeros)) break;
      }
    } finally {
      this.headTs = savedHead;
      this.started = false; // 真·首包保留 marker 位
      this.positionSec = ts2ms((this.headTs - this.baseTs) >>> 0, this.opts.sampleRate) / 1000;
    }
    log.info(`prime silence: ${count} chunks -> ${this.opts.host}:${this.serverAudioPort} (MF_BRIDGE_RAOP_CONNECT_PRIME, no SYNC, marker reserved)`);
    return true;
  }

  /** 换歌垫片窗静音续流(2026-10-29,240 实证根因):onBoundary(track) 到下一首
   *  first packet 之间有 ~2.5-3s 垫片窗(冷垫片 pendingTrackLeadUs 2500 + TTFB),
   *  期间 RTP 完全断流 ⇒ 设备 1.05s 缓冲放完后真饿 ~2s ⇒ MUZO/Linkplay 固件
   *  「欠载即假死、不自动重缓冲」,反复数次后接收端彻底放弃(零 timing/零重传,
   *  服务端数据面全健康也救不回),只有完整重握手能唤醒。
   *  本方法在垫片窗内按 8ms 节拍继续发静音块(seq 连续、时间戳续走旧时间线、
   *  无 SYNC),接收端全程有包不假死;新流仍由 0xE0 marker + 新 startTs 重锚,
   *  与垫片时间线无关。与 primeSilence 同语义:结束复位 started ⇒ 新流真·首包
   *  仍带 marker 位。返回发出的块数;shouldStop() 为真 / destroy / maxMs 到顶即停。 */
  async fillGapSilence(opts: { shouldStop: () => boolean; maxMs: number }): Promise<number> {
    if (!this.audioSocket || this.destroying) return 0;
    if (!Number.isFinite(this.serverAudioPort) || this.serverAudioPort <= 0 || this.serverAudioPort > 65535) return 0;
    const zeros = Buffer.alloc(CHUNK_LEN * 4);
    const stepMs = (CHUNK_LEN / this.opts.sampleRate) * 1000;
    const deadline = Date.now() + opts.maxMs;
    let next = performance.now();
    let sent = 0;
    while (!opts.shouldStop() && !this.destroying && Date.now() < deadline) {
      if (!this.sendChunk(zeros)) break;
      sent++;
      next += stepMs;
      const wait = next - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      else next = performance.now();
    }
    this.started = false; // 新流真·首包保留 marker 位(与 primeSilence 同语义)
    return sent;
  }

  /** Send one ALAC chunk as an RTP audio packet. Returns false when stopped. */
  sendChunk(pcm: Buffer): boolean {
    if (!this.audioSocket || this.destroying) return false;
    this.ensureAudioConnected();
    const enc = this.rsa ? aesCbcEncrypt(pcmToAlacRaw(pcm, pcm.length / 4, CHUNK_LEN), this.aesKey, this.aesIv) : pcmToAlacRaw(pcm, pcm.length / 4, CHUNK_LEN);
    const first = this.started ? 0 : 0x80;
    if (!this.started) this.started = true;
    this.seq = (this.seq + 1) & 0xffff;
    const pkt = Buffer.alloc(12 + enc.length);
    pkt[0] = 0x80;
    pkt[1] = 0x60 | first;
    pkt.writeUInt16BE(this.seq, 2);
    pkt.writeUInt32BE(this.headTs >>> 0, 4);
    pkt.writeUInt32BE(this.ssrc >>> 0, 8);
    enc.copy(pkt, 12);
    this.audioBacklog.set(this.seq, Buffer.from(pkt));
    this.backlogTailKey = this.seq;
    if (this.backlogHeadKey < 0) this.backlogHeadKey = this.seq;
    if (this.audioBacklog.size > this.backlogMaxPackets) {
      const firstKey = this.audioBacklog.keys().next().value as number;
      this.audioBacklog.delete(firstKey);
      const nextHead = this.audioBacklog.keys().next().value as number | undefined;
      this.backlogHeadKey = nextHead === undefined ? -1 : nextHead;
    }
    if (this.audioConnected || this.audioConnectFailed) {
      this.sendAudioPacket(pkt);
    } else {
      // ⚠️ 连接态 dgram 在 connect 完成前调用 send 会**同步抛错**
      //    (ERR_SOCKET_BAD_PORT;4.18.10 全设备断流事故根因)。连接建立中先入队,
      //    connect 回调里按序补发;握手阶段已 await 就绪,正常不会走到这里。
      if (this.audioPendingSends.length >= 64) this.audioPendingSends.shift();
      this.audioPendingSends.push(pkt);
    }
    this.lastSentTs = this.headTs >>> 0;
    this.headTs = (this.headTs + CHUNK_LEN) >>> 0;
    this.positionSec = ts2ms((this.headTs - this.baseTs) >>> 0, this.opts.sampleRate) / 1000;
    return true;
  }

  /** 连接态音频 socket(幂等):只有连接态才能收到设备 ICMP port unreachable 回填的
   *  ECONNREFUSED —— 这是不依赖 timing/固件的「会话数据面已死」信号。 */
  private ensureAudioConnected(): void {
    if (this.audioConnected || this.audioConnectPending || this.audioConnectFailed) return;
    if (!this.audioSocket || this.destroying) return;
    if (!Number.isFinite(this.serverAudioPort) || this.serverAudioPort <= 0) return;
    this.audioConnectPending = true;
    try {
      this.audioSocket.connect(this.serverAudioPort, this.opts.host, () => {
        this.audioConnectPending = false;
        this.audioConnected = true;
        this.flushPendingAudioSends();
        this.resolveAudioConnectWaiters(true);
      });
    } catch (e) {
      this.audioConnectPending = false;
      this.audioConnectFailed = true;
      log.warn("[raop] audio socket connect 失败(降级为非连接态发送)", { err: (e as Error)?.message || e });
      this.flushPendingAudioSends();
      this.resolveAudioConnectWaiters(false);
    }
  }

  /** 等连接态就绪(握手阶段收口):失败/超时返回 false,但不阻断建会话。 */
  private audioConnectReady(timeoutMs = 1500): Promise<boolean> {
    if (this.audioConnected) return Promise.resolve(true);
    this.ensureAudioConnected();
    if (this.audioConnected) return Promise.resolve(true);
    if (!this.audioConnectPending) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      this.audioConnectWaiters.push(finish);
    });
  }

  private resolveAudioConnectWaiters(ok: boolean): void {
    const waiters = this.audioConnectWaiters;
    this.audioConnectWaiters = [];
    for (const w of waiters) w(ok);
  }

  /** 按当前 socket 状态发一包:RTP 目的地址在连接态已由 connect 固定。 */
  private sendAudioPacket(pkt: Buffer): void {
    if (!this.audioSocket) return;
    const onErr = (err: Error | null): void => {
      if (err) this.noteAudioSendError(String((err as NodeJS.ErrnoException)?.code || "ESEND"));
    };
    try {
      if (this.audioConnected) {
        this.audioSocket.send(pkt, onErr);
      } else {
        // 降级路径:连接态不可用(建连失败)时沿用原非连接态发送。
        this.audioSocket.send(pkt, 0, pkt.length, this.serverAudioPort, this.opts.host, onErr);
      }
    } catch (e) {
      this.noteAudioSendError(String((e as NodeJS.ErrnoException)?.code || "ESEND"));
    }
  }

  private flushPendingAudioSends(): void {
    const pending = this.audioPendingSends;
    this.audioPendingSends = [];
    for (const pkt of pending) this.sendAudioPacket(pkt);
  }

  /** 记一次发送侧不可达错误(窗口只保留近 2 分钟,供 tick 观测 30s 计数)。 */
  private noteAudioSendError(code: string): void {
    const now = Date.now();
    this.audioSendErrTotal += 1;
    this.audioSendErrAtMs.push(now);
    if (this.audioSendErrAtMs.length > 64) this.audioSendErrAtMs.shift();
    // 死端口时每包都会报错(4/s),日志按「首包 + 每 20 次」抽样,避免刷屏。
    if (this.audioSendErrTotal === 1 || this.audioSendErrTotal % 20 === 0) {
      log.warn(`[raop] 数据面不可达 dev=${this.opts.deviceId ?? "?"} host=${this.opts.host} code=${code} 30s=${this.audioSendErrors30s} 累计=${this.audioSendErrTotal}`);
    }
  }

  /** [2026-12-02] 近 30s 发送侧不可达错误数(ICMP port unreachable 等,capability 无关)。 */
  get audioSendErrors30s(): number {
    const since = Date.now() - 30_000;
    let n = 0;
    for (let i = this.audioSendErrAtMs.length - 1; i >= 0 && this.audioSendErrAtMs[i] >= since; i--) n += 1;
    return n;
  }

  get audioSendErrorTotal(): number {
    return this.audioSendErrTotal;
  }

  get lastAudioSendErrorAtMs(): number {
    return this.audioSendErrAtMs.length > 0 ? this.audioSendErrAtMs[this.audioSendErrAtMs.length - 1] : 0;
  }

  /** 本会话设备侧是否发过任何反馈(timing 请求或 ctrl 重传请求)。 */
  get deviceFeedbackSeen(): boolean {
    return this.timingCount > 0 || this.lossRequests > 0;
  }

  /** 距最后一次设备侧反馈的毫秒数(从未见过返回 -1)。 */
  get deviceFeedbackAgeMs(): number {
    if (!this.deviceFeedbackSeen) return -1;
    return Date.now() - Math.max(this.lastTimingAt, this.lastCtrlSignalAt);
  }

  private serverAudioPort = 0;
  private serverControlPort = 0;

  private onLoss(seqno: number, n: number, controlPort: number): void {
    this.lossRequests++;
    this.lossRequestedPackets += Math.max(1, n);
    // 4.11.10 限速预算:按经过时间回填 token(cap = 1s 的量),首次调用自动满额。
    const nowMs = Date.now();
    const dtMs = nowMs - this.lossBudgetAtMs;
    this.lossBudgetAtMs = nowMs;
    this.lossBudgetTokens = Math.min(this.lossRatePps, this.lossBudgetTokens + (dtMs * this.lossRatePps) / 1000);

    let futureThis = 0;
    let missThis = 0;
    let dedupThis = 0;
    let throttledThis = 0;
    let staleThis = 0;
    for (let i = 0; i < n; i++) {
      const idx = (seqno + i) & 0xffff;
      // [OBS-LOSS] 回绕安全的"晚于"比较(RFC 1982 序列号算术):
      // 0 < (idx - this.seq) mod 2^16 < 2^15 ⇒ idx 严格晚于服务端已发到的位置,
      // 即设备要的是还没产生的包;== 0 表示正好是要最后一个已发包(可补发)。
      const ahead = (idx - this.seq) & 0xffff;
      if (ahead !== 0 && ahead < 0x8000) {
        futureThis++;
        continue;
      }
      // 4.11.10 过期判据:落后已发位置超过 stale 窗 ⇒ 设备已放弃该段(对应 libraop
      // 的 `too many missing frames` 前跳),继续补发只是给拥塞空口添堵。
      const behind = (this.seq - idx) & 0xffff;
      if (behind > this.lossStaleWindowPackets) {
        staleThis++;
        continue;
      }
      // 4.11.10 去重:同一 seq 在窗口内已补过 ⇒ 本轮风暴多半是重复请求,不再答复。
      const lastResent = this.lossResentAtMs.get(idx);
      if (lastResent !== undefined && nowMs - lastResent < this.lossDedupMs) {
        dedupThis++;
        continue;
      }
      const pkt = this.audioBacklog.get(idx);
      if (!pkt) {
        missThis++;
        continue;
      }
      // 4.11.10 限速:预算耗尽就跳过。不写 lossResentAtMs,设备再次请求时会重试。
      if (this.lossBudgetTokens < 1) {
        throttledThis++;
        continue;
      }
      this.lossBudgetTokens -= 1;
      this.lossResentAtMs.set(idx, nowMs);
      this.lossResentPackets++;
      // 重传答复 = 4 字节前缀(80 D6 00 01)+ **完整原始音频包**(含 12 字节 RTP 头,
      // seq/ts/ssrc 原样保留)。旧实现把原包前 4 字节改写成新头、长度不变,
      // 既丢掉了原 header 也没 +4 ⇒ 设备收到畸形重传包、反复重请求同一 seq,
      // 缓冲抽干后停止消费(240 实证 2026-11-03 10:10:50 seq=59642 连请 4 次)。
      const resend = Buffer.alloc(pkt.length + 4);
      resend[0] = 0x80;
      resend[1] = 0xd6;
      resend[2] = 0x00;
      resend[3] = 0x01;
      pkt.copy(resend, 4);
      if (this.ctrlSocket && controlPort) {
        this.ctrlSocket.send(resend, 0, resend.length, controlPort, this.opts.host);
      }
    }
    // 去重表只在异常增长时清理(正常会话最多 2048 个 key,不值得每请求遍历)。
    if (this.lossResentAtMs.size > 4096) {
      for (const [k, t] of this.lossResentAtMs) {
        if (nowMs - t >= this.lossDedupMs) this.lossResentAtMs.delete(k);
      }
    }
    // miss 沿用旧口径:backlog 查不到 + 未来包 + 过期放弃 都算"这次没补上";
    // 去重/限速是主动推迟(设备会再请),不摊进 miss,否则风暴窗口会把两者混为一谈。
    const unsatisfied = missThis + futureThis + staleThis;
    this.lossMissPackets += unsatisfied;
    this.lossDedupPackets += dedupThis;
    this.lossThrottledPackets += throttledThis;
    this.lossStalePackets += staleThis;
    this.lossFuturePackets += futureThis;
    // [OBS-LOSS] 窗口 miss:同 miss 口径(见上)。
    // ⚠️ 这个字段此前只被重置和打印、从未被累加 ⇒ 日志里 `miss=` 恒为 0,
    // 是**假象**,会让「补发到底成没成」完全不可观测(排查 HiVi 曲中失声期间
    // 一度据此误判"重传全部命中")。4.11.10 起按实际分类累加。
    this.lossWinMiss += unsatisfied;
    this.lossWinDedup += dedupThis;
    this.lossWinThrottled += throttledThis;
    this.lossWinStale += staleThis;
    this.lossWinFuture += futureThis;
    // [OBS-LOSS] 窗口聚合:200ms 一行,避免一次爆发 657 条请求刷屏
    if (nowMs - this.lossWinStartMs > 200) {
      if (this.lossWinCount > 0) {
        log.warn(`[raop-loss] dev=${this.opts.deviceId ?? "-"} req=${this.lossWinCount} seq0=${this.lossWinSeq0} seq1=${seqno} miss=${this.lossWinMiss} future=${this.lossWinFuture} dedup=${this.lossWinDedup} thr=${this.lossWinThrottled} stale=${this.lossWinStale} budget=${Math.floor(this.lossBudgetTokens)} backlog=${this.audioBacklog.size} cap=${this.backlogMaxPackets} head=${this.backlogHeadKey} tail=${this.backlogTailKey} cur=${this.seq} total=${this.lossRequests} totalMiss=${this.lossMissPackets}`);
      }
      this.lossWinStartMs = nowMs;
      this.lossWinCount = 0;
      this.lossWinMiss = 0;
      this.lossWinFuture = 0;
      this.lossWinDedup = 0;
      this.lossWinThrottled = 0;
      this.lossWinStale = 0;
      this.lossWinSeq0 = seqno;
    }
    this.lossWinCount++;
  }

  /** Periodic sync packet to control port (libraop _raopcl_send_sync). */
  private sendSync(first: boolean): void {
    if (!this.ctrlSocket || !this.started || this.destroying) return;
    const pkt = Buffer.alloc(20);
    pkt[0] = 0x80 | (first ? 0x10 : 0);
    pkt[1] = 0x54 | 0x80;
    pkt[2] = 0;
    pkt[3] = 7;
    pkt.writeUInt32BE((this.headTs - this.latencyFrames) >>> 0, 4);
    // NTP 锚点 = startNtp + (headTs - startTs) 对应的时长 —— **不能用**
    // ts2ntp(headTs):headTs 里含内容偏移(seek 后 +seekSec*rate),直接换算会把
    // 音频标到未来(实测 shairport 报 "31.08 seconds ahead" → 拖动后无声)。
    const elapsedTs = (this.headTs - this.startTs) >>> 0;
    const ntp = this.startNtp + ts2ntp(elapsedTs, this.opts.sampleRate);
    writeNtp(pkt, Number(ntp >> 32n), Number(ntp & 0xffffffffn), 8);
    pkt.writeUInt32BE(this.headTs >>> 0, 16);
    if (this.serverControlPort) this.ctrlSocket.send(pkt, 0, pkt.length, this.serverControlPort, this.opts.host);
  }

  private syncLoop(): void {
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (this.streaming && !this.paused) this.sendSync(false);
    }, 1000);
    this.syncTimer.unref?.();
  }

  /** Start pulling PCM from `producer` and streaming it.
   *
   *  Pacing: the producer decodes as fast as possible (see control.ts), so the
   *  real-time rhythm must be enforced here against the wall clock — each chunk
   *  carries CHUNK_LEN frames ≈ 7.98ms of audio. A drift-corrected accumulator
   *  keeps the average interval exactly realtime regardless of send cost, and
   *  re-anchors instead of bursting when decode can't keep up. The producer's
   *  PREFILL lead absorbs jitter so we never starve the receiver. */
  async stream(producer: PcmProducer, session: RaopSession): Promise<void> {
    if (session.audioPort) this.serverAudioPort = session.audioPort;
    if (session.controlPort) this.serverControlPort = session.controlPort;
    this.producer = producer;
    this.paused = false;
    this.streaming = true;
    this.syncLoop();
    this.stats = { chunks: 0, maxGapMs: 0, reanchors: 0, lastSendMs: performance.now(), startMs: Date.now() };
    const chunkDurMs = (CHUNK_LEN / this.opts.sampleRate) * 1000;
    // Anchor headTs to the wall clock for the whole stream (libraop gate
    // semantics: every chunk carries startTs + idx*CHUNK_LEN and is sent once
    // the wall clock has reached its slot). headTs therefore never drifts from
    // real time; SYNC 包的 NTP 由 startNtp + (headTs − startTs) 换算(见 sendSync),
    // 与 timing-reply 的 ntpNow() 同源,接收端的每秒校准才不会被 seek 偏移带歪。
    const wallStart = performance.now();
    // 真正开始推流的墙钟锚点:内容 `startTs` 就在这一刻开始播。seek 重建会话后
    // `startTs` 被重锚到内容位置(可能 +30s),SYNC 的 NTP 必须仍取"现在",
    // 否则接收端会把音频当成"未来 N 秒才该播"而一直保持静音(见 startNtp 注释)。
    this.startNtp = ntpNow();
    let idx = 0;
    let firstSyncSent = false;
    // 追赶(burst)时连续发送的包数:每 16 包让出一次事件循环。
    // 子进程里 RPC/IPC/RTSP 响应都靠事件循环的 poll 阶段;若 producer 的 10s
    // jitter buffer 一直有货,`await producer()` 只走微任务,连续数百包会把
    // 消息处理饿死(fork 模式 seek 的 RPC 超时根因之一)。16 包≈128ms 音频,
    // 让出一次 setImmediate 对发流节拍无可感知影响。
    let burst = 0;
    while (this.streaming && !this.destroying) {
      if (this.paused) {
        // Freeze the RTP clock while paused: no chunks go out, so idx (and thus
        // headTs) must not advance or the content timeline desyncs from the PCM.
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const target = wallStart + idx * chunkDurMs;
      const now = performance.now();
      const delay = target - now;
      if (delay > 0) {
        burst = 0;
        await new Promise((r) => setTimeout(r, delay));
      } else {
        // Fell behind (decode/scheduling): send immediately to catch up with
        // the real clock — timestamps stay continuous (no jumps, no holes).
        this.stats.reanchors++;
        if (++burst >= 16) {
          burst = 0;
          await new Promise((r) => setImmediate(r));
        }
      }
      this.headTs = (this.startTs + idx * CHUNK_LEN) >>> 0;
      const pcm = await this.producer();
      if (pcm === null || this.destroying) { log.warn(`stream break: pcm=${pcm !== null} destroying=${this.destroying} streaming=${this.streaming}`); break; }
      if (!this.sendChunk(pcm)) { log.warn(`stream break: sendChunk false, audioSocket=${!!this.audioSocket} destroying=${this.destroying}`); break; }
      // libraop sends the first sync only after the first audio packet has gone
      // out, so the receiver has real data to anchor its latency on.
      if (!firstSyncSent) { firstSyncSent = true; this.sendSync(true); }
      idx++;
      this.stats.chunks++;
      const nowSend = performance.now();
      const gap = nowSend - this.stats.lastSendMs;
      if (gap > this.stats.maxGapMs) this.stats.maxGapMs = gap;
      this.stats.lastSendMs = nowSend;
    }
    this.streaming = false;
    const s = this.stats;
    if (s) {
      const secs = (Date.now() - s.startMs) / 1000;
      log.info(`stream done: ${s.chunks} chunks / ${secs.toFixed(1)}s = ${(s.chunks / Math.max(secs, 0.001)).toFixed(1)}/s (expect ${(44100 / CHUNK_LEN).toFixed(1)}), maxGap=${s.maxGapMs.toFixed(0)}ms, reanchors=${s.reanchors}, loss=${this.lossRequests}`);
    }
  }

  // -------------------------------------------------------------------------
  // 桥接推流路径(Phase 4,spec §3.3/§3.5/§4.5)—— 与旧 stream() 物理分离
  // -------------------------------------------------------------------------

  /** 等到目标 host µs 时刻(桥接节拍专用)。
   *  循环上限 50ms 重读时钟:node 定时器只会晚不会早,保证「不早于 sendAt」判据;
   *  假时钟(测试)与真实定时器解耦时也只多轮询不挂死。 */
  private async waitUntilUs(targetUs: bigint): Promise<void> {
    for (;;) {
      // ★(2026-11-19) 等待必须可中止：`flush()`(时间线复位路径同步调用)把
      //   `streaming` 置 false 后，旧实现仍会一直等到 sendAt 才回循环条件 ——
      //   最长 2s 窗口里它继续按**已作废的** startTs 发包，与新起的 streamBridge
      //   时间戳叠加(240 实测 idx 25788/240 交错) ⇒ 设备收到两套时间线 ⇒
      //   pacing 恒 lag 600ms + 欠载静默。这里 50ms 一轮，最迟一个轮询即退出。
      if (!this.streaming || this.destroying) return;
      const delayUs = Number(targetUs - nowUs());
      if (delayUs <= 0) return;
      // 10ms 粒度（原 50ms）：时间线复位后旧循环最多再发 1 帧（8ms/帧）旧包即退出，
      // 而不是十余帧。定时器仅在本包需等待未来 sendAt 时才转，成本可忽略。
      await new Promise((r) => setTimeout(r, Math.min(delayUs / 1000, 10)));
    }
  }

  /**
   * AirPlay 桥接专用推流(四锚点精确驱动,§3.3/§4.5)。
   *
   * 与旧 `stream()`(native cast,墙钟 drift-corrected accumulator)物理分离,互不共用节拍:
   *   - 锚点:四字段一次写齐(MAJ-09)—— baseTs/startTs/headTs 同值 + startNtp = ntp(A′−L);
   *     RTP↔NTP 映射 = SYNC 的 (headTs−L) ↔ startNtp+(headTs−startTs)/rate,首包可听 = A′。
   *   - 节拍:sendAt(i) = audibleAt(i) − L − SAFETY(§3.3),audibleAt(i) = A′ + i·352/rate;
   *     迟到追发不改映射,记 latePackets(连续过期 = lead 不足,上层报警/重锚)。
   *   - 跳段:BridgeSession 漂移对齐发现欠料超上限时经 bridgeSkipFrames() 前移 startTs,
   *     本循环每包按 startTs + idx·CHUNK_LEN 重算 headTs,自动跟随(baseTs 不动 ⇒
   *     positionSec 恒等于内容位置);普通重叠裁头丢弃输出样本即可,RTP 自洽。
   *   - 无 ack 诚实语义(§3.5):本路径绝不伪造设备播放确认;锚点经 scheduledAnchorUs 上报。
   *   - 🔉 bridge 路径禁用 prepareSeek()/setStartPosition()/cast seekSec(AirPlay 无 seek,
   *     seek = 重建会话/换代次,§5.4)。
   */
  async streamBridge(producer: PcmProducer, session: RaopSession, anchor: RaopBridgeAnchor): Promise<BridgeStreamEndReason> {
    if (session.audioPort) this.serverAudioPort = session.audioPort;
    if (session.controlPort) this.serverControlPort = session.controlPort;
    this.producer = producer;
    this.paused = false;
    this.streaming = true;
    this.syncLoop();
    this.stats = { chunks: 0, maxGapMs: 0, reanchors: 0, lastSendMs: performance.now(), startMs: Date.now() };
    // 🔴 四字段锚点一次写齐(MAJ-09/§3.3):baseTs/startTs/headTs 同值 + startNtp = ntp(A′−L)。
    //    只替换其中两个会让 positionSec / SYNC 映射当场错乱;模域 >>> 0(MAJ-10)。
    this.baseTs = anchor.baseTs >>> 0;
    this.startTs = anchor.startTs >>> 0;
    this.headTs = anchor.headTs >>> 0;
    this.startNtp = anchor.startNtp;
    // L 不得归零(§3.3):RECORD 协商的接收端保持深度;SYNC offset4 与锚点公式用同一值。
    if (Number.isFinite(anchor.latencyFrames) && anchor.latencyFrames > 0) {
      this.latencyFrames = Math.max(1, Math.round(anchor.latencyFrames));
    }
    this.positionSec = ts2ms((this.headTs - this.baseTs) >>> 0, this.opts.sampleRate) / 1000;
    // ---- 跨曲重锚(L1+L2,Fix G,对标 MA 的 FLUSH+重 START)----
    // L1:若新锚起点早于上一包(headTs 回退),强制 baseTs/startTs/headTs 三者同量前跳,
    //   保证 positionSec 与 SYNC 映射不变(只动 RTP 起点,不重标内容)。
    // 用户 seek/next/prev 允许 ts 回拨（MA 实测 −1.588~−1.695s）：此时不得强制前跳，
    // 否则会把「回拨」抹成「续接」，与基线签名不符。自动换歌仍走前跳保护。
    if (this.lastSentTs >= 0 && anchor.rewindFrames !== undefined && anchor.rewindFrames > 0) {
      // D6/P1(2026-10-31):用户手动 next/prev —— 以「上一包 ts」为基准显式回拨。
      // 基线 17 次实测:seq +1、新流首包 ts 相对上一包 **−1.588～−1.695s**(p50 1.662)。
      // 只下移 RTP ts 三者(startNtp 不变)⇒ 可听时刻不变;R 按 352 对齐保持模域自洽。
      const sr = this.opts.sampleRate;
      const R = Math.min(
        Math.max(CHUNK_LEN, Math.round(anchor.rewindFrames / CHUNK_LEN) * CHUNK_LEN),
        0x8000_0000,
      );
      const base = (this.lastSentTs + CHUNK_LEN - R) >>> 0;
      this.baseTs = base;
      this.startTs = base;
      this.headTs = base;
      this.positionSec = ts2ms((this.headTs - this.baseTs) >>> 0, sr) / 1000;
      log.info(`bridge manual rewind: -${R} frames (${(R / sr).toFixed(3)}s) seq=${(this.seq + 1) & 0xffff}`);
    } else if (this.lastSentTs >= 0 && anchor.allowTsRewind !== true) {
      const sr = this.opts.sampleRate;
      const minNext = (this.lastSentTs + CHUNK_LEN) >>> 0;
      const ahead = (minNext - this.startTs) >>> 0;
      if (ahead !== 0 && ahead < 0x8000_0000) {
        this.baseTs = (this.baseTs + ahead) >>> 0;
        this.startTs = (this.startTs + ahead) >>> 0;
        this.headTs = (this.headTs + ahead) >>> 0;
        log.warn(`bridge re-anchor: 时间线强制前跳 ${ahead} frames (${((ahead / sr) * 1000).toFixed(1)}ms)`);
      }
    }
    this.bridgeLatePackets = 0;
    this.bridgePacingShiftUs = 0n;
    this.bridgePacingRebaseAtMs = 0;
    const rate = this.opts.sampleRate;
    let idx = 0; // 已发包数(内容样本 [idx·352, (idx+1)·352) 的序号)
    let endedBy: BridgeStreamEndReason = "stopped";
    let firstSyncSent = false;
    let burst = 0;
    /** 「小滞后」连续计数起点(host µs;null = 当前不滞后)。
     *  只有滞后**连续** ≥ BRIDGE_REBASE_PERSIST_MS 才前移 pacing —— 单拍抖动
     *  (欠料等待 40ms + socket 调度)绝不能触发,否则会切成「停喂-追发」振荡。 */
    let lagRunSinceUs: bigint | null = null;
    while (this.streaming && !this.destroying) {
      if (this.paused) {
        // 冻结 RTP 时钟(与 stream() 同语义):不出包,headTs 不推进。
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      // 先取料再等节拍:producer 阻塞(欠料)期间越过 sendAt ⇒ 记 latePackets,追发不改映射。
      // P2 F04:audible 在取料前算好并回传 —— 桥侧公告混音要按该块**可听时刻**对齐
      // (producer 产出即写 socket,提前量 ≈ L+SAFETY)。
      const beatUs = anchor.beatAnchorUs ?? anchor.anchorUsShifted;
      const audible = audibleAtUs(idx * CHUNK_LEN, beatUs, rate);
      const pcm = await this.producer({ audibleAtUs: audible });
      if (pcm === null || this.destroying) {
        endedBy = pcm === null ? "producer" : "destroy";
        log.warn(`bridge stream break: pcm=${pcm !== null} destroying=${this.destroying} streaming=${this.streaming}`);
        break;
      }
      // 发送节拍(§3.3):sendAt = audibleAt − L − SAFETY(换算唯一出处 bridgeMath)。
      // 基准 = beatAnchorUs(**不含成员补偿**;旧调用方回落 anchorUsShifted)⇒ 同内容
      // 在各成员的同刻送包时刻一致(2026-11-01 群组同内容同步)。RTP 映射仍用
      // anchorUsShifted ⇒ 成员补偿只把该设备出声时刻平移。
      // pacingShiftUs:暂停恢复/长饥饿后的 pacing 重锚(§5.4)—— sendAt 落后墙钟超过
      // BRIDGE_RESUME_REBASE_US ⇒ 内容时间线未变而墙钟前跳,把 pacing 参考前移,
      // RTP 映射(startTs/startNtp)不动,恢复段不计 latePackets;恢复首包立即发出。
      const sendAt = sendAtUs(audible, anchor.latencyFrames, rate) + this.bridgePacingShiftUs;
      if (nowUs() < sendAt) {
        burst = 0;
        lagRunSinceUs = null;
        await this.waitUntilUs(sendAt);
        if (this.paused) {
          // 等待期间被暂停:冻结(不发包、headTs 不推进;本包 ≤8ms 内容让位给暂停点)。
          continue;
        }
      } else {
        const now = nowUs();
        const lagUs = Number(now - sendAt);
        if (lagUs > BRIDGE_RESUME_REBASE_US) {
          // 暂停恢复/长饥饿:整体时间线落后墙钟 → pacing 前移,恢复首包立即发,
          // 后续包按新节拍(不重取料,已取到的本包照发 —— 不得造成内容缺口)。
          this.bridgePacingShiftUs += BigInt(lagUs);
          this.bridgePacingRebaseAtMs = Date.now();
          lagRunSinceUs = null;
          log.info(`bridge pacing rebase: +${lagUs}µs (pause/starvation recovery, RTP 映射不动) idx=${idx}`);
        } else if (lagUs > BRIDGE_REBASE_LAG_US) {
          // 2026-11-02 判据修复:小幅但**持续**的滞后(HiVi 实测恒定 ~522ms)永远够不到
          // 上面的 2s 阈值 ⇒ 整首歌带着欠账跑、每秒欠一块。这里给第二条阈值:
          // 连续 ≥1s 仍 >150ms ⇒ 同样前移 pacing(lag 全量),让设备缓冲先排空。
          // 前移期间本包仍照发(不制造内容缺口);前移后 sendAt 落未来,自然停喂。
          if (lagRunSinceUs === null) lagRunSinceUs = now - BigInt(lagUs);
          if (now - lagRunSinceUs >= BigInt(BRIDGE_REBASE_PERSIST_MS) * 1000n) {
            this.bridgePacingShiftUs += BigInt(lagUs);
            this.bridgePacingRebaseAtMs = Date.now();
            log.warn(`bridge pacing rebase(lag): +${lagUs}µs (持续 ≥${BRIDGE_REBASE_PERSIST_MS}ms > ${BRIDGE_REBASE_LAG_US}µs, RTP 映射不动) idx=${idx}`);
            lagRunSinceUs = null;
          } else {
            // 尚未达到持续阈值:按普通 late 追发(与改动前同口径)。
            this.bridgeLatePackets++;
            if (++burst >= 4) {
              burst = 0;
              await new Promise((r) => setImmediate(r));
            }
          }
        } else {
          lagRunSinceUs = null;
          // 短滞后(欠料等待/调度抖动):追发 + 计 late(与改动前逐字节一致)。
          this.bridgeLatePackets++;
          if (++burst >= 4) {
            // 连续追赶也让出事件循环(与 stream() 同理:勿饿死 IPC/RTSP 处理;
            // Phase 5 由 16 放宽到 4:追发段最长 4 连发,IPC 响应更及时)。
            burst = 0;
            await new Promise((r) => setImmediate(r));
          }
        }
      }
      // headTs 每包按 startTs + idx·CHUNK_LEN 重算:裁头(bridgeSkipFrames)前移 startTs 后自动跟随。
      this.headTs = (this.startTs + idx * CHUNK_LEN) >>> 0;
      if (!this.sendChunk(pcm)) {
        endedBy = "send";
        log.warn(`bridge stream break: sendChunk false, audioSocket=${!!this.audioSocket} destroying=${this.destroying}`);
        break;
      }
      // libraop 语义:首包发出后才发首条 SYNC(接收端有真实数据可锚定)。
      // 此刻 headTs 已被 sendChunk 推进一包 ⇒ SYNC 映射恒定带 ≤8ms 共模滞后
      // (与旧 stream()/libraop 同一口径;同组各设备一致,不影响互相对齐)。
      if (!firstSyncSent) {
        firstSyncSent = true;
        // exp4:首 SYNC 对齐 solo 语义(首个 RTP 出包时刻 startNtp=now)—— 验证
        // MUZO 对 anchor−L 映射的接受度;只动 NTP 锚,RTP 节拍/pacing 不变。缺省关闭。
        if (raopBridgeFirstSyncNowEnabled()) {
          this.startNtp = ntpNow();
          log.info("bridge first SYNC now-semantics (MF_BRIDGE_RAOP_FIRST_SYNC_NOW)");
        }
        this.sendSync(true);
      }
      idx++;
      this.stats.chunks++;
      const nowSend = performance.now();
      const gap = nowSend - this.stats.lastSendMs;
      if (gap > this.stats.maxGapMs) this.stats.maxGapMs = gap;
      this.stats.lastSendMs = nowSend;
      if (idx === 1) log.info(`bridge first packet: deviationUs=${Number(nowUs() - sendAt)} (>=0 means not earlier than sendAt)`);
    }
    this.streaming = false;
    // v4.9.7:while 因 streaming/destroying 退出而未走 break 时归一("stopped" 或 "destroy")。
    if (endedBy === "stopped" && this.destroying) endedBy = "destroy";
    const s = this.stats;
    if (s) {
      const secs = (Date.now() - s.startMs) / 1000;
      log.info(`bridge stream done: ${s.chunks} chunks / ${secs.toFixed(1)}s, maxGap=${s.maxGapMs.toFixed(0)}ms, latePackets=${this.bridgeLatePackets}, loss=${this.lossRequests}, endedBy=${endedBy}`);
    }
    return endedBy;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** Prepare for an in-place seek WITHOUT tearing down the RTSP session.
   *
   *  Flushes the receiver's audio buffer (RAOP FLUSH with the new anchor),
   *  then resets all per-stream state so a fresh `stream()` call picks up at
   *  file-time `seekSec`: re-anchored startTs (clock keeps its session base),
   *  new RTP seq, first-packet marker, cleared retransmit backlog, stopped
   *  sync timer, and a positionSec that already reflects the target. A FLUSH
   *  rejection is non-fatal: the 0xE0 first-packet marker on the next stream
   *  re-anchors receivers that don't answer FLUSH. */
  async prepareSeek(seekSec: number): Promise<void> {
    this.streaming = false; // no further chunks from the old timeline
    this.paused = false;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    this.startTs = seekStartTs(this.baseTs, seekSec, this.opts.sampleRate, CHUNK_LEN);
    // ⚠️ **seq 必须保持连续**,不能随机重置(2026-10-21 240 现网「HiVi 拖动后彻底无声」)。
    // RTP 的 16 位 seq 是接收端判丢包的唯一依据:一重置,设备会认为中间缺了一大段包,
    // 持续发 NACK 重传请求(实测 seek 后 loss 每秒 +30),而旧包已清空无从补发 ⇒
    // 设备一直等"丢失的包",时间线停住 = 无声。原地 seek 只需要**新的 rtptime + marker**,
    // seq 继续递增即可(与 libraop 的 flush 语义一致)。
    this.started = false;
    this.audioBacklog.clear();
    this.backlogSeq = 0;
    // [OBS-LOSS] 缓冲已清空 ⇒ head/tail 必须一并回到 -1,否则日志会继续打印
    // 一个已经不存在的 key 区间(seek 后尤其容易误判"请求在范围内却查不到")。
    this.backlogHeadKey = -1;
    this.backlogTailKey = -1;
    this.positionSec = seekSec;
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.sendRtsp("FLUSH", null, null, [["RTP-Info", `seq=${this.seq};rtptime=${this.startTs}`]]);
      } catch (e) {
        log.warn(`RAOP FLUSH rejected (${(e as Error)?.message}); relying on first-packet marker`);
      }
    }
    // [P1-06] 原地 seek = 接收端 flush 后重启:MA 会重发 PROGRESS(WiiM 等设备没有
    // 新 PROGRESS 会保持静音),这里强制补一条,不等 25s keep-alive。
    if (this.metadata) this.sendProgress({ startup: false, force: true });
  }

  /** 新会话起播时的内容起点(秒):只重锚 RTP 时间线与上报位置,**不发 FLUSH**。
   *  用于「seek 时无活会话、只能新起会话」路径 —— 新 RTSP 会话刚建立,没有旧时间线需要冲刷。
   *  (2026-10-21:HiVi 对 FLUSH 后的原地重锚处理不正确 → 拖动后无声,故 seek 改重建。) */
  setStartPosition(seekSec: number): void {
    this.startTs = seekStartTs(this.baseTs, seekSec, this.opts.sampleRate, CHUNK_LEN);
    this.positionSec = seekSec;
    this.started = false;
  }

  /** Send volume via SET_PARAMETER (dB, -30..0). Fire-and-forget: receivers
   *  often never reply while streaming, so waiting blocks the caller. */
  setVolumeDb(db: number): void {
    this.sendRtspNoWait("SET_PARAMETER", `volume: ${db.toFixed(2)}\r\n`, "text/parameters");
    log.info(`SET_PARAMETER volume=${db.toFixed(2)} (no-wait)`);
  }

  // ---- [P1-06] 元数据 / 封面 / PROGRESS(对齐 MA RAOP 契约)----

  /** 推当前曲目文本元数据(DMAP `application/x-dmap-tagged`)。
   *  同时按需启动 PROGRESS:可听时刻后首条 + 25s keep-alive(防部分 RAOP 设备
   *  「无 PROGRESS 不出声」以及 ATV/HomePod 因长期无进度而断开)。 */
  sendMetadata(
    meta: AirPlayMetadata,
    opts: { wantText?: boolean; wantProgress?: boolean } = {},
  ): void {
    this.metadata = meta;
    if (opts.wantText !== false) {
      const body = encodeMetadata(meta);
      this.sendRtspNoWait("SET_PARAMETER", body, "application/x-dmap-tagged", [
        ["RTP-Info", `rtptime=${this.baseTs >>> 0}`],
      ]);
      log.info(`SET_PARAMETER metadata title=${JSON.stringify(meta.title ?? "")} artist=${JSON.stringify(meta.artist ?? "")} album=${JSON.stringify(meta.album ?? "")} bytes=${body.length}`);
    }
    // 身份变更后重置进度去重(MA `_last_progress_sent=None`):即使位置 0 也要重发。
    this.lastProgressSentSec = Number.NEGATIVE_INFINITY;
    this.clearMetadataTimers();
    if (opts.wantProgress !== false) {
      this.mdFirstProgressTimer = setTimeout(() => {
        this.mdFirstProgressTimer = null;
        if (this.streaming) this.sendProgress({ startup: true, force: true });
      }, MD_PROGRESS_AUDIBLE_DELAY_MS);
      this.mdFirstProgressTimer.unref?.();
      this.mdProgressTimer = setInterval(() => {
        if (this.streaming) this.sendProgress({ startup: false });
      }, MD_PROGRESS_KEEPALIVE_MS);
      this.mdProgressTimer.unref?.();
    }
  }

  /** 推封面(`SET_PARAMETER` + image/*;调用方负责取字节/判 mime)。 */
  sendArtwork(data: Buffer, mime: string): void {
    if (!data.length) return;
    this.sendRtspNoWait("SET_PARAMETER", data, mime, [
      ["RTP-Info", `rtptime=${this.baseTs >>> 0}`],
    ]);
    log.info(`SET_PARAMETER artwork mime=${mime} bytes=${data.length}`);
  }

  /** 推进度锚点:`progress: display/pos/end`,单位 = RTP 采样位置(与 OwnTone 同口径)。
   *  `start = baseTs`(曲目零点),`pos = baseTs + 当前内容位置`,`end = start + 时长`;
   *  `display = start − (startup ? 15360 : 30720)` 采样。相差 <2s 默认不重发。 */
  sendProgress(
    opts: { startup?: boolean; force?: boolean; positionSec?: number; durationSec?: number } = {},
  ): boolean {
    const rate = this.opts.sampleRate;
    const posSec = Math.max(0, opts.positionSec ?? this.positionSec);
    const durSec = opts.durationSec ?? this.metadata?.durationSec ?? 0;
    if (!opts.force && Number.isFinite(this.lastProgressSentSec)
      && Math.abs(posSec - this.lastProgressSentSec) < 2) return false;
    const start = this.baseTs >>> 0;
    const delay = opts.startup ? MD_DELAY_STARTUP_SAMPLES : MD_DELAY_SWITCH_SAMPLES;
    const display = (start - delay) >>> 0;
    const pos = Math.max(start + Math.round(posSec * rate), start) >>> 0;
    const end = durSec > 0 ? (start + Math.round(durSec * rate)) >>> 0 : pos;
    this.sendRtspNoWait("SET_PARAMETER", formatProgressLine(display, pos, end), "text/parameters");
    this.lastProgressSentSec = posSec;
    log.info(`SET_PARAMETER progress=${display}/${pos}/${end} (${posSec.toFixed(1)}s/${durSec.toFixed(1)}s)`);
    return true;
  }

  private clearMetadataTimers(): void {
    if (this.mdFirstProgressTimer) { clearTimeout(this.mdFirstProgressTimer); this.mdFirstProgressTimer = null; }
    if (this.mdProgressTimer) { clearInterval(this.mdProgressTimer); this.mdProgressTimer = null; }
  }

  /** Reset the stream so a new source can start at a given second.
   *
   *  2026-10-31(D6/P1)对齐 MA：**用户操作(seek/next/prev)恰 1 次 RTSP FLUSH、0 RECORD**。
   *  - 只冲刷接收端旧时间线,不重置 `seq`(RTP seq 跨曲/跨操作严格连续);
   *  - `rtptime` 取当前 `headTs`,供接收端按新映射重锚;新流首包 0xE0 marker 兜底;
   *  - [T-05] 等设备回执(MA `[STATUS] flushed` 等价物):RTSP FLUSH 的 2xx 即确认,
   *    回执里的 head(本地 NTP 映射)+ `Audio-Latency` 记入 `lastFlushAck`。
   *    超时仍以 `RTSP_CLEANUP_TIMEOUT_MS`(2.5s)兜底且**绝不阻断** seek ——
   *    HiVi 等接收端收下 FLUSH 但不回包,新流首包 0xE0 marker 仍会重锚。
   *    回执等待在后台进行(调用方本就不 await),不拖慢音频节拍。 */
  async flush(): Promise<void> {
    this.started = false;
    this.streaming = false;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    this.audioBacklog.clear();
    this.backlogSeq = 0;
    this.backlogHeadKey = -1;
    this.backlogTailKey = -1;
    if (!this.socket || this.socket.destroyed) return;
    const seq = this.seq;
    const rtptime = this.headTs >>> 0;
    const headHostUs = this.frozenHeadHostUs();
    const extra: [string, string][] = [["RTP-Info", `seq=${seq};rtptime=${rtptime}`]];
    // 上一轮回执未返回:本次仍立即下发(新 RTP-Info 不能被旧等待拖住),但不再叠加等待者。
    if (this.flushInFlight) {
      this.sendRtspNoWait("FLUSH", null, null, extra);
      log.info(JSON.stringify({ ev: "flush-superseded", seq, rtptime, note: "previous-ack-in-flight" }));
      return;
    }
    this.flushInFlight = true;
    const sentAtMs = Date.now();
    try {
      const res = await this.sendRtsp("FLUSH", null, null, extra);
      const latency = parseInt(res.headers["audio-latency"] ?? "", 10);
      const ack: FlushAck = {
        atMs: Date.now(),
        status: res.status,
        seq,
        rtptime,
        headHostUs,
        latencyFrames: Number.isFinite(latency) ? latency : null,
        rttMs: Date.now() - sentAtMs,
      };
      this.lastFlushAck = ack;
      log.info(JSON.stringify({ ev: "flush-ack", ...ack }));
    } catch (e) {
      // 设备收下 FLUSH 但不回包(实测 HiVi)或通道已断:不阻断 seek,留痕即可。
      log.warn(JSON.stringify({
        ev: "flush-ack-timeout",
        seq,
        rtptime,
        rttMs: Date.now() - sentAtMs,
        err: (e as Error)?.message ?? String(e),
      }));
    } finally {
      this.flushInFlight = false;
    }
  }

  /** [T-05] 冻结 head(即将下发的 `headTs`)的可听 host µs。
   *  NTP 映射 = startNtp + (headTs − startTs)/rate;startNtp 尚未建立时返回 null。 */
  private frozenHeadHostUs(): number | null {
    if (this.startNtp <= 0n) return null;
    const elapsed = (this.headTs - this.startTs) >>> 0;
    return Number(ntpToHostUs(this.startNtp + ts2ntp(elapsed, this.opts.sampleRate)));
  }

  async stop(): Promise<void> {
    this.destroying = true;
    this.streaming = false;
    this.paused = false;
    this.clearMetadataTimers();
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    // TEARDOWN (best effort)
    if (this.socket && !this.socket.destroyed) {
      try { await this.sendRtsp("TEARDOWN", null, null); } catch { /* ignore */ }
    }
    this.forceClose();
  }

  /** 强制关闭传输层(不等 TEARDOWN 响应)。
   *
   *  收尾超时兜底专用:子进程里的 RPC(cast/stop)不能因为一条不答 TEARDOWN 的
   *  设备连接被永久挂住 —— `AirplaySessionRuntime.stop()` 用硬上限包住 `stop()`,
   *  超时后调用本方法立刻释放 socket/RTP 端口。幂等。 */
  /** 每 RAOP_RTSP_KEEPALIVE_MS 在活动控制连接上发一次 OPTIONS,续上设备侧
   *  RTSP 空闲计时;有请求在等响应时跳过,避免抢包。 */
  private startRtspKeepalive(): void {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.destroying || !this.socket || this.socket.destroyed) return;
      if (this.rtspInFlight > 0) return;
      this.sendRtspNoWait("OPTIONS", null, null);
    }, RAOP_RTSP_KEEPALIVE_MS);
    this.keepaliveTimer.unref?.();
  }

  private stopRtspKeepalive(): void {
    if (this.keepaliveTimer) { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
  }

  forceClose(): void {
    this.stopRtspKeepalive();
    this.clearMetadataTimers();
    this.destroying = true;
    this.streaming = false;
    this.paused = false;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    try { this.socket?.destroy(); } catch { /* ignore */ }
    for (const s of [this.ctrlSocket, this.timeSocket, this.audioSocket]) {
      try { s?.close(); } catch { /* ignore */ }
    }
  }
}

function writeNtp(buf: Buffer, sec: number, frac: number, off: number): void {
  buf.writeUInt32BE(sec >>> 0, off);
  buf.writeUInt32BE(frac >>> 0, off + 4);
}
