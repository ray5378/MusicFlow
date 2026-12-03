// ==================== P2 F06:桥会话 Now Playing 元数据 ====================
//
// 缺陷:组播/单机桥会话从未下发 SET_PARAMETER 元数据 ⇒ 设备 Now Playing 恒空
// (单播 cast 早已在 control.ts 下发,桥路径漏了)。
//
// 契约(每条对应一个线上行为):
//   ① 队列项 → BridgeMetadataPayload 的纯函数收敛(空字段 undefined、封面转绝对 URL、时长秒);
//   ② 桥会话**已锚定**时 applyNowPlaying 立即下发文本(带 wantProgress)+ 异步封面;
//   ③ 未锚定时不抢发 —— 必须等 streamBridge 写定 baseTs/startTs 后由 pushNowPlaying 发
//      (否则 RTP-Info 的 rtptime 是 0);
//   ④ AP2 出口与 RAOP 共用同一 SET_PARAMETER 元数据契约(不再跳过)。
import "../plugins/_env.js";

import { describe, expect, it, vi } from "vitest";

/** 封面抓取走网络:测试里替换成固定字节(其它导出来自真实模块)。 */
const ART = { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mime: "image/jpeg" };
vi.mock("../../src/services/airplay/metadata.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/airplay/metadata.js")>();
  return { ...real, fetchArtwork: vi.fn(async () => ART) };
});

import { BridgeSession } from "../../src/services/airplay/bridgeSession.js";
import { bridgeNowPlayingFromItem, type BridgeMetadataPayload } from "../../src/services/airplay/metadata.js";

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function makeSession(opts: Partial<ConstructorParameters<typeof BridgeSession>[0]> = {}): BridgeSession {
  return new BridgeSession({
    deviceId: "ap-1",
    token: "tok-1",
    protocol: "raop",
    socketPath: "/tmp/f06-bridge.sock",
    dry: true,
    waitDataMs: 20,
    ...opts,
  });
}

function fakePlayer(): { sendMetadata: ReturnType<typeof vi.fn>; sendArtwork: ReturnType<typeof vi.fn> } {
  return { sendMetadata: vi.fn(), sendArtwork: vi.fn() };
}

/** 生产里 player/aligner 都是私有;测试注入同一字段,测的是 pushNowPlaying 本体。 */
function attach(s: BridgeSession, player: unknown, anchored: boolean): void {
  (s as unknown as { player: unknown }).player = player;
  (s as unknown as { aligner: unknown }).aligner = anchored ? {} : null;
}

describe("bridgeNowPlayingFromItem(纯函数)", () => {
  it("完整字段:封面转成 LAN 绝对 URL,时长按秒", () => {
    expect(bridgeNowPlayingFromItem({
      title: " 歌名 ", artist: "艺人", album: "专辑", coverArt: "c1", duration: 215,
    }, "http://192.168.10.5:8111/")).toEqual({
      title: "歌名",
      artist: "艺人",
      album: "专辑",
      durationSec: 215,
      coverArtUrl: "http://192.168.10.5:8111/rest/getCoverArt?id=c1&size=500",
    });
  });

  it("空项 / 全空字段 ⇒ undefined(不发空元数据)", () => {
    expect(bridgeNowPlayingFromItem(undefined)).toBeUndefined();
    expect(bridgeNowPlayingFromItem({ title: "  ", duration: 0 })).toBeUndefined();
  });

  it("无 baseUrl ⇒ 不带封面 URL,但其它字段照常", () => {
    expect(bridgeNowPlayingFromItem({ title: "T", coverArt: "c1" })).toEqual({
      title: "T",
      artist: undefined,
      album: undefined,
      durationSec: undefined,
      coverArtUrl: undefined,
    });
  });
});

describe("BridgeSession Now Playing", () => {
  it("已锚定:applyNowPlaying 立即下发文本 + 异步封面", async () => {
    const s = makeSession();
    const player = fakePlayer();
    attach(s, player, true);
    const meta: BridgeMetadataPayload = {
      title: "新歌", artist: "A", album: "B", durationSec: 180, coverArtUrl: "http://x/a.jpg",
    };
    s.applyNowPlaying(meta);
    expect(player.sendMetadata).toHaveBeenCalledWith(
      { title: "新歌", artist: "A", album: "B", durationSec: 180 },
      { wantProgress: true },
    );
    await flush();
    expect(player.sendArtwork).toHaveBeenCalledWith(ART.data, "image/jpeg");
  });

  it("未锚定:只记录，不抢发（等 streamBridge 写定锚点）", () => {
    const s = makeSession();
    const player = fakePlayer();
    attach(s, player, false);
    s.applyNowPlaying({ title: "T" });
    expect(player.sendMetadata).not.toHaveBeenCalled();
    expect(player.sendArtwork).not.toHaveBeenCalled();
  });

  it("AP2 出口:与 RAOP 同一契约,向 AP2 会话下发文本 + 封面", async () => {
    const s = makeSession({ protocol: "ap2-realtime" });
    const ap2 = fakePlayer();
    attach(s, null, true);
    (s as unknown as { ap2Session: unknown }).ap2Session = ap2;
    s.applyNowPlaying({ title: "T", artist: "A", durationSec: 90, coverArtUrl: "http://x/a.jpg" });
    expect(ap2.sendMetadata).toHaveBeenCalledWith(
      { title: "T", artist: "A", album: undefined, durationSec: 90 },
      { wantProgress: true },
    );
    await flush();
    expect(ap2.sendArtwork).toHaveBeenCalledWith(ART.data, "image/jpeg");
  });

  it("AP2 出口:会话尚未建立 ⇒ 静默跳过,不报错", () => {
    const s = makeSession({ protocol: "ap2-realtime" });
    attach(s, fakePlayer(), true);
    s.applyNowPlaying({ title: "T" });
  });

  it("空元数据:不下发(避免清空设备 Now Playing)", () => {
    const s = makeSession();
    const player = fakePlayer();
    attach(s, player, true);
    s.applyNowPlaying(undefined);
    expect(player.sendMetadata).not.toHaveBeenCalled();
  });
});
