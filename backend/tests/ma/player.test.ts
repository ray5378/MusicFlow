// ==================== MA 协议播放器:命令映射 / 状态映射 / observe 门禁 ====================
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  client: null as unknown as { command: ReturnType<typeof vi.fn> } | null,
  sync: null as unknown as { currentDevices: unknown[] } | null,
}));
const cfgState = vi.hoisted(() => ({ control: "on" as "on" | "observe" | "off" }));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => runtime.client,
  getMaDeviceSync: () => runtime.sync,
}));
// 配置现在来自插件页（DB），单测直接用可变状态替身：只关心 control 门禁。
vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({
    backend: "ma",
    url: "http://127.0.0.1:8095",
    token: "t",
    control: cfgState.control,
    allowlist: [],
    apiMin: "",
    apiMax: "",
    connectTimeoutMs: 1000,
    commandTimeoutMs: 1000,
    reconnectMs: 100,
  }),
  isMaBackend: () => true,
}));

import { MaApiError } from "../../src/services/ma/client.js";
// 预灌前预热用的预取缓存替身：默认「已命中」⇒ 零等待，行为与改前一致。
vi.mock("../../src/services/source/prefetchCache.js", () => ({
  prefetchHit: () => "http://127.0.0.1:46400/rest/membuf/pf",
  prefetchInFlight: () => null,
  prefetchSong: async () => {},
}));

import { createMaProtocolPlayer } from "../../src/services/ma/player.js";
import { resetMaProviderCacheForTest } from "../../src/services/ma/subsonicProvider.js";
import { resetMaPreloadKeyForTest } from "../../src/services/ma/player.js";
import {
  resetMaDeliveryTrackerForTest,
  snapshotMaDeliveries,
} from "../../src/services/ma/deliveryTracker.js";
import { clearMaQueue } from "../../src/services/ma/player.js";
import { PlaybackState } from "../../src/services/player/types.js";

const dlnaDevice = {
  kind: "dlna",
  deviceId: "study",
  name: "书房",
  available: true,
  maPlayerId: "up-study",
  protocolId: "uuid:study",
};

function fakeClient(handler: (name: string, args: Record<string, unknown>) => unknown) {
  return { command: vi.fn(async (name: string, args: Record<string, unknown>) => handler(name, args)) };
}

beforeEach(() => {
  cfgState.control = "on";
  runtime.sync = { currentDevices: [dlnaDevice] };
  // provider 列表是模块级缓存（60s），跨用例共享会串味 ⇒ 每例清一次。
  resetMaProviderCacheForTest();
  // 预灌幂等键同样是模块级（playerId → 上次推的 songId 串），不清会串味。
  resetMaPreloadKeyForTest();
  resetMaDeliveryTrackerForTest();
});

afterEach(() => {
  runtime.client = null;
  runtime.sync = null;
});

