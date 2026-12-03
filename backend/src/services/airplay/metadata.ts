// ==================== AirPlay 元数据 / 封面 / 进度(P1-06)====================
//
// 对齐 MA/cliairplay 的**可观测协议契约**(RAOP/AP2 同一套):
//   - 文本: `SET_PARAMETER` + `Content-Type: application/x-dmap-tagged`,
//     body = DMAP `mlit` 容器(minm/asar/asal/astm ...);RTP-Info 指向曲目起点 rtptime;
//   - 封面: `SET_PARAMETER` + `Content-Type: image/jpeg|png`,body = 图片字节;
//   - 进度: `SET_PARAMETER` + `text/parameters`,body = `progress: display/pos/end`,
//     三个值均为 **RTP 采样位置**(不是毫秒),`display = start − MD_DELAY`。
// 参考实现:OwnTone `src/outputs/raop.c`(raop_metadata_*) 与 cliairplay `src/airplay.c`。
// 本模块只做纯编码/解析,不做 I/O 时序(发送节奏在 RaopPlayer 内)。

/** 与 OwnTone `RAOP_MD_DELAY_STARTUP/SWITCH` 同值(44.1k 采样:≈348ms / ≈697ms)。 */
export const MD_DELAY_STARTUP_SAMPLES = 15360;
export const MD_DELAY_SWITCH_SAMPLES = MD_DELAY_STARTUP_SAMPLES * 2;

/** 进度 keep-alive 周期(ms):OwnTone `RAOP_KEEP_ALIVE_INTERVAL=25`,防 ATV/HomePod 断开。 */
export const MD_PROGRESS_KEEPALIVE_MS = 25_000;

/** 可听时刻后补发 PROGRESS 的延迟(ms):RAOP 设备自身缓冲 ≈2s+100ms(MA 口径)。 */
export const MD_PROGRESS_AUDIBLE_DELAY_MS = 2_100;

/** 单张封面大小上限(超过宁可不上传,避免 RTSP 请求拖垮实时线程)。 */
const MAX_ARTWORK_BYTES = 8 * 1024 * 1024;

export interface AirPlayMetadata {
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
}

/** 桥会话 Now Playing 载荷(主进程解析队列后随 bridgePrepare 下发,子进程不碰 DB)。
 *  `coverArtUrl` 是主进程按 LAN baseUrl 生成的**绝对**地址,子进程异步取字节后
 *  走 sendArtwork(与单播 cast 同一条 SET_PARAMETER 封面通道)。 */
export interface BridgeMetadataPayload extends AirPlayMetadata {
  coverArtUrl?: string;
}

export interface WantsMetadata {
  text: boolean;
  artwork: boolean;
  progress: boolean;
}

/** RAOP TXT `md` 解析:0=text,1=artwork,2=progress(与 OwnTone 一致)。
 *  缺省(设备未广播 md)= 三项全开:宁可多发一条可被忽略的 SET_PARAMETER,
 *  也不要让支持元数据的设备因为 TXT 缺省而黑屏。 */
export function parseWantsMetadata(md?: string): WantsMetadata {
  if (md === undefined || md === null || md === "") return { text: true, artwork: true, progress: true };
  const set = new Set(md.split(",").map((s) => s.trim()).filter(Boolean));
  return { text: set.has("0"), artwork: set.has("1"), progress: set.has("2") };
}

function dmapTag(tag: string, value: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(tag, 0, 4, "latin1");
  head.writeUInt32BE(value.length, 4);
  return Buffer.concat([head, value]);
}

function dmapString(tag: string, value?: string): Buffer | null {
  if (value === undefined || value === null || value === "") return null;
  return dmapTag(tag, Buffer.from(value, "utf8"));
}

function dmapU8(tag: string, value: number): Buffer {
  return dmapTag(tag, Buffer.from([value & 0xff]));
}

function dmapU16(tag: string, value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(value & 0xffff, 0);
  return dmapTag(tag, b);
}

function dmapU32(tag: string, value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return dmapTag(tag, b);
}

/** 编码 AirPlay 文本元数据:DMAP `mlit` 容器(含 mikd/asdk 前导)。
 *  字段覆盖接收端 Now Playing 的最小集合 + 让封面被 iTunes 接受的 ased/asac。 */
export function encodeMetadata(meta: AirPlayMetadata): Buffer {
  const parts: Buffer[] = [];
  const push = (b: Buffer | null) => { if (b) parts.push(b); };
  push(dmapString("minm", meta.title));
  push(dmapString("asar", meta.artist));
  push(dmapString("asal", meta.album));
  if (Number.isFinite(meta.durationSec) && (meta.durationSec ?? 0) > 0) {
    push(dmapU32("astm", Math.round((meta.durationSec as number) * 1000)));
  }
  // 身份/格式补充:与 OwnTone dmap_encode_queue_metadata 的必备项同口径。
  push(dmapString("asfm", "wav"));
  push(dmapU16("asbr", 1411));
  push(dmapString("asdt", "wav audio file"));
  push(dmapU16("ased", 1));
  push(dmapU16("asac", 1));
  const song = Buffer.concat(parts);

  const body = Buffer.concat([
    dmapU8("mikd", 2), // music item
    dmapU8("asdk", 0),
    song,
  ]);
  return dmapTag("mlit", body);
}

/** `progress: display/pos/end`(RTP 采样位置,u32 回绕与 OwnTone 一致)。 */
export function formatProgressLine(display: number, pos: number, end: number): string {
  return `progress: ${display >>> 0}/${pos >>> 0}/${end >>> 0}\r\n`;
}

/** coverArt(id) → 公网/LAN 可取的封面 URL(与 DLNA albumArtUri 同一端点)。 */
export function coverArtUrlOf(baseUrl: string | undefined, coverArt?: string): string | undefined {
  if (!baseUrl || !coverArt) return undefined;
  return `${baseUrl.replace(/\/+$/, "")}/rest/getCoverArt?id=${encodeURIComponent(coverArt)}&size=500`;
}

/** 队列项 → 桥会话 Now Playing 载荷(纯函数,便于单测)。
 *  `duration` 与 QueueItem 同口径(内容秒);空字段一律收敛为 undefined,
 *  全空时返回 undefined(调用方不必发一条空元数据)。 */
export function bridgeNowPlayingFromItem(
  item: { title?: string; artist?: string; album?: string; coverArt?: string; duration?: number } | undefined | null,
  baseUrl?: string,
): BridgeMetadataPayload | undefined {
  if (!item) return undefined;
  const title = item.title?.trim() || undefined;
  const artist = item.artist?.trim() || undefined;
  const album = item.album?.trim() || undefined;
  const durationSec = typeof item.duration === "number" && item.duration > 0 ? item.duration : undefined;
  const coverArtUrl = coverArtUrlOf(baseUrl, item.coverArt);
  if (!title && !artist && !album && !durationSec && !coverArtUrl) return undefined;
  return { title, artist, album, durationSec, coverArtUrl };
}

function sniffImageMime(data: Buffer): string | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

/** 取封面字节(后台路径;失败只返回 null,绝不阻塞起播)。 */
export async function fetchArtwork(url: string, timeoutMs = 3_000): Promise<{ data: Buffer; mime: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_ARTWORK_BYTES) return null;
    const mime = sniffImageMime(buf) ?? (res.headers.get("content-type") || "").split(";")[0].trim();
    if (mime !== "image/jpeg" && mime !== "image/png") return null;
    return { data: buf, mime };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
