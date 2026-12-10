// ==================== MA 后端暂停语义:停住 + 原位恢复 ====================
//
// 2026-12-10 240 真机(MA 模式):
//   点暂停 → players/cmd/pause 成功 → 5s poll 读回 IDLE(pos=2.127)
//   → tracker 判 idle_early → QueueController 复查仍是 IDLE
//   → 「复查确认已停,放行切歌」→ playCurrent 从头重投同一首。
//   用户观感:一按暂停就从头重播;pause 久一点(>15s)还会走 stalled 通道再放行一次。
//
// 根因:MA 的 pause 是「停传输、保留队列」(ma-ref player_queues/controller.py:1119
//   `queue.resume_pos = corrected_elapsed_time`),pollState 因此读回 IDLE 而不是
//   PAUSED;MF 侧的 idle_early / stalled 都用「IDLE = 设备停了 = 曲目结束」的判据。
//
// 修法(本文件覆盖):
//   ① transport(pause) 在 MA 后端成功后打「暂停会话」标记(pauseStopSettle),
//      idle_early 与 stalled 两处既有守卫直接生效 → 不切歌、不重投;
//   ② 记暂停位置,transport(play) 用 playCurrent(startMs) 从该位置重投
//      (MA 是拉流端,流的起点只能由 MF 决定;只发 players/cmd/play 会从 0s 重放)。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ ma: true }));
vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => flags.ma,
  loadMaConfig: () => ({
    backend: flags.ma ? "ma" : "native",
    url: "http://127.0.0.1:8095",
    token: "t",
    control: "on",
    allowlist: [],
    apiMin: "",
    apiMax: "",
    connectTimeoutMs: 1000,
    commandTimeoutMs: 1000,
    reconnectMs: 100,
    sendspinPort: 8927,
  }),
}));

import { QueueController } from "../../src/services/player/QueueController.js";
import { PlaybackState } from "../../src/services/player/types.js";
import { clearPauseStop, withinPauseStopSettle } from "../../src/services/player/pauseStopSettle.js";

const DEV = "hivi";
const PEER = "airplay:hivi";

interface CastCall { songId: string; startMs?: number }

function setup(opts: { songs?: number; position?: number } = {}) {
  const qc = new QueueController();
  const casts: CastCall[] = [];
  const verbs: string[] = [];
  const songCount = opts.songs ?? 3;
  const live = {
    playerId: PEER,
    playbackState: PlaybackState.PLAYING,
    position: opts.position ?? 42,
    duration: 180,
    updatedAt: Date.now(),
  };
  const mockPlayer = {
    playerId: PEER,
    async pollState() { return { ...live, updatedAt: Date.now() }; },
    async playMedia(item: any, _base: any, startMs?: number) {
      casts.push({ songId: item.songId, startMs });
      return { mediaUri: "mem://x" };
    },
    async pause() { verbs.push("pause"); },
    async resume() { verbs.push("resume"); },
    async stop() { verbs.push("stop"); },
    async seek(sec: number) { verbs.push(`seek:${sec}`); },
  } as any;
  const mockCtrl = {
    beginOptimistic: () => {}, armOptimisticTimeout: () => {}, endOptimistic: () => {},
    reportState: () => {}, resetTracker: () => {}, setExpectedDuration: () => {},
    noteSourcePending: () => {}, isSourcePending: () => false,
    setExpectedDurationFor: () => {},
  };
  qc.registerPlayer(DEV, mockPlayer, mockCtrl);
  qc.setQueue(DEV, Array.from({ length: songCount }, (_, i) => ({
    songId: `s${i + 1}`, title: `t${i + 1}`, mime: "audio/mpeg", duration: 180,
  })) as any, 0, "http://192.168.10.230:46400");
  qc.setPlayMode(DEV, "order");
  /** 模拟 MA 的 pause 之后:pollState 读回 IDLE,但进度仍停在原位。 */
  const goIdle = () => {
    live.playbackState = PlaybackState.IDLE;
    live.updatedAt = Date.now();
  };
  return { qc, casts, verbs, live, goIdle };
}

describe("MA 后端暂停语义", () => {
  beforeAll(() => {
    if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  });
  afterEach(() => {
    flags.ma = true;
    // 本文件所有用例共用 DEV=hivi：不清标记会让「打完标」的用例把
    // 「native 不打标」用例污染成 true（假失败）。
    clearPauseStop(DEV);
    vi.useRealTimers();
  });

  it("pause 后 idle_early 不再放行切歌(打标 + 记位置)", async () => {
    const { qc, casts, verbs, goIdle } = setup();
    await qc.transport(PEER, "pause");
    expect(verbs).toContain("pause");
    expect(withinPauseStopSettle(DEV), "MA 后端 pause 必须打「暂停会话」标记").toBe(true);

    goIdle();
    await qc.handleDecision("idle_early", PEER);
    expect(casts, "暂停期的 IDLE 不得重投/切歌").toHaveLength(0);
    expect(qc.snapshot(DEV).currentIndex, "队列仍停在当前曲").toBe(0);
  });

  it("pause 后 stalled 也不再重投/切歌", async () => {
    const { qc, casts, goIdle } = setup();
    await qc.transport(PEER, "pause");
    goIdle();
    // 推墙钟越过串行闸与冷启动宽限,确保真的走到 stalled 主判据
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    await qc.handleDecision("stalled", PEER);
    expect(casts, "暂停期 stalled 由 withinPauseStopSettle 拦住").toHaveLength(0);
  });

  it("play 从暂停位置重投(不是从 0 重放,也不只发 resume)", async () => {
    const { qc, casts, verbs } = setup({ position: 42.5 });
    await qc.transport(PEER, "pause");
    await qc.transport(PEER, "play");
    expect(casts, "恢复必须重投一次当前曲").toHaveLength(1);
    expect(casts[0].songId).toBe("s1");
    expect(casts[0].startMs, "落点 = 暂停时的内容位置").toBe(42_500);
    expect(verbs, "重投路径不应再发 MA 原生 resume").not.toContain("resume");
    expect(withinPauseStopSettle(DEV), "播放即新会话,标记清除").toBe(false);
  });

  it("stop 丢弃暂停快照:之后再 play 走 MA 原生 resume", async () => {
    const { qc, casts, verbs } = setup();
    await qc.transport(PEER, "pause");
    await qc.transport(PEER, "stop");
    await qc.transport(PEER, "play");
    expect(casts, "上下文已丢弃,不得再重投").toHaveLength(0);
    expect(verbs).toContain("resume");
  });

  it("暂停后点下一首:快照随起播漏斗作废,不会把旧位置带进新会话", async () => {
    const { qc, casts, verbs } = setup();
    await qc.transport(PEER, "pause");
    await qc.handleDecision("advance", PEER);
    expect(casts, "advance 正常起播下一首").toHaveLength(1);
    expect(casts[0].startMs ?? 0, "新会话从 0 起播,不得带暂停落点").toBe(0);
    await qc.transport(PEER, "play");
    expect(verbs, "快照已作废 → 退回 MA 原生 resume").toContain("resume");
  });

  it("native 后端行为不变:pause 不打标,idle_early 照旧放行切歌", async () => {
    flags.ma = false;
    const { qc, casts, goIdle } = setup();
    await qc.transport(PEER, "pause");
    expect(withinPauseStopSettle(DEV), "native 有看门狗,transport(pause) 不打标").toBe(false);
    goIdle();
    await qc.handleDecision("idle_early", PEER);
    expect(casts.length, "native 复查确认已停 → 放行切歌").toBeGreaterThan(0);
  });
});