describe("createMaProtocolPlayer", () => {
  it("playMedia 走 player_queues/play_media + builtin track 包装 + 协议格式标记（不再盖 passthrough）", async () => {
    runtime.client = fakeClient(() => undefined);
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: () => "http://mf.local/rest/dlna/stream/tok",
      query: () => ({ musicflow_dlna_mime: "audio/flac" }),
    });

    const result = await player.playMedia(
      { songId: "s1", title: "歌", mime: "audio/flac" },
      "http://mf.local",
    );

    expect(result.mediaUri).toBe(
      "http://mf.local/rest/dlna/stream/tok?musicflow_dlna_mime=audio%2Fflac",
    );
    // [B 方案 2026-12-10] 不再盖 `musicflow_passthrough=1`：那个标记让 shim 的
    // `resolve_stream_url()` 原样返回 URI、跳过 MA 的 `/flow/` 通路；而 `/flow/`
    // 正是 output plan（解码 → DSP → 编码）生效的地方，跳过它 = 音色在 MA 侧永远是死的。
    expect(result.mediaUri).not.toContain("musicflow_passthrough");
    // 起播前会先查一次队列长度做超长收口（pruneMaQueueIfNeeded），
    // 所以按命令名定位而不是直接取 calls[0]。
    const playCall = runtime.client!.command.mock.calls.find(
      (c) => c[0] === "player_queues/play_media",
    )!;
    const [name, args] = playCall;
    expect(name).toBe("player_queues/play_media");
    expect(args).toMatchObject({ queue_id: "up-study" });
    // [方案② 2026-12-10] media 从 "builtin://track/<url>" 字符串换成**完整 MediaItem**：
    // 字符串形态会让 MA 入队时 ffprobe 探测 name/duration（探测赶在 memBuf 出整曲之前
    // 就会记错），对象形态下 queue_loader 对 Track 直通入队（见 maTrackPayload 注释）。
    const media = args.media as Record<string, unknown>;
    expect(media).toMatchObject({ media_type: "track", provider: "builtin", name: "歌" });
    expect(media.item_id).toBe("http://mf.local/rest/dlna/stream/tok?musicflow_dlna_mime=audio%2Fflac");
    expect(media.provider_mappings).toEqual([
      {
        item_id: media.item_id,
        provider_domain: "builtin",
        provider_instance: "builtin",
      },
    ]);
  });

  it("A 方案：MA 有指向 MF 的 provider 时，media 直接是 provider URI（不 mint、不带字段模拟）", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [
          { domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true },
        ];
      }
      return undefined;
    });
    const mint = vi.fn(() => "http://mf.local/rest/dlna/stream/tok");
    const player = createMaProtocolPlayer("dlna", "study", { mint });

    const result = await player.playMedia(
      { songId: "s1", title: "歌", mime: "audio/flac" },
      "http://mf.local",
    );

    // 给 MA 的是标准协议 URI：曲名/歌手/封面/字节都由 MA 自己的 provider 向 MF 取，
    // MF 侧不再拼 MediaItem，也不需要 membuf 出流地址。
    expect(result.mediaUri).toBe("opensubsonic--musicflow://track/s1");
    expect(mint).not.toHaveBeenCalled();
    const playCall = runtime.client!.command.mock.calls.find(
      (c) => c[0] === "player_queues/play_media",
    )!;
    expect(playCall[1]).toMatchObject({
      queue_id: "up-study",
      media: "opensubsonic--musicflow://track/s1",
      option: "play",
    });
  });

  it("A 方案：provider 解析不了该曲（error_code 2）⇒ 就地回退 builtin 直发", async () => {
    let providerAttempted = false;
    runtime.client = fakeClient((name, args) => {
      if (name === "providers") {
        return [
          { domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true },
        ];
      }
      if (name === "player_queues/play_media" && typeof args.media === "string") {
        providerAttempted = true;
        throw new MaApiError(2, "The requested media item could not be found.");
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: () => "http://mf.local/rest/dlna/stream/tok",
    });

    const result = await player.playMedia(
      { songId: "dead-1", title: "判死曲", mime: "audio/flac" },
      "http://mf.local",
    );

    expect(providerAttempted).toBe(true);
    // 回退成功 ⇒ 整次切歌不失败，mediaUri 回到 membuf/直发地址。
    expect(result.mediaUri).toContain("/rest/dlna/stream/tok");
    const legacyCall = runtime.client!.command.mock.calls.find(
      (c) => c[0] === "player_queues/play_media" && typeof c[1].media === "object",
    )!;
    expect((legacyCall[1].media as Record<string, unknown>).provider).toBe("builtin");
  });

  it("[2026-12-12] A 方案：起播与预灌合成一条 play_media(play)，不再发 replace_next", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [
          { domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true },
        ];
      }
      return undefined;
    });
    const mint = vi.fn((it: { songId: string }) => `http://mf.local/rest/dlna/stream/${it.songId}`);
    const player = createMaProtocolPlayer("dlna", "study", { mint });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local", 0, {
      preloadItems: [
        { songId: "s2", title: "二", mime: "audio/flac" },
        { songId: "s3", title: "三", mime: "audio/flac" },
      ],
    });

    const playCalls = runtime.client!.command.mock.calls.filter(
      (c) => c[0] === "player_queues/play_media",
    );
    // 关键：一次切歌只允许**一条** play_media —— 第二条(REPLACE_NEXT)会
    // cancel 起播 timer 并打断刚建立的 StreamFeeder ⇒ 开头静音几秒
    // （240 实测 14:37:58：play → Start Queue Flow → 9ms 后 replace_next → 1.2s stall）。
    expect(playCalls).toHaveLength(1);
    expect(playCalls[0]![1].option).toBe("play");
    expect(playCalls[0]![1].media).toEqual([
      "opensubsonic--musicflow://track/s1",
      "opensubsonic--musicflow://track/s2",
      "opensubsonic--musicflow://track/s3",
    ]);
    // 起播与预灌都不该再铸 membuf 地址。
    expect(mint).not.toHaveBeenCalled();
  });

  it("[2026-12-22] 整队切换 queueSwitch=true：起播前先 player_queues/clear 清空旧队列与缓存", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [
          { domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true },
        ];
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: (it: { songId: string }) => `http://mf.local/rest/dlna/stream/${it.songId}`,
    });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local", 0, {
      queueSwitch: true,
      preloadItems: [{ songId: "s2", title: "二", mime: "audio/flac" }],
    });

    const calls = runtime.client!.command.mock.calls.map((c) => c[0]);
    const clearIdx = calls.indexOf("player_queues/clear");
    const playIdx = calls.indexOf("player_queues/play_media");
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    // 必须先清空、再出流（play_media 在 clear 之后）
    expect(playIdx).toBeGreaterThan(clearIdx);
    expect(runtime.client!.command.mock.calls[clearIdx]![1]).toMatchObject({
      queue_id: "up-study",
      skip_stop: true,
    });
    // 清空后 play_media 仍用 play（空队列 ⇒ 从第 0 项起播），预灌仍合并同一条
    const playCall = runtime.client!.command.mock.calls[playIdx]!;
    expect(playCall[1].option).toBe("play");
    expect(playCall[1].media).toEqual([
      "opensubsonic--musicflow://track/s1",
      "opensubsonic--musicflow://track/s2",
    ]);
  });

  it("[2026-12-12] 预灌项缺 songId → 退回 play + replace_next 两段（不投半成品列表）", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [
          { domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true },
        ];
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: (it: { songId: string }) => `http://mf.local/rest/dlna/stream/${it.songId}`,
    });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local", 0, {
      preloadItems: [{ songId: "", title: "无 id", mime: "audio/flac" }],
    });

    const playCalls = runtime.client!.command.mock.calls.filter(
      (c) => c[0] === "player_queues/play_media",
    );
    // 起播单条 + 预灌段一条（MediaItem 形态）
    expect(playCalls.length).toBeGreaterThanOrEqual(2);
    const play = playCalls.find((c) => c[1].option === "play")!;
    expect(play[1].media).toBe("opensubsonic--musicflow://track/s1");
    const rn = playCalls.find((c) => c[1].option === "replace_next")!;
    expect(Array.isArray(rn[1].media)).toBe(true);
  });

  it("MediaItem 带齐 name/duration/artist/album（MA 不再探测）", async () => {
    runtime.client = fakeClient(() => undefined);
    const player = createMaProtocolPlayer("airplay", "dev", { mint: () => "http://mf.local/s" });
    runtime.sync = {
      currentDevices: [{ ...dlnaDevice, kind: "airplay", deviceId: "dev", maPlayerId: "up-dev" }],
    };

    await player.playMedia(
      { songId: "s1", title: "曲名", artist: "歌手", album: "专辑", duration: 194.4, mime: "audio/flac" },
      "http://mf.local",
    );

    const playCall = runtime.client!.command.mock.calls.find(
      (c) => c[0] === "player_queues/play_media",
    )!;
    const media = playCall[1].media as Record<string, unknown>;
    // duration 是 MA 的 int 秒（AudioFormat 无关），四舍五入到 194
    expect(media.duration).toBe(194);
    // artists / album 必须是**完整对象**（media_type + provider_mappings）。用 ItemMapping
    // 形态时 media_type 恒为 UNKNOWN，`option="play"` 分支会 get_controller(unknown) 直接拒收
    // —— 240 探针实测（2026-12-10，album 复现、完整 Album 通过）。
    expect(media.artists).toEqual([
      {
        media_type: "artist",
        item_id: "mf-artist:歌手",
        provider: "builtin",
        name: "歌手",
        provider_mappings: [
          {
            item_id: "mf-artist:歌手",
            provider_domain: "builtin",
            provider_instance: "builtin",
          },
        ],
      },
    ]);
    expect(media.album).toEqual({
      media_type: "album",
      item_id: "mf-album:专辑",
      provider: "builtin",
      name: "专辑",
      provider_mappings: [
        { item_id: "mf-album:专辑", provider_domain: "builtin", provider_instance: "builtin" },
      ],
    });
  });

  // [2026-12-12 根因] MA 的组玩家（syncgroup / UniversalPlayer）**没有**实现
  //   players/cmd/seek —— 240 实测 15:25 全屋组报 `Invalid or unsupported command.`，
  //   续播回退成重投（provider URI 带不了 timeOffset）⇒「先从头播一段」。
  //   player_queues/seek（controller.py:864-892）走 `_play_index(idx, position)`，
  //   对组队列也生效且自带 resume，所以起播落位与续播落位都先走它。
  it("[2026-12-12 根因] 起播落位走 player_queues/seek（组玩家没有 players/cmd/seek）", async () => {
    runtime.client = fakeClient(() => undefined);
    const player = createMaProtocolPlayer("airplay", "dev", {
      mint: () => "http://mf.local/rest/airplay/stream/tok",
    });
    // 快照里没有 airplay 设备 → 走 players/all 回退；这里直接返回同一台（由 resolve 复用）。
    runtime.sync = {
      currentDevices: [{ ...dlnaDevice, kind: "airplay", deviceId: "dev", maPlayerId: "up-dev" }],
    };

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local", 30_000);

    const seek = runtime.client!.command.mock.calls.find(([name]) => name === "player_queues/seek");
    expect(seek?.[1]).toMatchObject({ queue_id: "up-dev", position: 30 });
    expect(runtime.client!.command.mock.calls.some(([n]) => n === "players/cmd/seek")).toBe(false);
  });

  it("老版本 MA 无 player_queues/seek ⇒ 回退 players/cmd/seek", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/seek") throw new MaApiError(12, "Invalid command: player_queues/seek");
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });

    await player.seek(61.8);

    const names = runtime.client!.command.mock.calls.map(([n]) => n);
    expect(names).toEqual(["player_queues/seek", "players/cmd/seek"]);
    expect(runtime.client!.command.mock.calls[1]![1]).toMatchObject({ player_id: "up-study", position: 62 });
  });

  it("player_queues/seek 报业务错误（非命令不存在）⇒ 原样抛出、不回退", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/seek") throw new MaApiError(999, "queue is empty");
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });

    await expect(player.seek(10)).rejects.toThrow("queue is empty");
    expect(runtime.client!.command.mock.calls.some(([n]) => n === "players/cmd/seek")).toBe(false);
  });

  it("新版命令不存在时回退 players/play_media", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/play_media") throw new MaApiError(404, "unknown command");
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://mf.local/rest/dlna/stream/t" });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local");

    const fallback = runtime.client!.command.mock.calls.find(([name]) => name === "players/play_media");
    expect(fallback?.[1]).toMatchObject({ player_id: "up-study" });
  });

  // 240 实测（2026-12-11）：向组内单台设备直投时，MA 的 ungroup 会在组长的
  // `set_members` 上抛 NotImplementedError。旧实现对**任何** MaApiError 都回退到
  // `players/play_media`（MA 2.10 没这个命令），于是真实原因被
  // 「Invalid or unsupported command」盖掉。契约：非「命令不存在」的错误必须原样抛。
  it("非「命令不存在」的错误不回退，原样抛出", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/play_media") {
        throw new MaApiError(999, "set_members needs to be implemented when PlayerFeature.SET_MEMBERS is set");
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: () => "http://mf.local/rest/dlna/stream/t",
    });

    await expect(
      player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local"),
    ).rejects.toThrow(/set_members needs to be implemented/);
    // 不再降级发一条不存在的命令
    const fallback = runtime.client!.command.mock.calls.find(([name]) => name === "players/play_media");
    expect(fallback).toBeUndefined();
  });

  it("code=12（Invalid command）同样走回退", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/play_media") throw new MaApiError(12, "Invalid command: player_queues/play_media");
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://mf.local/rest/dlna/stream/t" });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local");

    const fallback = runtime.client!.command.mock.calls.find(([name]) => name === "players/play_media");
    expect(fallback?.[1]).toMatchObject({ player_id: "up-study" });
  });

  it("observe 模式拒绝控制，但允许只读轮询", async () => {
    cfgState.control = "observe";
    runtime.client = fakeClient((name) => {
      if (name === "players/get") return { state: "playing", elapsed_time: 5, available: true };
      if (name === "player_queues/get") {
        return { state: "playing", elapsed_time: 12, current_item: { duration: 180, streamdetails: { item_id: "u" } } };
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });

    await expect(player.playMedia({ songId: "s1", title: "t", mime: "audio/flac" }, "http://x")).rejects.toThrow(
      /observe/,
    );
    const state = await player.pollState();
    expect(state).toMatchObject({
      playbackState: PlaybackState.PLAYING,
      position: 12,
      duration: 180,
      mediaUri: "u",
    });
  });

  it("读取失败返回 unavailable，不冒充 IDLE", async () => {
    runtime.client = fakeClient(() => {
      throw new Error("MA down");
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });
    const state = await player.pollState();
    expect(state.playbackState).toBe(PlaybackState.IDLE);
    expect(state.unavailable).toBe(true);
  });

  it("resolveReadTarget:只读状态轮询走轻量读目标,不触发 ensure/写对账", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "players/get") return { player_id: "sync_9", state: "playing", elapsed_time: 5, available: true };
      if (name === "player_queues/get") {
        return { state: "playing", elapsed_time: 12, current_item: { duration: 180, streamdetails: { item_id: "u" } } };
      }
      return undefined;
    });
    const resolveTarget = vi.fn(async () => "sync_9");
    const resolveReadTarget = vi.fn(async () => "sync_9");
    const player = createMaProtocolPlayer("sendspin", "", { mint: () => "http://x/y" }, {
      playerId: "group:g1",
      resolveTarget,
      resolveReadTarget,
    });

    const state = await player.pollState();
    expect(state).toMatchObject({ playbackState: PlaybackState.PLAYING, position: 12, duration: 180 });
    expect(resolveReadTarget).toHaveBeenCalledTimes(1);
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("停/暂停/继续/音量映射到 players/cmd/*", async () => {
    runtime.client = fakeClient(() => undefined);
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });

    await player.stop();
    await player.pause();
    await player.resume();
    await player.setVolume(42);
    await player.seek(61.8);

    const names = runtime.client!.command.mock.calls.map(([n]) => n);
    expect(names).toEqual([
      "players/cmd/stop",
      "players/cmd/pause",
      "players/cmd/play",
      "players/cmd/volume_set",
      // seek 走队列级（组玩家没有 players/cmd/seek），见 seekViaQueueFirst。
      "player_queues/seek",
    ]);
    expect(runtime.client!.command.mock.calls[3]![1]).toMatchObject({ volume_level: 42 });
    expect(runtime.client!.command.mock.calls[4]![1]).toMatchObject({ queue_id: "up-study", position: 62 });
  });
  // [2026-12-12 根因] MA 源码：`_play_media_no_lock` 对 REPLACE_NEXT 走
  //   `keep_remaining=False`（queue_loader.py:216-230）——丢掉 committed+1 之后的
  //   全部剩余项（含播放器已缓冲/已为 crossfade 准备好的下一首），入口还会
  //   `cancel_timer("queue_play_index_*")`（:733-734）。所以**播放中段不能补灌**：
  //   240 实测 14:54:06 组队列起流后 11s 重开，就是这条踩的。
  it("[2026-12-12 根因] preload 在 MA 已播 11s 时直接跳过（不发 REPLACE_NEXT）", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [{ domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true }];
      }
      if (name === "player_queues/get") return { items: 5, elapsed_time: 11.2 };
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: () => "http://mf.local/rest/dlna/stream/t",
    });

    await player.preload([{ songId: "s2", title: "二", mime: "audio/flac" }], "http://mf.local");

    const play = runtime.client!.command.mock.calls.find(([n]) => n === "player_queues/play_media");
    expect(play).toBeUndefined();
  });

  it("[2026-12-12 根因] 起播已合并预灌 → 随后的 preload 同批不再发第二条 play_media", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [{ domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true }];
      }
      if (name === "player_queues/get") return { items: 3, elapsed_time: 0.3 };
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: () => "http://mf.local/rest/dlna/stream/t",
    });

    await player.playMedia({ songId: "s1", title: "歌", mime: "audio/flac" }, "http://mf.local", 0, {
      preloadItems: [{ songId: "s2", title: "二", mime: "audio/flac" }],
    });
    await player.preload([{ songId: "s2", title: "二", mime: "audio/flac" }], "http://mf.local");

    const calls = runtime.client!.command.mock.calls.filter(([n]) => n === "player_queues/play_media");
    expect(calls).toHaveLength(1);
    expect(Array.isArray(calls[0]![1].media)).toBe(true);
  });

  it("投放账本:A 方案合并起播时登记当前曲 + 预灌曲(songId + provider URI)", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "providers") {
        return [{ domain: "opensubsonic", instance_id: "opensubsonic--musicflow", name: "MusicFlow", available: true }];
      }
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });

    await player.playMedia({ songId: "s1", title: "一", mime: "audio/flac" }, "http://mf.local", 0, {
      preloadItems: [
        { songId: "s2", title: "二", mime: "audio/flac" },
        { songId: "s3", title: "三", mime: "audio/flac" },
      ],
    });

    const led = snapshotMaDeliveries();
    expect(led.map((e) => `${e.queueId}|${e.songId}`).sort()).toEqual([
      "up-study|s1",
      "up-study|s2",
      "up-study|s3",
    ]);
    expect(led.find((e) => e.songId === "s2")!.keys).toContain(
      "opensubsonic--musicflow://track/s2",
    );
  });

  it("投放账本:builtin 路径起播 + preload 各记各的 URI", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "player_queues/get") return { items: 2, elapsed_time: 0.2 };
      return undefined;
    });
    const player = createMaProtocolPlayer("dlna", "study", {
      mint: (it) => `http://mf.local/rest/dlna/stream/${it.songId}`,
    });

    await player.playMedia({ songId: "s1", title: "一", mime: "audio/flac" }, "http://mf.local");
    await player.preload([{ songId: "s2", title: "二", mime: "audio/flac" }], "http://mf.local");

    const led = snapshotMaDeliveries();
    expect(led.find((e) => e.songId === "s1")!.keys).toContain(
      "http://mf.local/rest/dlna/stream/s1",
    );
    expect(led.find((e) => e.songId === "s2")!.keys).toContain(
      "http://mf.local/rest/dlna/stream/s2",
    );
  });

  it("投放账本:clearMaQueue 清 MA 队列时同步清账本", async () => {
    runtime.client = fakeClient(() => undefined);
    const player = createMaProtocolPlayer("dlna", "study", { mint: () => "http://x/y" });
    await player.playMedia({ songId: "s1", title: "一", mime: "audio/flac" }, "http://mf.local");
    expect(snapshotMaDeliveries()).toHaveLength(1);

    await clearMaQueue("dlna", "study");
    expect(snapshotMaDeliveries()).toEqual([]);
  });

});
