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
// 预灌前预热（见 ensurePrefetchedForMa）用到 source/prefetchCache，但**不能**顶层 import：
// plugins/builtins → services/plugin/renderers/{airplay,dlna,sendspin} → ma/player 是既有静态链，
// 而 prefetchCache → preProbeScheduler → … → source/online/index → plugins/builtins 正好把它闭上环，
// 环上 builtins.ts 的 `registered` 尚未初始化就被 registerBuiltinPlugins() 读到 ⇒
// `ReferenceError: Cannot access 'registered' before initialization`（2026-12-10 全量测试 41 个 suite 连带失败）。
// 改成函数内动态 import：静态图无环，运行时按需加载（模块缓存只付一次代价）。
// P2 纯抽取：MA 状态解析已移到 playerStatus.ts（与 dlna.getDeviceStatus MA 分支共用）。
import { readMaPlayerStatus } from "./playerStatus.js";
import {
  PlaybackState,
  type PlayerState,
  type ProtocolPlayer,
  type QueueItem,
} from "../player/types.js";
import {
  normalizePlayContext,
  type PlayBridge,
  type PlayContext,
  type PlayMediaOptions,
} from "../player/playContext.js";

const log = createLogger("MA-Player");

/** 协议层注入的“怎么给这台设备造一条 MusicFlow 出流 URL”。 */
export interface MaPlaybackSource {
  /** baseUrl 是 MusicFlow 对外地址；返回 MA 可直接拉取的 URL。 */
  mint(item: QueueItem, baseUrl: string): Promise<string> | string;
  /** 透传给 MA shim 的额外 query（DLNA DIDL MIME / Sendspin 格式声明）。
   *  允许异步：群组要根据当下的 leader kind 才决定带哪组标记。 */
  query?(item: QueueItem): Record<string, string> | Promise<Record<string, string>>;
}

