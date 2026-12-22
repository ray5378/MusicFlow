// ==================== MA 侧「指向 MusicFlow 自己」的 OpenSubsonic provider ====================
//
// A 方案（2026-12-12）：MF 不再把 `builtin://track/<membuf URL>` 这类"自带元数据的
// 伪造条目"塞给 MA，而是直接推标准协议 URI：
//
//     opensubsonic--musicflow://track/<MF songId>
//
// MA 拿这个 URI 自己去 provider 里 `getSong` → 曲名/歌手/专辑/封面/时长全是 MF 库里的
// 真值，字节走 `/rest/stream?format=raw` 直出。收益是「通用协议传信息」，不用再按 MA
// 的 MediaItem 字段逐个模拟（旧方案为此写了两屏注释、还要靠 ffprobe 打补丁）。
//
// 代价（部署前提，本项目**不做自动配置**）：MA 里必须存在一个指向 MF 的
// `opensubsonic` provider 实例，且该实例 `request_raw_file=true`。没有该实例时
// 本模块返回空串，player.ts 自动退回旧路径（builtin + membuf URL）—— 退化成今天的
// 行为，不会因为缺配置而播不出来。
//
// 本文件只做三件事：认实例、拼 URI、反解 URI。不读数据库、不写配置、不连网络。
import { createLogger } from "../../utils/logger.js";
import type { MaApiClient } from "./client.js";
import { loadMaConfig } from "./config.js";

const log = createLogger("MA-Provider");

/** `providers` 列表缓存：实例增减是低频事件，play 是热路径。 */
const CACHE_TTL_MS = 60_000;

/** MA `providers` 命令返回的一行（只取用到的字段）。 */
interface ProviderRow {
  domain?: string;
  instance_id?: string;
  name?: string;
  available?: boolean;
  enabled?: boolean;
  is_streaming_provider?: boolean;
}

