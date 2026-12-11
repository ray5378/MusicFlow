// membuf 主动回收(周期清扫)回归守卫(2026-10-08 审计补强)。
// 契约:
//   1. 消费过的条目(resolveMemStream 后,有 lastReadAt)空闲超过 IDLE_RECYCLE_MS(120s)即被回收
//      —— membuf 条目按设计不复用(每次新 stream 请求都重新整曲缓冲),滞留即死重;
//   2. 从未消费的条目按 TTL(10min)回收 —— 给 ffmpeg 留足起播窗口;
//   3. 消费后 120s 内不回收(覆盖 ffmpeg 同 token Range 重连间隔:秒级);
//   4. 清扫返回水位(removed/remaining/totalBytes)供运维观测。
// 时间轴统一注入(sweepMemStreams(now) / resolveMemStream(token, now)),不依赖真实时钟。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  registerMemStream,
  resolveMemStream,
  sweepMemStreams,
  resetMemStreamsForTest,
  setNowPlayingSongIds,
  setStandbySongIds,
  releaseSongMemStreams,
  MEM_STREAM_IDLE_RECYCLE_MS,
  MEM_STREAM_PIN_MAX_MS,
  MEM_STREAM_STANDBY_IDLE_MS,
  MEM_STREAM_RELEASE_GRACE_MS,
} from "../../src/services/source/bufferedFetch.js";

const MB = 1024 * 1024;
const T0 = 1_700_000_000_000;

beforeEach(() => {
  resetMemStreamsForTest();
});

afterEach(() => {
  setNowPlayingSongIds(null);
  setStandbySongIds(null);
  vi.unstubAllEnvs();
});

describe("sweepMemStreams 主动回收", () => {
  it("消费过的条目:空闲 120s 内保留,超时回收", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB));
    resolveMemStream(token, T0); // 消费 → lastReadAt=T0(此后不再消费)
    // T0+119s:空闲 119s < 120s → 保留(不 resolve,避免续期干扰断言)
    expect(sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS - 1000).removed).toBe(0);
    // T0+121s:空闲超阈 → 回收
    const r = sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000);
    expect(r.removed).toBe(1);
    expect(resolveMemStream(token, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000)).toBeNull();
  });

  it("从未消费的条目:按 TTL 保留(TTL 内不回收)", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB));
    expect(sweepMemStreams(T0 + 9 * 60_000).removed).toBe(0);
    expect(resolveMemStream(token, T0 + 9 * 60_000)).not.toBeNull();
  });

  it("混合场景:早停消费的死重被回收,在用条目保留,水位正确", () => {
    const dead = registerMemStream(Buffer.alloc(2 * MB));
    const alive = registerMemStream(Buffer.alloc(3 * MB));
    resolveMemStream(dead, T0); // dead 消费于 T0 后停止
    resolveMemStream(alive, T0);
    sweepMemStreams(T0 + 100_000);
    resolveMemStream(alive, T0 + 100_000); // alive 持续被读(Range 重连)
    const r = sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 5000);
    expect(r.removed).toBe(1);
    expect(resolveMemStream(dead, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 5000)).toBeNull();
    expect(resolveMemStream(alive, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 5000)).not.toBeNull();
    expect(r.remaining).toBe(1);
    expect(r.totalBytes).toBe(3 * MB);
  });

  it("消费内连续读取(间隔<120s)不误删,最后一次消费 121s 后回收", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB));
    // 模拟一次流请求的连续 Range 读取:每 30s 一次 GET,共 5 次 = 2.5min
    let t = T0;
    for (let i = 0; i < 5; i++) {
      t += 30_000;
      expect(sweepMemStreams(t).removed).toBe(0);
      expect(resolveMemStream(token, t)).not.toBeNull();
    }
    const r = sweepMemStreams(t + MEM_STREAM_IDLE_RECYCLE_MS + 1000);
    expect(r.removed).toBe(1);
    expect(resolveMemStream(token, t + MEM_STREAM_IDLE_RECYCLE_MS + 1000)).toBeNull();
  });
});

