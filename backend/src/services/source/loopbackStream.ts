// 内部 ffmpeg 回环取流（MA-Only，2026-12-10 阶段二 A3 从 dlna/control.ts 平移）
//
// ffmpeg 子进程吃外部 URL 有两个结构性坑：
//   ① ffmpeg-static 是 glibc 静态构建，在 Alpine(musl) 容器里 NSS/DNS 不可用，
//      任何带域名的输入(含跟随 302 跳出的 CDN 域名)一律 "Failed to resolve hostname"；
//   ② ffmpeg 跟随 302 时会把 Authorization 头原样带给跳转目标(openlist Basic →
//      天翼 OBS 直接 400 InvalidAuthType)；curl/fetch 跨主机跳转会自动剥头，ffmpeg 不会。
// 硬性契约：**ffmpeg 的输入只能是回环 token URL 或本地文件路径**(SPEC §1.8)。
// 鉴权/302/播放优选全部由 Node 在 `/rest/dlna/stream/:token?raw=1` 内完成。
//
// 为什么这份代码留在路由层之外、且与 UPnP 无关：它服务的是**本进程自己的子进程**
// （音频管道 / 预取 / 转码），协议侧（DLNA/AirPlay/sendspin）只借用同一条回环通道。
// native 三棵子树删除后这里依然是活的，故从 dlna 子树搬到 services/source/。
//
// ⚠️ 注册表必须落 SQLite(raw_stream_tokens 表)，不能用进程内存：fork 模式下
// mint 发生在**子进程**，而 `/rest/dlna/stream` 路由由**主进程**处理 —— 内存 Map
// 跨进程不可见，ffmpeg 恒收 403 "Invalid or expired cast token"
// (2026-09-19 事故；vitest 恒 in-proc 所以测试发现不了，见 SPEC §1.8)。
import { randomBytes } from "crypto";
import { sqlite } from "../../db/index.js";
import { CURRENT_PORT } from "../baseUrl.js";

const RAW_STREAM_TTL_MS = 30 * 60 * 1000;

/** 为一条任意直链(无需存在于 songs 表)注册回环取流凭证，返回 token。跨进程安全。 */
export function mintRawStreamToken(url: string, headers?: Record<string, string>): string {
  const token = randomBytes(16).toString("hex");
  const now = Date.now();
  sqlite.prepare("DELETE FROM raw_stream_tokens WHERE exp < ?").run(now);
  sqlite
    .prepare("INSERT INTO raw_stream_tokens (token, url, headers_json, exp) VALUES (?, ?, ?, ?)")
    .run(token, url, headers ? JSON.stringify(headers) : "", now + RAW_STREAM_TTL_MS);
  return token;
}

export function resolveRawStreamToken(token: string): { url: string; headers?: Record<string, string> } | null {
  const row = sqlite
    .prepare("SELECT url, headers_json, exp FROM raw_stream_tokens WHERE token = ?")
    .get(token) as { url: string; headers_json: string; exp: number } | undefined;
  if (!row) return null;
  if (row.exp < Date.now()) {
    sqlite.prepare("DELETE FROM raw_stream_tokens WHERE token = ?").run(token);
    return null;
  }
  let headers: Record<string, string> | undefined;
  if (row.headers_json) {
    try { headers = JSON.parse(row.headers_json); } catch { /* 坏行按无头直取 */ }
  }
  return { url: row.url, headers };
}

let runtimePort: number | undefined;
/** 进程实际监听端口(入口 listen 后回填；测试起在随机端口也必须回填，否则回环流打不通)。 */
export function setRuntimePort(port: number): void { runtimePort = port; }

/** 本服务回环 base(ffmpeg 与本进程同容器；优先运行时实际端口，再退 env/默认)。 */
export function loopbackBase(): string {
  return `http://127.0.0.1:${runtimePort ?? process.env.PORT ?? CURRENT_PORT}`;
}

/** 任意直链的回环取流 URL(raw=1 直透原始字节，不嗅探不转码)。
 *
 *  `songId`(可选，2026-11-18)：只是**预取命中提示** —— 主进程的 raw 分支据 `sid`
 *  实时查 prefetchCache 的 membuf，命中则整曲字节已在内存、ffmpeg 零回源
 *  (240 实测：天翼网盘 FLAC 切歌回源 6.4s)。
 *  未传 / 未命中 / 条目已回收时一律落回 proxyRawRange，与改前逐字节一致。
 *  ⚠️ 不传 songId 时生成的 URL 与旧实现完全相同(契约测试 controlPure 锁定)。 */
export function loopbackRawStreamUrl(
  url: string,
  headers?: Record<string, string>,
  songId?: string,
): string {
  const token = mintRawStreamToken(url, headers);
  const sid = typeof songId === "string" && songId ? `&sid=${encodeURIComponent(songId)}` : "";
  return `${loopbackBase()}/rest/dlna/stream/${token}?raw=1${sid}`;
}