const TRACK_URI_RE = /^([a-z0-9][a-z0-9_.-]*):\/\/track\/([^/?#]+)$/i;

/** 拼 MA 的 provider Track URI。MA 的 URI 形态是 `<instance_id>://<media_type>/<item_id>`
 *  （`music_assistant/models/media_item.py` 的 `MediaItem.uri`）；instance_id 里本来就
 *  带 `--`，所以这里**不做任何转义**。 */
export function buildProviderTrackUri(instanceId: string, songId: string): string {
  return `${instanceId}://track/${songId}`;
}

/** 从 MA 侧回读的 URI 反解 songId（状态对齐用）。
 *
 *  只认 `opensubsonic*` 实例：`builtin://track/<url>` 与 `xxx://track/<id>` 都可能出现，
 *  认错了会把 URL 当作 songId 去比对，反而制造「一直换歌」的假象。 */
export function parseProviderTrackUri(uri: string): { instanceId: string; songId: string } | null {
  const m = TRACK_URI_RE.exec(String(uri || "").trim());
  if (!m) return null;
  const instanceId = m[1];
  if (!instanceId.toLowerCase().startsWith("opensubsonic")) return null;
  return { instanceId, songId: m[2] };
}

/** 这个实例是否「指向 MusicFlow 自己」。
 *
 *  判据只用 MA `providers` 返回的公开字段，**看不到 baseURL**（实测 MA 2.10.16 的
 *  `providers` 不回 setup_data），所以不能按地址校验。改用命名约定：
 *  MF 侧的自动配置/文档统一让实例 id 以 `opensubsonic--musicflow` 开头、
 *  实例名就叫 `MusicFlow`。用户手工起的别的名字走配置项覆盖（见 resolveMaProviderInstance）。
 *  `is_streaming_provider=true` 的实例（Tidal/Qobuz 一类）一律排除。 */
/** 「配置上指向 MusicFlow」的判据（**不看 available/enabled 运行态**）。
 *
 *  为什么单列：MA 刚启动 / 重载 provider 期间，`providers` 里实例会短暂
 *  `available=false`；`ensureMaProvider` 若按「可用」判定，会把已有源当成「没有源」
 *  而新建一个 —— 2026-12-22 240 实测累计出 5 个重复 opensubsonic 源（每次 MA
 *  重启/加载期 MF 重连就多一个）。建源幂等只看配置存在，不看运行态。 */
function isConfiguredMusicFlowInstance(row: ProviderRow): boolean {
  if (String(row.domain ?? "").toLowerCase() !== "opensubsonic") return false;
  if (row.is_streaming_provider) return false;
  const instanceId = String(row.instance_id ?? "");
  const name = String(row.name ?? "").trim().toLowerCase();
  return /^opensubsonic--musicflow/i.test(instanceId) || name === "musicflow";
}

function isMusicFlowInstance(row: ProviderRow): boolean {
  if (!isConfiguredMusicFlowInstance(row)) return false;
  if (row.available === false) return false;
  if (row.enabled === false) return false;
  return true;
}

/** 给 `ensureMaProvider` 的幂等判定用：按 **配置存在** 列出所有指向 MF 的 opensubsonic 实例 id。
 *
 *  数据源用 `config/providers`（持久化配置条目，provider 还没加载完也能读到），不走
 *  `listProviderRows` 的 60s 缓存；显式配置的 `opensubsonicProvider` 也算存在。
 *  `ok=false`（命令失败）或 `total=0`（MA 还没加载出配置）时调用方应重试，不要急着建源。 */
export async function listConfiguredMusicFlowProviderIds(
  client: MaApiClient | null,
): Promise<{ ok: boolean; total: number; ids: string[] }> {
  if (!client) return { ok: false, total: 0, ids: [] };
  let rows: ProviderRow[];
  try {
    const res = await client.command<ProviderRow[]>("config/providers", {});
    rows = Array.isArray(res) ? res : [];
  } catch (err) {
    log.debug("读取 MA provider 配置失败", { err: (err as Error)?.message });
    return { ok: false, total: 0, ids: [] };
  }
  const cfg = loadMaConfig() as { opensubsonicProvider?: unknown };
  const configured = typeof cfg.opensubsonicProvider === "string" ? cfg.opensubsonicProvider.trim() : "";
  const ids: string[] = [];
  if (configured && rows.some((r) => String(r.instance_id ?? "") === configured)) {
    ids.push(configured);
  }
  for (const row of rows) {
    if (!isConfiguredMusicFlowInstance(row)) continue;
    const id = String(row.instance_id ?? "");
    if (id && !ids.includes(id)) ids.push(id);
  }
  return { ok: true, total: rows.length, ids };
}

let cache: { rows: ProviderRow[] | null; at: number } = { rows: null, at: 0 };
let inflight: Promise<ProviderRow[] | null> | null = null;

/** 清掉 provider 列表缓存与在途请求（生产：自动建源后让 A 方案立即生效）。 */
export function invalidateMaProviderCache(): void {
  cache = { rows: null, at: 0 };
  inflight = null;
}

/** 只给测试用：清掉 provider 列表缓存与在途请求。 */
export function resetMaProviderCacheForTest(): void {
  invalidateMaProviderCache();
}

async function listProviderRows(client: MaApiClient | null): Promise<ProviderRow[] | null> {
  if (!client) return null;
  const now = Date.now();
  if (cache.rows && now - cache.at < CACHE_TTL_MS) return cache.rows;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      // MA 2.10.16 的命令名是 `providers`（`providers/all` 会回 code 12 Invalid command，
      // 2026-12-12 240 实测）；返回数组，含 domain / instance_id / name / available。
      const res = await client.command<ProviderRow[]>("providers", {});
      const rows = Array.isArray(res) ? res : [];
      cache = { rows, at: Date.now() };
      return rows;
    } catch (err) {
      // 探不到不缓存（下次 play 再试），但也不抛出：没有 provider 只是退回旧路径。
      log.debug("读取 MA provider 列表失败", { err: (err as Error)?.message });
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 解析出「应该用哪个 opensubsonic 实例承载这首歌」；空串表示走旧路径。
 *
 *  优先级：
 *   1. 插件配置 `opensubsonicProvider`（显式指定，仍校验它存在）；
 *   2. 唯一一个 `opensubsonic--musicflow*` / 名为 `MusicFlow` 的实例（零配置）；
 *   3. 多个候选 → 取第一个并告警（可配 `opensubsonicProvider` 消除歧义）；
 *   4. 都没有 → 空串（player.ts 退回 builtin 直发）。
 */
export async function resolveMaProviderInstance(client: MaApiClient | null): Promise<string> {
  if (!client) return "";
  const cfg = loadMaConfig() as { opensubsonicProvider?: unknown };
  const configured = typeof cfg.opensubsonicProvider === "string" ? cfg.opensubsonicProvider.trim() : "";
  const rows = await listProviderRows(client);
  if (!rows || rows.length === 0) return "";
  if (configured) {
    const hit = rows.find((r) => String(r.instance_id ?? "") === configured);
    if (hit && hit.available !== false) return configured;
    log.debug("配置的 opensubsonic 实例不存在或不可用，退回旧路径", { configured });
    return "";
  }
  const own = rows.filter(isMusicFlowInstance);
  if (own.length === 0) return "";
  const picked = String(own[0].instance_id ?? "");
  if (!picked) return "";
  if (own.length > 1) {
    log.warn("MA 中有多个指向 MusicFlow 的 opensubsonic 实例，取第一个", {
      picked,
      candidates: own.map((r) => String(r.instance_id ?? "")),
    });
  }
  return picked;
}