// ==================== 在播曲驻留(P1 2026-12-11) ====================
// 契约:在播曲的条目**不参与** 120s 空闲回收(MA 的 ffmpeg 常一次读完整曲后长时间
// 不再请求,之后的 seek/重连正是靠这份驻留命中内存);离开在播集合即恢复原策略。
describe("sweepMemStreams 在播曲驻留", () => {
  it("在播曲越过 120s 空闲阈值仍保留", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0); // 消费于 T0 后不再请求
    setNowPlayingSongIds(() => new Set(["s1"]));
    // 空闲 5min ≈ 2.5×IDLE 阈值
    const r = sweepMemStreams(T0 + 5 * 60_000);
    expect(r.removed).toBe(0);
    expect(resolveMemStream(token, T0 + 5 * 60_000)).not.toBeNull();
  });

  it("不在播的条目仍按 120s 回收(驻留只对在播曲生效)", () => {
    const pinned = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    const other = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s2" });
    resolveMemStream(pinned, T0);
    resolveMemStream(other, T0);
    setNowPlayingSongIds(() => new Set(["s1"]));
    const r = sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000);
    expect(r.removed).toBe(1);
    expect(resolveMemStream(other, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000)).toBeNull();
    expect(resolveMemStream(pinned, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000)).not.toBeNull();
  });

  it("在播驻留受绝对上限约束(不因单曲循环/长暂停无限占内存)", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    setNowPlayingSongIds(() => new Set(["s1"]));
    // 上限内保留
    expect(sweepMemStreams(T0 + MEM_STREAM_PIN_MAX_MS - 1000).removed).toBe(0);
    // 超上限回收
    expect(sweepMemStreams(T0 + MEM_STREAM_PIN_MAX_MS + 1000).removed).toBe(1);
  });

  it("离开在播集合后恢复 120s 回收(切歌即释放)", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    setNowPlayingSongIds(() => new Set(["s1"]));
    expect(sweepMemStreams(T0 + 5 * 60_000).removed).toBe(0);
    // 切歌:在播集合换成别的曲
    setNowPlayingSongIds(() => new Set(["s9"]));
    expect(sweepMemStreams(T0 + 5 * 60_000 + 61_000).removed).toBe(1);
  });

  it("provider 抛错不打断清扫(按原策略回收)", () => {
    const token = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    setNowPlayingSongIds(() => { throw new Error("player layer down"); });
    expect(sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000).removed).toBe(1);
  });
});

// ==================== 三态生命周期(A1′ 2026-12-11) ====================
// 背景(240 一小时实测，7 次「直出」拆成两族)：族 A 是 MA 的 StreamFeeder 在曲末前
// **约 95 秒**就预打开下一首 —— 命中内存条目后静置待播，`lastReadAt` 从此有值，
// 旧策略 120s 空闲即回收 ⇒ 真正切过去时 miss ⇒ 整曲回源。3 次实测间隔恒为 95s。
// 「prefetched 一律走 TTL(10min)」的原提案不可行：`registerMemStream` 旧规则③
// 「已读条目不参与驱逐」会让这些条目成为永久免死金牌，16 条塞满已读条目后 `full()`
// 恒真却无 victim ⇒ 登记返回 "" ⇒ 预取静默放弃、出流回退直出(反噬)。
// 判据因此从「有没有被读过」换成「还在不在下一步播放路径上」，三态：
//   PINNED  = 在播曲             → 不回收，仅受 MEM_STREAM_PIN_MAX_MS(30min) 上限
//   STANDBY = 队列后续窗口(2 首) → 空闲 MEM_STREAM_STANDBY_IDLE_MS(240s) 回收
//   DEAD    = 其余               → 空闲 120s 回收，**且可被驱逐**(A4)
describe("sweepMemStreams 三态生命周期(A1′)", () => {
  it("STANDBY(预取候选)曲越过 120s 空闲仍保留，超 240s 回收", () => {
    const token = registerMemStream(Buffer.alloc(28 * MB), undefined, {
      songId: "s1",
      prefetched: true,
    });
    resolveMemStream(token, T0); // MA 预打开读一次 → lastReadAt=T0，此后静置 95s+
    setStandbySongIds(() => new Set(["s1"]));
    // 130s：已越 120s 空闲阈值，但仍在预打开窗口内 → 必须保留
    expect(sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 10_000).removed).toBe(0);
    // 239s：仍在 STANDBY 窗口内
    expect(sweepMemStreams(T0 + MEM_STREAM_STANDBY_IDLE_MS - 1000).removed).toBe(0);
    // 241s：越窗口 → 回收
    expect(sweepMemStreams(T0 + MEM_STREAM_STANDBY_IDLE_MS + 1000).removed).toBe(1);
  });

  it("离开后续窗口即降级为 DEAD：120s 内回收(不等 240s，也不等 TTL)", () => {
    const token = registerMemStream(Buffer.alloc(28 * MB), undefined, {
      songId: "s1",
      prefetched: true,
    });
    resolveMemStream(token, T0);
    setStandbySongIds(() => new Set(["s1"]));
    expect(sweepMemStreams(T0 + 200_000).removed).toBe(0);
    // 用户跳播/换队列 → s1 离开窗口
    setStandbySongIds(() => new Set(["s9"]));
    const r = sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000);
    expect(r.removed).toBe(1);
    expect(resolveMemStream(token, T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000)).toBeNull();
  });

  it("STANDBY 集合为空(队列清空/结束)不留残余", () => {
    const token = registerMemStream(Buffer.alloc(2 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    setStandbySongIds(() => new Set());
    expect(sweepMemStreams(T0 + MEM_STREAM_IDLE_RECYCLE_MS + 1000).removed).toBe(1);
  });
});

