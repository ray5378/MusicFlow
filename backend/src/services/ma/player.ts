// ==================== MA 协议播放器（替代三个内置渲染器） ====================
//
// 把旧栈的 `airplay:<id>` / `dlna:<id>` / `sendspin:<id>` 设备映射成 MA 的
// universal player：MusicFlow 仍然负责队列、出流 URL、进度/状态上报；MA 负责
// 发现、推流与设备控制。
//
// 出流 URL 的铸造（AirPlay/DLNA token、Sendspin membuf）属于协议目录的实现细节，
// 由插件层通过 `MaPlaybackSource` 注入 —— 本文件不得 import 协议目录（守卫 B1）。
import { createLogger } from "../../utils/logger.js";
import { loadMaConfig } from "./config.js";
import { MaApiError, type MaApiClient } from "./client.js";
import { listDiscoveredDevices, type MaDeviceKind, type MaDiscoveredDevice } from "./devices.js";
import { getMaClient, getMaDeviceSync } from "./runtime.js";
import { wakeOnStreamStart } from "./wake.js";
import { clearMaDeliveries, recordMaDeliveries } from "./deliveryTracker.js";
// 预灌前预热（见 ensurePrefetchedForMa）用到 source/prefetchCache，但**不能**顶层 import：
// plugins/builtins → services/plugin/renderers/{airplay,dlna,sendspin} → ma/player 是既有静态链，
// 而 prefetchCache → preProbeScheduler → … → source/online/index → plugins/builtins 正好把它闭上环，
// 环上 builtins.ts 的 `registered` 尚未初始化就被 registerBuiltinPlugins() 读到 ⇒
// `ReferenceError: Cannot access 'registered' before initialization`（2026-12-10 全量测试 41 个 suite 连带失败）。
// 改成函数内动态 import：静态图无环，运行时按需加载（模块缓存只付一次代价）。
// P2 纯抽取：MA 状态解析已移到 playerStatus.ts（与 dlna.getDeviceStatus MA 分支共用）。
import { readMaPlayerStatus } from "./playerStatus.js";
import { buildProviderTrackUri, resolveMaProviderInstance } from "./subsonicProvider.js";
import {
  PlaybackState,
  type PlayerState,
  type ProtocolPlayer,
  type QueueItem,
} from "../player/types.js";
import {
  normalizePlayContext,
  type PlayContext,
  type PlayMediaOptions,
} from "../player/playContext.js";

const log = createLogger("MA-Player");

/** 协议层注入的“怎么给这台设备造一条 MusicFlow 出流 URL”。 */
export interface MaPlaybackSource {
  /** baseUrl 是 MusicFlow 对外地址；返回 MA 可直接拉取的 URL。 */
  mint(item: QueueItem, baseUrl: string): Promise<string> | string;
  /** 铸流 URL 时追加的额外 query。**当前无生产者**（2026-12-11 起 shim 不再从
   *  query 读 DIDL MIME / Sendspin 格式，两端已同步撤除）；保留为可选扩展点。 */
  query?(item: QueueItem): Record<string, string> | Promise<Record<string, string>>;
}

/** 群组播放器复用单机实现时的覆盖项。 */
export interface MaPlayerOptions {
  /** 对外 playerId（默认 `${kind}:${deviceId}`；组用 `group:<id>`）。 */
  playerId?: string;
  /** 每次操作现解析 MA player/queue id（组用：确保 MA 组存在并返回组 id）。 */
  resolveTarget?: () => Promise<string>;
  /** 只读状态轮询专用解析器（组用：优先读映射，不每次 poll 都 ensure/对账；
   *  缺映射时才回落 ensure）。缺省 = 与 resolveTarget 同源。 */
  resolveReadTarget?: () => Promise<string>;
  /** 组音量必须走 `group_volume`（MA 2.10 组播放器 volume_set 是 no-op）。 */
  groupVolume?: boolean;
}