/** 群组播放器复用单机实现时的覆盖项。 */
export interface MaPlayerOptions {
  /** 对外 playerId（默认 `${kind}:${deviceId}`；组用 `group:<id>`）。 */
  playerId?: string;
  /** 每次操作现解析 MA player/queue id（组用：确保 MA 组存在并返回组 id）。 */
  resolveTarget?: () => Promise<string>;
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
    log.info("MA 队列超阈值，起播前清空重建", { playerId, items, maxItems });
  } catch (err) {
    log.warn("MA 队列收口失败（不影响起播）", { playerId, err: errorText(err) });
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

/** 预灌项投给 MA 之前的预热上限（ms）。0 = 关闭预热（回滚用）。 */
function maPreloadWarmMs(): number {
  const raw = process.env.MF_MA_PRELOAD_WARM_MS;
  const n = raw === undefined ? 15_000 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 预灌前预热：让 MA 对这几首的元数据探测命中内存整曲。
 *
 *  背景（240 实测 2026-12-10）：MF 投给 MA 的是**裸 URI**，MA 走 builtin provider
 *  自己做 ffprobe 探测（`_get_media_info`）来定 name/duration。探测那一刻若 memBuf
 *  还没有整曲，`/rest/membuf` 会回源边下边给 —— ffprobe 拿到残缺的 ID3，于是
 *  name 退化成 URL 摘要、duration 记成一个短值。
 *  实测同一队列 34 项的对照：命中 `prefetchHit` 的项名字/时长全对；未命中的几项
 *  名字全是 `[unknown] - eyJrIjoi…`。最干净的时序证据是 7c47767f —— 它**最终**
 *  命中了预取（播放时才预热），但探测发生在预热之前，名字依旧是坏的。
 *  最严重的一例：c88c58b2 被记成 30s（MF 真值 194s）⇒ 那首**只播了 30 秒**就被
 *  MA 切走（`pos=26/dur=30 → 下一首`，日志 12 条记录）。
 *
 *  与 peers.ts 起播前预热同源，差别只在**必须等落地**：那里是 fire-and-forget，
 *  靠桥的回环拉流 `prefetchInFlight` 搭车消费；MA 的探测是同步的，搭不上车。
 *
 *  对起播耗时的影响（2026-12-10 实测纠偏）：调用点在 `player_queues/play_media`
 *  **之后**（MA 已在放当前曲），等的是「下一首的数据」，曲长余量通常 2~4 分钟，
 *  但它**确实会阻塞这条 cast 的 HTTP 返回** —— 调用方 await 整条链，客户端看到的就是
 *  「按播放要等 N 秒」。未排除已判死歌时，50% 的调用吃满 15s 预算（play 20.5s /
 *  next 16.0s）；排除后回到 ~5s（剩下的固定开销是「阶段2 等 PLAYING」5s 计时）。
 */
async function ensurePrefetchedForMa(
  items: readonly QueueItem[],
  bucket: string,
): Promise<void> {
  const budget = maPreloadWarmMs();
  if (budget <= 0) return;
  const { prefetchHit, prefetchSong } = await import("../source/prefetchCache.js");
  // 已判死（负缓存 definitive，TTL 2h）的歌不能进等待队列：prefetchSong 会被闸门 0
  // 直接 skip（不下一个字节），prefetchHit 也就永远变不成 true —— 留在 pending 里
  // 只能让下面的 while 空转到 deadline。240 实测（2026-12-10，8 小时窗口）：
  // preload-warm 178 次里 90 次吃满 15s 预算，把「暂停后恢复 / 切歌」的 HTTP 响应
  // 拖到 20.5s / 16.0s（客户端观感就是卡顿）。判据与 prefetchCache::doPrefetch 的
  // 闸门 0 同源（getCachedPlayability），不引入第二套「能不能播」的判定。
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
      /* 预热失败不挡预灌：只是退回「MA 自己探测」的旧行为 */
    });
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

/** 给设备侧 URL 盖协议格式标记（MA shim 从 query 读）。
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
      bridgeArg?: PlayBridge,
      optsArg?: PlayMediaOptions,
    ) {
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, bridgeArg, optsArg);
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

      const minted = await source.mint(item, baseUrl);
      const extra = (await source.query?.(item)) ?? {};
      const uri = decorateUri(minted, extra);

      // MA 2.10 实测：队列播放走 `player_queues/play_media`，且裸 URL 会被当成
      // sound_effect（几毫秒就结束），必须包成 `builtin://track/<url>`。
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
      await pruneMaQueueIfNeeded(client, target, playerId);
      // 再把 MA 的 shuffle 钉成 off：必须在 play_media 之前，否则紧随的
      // REPLACE_NEXT 会把预灌项重新随机排（见 pinMaShuffleOff 注释）。
      await pinMaShuffleOff(client, target, playerId);
      try {
        await client.command("player_queues/play_media", {
          queue_id: target,
          media: `builtin://track/${uri}`,
          option: "play",
        });
      } catch (err) {
        if (!(err instanceof MaApiError)) throw err;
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
      }

      // ── 预灌：把队列里当前曲之后的 N 首垫进 MA ──────────────────────────
      // 目的见 PlayMediaOptions.preloadItems 注释：MA 队列永不空 ⇒ flow 不断 ⇒
      // AirPlay 桥不销毁 ⇒ 下次切歌只断 ~291ms 而不是 11.8s。
      // 用 REPLACE_NEXT（不是 REPLACE）：前者只替换 cur_index+1 之后的尾部、
      // 不调 play_index，当前曲与桥零影响（240 真机验证 16:15：elapsed 22s 连续、
      // current_index 恒定、MA 日志零 bridge 事件）。
      const preload = Array.isArray(opts?.preloadItems) ? opts!.preloadItems : [];
      if (preload.length > 0) {
        try {
          // 先把这几首预取到内存：MA 收到裸 URI 后会自己做 ffprobe 探测，
          // 探测时没有整曲就会把 name/duration 记错（见 ensurePrefetchedForMa）。
          await ensurePrefetchedForMa(preload, playerId);
          const preloadUris: string[] = [];
          for (const it of preload) {
            const mintedNext = await source.mint(it, baseUrl);
            const extraNext = (await source.query?.(it)) ?? {};
            preloadUris.push(`builtin://track/${decorateUri(mintedNext, extraNext)}`);
          }
          if (preloadUris.length > 0) {
            await client.command("player_queues/play_media", {
              queue_id: target,
              media: preloadUris,
              option: "replace_next",
            });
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
          await client.command("players/cmd/seek", {
            player_id: target,
            position: Math.round(startMs / 1000),
          });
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
      // 同 playMedia 的预灌段：先预热到内存，再让 MA 去探测（调用方是
      // `void ….catch()`，这里等待不会挡住任何关键路径）。
      await ensurePrefetchedForMa(items, playerId);
      const uris: string[] = [];
      for (const it of items) {
        const mintedNext = await source.mint(it, baseUrlArg);
        const extraNext = (await source.query?.(it)) ?? {};
        uris.push(`builtin://track/${decorateUri(mintedNext, extraNext)}`);
      }
      if (uris.length === 0) return;
      await client.command("player_queues/play_media", {
        queue_id: target,
        media: uris,
        option: "replace_next",
      });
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
      await client.command("players/cmd/seek", {
        player_id: await targetOf(),
        position: Math.max(0, Math.round(Number(seconds) || 0)),
      });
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
      return readMaPlayerStatus({ playerId, resolveTarget: targetOf });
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
    return true;
  } catch (err) {
    log.warn("MA 清队列失败", { kind, deviceId, err: errorText(err) });
    return false;
  }
}