// ==================== 驱逐顺序按态而非「已读」(A4 2026-12-11) ====================
// 旧规则③「已读条目一律不参与驱逐」是为修 2026-10-12 的「预取顶掉在播条目 → ffmpeg
// 拿 403 断流」事故，但判据用错了：「读过一次」≠「正在用」。真实护栏是 PINNED。
describe("registerMemStream 驱逐顺序(A4)", () => {
  it("预算打满时 DEAD 已读条目可被驱逐 → 登记成功(旧实现返回空串)", () => {
    vi.stubEnv("MEMBUF_MAX_ENTRIES", "2");
    const a = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    const b = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s2" });
    resolveMemStream(a);
    resolveMemStream(b); // 两条都已读，但都不在播/不在窗口 ⇒ DEAD
    setNowPlayingSongIds(() => new Set(["s3"]));
    const c = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s4" });
    expect(c).not.toBe(""); // 旧实现：无 victim → ""
    expect(c).toMatch(/^[0-9a-f]{32}$/);
  });

  it("PINNED 条目永不被驱逐(403 断流事故回归锁)", () => {
    vi.stubEnv("MEMBUF_MAX_ENTRIES", "1");
    const pinned = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(pinned);
    setNowPlayingSongIds(() => new Set(["s1"]));
    const c = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s2" });
    expect(c).toBe(""); // 腾不出位：唯一一条在播，绝不踢
    expect(resolveMemStream(pinned)).not.toBeNull();
  });

  it("无 provider(未接线)时保守：已读条目仍不驱逐", () => {
    vi.stubEnv("MEMBUF_MAX_ENTRIES", "1");
    const a = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "s1" });
    resolveMemStream(a);
    // 未 setNowPlayingSongIds / setStandbySongIds ⇒ 无法判断是否在播 → 保守不踢
    expect(registerMemStream(Buffer.alloc(1 * MB))).toBe("");
  });
});

// ==================== 切歌事件即时释放(A5 2026-12-11) ====================
// 三态只能把「切走后的死重」压到 120s；切歌那一刻其实已确定不会再有人读它。
// 但不做「立即删」：MA 自切瞬间上一首的 ffmpeg 可能还在读尾巴，硬删会让它拿 403。
// 折中 = 标记绝对到期时刻，宽限 MEM_STREAM_RELEASE_GRACE_MS(15s) 后由清扫删除。
describe("releaseSongMemStreams 切歌即时释放(A5)", () => {
  it("宽限内保留(给上一首 ffmpeg 尾巴留余量)，宽限后回收", () => {
    const token = registerMemStream(Buffer.alloc(3 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    setNowPlayingSongIds(() => new Set(["s1"]));
    expect(sweepMemStreams(T0 + 5 * 60_000).removed).toBe(0); // 在播：驻留

    expect(releaseSongMemStreams("s1", T0)).toBe(1); // 切歌：标记到期
    setNowPlayingSongIds(() => new Set(["s2"]));
    // 宽限内：不删(上一首可能还在读)
    expect(sweepMemStreams(T0 + MEM_STREAM_RELEASE_GRACE_MS - 1000).removed).toBe(0);
    // 宽限后：删，且不等 120s 空闲阈值
    expect(sweepMemStreams(T0 + MEM_STREAM_RELEASE_GRACE_MS + 1000).removed).toBe(1);
  });

  it("标记期间若该曲重新进入在播(回退/重播)，标记被撤销", () => {
    const token = registerMemStream(Buffer.alloc(3 * MB), undefined, { songId: "s1" });
    resolveMemStream(token, T0);
    releaseSongMemStreams("s1", T0);
    setNowPlayingSongIds(() => new Set(["s1"])); // 又回到在播
    expect(sweepMemStreams(T0 + MEM_STREAM_RELEASE_GRACE_MS + 1000).removed).toBe(0);
    expect(resolveMemStream(token, T0 + MEM_STREAM_RELEASE_GRACE_MS + 1000)).not.toBeNull();
  });

  it("按 songId 释放同曲的全部条目(每次整曲缓冲都会新登记一条)", () => {
    const t1 = registerMemStream(Buffer.alloc(2 * MB), undefined, { songId: "s1" });
    const t2 = registerMemStream(Buffer.alloc(2 * MB), undefined, { songId: "s1" });
    const other = registerMemStream(Buffer.alloc(2 * MB), undefined, { songId: "s2" });
    resolveMemStream(t1, T0);
    resolveMemStream(t2, T0);
    resolveMemStream(other, T0);
    expect(releaseSongMemStreams("s1", T0)).toBe(2);
    expect(sweepMemStreams(T0 + MEM_STREAM_RELEASE_GRACE_MS + 1000).removed).toBe(2);
    expect(resolveMemStream(other, T0 + MEM_STREAM_RELEASE_GRACE_MS + 1000)).not.toBeNull();
  });
});