const FALLBACK_CACHE_MS = 5_000;
let fallbackAt = 0;
let fallbackDevices: MaDiscoveredDevice[] = [];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** MA 队列项数上限（`MF_MA_QUEUE_MAX`，缺省 500；0 = 关闭收口）。 */
function maQueueMaxItems(): number {
  const raw = process.env.MF_MA_QUEUE_MAX;
  const n = raw === undefined ? 500 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** MA 队列超阈值时清空重建 —— **只允许在 MF 主动 cast 之前调用**。
 *
 *  为什么只能在 cast 时清：MA 播放中删不掉已播/已缓冲项。
 *  `player_queues/delete_item` 一旦 `item_index <= committed_index` 就直接 return、
 *  只打一条 warning（MA 2.10.15 controller.py:997，committed_index 见 :2579）；
 *  API 也不暴露 `keep_played=False`（queue_loader 只在 REPLACE 分支传 false，而
 *  REPLACE 会打断当前曲）。所以「清历史」唯一不额外付代价的时机就是 MF 主动起播：
 *  那里本来就要重建流，`clear(skip_stop)` 紧接着 `play_media`（空队列 ⇒ PLAY 语义
 *  从 0 起播），用户无感知。
 *
 *  增长来源：REPLACE_NEXT 的 insert_at_index = committed_index + 1，MA 已缓冲的
 *  下一首被保护下来，每次自切补灌净 +1 项（240 实测 21 项 / current_index 18）。
 *
 *  失败一律吞掉：队列长一点只是多占内存、拖慢 `player_queues/get`，不影响播放。
 */
async function pruneMaQueueIfNeeded(
  client: MaApiClient,
  target: string,
  playerId: string,
): Promise<void> {
  const maxItems = maQueueMaxItems();
  if (maxItems <= 0) return;
  try {
    const q = await client.command<{ items?: number }>("player_queues/get", { queue_id: target });
    const items = Number(q?.items) || 0;
    if (items <= maxItems) return;
    await client.command("player_queues/clear", { queue_id: target, skip_stop: true });
    // 整队清掉后投放账本里的记录也一并作废（否则残留条目只会被下轮 sweep 当 stale 清）。
    clearMaDeliveries(target);
    log.info("MA 队列超阈值，起播前清空重建", { playerId, items, maxItems });
  } catch (err) {
    log.warn("MA 队列收口失败（不影响起播）", { playerId, err: errorText(err) });
  }
}

/** 整队切换（用户点了新歌单/新队列）时清空 MA 队列与音频缓存。
 *
 *  与 pruneMaQueueIfNeeded 不同：这里不看项数、无条件清空。原因（2026-12-22 240 全屋）：
 *  MA 的 `play` 语义是插到 `committed_index + 1` 并播放新项，旧队列项与它们的 PCM
 *  缓冲（`streamdetails.buffer`）/旧 flow 会话都还留在 MF-MA 里；切换播放队列时
 *  旧缓存可能继续出声，直到旧曲结束才被 MA 切走（显示新曲、出声旧曲）。
 *  切换队列 = 整队替换，旧队列没有任何保留价值，起播前直接 `clear(skip_stop)`：
 *  清空 items + 释放全部 PCM 缓冲 + （shim）结束旧流会话，随后 `play_media` 的
 *  `play` 在空队列上从第 0 项起播。失败一律吞掉（最坏退回旧行为，不影响起播）。
 */
async function clearMaQueueForSwitch(
  client: MaApiClient,
  target: string,
  playerId: string,
): Promise<void> {
  let items = -1;
  try {
    const q = await client.command<{ items?: number }>("player_queues/get", { queue_id: target });
    items = Number(q?.items) || 0;
  } catch {
    /* 读不到项数不影响清空 */
  }
  try {
    await client.command("player_queues/clear", { queue_id: target, skip_stop: true });
    clearMaDeliveries(target);
    log.info("切换播放队列：起播前清空 MA 队列与音频缓存", { playerId, items });
  } catch (err) {
    log.warn("MA 队列清空失败（不影响起播）", { playerId, err: errorText(err) });
  }
}

/** 起播前把 MA 队列的 shuffle 钉成 off（`MF_MA_SHUFFLE_OFF=0` 可关）。
 *
 *  为什么必须钉：预灌的那 N 首是 **MF 自己的洗牌序列**算出来的「真正的下一首」
 *  （`QueueController.preloadItemsFor` 沿 `shuffleOrder` 从 `shufflePos+1` 取）。
 *  一旦 MA 的 `shuffle_enabled` 为真，`REPLACE_NEXT` 会走
 *  `load(..., shuffle=True)`（MA 2.10.15 queue_loader.py:198/264）把这批项**重新随机排**
 *  ⇒ MF 的序列当场作废，`alignMaNativeTrack` 的 `peekNext` 预判也对不上，
 *  结果是「切过去的不是预告的那首」，并连带污染下一次预灌。
 *
 *  为什么放在 play_media 之前：PLAY 单曲不受影响（`len(queue_items) > 1` 才洗），
 *  但紧随其后的 REPLACE_NEXT 发的是多首，必须先把开关关掉。
 *
 *  MA 侧该命令幂等（`set_shuffle` 同值直接 return，controller.py:494），所以每次
 *  起播都发一条也不会产生额外状态变化。动态队列（`is_dynamic`）下 MA 会拒绝改
 *  shuffle —— MF 投的是 builtin track 直发队列，实测 `is_dynamic: false`；真遇到
 *  就吞掉，不影响起播。
 */
async function pinMaShuffleOff(
  client: MaApiClient,
  target: string,
  playerId: string,
): Promise<void> {
  if (process.env.MF_MA_SHUFFLE_OFF === "0") return;
  try {
    await client.command("player_queues/shuffle", {
      queue_id: target,
      shuffle_enabled: false,
    });
  } catch (err) {
    log.warn("MA 关闭 shuffle 失败（不影响起播）", { playerId, err: errorText(err) });
  }
}

/** 预灌幂等键（playerId → 上次成功推给 MA 的 songId 串）。
 *
 *  MA 的 `REPLACE_NEXT` **不去重**：`insert_at_index = committed_index + 1`，同一批再推
 *  一次就再插一遍（`pruneMaQueueIfNeeded` 注释里「每次自切补灌净 +1 项」正是这个），
 *  而且每次都要走一遍 `_play_media_no_lock`（`cancel_timer` + `_set_transitioning`）。
 *  用「这一批推过了」这一个键把重复推挡在发命令之前：既止住队列膨胀，也止住白搅一次流。
 *  键在 `playMedia` 合并起播成功时被写成「当前曲 + 预灌曲」，所以随后紧跟的
 *  `preload()` 同一批会被识别为重复。
 */
const lastPreloadKey = new Map<string, string>();

/** 测试用：清掉幂等键（模块级 Map 会跨用例共享）。 */
export function resetMaPreloadKeyForTest(): void {
  lastPreloadKey.clear();
}

/** 预灌项投给 MA 之前的**同步等待**预算（ms）。
 *
 *  [2026-12-10 方案②] 元数据已随 MediaItem 直传 MA（见 `maTrackPayload`），
 *  MA 入队时**不再**走 ffprobe 探测定 name/duration ⇒「必须等整曲落地」的前提消失。
 *  现行语义：
 *    - 未设置 / `0`  → 只登记后台预取，**不等待**（默认；play/next 的关键路径解封）
 *    - `> 0`         → 登记并同步等到该预算（旧行为，A/B 与回滚用）
 *    - `< 0`         → 完全不碰预取（kill switch）
 */
function maPreloadWarmMs(): number {
  const raw = process.env.MF_MA_PRELOAD_WARM_MS;
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(n);
}

/** 预灌前的后台预热登记（**默认不等待**）。
 *
 *  历史（240 实测 2026-12-10，方案②之前）：MF 投给 MA 的是**裸 URI**，MA 走 builtin
 *  provider 的 `parse_item` → `_get_media_info` → ffprobe 来定 name/duration。探测那
 *  一刻若 memBuf 还没有整曲，`/rest/membuf` 回源边下边给，ffprobe 只拿到残缺的头 ⇒
 *  name 退化成 URL 摘要、duration 记成一个短值。实测同一队列 34 项对照：命中
 *  `prefetchHit` 的项名字/时长全对，未命中的全是 `[unknown] - eyJrIjoi…`；最严重的
 *  c88c58b2 被记成 30s（真值 194s）⇒ 那首只播 30 秒就被 MA 切走。
 *  当时为了「让探测命中整曲」，只能在投预灌前**同步等**整曲落地（15s 预算）。
 *
 *  现在（方案②，见 `maTrackPayload`）：MF 直接投完整 MA MediaItem，queue_loader
 *  对 Track 直通入队、不再探测，name/duration 就是 MF 真值。于是「等落地」不再是
 *  正确性前提，默认改为**只登记、不等**——这正是 next/play 从 16s 回到 1~2s 的原因。
 *
 *  为什么还保留登记：MA 出流时仍要经 `get_stream_details`（→ ffprobe）拿
 *  format/sample_rate 去排 output plan。memBuf 有整曲时这一步更快、更不容易拿到
 *  残缺头。所以后台预取还有价值，只是不必占用 cast 的 HTTP 响应。
 *
 *  已判死（负缓存 definitive，TTL 2h）的歌不进登记队列：`prefetchSong` 会被闸门 0
 *  直接 skip，永远不会变成 `prefetchHit`，登记了也只是白占桶位。判据与
 *  prefetchCache::doPrefetch 的闸门 0 同源（getCachedPlayability），不引入第二套
 *  「能不能播」的判定。
 */
async function ensurePrefetchedForMa(
  items: readonly QueueItem[],
  bucket: string,
): Promise<void> {
  const budget = maPreloadWarmMs();
  if (budget < 0) return; // kill switch：完全不碰预取
  const { prefetchHit, prefetchSong } = await import("../source/prefetchCache.js");
  const { getCachedPlayability } = await import("../source/online/streamFallback.js");
  const pending = items.filter((it): it is QueueItem => {
    if (!it?.songId || prefetchHit(it.songId)) return false;
    return getCachedPlayability(it.songId) !== "unplayable";
  });
  if (pending.length === 0) return;
  // 先全部**同步登记**（requestPrefetch 同步写桶队列与在途表），再并行等落地 ——
  // 串行等会让第一首吃满预算、后两首没机会；而 `prefetchInFlight` 只反映「正在
  // 下载」，排队中的那首返回 null，靠它判断会立刻放行（240 实测 waited=0~13ms）。
  for (const it of pending) {
    void prefetchSong(it.songId, bucket).catch(() => {
      /* 预热失败不挡预灌：MA 只会在出流时多探一次，不影响播放 */
    });
  }
  if (budget === 0) {
    log.info(`[preload-warm] 登记 ${pending.length} 首（wait=0：元数据已直传，不等落地）`);
    return;
  }
  const deadline = Date.now() + budget;
  await Promise.all(
    pending.map(async (it) => {
      const t0 = Date.now();
      while (!prefetchHit(it.songId) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      log.info(
        `[preload-warm] song=${it.songId} hit=${prefetchHit(it.songId) ? "Y" : "N"} waited=${Date.now() - t0}ms`,
      );
    }),
  );
}

function assertControl(): MaApiClient {
  const cfg = loadMaConfig();
  if (cfg.control !== "on") {
    throw new Error("MA 当前为只读模式（observe），拒绝控制设备；请在插件页把控制模式改为「启用」");
  }
  const client = getMaClient();
  if (!client) throw new Error("MA 未连接，无法控制设备");
  return client;
}

/** 旧栈设备 id → MA universal player id（先查同步快照，再回退拉一次 players/all）。 */
export async function resolvePlayerId(kind: MaDeviceKind, deviceId: string): Promise<string> {
  const client = getMaClient();
  if (!client) throw new Error("MA 未连接（请在插件页配置 MA 地址与 Token）");

  const snapshot = getMaDeviceSync()?.currentDevices;
  const hit = snapshot?.find((d) => d.kind === kind && d.deviceId === deviceId);
  if (hit) return hit.maPlayerId;

  if (fallbackDevices.length === 0 || Date.now() - fallbackAt > FALLBACK_CACHE_MS) {
    const result = await client.command("players/all");
    fallbackDevices = listDiscoveredDevices(result, loadMaConfig().allowlist);
    fallbackAt = Date.now();
  }
  const found = fallbackDevices.find((d) => d.kind === kind && d.deviceId === deviceId);
  if (found) return found.maPlayerId;
  throw new Error(`MA 中找不到设备 ${kind}:${deviceId}`);
}

/** 给设备侧 URL 追加 query 参数（当前无生产者，保留为可选扩展点）。
 *
 *  [B 方案 2026-12-10] 不再盖 `musicflow_passthrough=1`：那个标记的作用是让 shim
 *  的 `resolve_stream_url()` 原样返回 URI、**跳过 MA 的 `/flow/` 通路** —— 而
 *  `/flow/` 正是 MA 应用 output plan（解码 → DSP → 编码）的地方。撤掉它之后，
 *  MA 走自己的标准播放通路，音色等处理才真正生效。
 *  详见 mf-ma/SPEC.md 的补丁准入清单与 MusicFlow/SPEC.md §1.9。 */
function decorateUri(uri: string, query: Record<string, string>): string {
  const parsed = new URL(uri);
  for (const [key, value] of Object.entries(query)) {
    if (value) parsed.searchParams.set(key, value);
  }
  return parsed.toString();
}

/** MA core builtin provider 的 instance id。
 *
 *  240 实测（2026-12-10）：`/data/settings.json` 里 core provider 的 `instance_id` 恒为
 *  `"builtin"`（不是域名、不是随机后缀）。投 MediaItem 对象时必须给
 *  `provider_mappings` 一个**真实存在**的 instance，否则
 *  `check_item_playable_for_user` 把条目判成「该用户没有可用音源」直接跳过。
 */
const MA_BUILTIN_INSTANCE = "builtin";

/** 把一首歌打包成 MA 的 Track MediaItem（JSON），替代 `builtin://track/<url>` 裸串。
 *
 *  为什么（方案②，2026-12-10）：裸串会让 MA 在**入队时**调 builtin provider 的
 *  `parse_item` → `_get_media_info` → ffprobe 探测 name/duration（240 实测 2.10.15，
 *  `providers/builtin/__init__.py:842`）。探测赶在 memBuf 出整曲之前就会把名字记成
 *  URL 摘要、把 duration 记成短值（c88c58b2 记成 30s / 真值 194s ⇒ 只播 30 秒被切）。
 *  为了「让探测命中整曲」，MF 之前只能同步等整曲落地（15s 预算），把 play/next 的
 *  HTTP 响应拖到 16~20s。
 *
 *  改为直接投完整 MediaItem 后（240 实测 2.10.15，`player_queues/media_resolver.py`
 *  的 `_resolve_media_items` 末段 `# all other: single track or radio item` 对 Track
 *  直通返回 `[media_item]`），**入队阶段不再探测**，name/duration 就是 MF 真值。
 *  MA 内部还原出的 `uri` 与旧裸串完全一致（`builtin://track/<url>`，已用
 *  `Track.from_dict(...)` 在 240 容器内实证），所以出流/队列/seek 链路零差异。
 *
 *  `artist` / `album` 必须是**完整对象**（带 `media_type` + `provider_mappings`），
 *  不能用 ItemMapping 形态 —— 240 探针实测（2026-12-10，逐项对照）：
 *    play{无元数据}                → OK
 *    play{artists:[ItemMapping]}   → OK
 *    play{album:ItemMapping}       → **拒收** `No media controller available for
 *                                     media type: unknown`
 *    play{album:完整 Album}        → OK
 *  ItemMapping 的 `media_type` 恒为 UNKNOWN，而 `option="play"` 分支会拿
 *  `track.album.media_type` 去 `mass.music.get_controller(...)`（MA 2.10.15）。
 *  artist 的 ItemMapping 虽能过 play，但为避免其他路径踩同一个坑，两者统一用完整形态。
 *
 *  探针还确认了收益本身：队列回读是 `name=歌手 - 曲名`、`duration=我们给的值`、
 *  `album=我们给的专辑`，没有任何 `[unknown] - eyJ…` —— MA 确实没再做探测。
 */
function maTrackPayload(item: QueueItem, uri: string): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    media_type: "track",
    item_id: uri,
    provider: MA_BUILTIN_INSTANCE,
    name: item.title || uri,
    provider_mappings: [
      {
        item_id: uri,
        provider_domain: MA_BUILTIN_INSTANCE,
        provider_instance: MA_BUILTIN_INSTANCE,
      },
    ],
  };
  const dur = Number(item.duration);
  if (Number.isFinite(dur) && dur > 0) payload.duration = Math.round(dur);
  if (item.artist) payload.artists = [maNamedItem("artist", item.artist)];
  if (item.album) payload.album = maNamedItem("album", item.album);
  return payload;
}

/** 造一个 MA 的 Artist / Album 完整对象（只有 item_id / provider / name + mapping）。
 *
 *  用 MF 的歌名/歌手名/专辑名派生 item_id：MA 只拿它做去重与展示，不解析、不拉取。
 *  `media_type` 必须给真值 —— 见 maTrackPayload 注释里那条 play 被拒的实测。
 */
function maNamedItem(kind: "artist" | "album", name: string): Record<string, unknown> {
  const id = `mf-${kind}:${name}`;
  return {
    media_type: kind,
    item_id: id,
    provider: MA_BUILTIN_INSTANCE,
    name,
    provider_mappings: [
      {
        item_id: id,
        provider_domain: MA_BUILTIN_INSTANCE,
        provider_instance: MA_BUILTIN_INSTANCE,
      },
    ],
  };
}

/**
 * 判断一条 MA 报错是否属于「该命令在对方版本里不存在」——只有这种才值得降级回退。
 *
 *  MA 的无效命令返回 code=12（`Invalid command: xxx`）；older/newer API 差异也可能
 *  表现为 404 / `unknown command` / `unsupported command` / `command not found`。
 *  其余错误（业务失败、设备不可达、MA 内部异常）一律原样抛出 —— 见 playMedia 里
 *  「回退盖住根因」的实测记录。
 */
function isUnknownCommandError(err: MaApiError): boolean {
  if (err.code === 12 || err.code === 404) return true;
  const msg = String(err.message ?? "").toLowerCase();
  return /invalid command|unknown command|unsupported command|command not found/.test(msg);
}

/**
 * 把播放位置落到 `position` 秒：**先队列级，再 player 级**。
 *
 * `player_queues/seek`（MA `controllers/player_queues/controller.py:864-892`）走
 * `_play_index(idx, position)`，对所有队列（含 syncgroup 组队列）都生效，且自带
 * resume —— 一条命令就够，不需要先 cast。而 `players/cmd/seek` 落到 player 自己
 * 的 seek 方法上，MA 的组玩家（syncgroup / UniversalPlayer）**没有**实现它：
 *   240 实测 2026-12-12 15:25（全屋组）
 *     `[recover] 就地 seek 失败(Invalid or unsupported command.) → 回退重投`
 * 回退重投正是「续播先从头播一段」的来源（provider URI 带不了 timeOffset）。
 * 老版本 MA 没有队列级命令时才回退到 player 级。
 */
async function seekViaQueueFirst(
  client: MaApiClient,
  playerId: string,
  position: number,
): Promise<void> {
  try {
    await client.command("player_queues/seek", { queue_id: playerId, position });
    return;
  } catch (err) {
    if (err instanceof MaApiError && isUnknownCommandError(err)) {
      log.debug("MA 无 player_queues/seek，回退 players/cmd/seek", { playerId, position });
    } else {
      throw err;
    }
  }
  await client.command("players/cmd/seek", { player_id: playerId, position });
}

/**
 * 创建一个 MA 后端的 ProtocolPlayer。
 *
 * `kind` + `deviceId` 是旧栈口径；每次操作现查 MA player id（设备重新配对后
 * id 可能变化）。控制类操作在 `observe` 模式下直接拒绝（与 Python 后端一致）。
 */
export function createMaProtocolPlayer(
  kind: MaDeviceKind,
  deviceId: string,
  source: MaPlaybackSource,
  options: MaPlayerOptions = {},
): ProtocolPlayer {
  const playerId = options.playerId ?? `${kind}:${deviceId}`;
  const targetOf = options.resolveTarget ?? (() => resolvePlayerId(kind, deviceId));

  return {
    playerId,

    async playMedia(
      item: QueueItem,
      baseUrlArg: string | PlayContext,
      startMsArg = 0,
      optsArg?: PlayMediaOptions,
    ) {
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, optsArg);
      const client = assertControl();
      const target = await targetOf();

      // 音流被触发 → 给 MA 一个「现在就去把这台设备找回来」的信号（唤醒窗口）。
      // 设备掉电后 MA 三协议都不会自愈（见 wake.ts 文件头），必须由起播这个外部
      // 事件推它一把：sendspin 重拨 / dlna 提前跑一轮 SSDP / airplay 定向查 mDNS。
      // 组播放器跳过：target 是 MA 的 sync_group id，不对应任何物理协议；组内成员的
      // 唤醒归组同步层（group/protocolPlayer.ts）。失败一律吞在 wake.ts 内。
      if (!options.resolveTarget) {
        await wakeOnStreamStart(kind, target, { probe: kind === "airplay" });
      }

      // ── 起播用哪条路（A 方案 2026-12-12）─────────────────────────────────
      // 首选：把 `<songId>` 以标准协议 URI `opensubsonic--musicflow://track/<id>`
      // 推给 MA，由 MA 自己的 opensubsonic provider 去 MF 取 Track 详情、封面与字节。
      // 这样曲名/歌手/专辑/封面都是 MF 库真值，MF 侧也不用再模拟 MA 的 MediaItem 字段。
      //
      // 只有当 MA 里存在指向 MF 的 provider 实例时才走这条路（见 subsonicProvider.ts）；
      // 缺配置时它返回空串，下面的旧路径（builtin + membuf URL）原样接管 ——
      // 缺配置只会「没有封面」，不会播不出来。
      const providerInstance = await resolveMaProviderInstance(client).catch(() => "");
      const providerUri = providerInstance && item.songId
        ? buildProviderTrackUri(providerInstance, item.songId)
        : "";
      let uri = providerUri;
      let pushedOnProvider = false;
      // provider 起播把预灌项**并入同一条** play_media 时置真（随后跳过 REPLACE_NEXT 段）。
      let preloadMerged = false;
      // 宽容尾巴/未知放行：当前曲可能出流失败。MA 侧必须只留当前曲（REPLACE 清尾部、
      // 不预灌），否则当前曲 404 时 MA 会自动播预灌的下一首，造成显示/出声错位。
      const isolateCurrent = opts?.isolateCurrent === true;
      const playOption = isolateCurrent ? "replace" : "play";

      // MA 2.10 实测：队列播放走 `player_queues/play_media`，且裸 URL 会被当成
      // sound_effect（几毫秒就结束），必须包成 track 类条目。
      //
      // [方案② 2026-12-10] 旧路径包的形态从 "builtin://track/<url>" 字符串换成**完整
      // MediaItem**（见 maTrackPayload）：字符串形态会让 MA 入队时 ffprobe 探测
      // name/duration，探测赶在 memBuf 出整曲之前就会记错值。对象形态下
      // queue_loader 对 Track 直通入队，元数据就是 MF 真值，MA 内部还原出的 uri
      // 仍是 `builtin://track/<url>`（240 容器内 `Track.from_dict` 实证）。
      //
      // option 显式给 "play"（2026-12-10）：缺省时 MA 读自己的 default_enqueue_option，
      // 且 `reset_enqueued=False` ⇒ 只追加不清，队列随播放累积残留（PoC 实测 items 2→5）。
      // PLAY 的语义（MA 2.10.15 queue_loader.py:279）：插到 insert_at_index 并**从新项开始播**，
      // 正是「MF 主动切歌」要的；随后用 REPLACE_NEXT 把尾部换成预灌项。
      //
      // 起播前先做一次队列收口（见 pruneMaQueueIfNeeded）：REPLACE_NEXT 的
      // insert_at_index = committed_index + 1，已缓冲的下一首被保护 ⇒ 每次自切补灌
      // 净 +1 项，长期连播会缓慢增长（240 实测 21 项 / current_index 18）。cast 是
      // 唯一能安全清历史的时机，所以阈值检查放在这条命令之前。
      if (opts?.queueSwitch === true) {
        // 整队切换：先清空 MA 旧队列/旧音频缓存，再让 play_media 在空队列上从 0 起播。
        await clearMaQueueForSwitch(client, target, playerId);
        lastPreloadKey.delete(playerId);
      } else {
        await pruneMaQueueIfNeeded(client, target, playerId);
      }
      // 再把 MA 的 shuffle 钉成 off：必须在 play_media 之前，否则紧随的
      // REPLACE_NEXT 会把预灌项重新随机排（见 pinMaShuffleOff 注释）。
      await pinMaShuffleOff(client, target, playerId);

      if (providerUri) {
        // **A 方案不等于不要预取**（用户 2026-12-12 定为必须项）：
        // MA 用自己的 opensubsonic provider 取字节时，落到的仍是 MF 的
        // `GET /rest/stream?...&format=raw`，而 raw 直出的第一步就是
        // `resolveTranscodeInput` 里的 `prefetchHit(songId)` ——
        // 预取内存依旧是 A 路径的首选数据源，不是可选优化。
        // 起播曲与预灌曲一起登记（缺一首，MA 切过去那一刻就退回冷读盘）。
        // 预算默认 0：只登记、不等落地（曲名/时长由 provider 的 getSong 拿，
        // 不依赖 ffprobe），cast 的 HTTP 响应不被拖慢；`MF_MA_PRELOAD_WARM_MS>0`
        // 才等落地（AB/回滚用），`-1` 为 kill switch。
        const upcomingItems = !isolateCurrent && Array.isArray(opts?.preloadItems) ? opts!.preloadItems : [];
        await ensurePrefetchedForMa([item, ...upcomingItems], playerId);
        // [2026-12-12 240 实测] 起播 + 预灌必须合成**一条** play_media。
        //
        // 分成两条（先 play、再 REPLACE_NEXT）时，第二条正好落在「流刚起来」的瞬间：
        //   14:37:58.729 requested playback(play)
        //   14:37:58.777 Start Queue Flow stream
        //   14:37:58.786 requested playback(replace_next)      ← 紧跟 9ms
        //   14:38:00.992 Slow send_bytes 1189.3ms; 3 stall(s)  ← 起流被搅动
        // MA 的 `_play_media_no_lock` 一进来就
        // `cancel_timer("queue_play_index_<queue>")` + `_set_transitioning(False)`
        // （queue_loader.py:733-734），把刚开始建立的 StreamFeeder 打断 ⇒ 开头静音几秒。
        //
        // 合并后语义完全不变：PLAY 分支本来就是「整个列表插到 cur+1，再
        // play_index(第一项)」（queue_loader.py:188-205），预灌项天然排在当前曲之后，
        // 连一次额外的 load 都不需要。
        //
        // 只有「预灌项全部能上 provider」时才合并；有项缺 songId 就退回原来的
        // 「play + replace_next」两段，避免把半成品列表投给 MA（缺 songId 的项仍走
        // MediaItem 形态，见下面的预灌段）。
        const canMergePreload =
          !!providerInstance
          && upcomingItems.length > 0
          && upcomingItems.every((it) => !!it.songId);
        const media: string | string[] = canMergePreload
          ? [
              providerUri,
              ...upcomingItems.map((it) => buildProviderTrackUri(providerInstance!, it.songId)),
            ]
          : providerUri;
        try {
          await client.command("player_queues/play_media", {
            queue_id: target,
            media,
            option: playOption,
          });
          pushedOnProvider = true;
          preloadMerged = canMergePreload;
          // 投放账本：登记当前曲（+ 合并入同一批的预灌曲），供 30 分钟未消费清理对账。
          recordMaDeliveries(target, [
            {
              songId: item.songId,
              keys: [providerUri, item.songId || ""].filter(Boolean) as string[],
            },
            ...(canMergePreload && providerInstance
              ? upcomingItems.map((it) => ({
                  songId: it.songId,
                  keys: [
                    buildProviderTrackUri(providerInstance, it.songId),
                    it.songId || "",
                  ].filter(Boolean) as string[],
                }))
              : []),
          ]);
          if (canMergePreload) {
            // 起播这条已经把「当前曲 + 预灌曲」一起入队了，紧接着的 preload() 是同一批，
            // 靠这个键把它挡掉（否则就是多发一条 REPLACE_NEXT）。
            // 键只记「预灌批」的 songId 串（不含当前曲），这样紧随其后的
            // preload() 传同一批时能对上 —— 它拿到的是同一组预灌曲。
            lastPreloadKey.set(playerId, upcomingItems.map((it) => it.songId).join(","));
          }
        } catch (err) {
          // provider 侧解析失败（240 实测 error_code 2 "media item could not be found"，
          // 典型是已判死/已下架、或 provider 拉不到该 id 的曲目）不能让整次切歌失败
          // ⇒ 就地回退旧路径，用 membuf URL 重推一次。
          log.warn("provider URI 起播失败，回退 builtin 直发", {
            playerId,
            providerUri,
            err: errorText(err),
          });
        }
      }

      if (!pushedOnProvider) {
        const minted = await source.mint(item, baseUrl);
        const extra = (await source.query?.(item)) ?? {};
        uri = decorateUri(minted, extra);
        try {
          await client.command("player_queues/play_media", {
            queue_id: target,
            media: maTrackPayload(item, uri),
            option: playOption,
          });
          recordMaDeliveries(target, [
            {
              songId: item.songId,
              keys: [uri, minted, item.songId || ""].filter(Boolean) as string[],
            },
          ]);
        } catch (err) {
          // 只在「这条命令本身在老版本 MA 上不存在」时才回退到 players/play_media。
          //
          // 2026-12-11 240 实测纠偏：此前是**任何** MaApiError 都回退，于是真正的失败
          // 原因被后一条命令的报错盖掉。典型现场：向组内单台设备直投时，MA 走
          // `_release_player_for_play_media` → cmd_ungroup → 组长（UniversalPlayer）的
          // set_members 抛 NotImplementedError，主命令失败；回退再发
          // `players/play_media`（MA 2.10 没有这个命令）⇒ 客户端只看到
          // 「Invalid or unsupported command」，根因被埋掉，还白打一次 MA。
          // 现在只有「命令不存在」这一类错误才回退，其余原样抛出。
          if (!(err instanceof MaApiError) || !isUnknownCommandError(err)) throw err;
          // 兼容旧版 MA：players/play_media 直接吃 PlayerMedia。
          await client.command("players/play_media", {
            player_id: target,
            media: {
              uri,
              media_type: "track",
              title: item.title,
              artist: item.artist,
              album: item.album,
              duration: item.duration,
              custom_data: { musicflow_passthrough: true, ...extra },
            },
          });
          recordMaDeliveries(target, [
            { songId: item.songId, keys: [uri, item.songId || ""].filter(Boolean) as string[] },
          ]);
        }
      }

      // ── 预灌：把队列里当前曲之后的 N 首垫进 MA ──────────────────────────
      // 目的见 PlayMediaOptions.preloadItems 注释：MA 队列永不空 ⇒ flow 不断 ⇒
      // AirPlay 桥不销毁 ⇒ 下次切歌只断 ~291ms 而不是 11.8s。
      // 用 REPLACE_NEXT（不是 REPLACE）：前者只替换 cur_index+1 之后的尾部、
      // 不调 play_index，当前曲与桥零影响（240 真机验证 16:15：elapsed 22s 连续、
      // current_index 恒定、MA 日志零 bridge 事件）。
      const preload = !isolateCurrent && Array.isArray(opts?.preloadItems) ? opts!.preloadItems : [];
      // [2026-12-12] 已随起播那条 play_media 一起入队 ⇒ 不能再发 REPLACE_NEXT：
      // 第二条命令会 cancel 起播 timer 并打断刚建立的流（见上方实测注释）。
      if (preload.length > 0 && !preloadMerged) {
        // A 方案下预灌同样只推 provider URI：MA 自己按需向 MF 取详情与字节，
        // 既不需要 MF 的 membuf 预取，也不需要每首一条 MediaItem。
        const preloadOnProvider = providerInstance && preload.every((it) => !!it.songId);
        try {
          if (preloadOnProvider) {
            // 上方 `if (providerUri)` 已连同预灌项一起登记过；只有「本曲没有 songId
            // ⇒ providerUri 空、但预灌项能上 provider」这条边角才需要在这里补登记。
            if (!providerUri) await ensurePrefetchedForMa(preload, playerId);
            await client.command("player_queues/play_media", {
              queue_id: target,
              media: preload.map((it) => buildProviderTrackUri(providerInstance, it.songId)),
              option: "replace_next",
            });
            recordMaDeliveries(
              target,
              preload
                .filter((it) => !!it.songId)
                .map((it) => ({
                  songId: it.songId,
                  keys: [
                    buildProviderTrackUri(providerInstance, it.songId),
                    it.songId || "",
                  ].filter(Boolean) as string[],
                })),
            );
          } else {
            // 后台登记预取（默认不等落地）：元数据已随 MediaItem 直传，MA 入队不再探测；
            // 预取只为出流那一步的 ffprobe 能拿到整曲（见 ensurePrefetchedForMa）。
            await ensurePrefetchedForMa(preload, playerId);
            const preloadTracks: Array<Record<string, unknown>> = [];
            const delivered: Array<{ songId?: string; keys: string[] }> = [];
            for (const it of preload) {
              const mintedNext = await source.mint(it, baseUrl);
              const extraNext = (await source.query?.(it)) ?? {};
              const trackUri = decorateUri(mintedNext, extraNext);
              preloadTracks.push(maTrackPayload(it, trackUri));
              delivered.push({
                songId: it.songId,
                keys: [trackUri, mintedNext, it.songId || ""].filter(Boolean) as string[],
              });
            }
            if (preloadTracks.length > 0) {
              await client.command("player_queues/play_media", {
                queue_id: target,
                media: preloadTracks,
                option: "replace_next",
              });
              recordMaDeliveries(target, delivered);
            }
          }
        } catch (err) {
          // 预灌失败不影响本曲播放：只是退回「队列空 → 桥销毁」的冷路径。
          log.warn("MA 预灌失败（不影响本曲播放）", {
            playerId,
            count: preload.length,
            err: errorText(err),
          });
        }
      }

      // 起播落位：出流 URL 不编 timeOffset（MA 的 seek 是绝对内容位置），
      // 起播后把队列进度对齐到用户点的位置。
      if (startMs > 0) {
        try {
          await seekViaQueueFirst(client, target, Math.round(startMs / 1000));
        } catch (err) {
          log.warn("MA 起播落位 seek 失败", { playerId, startMs, err: errorText(err) });
        }
      }
      return { mediaUri: uri };
    },

    /** 滚动预灌：MA 自己切到下一首后，把队列尾部补满。
     *
     *  为什么必须补：预灌是「垫底」，MA 每自切一次就吃掉一首。`alignMaNativeTrack`
     *  只同步 currentIndex、不重新 cast，所以不补的话 3 首吃完就退回冷路径
     *  （队列空 → End of queue → 桥销毁 → 11.8s）。失败不影响播放。
     */
    async preload(items: QueueItem[], baseUrlArg: string) {
      if (!Array.isArray(items) || items.length === 0) return;
      const client = assertControl();
      const target = await targetOf();
      // ── [2026-12-12 根因] 补灌的两条硬约束 ─────────────────────────────
      // ① 幂等：同一批 songId 只推一次（MA 的 REPLACE_NEXT 不去重，见 lastPreloadKey）。
      // ② 安全窗：只在 MA **刚起播**（elapsed ≤ 2.5s）时推。原因在 MA 源码：
      //      `_play_media_no_lock` 对 REPLACE_NEXT 走 `keep_remaining=False`
      //      （queue_loader.py:216-230）——丢掉 committed+1 之后的**全部剩余项**，
      //      包括播放器已缓冲、已为 crossfade 准备好的下一首；入口还会
      //      `cancel_timer("queue_play_index_*")` + `_set_transitioning(False)`
      //      （queue_loader.py:733-734）。
      //      在播放中段推下去，下游听感就是「播到一半断掉、重开一条流从头」。
      //      起播瞬间尾部确实还没有已缓冲项（MA 注释：insert_at_index is the first
      //      un-buffered slot），这个窗口是安全的；错过窗口就等下一次自切/起播补。
      const key = items.map((it) => it.songId).join(",");
      if (key && lastPreloadKey.get(playerId) === key) return;
      try {
        const q0 = await client.command<Record<string, unknown>>("player_queues/get", { queue_id: target });
        const elapsed = Number(q0?.elapsed_time ?? 0) || 0;
        if (elapsed > 2.5) {
          log.debug(
            `[preload] 跳过补灌：MA 已播 ${elapsed.toFixed(1)}s（>2.5s 时 REPLACE_NEXT 会丢已缓冲项）`,
            { playerId, n: items.length },
          );
          return;
        }
      } catch {
        /* 读不到进度不冒进判定，按原行为继续（fail-open） */
      }
      lastPreloadKey.set(playerId, key);
      // 与 playMedia 的预灌段同一套选择：有指向 MF 的 provider 就只推 URI。
      const providerInstance = await resolveMaProviderInstance(client).catch(() => "");
      if (providerInstance && items.every((it) => !!it.songId)) {
        // 滚动补灌发生在 MA 自己切歌之后，这一批是**新**曲目，同样要先落进
        // MF 内存预取：多给一首歌一段预取窗口，MA 下一刀切过去就是内存直出。
        await ensurePrefetchedForMa(items, playerId);
        await client.command("player_queues/play_media", {
          queue_id: target,
          media: items.map((it) => buildProviderTrackUri(providerInstance, it.songId)),
          option: "replace_next",
        });
        recordMaDeliveries(
          target,
          items
            .filter((it) => !!it.songId)
            .map((it) => ({
              songId: it.songId,
              keys: [
                buildProviderTrackUri(providerInstance, it.songId),
                it.songId || "",
              ].filter(Boolean) as string[],
            })),
        );
        return;
      }
      // 同 playMedia 的预灌段：后台登记预取（默认不等），再按 MediaItem 形态投递。
      await ensurePrefetchedForMa(items, playerId);
      const tracks: Array<Record<string, unknown>> = [];
      const delivered: Array<{ songId?: string; keys: string[] }> = [];
      for (const it of items) {
        const mintedNext = await source.mint(it, baseUrlArg);
        const extraNext = (await source.query?.(it)) ?? {};
        const trackUri = decorateUri(mintedNext, extraNext);
        tracks.push(maTrackPayload(it, trackUri));
        delivered.push({
          songId: it.songId,
          keys: [trackUri, mintedNext, it.songId || ""].filter(Boolean) as string[],
        });
      }
      if (tracks.length === 0) return;
      await client.command("player_queues/play_media", {
        queue_id: target,
        media: tracks,
        option: "replace_next",
      });
      recordMaDeliveries(target, delivered);
    },

    async stop() {
      const client = assertControl();
      await client.command("players/cmd/stop", { player_id: await targetOf() });
    },

    async pause() {
      const client = assertControl();
      await client.command("players/cmd/pause", { player_id: await targetOf() });
    },

    async resume() {
      const client = assertControl();
      const target = await targetOf();
      // 用户按「播放」= 又一次音流触发（典型场景：设备刚上电、播放器页点了播放）。
      // 与 playMedia 同一条窗口逻辑，避免"按了没反应、要等 MA 自己 5 分钟"。
      if (!options.resolveTarget) {
        await wakeOnStreamStart(kind, target, { probe: kind === "airplay" });
      }
      await client.command("players/cmd/play", { player_id: target });
    },

    async seek(seconds: number) {
      const client = assertControl();
      const target = await targetOf();
      const position = Math.max(0, Math.round(Number(seconds) || 0));
      // [2026-12-12 根因] 见 seekViaQueueFirst：组玩家没有 players/cmd/seek。
      await seekViaQueueFirst(client, target, position);
    },

    async setVolume(vol: number) {
      const client = assertControl();
      await client.command(
        options.groupVolume ? "players/cmd/group_volume" : "players/cmd/volume_set",
        {
          player_id: await targetOf(),
          volume_level: Math.max(0, Math.min(100, Math.round(Number(vol) || 0))),
        },
      );
    },

    isAvailable() {
      if (options.resolveTarget) return true; // 组的可用性由 GroupManager/成员派生
      const hit = getMaDeviceSync()?.currentDevices.find(
        (d) => d.kind === kind && d.deviceId === deviceId,
      );
      // 快照未就绪时不冒充离线：交给调用方按可用处理（与接口注释一致）。
      return hit ? hit.available : true;
    },

    async pollState(): Promise<PlayerState> {
      // P2 纯抽取：状态解析已移到 playerStatus.ts，此处仅保留协议 player 的 target 解析。
      return readMaPlayerStatus({
        playerId,
        resolveTarget: options.resolveReadTarget ?? targetOf,
      });
    },
  };
}

/** MA 模式下设备台账里的同类设备（终端/播放器页展示用）。 */
export function listMaDevices(kind: MaDeviceKind): MaDiscoveredDevice[] {
  return (getMaDeviceSync()?.currentDevices ?? []).filter((d) => d.kind === kind);
}

/** 设备是否仍在 MA 设备台账里（插件工厂的归属校验）。 */
export function isMaDeviceKnown(kind: MaDeviceKind, deviceId: string): boolean {
  return (getMaDeviceSync()?.currentDevices ?? []).some(
    (d) => d.kind === kind && d.deviceId === deviceId,
  );
}

/** 清掉 MA 侧该设备/组队列里的曲目（`player_queues/clear`）。
 *
 *  用途：流转把队列「搬走」后，源端 MA 队列必须一起清空 —— 否则 MA 侧仍留着
 *  整队曲目，`players/cmd/stop` 只停播放态不清队列，用户之后再点播放会从残留
 *  队列续播（违反「流转是搬走不是复制」）。
 *
 *  `skipStop=true`：调用方已先走 stop/`resetPeerPlayback`，这里只清内容，
 *  不重复触发一次设备停播。
 *
 *  组目标（`groupVolume`/`resolveTarget`）与单机都适用：传 `playerId` 时按该
 *  MA player id 直接清；传 kind+deviceId 时先反查。
 */
export async function clearMaQueue(
  kind: MaDeviceKind | "group",
  deviceId: string,
): Promise<boolean> {
  const client = getMaClient();
  if (!client) return false;
  try {
    let target: string;
    if (kind === "group") {
      // data.id 是 MusicFlow 组 id，需要经 mapping 换成 MA 的 syncgroup_xxx。
      const { getMaGroupPlayerId } = await import("./groups.js");
      target = getMaGroupPlayerId(deviceId) ?? "";
      if (!target) return false; // 组还没在 MA 建过，无队列可清
    } else {
      target = await resolvePlayerId(kind as MaDeviceKind, deviceId);
    }
    await client.command("player_queues/clear", { queue_id: target, skip_stop: true });
    clearMaDeliveries(target);
    return true;
  } catch (err) {
    log.warn("MA 清队列失败", { kind, deviceId, err: errorText(err) });
    return false;
  }
}
