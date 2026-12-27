import { describe, expect, it } from "vitest";
import {
  TIER_RANK,
  classifyTier,
  effectiveBitrateKbps,
  isFakeLossless,
  losslessMinEffBitrate,
  meetsFloor,
  rankCandidates,
  scoreCandidate,
  shouldUpgrade,
} from "../../src/services/fetch/quality.js";
import { DEFAULT_QUALITY_CONFIG } from "../../src/services/fetch/types.js";
import type { Candidate, QualityConfig } from "../../src/services/fetch/types.js";

/** 构造一个默认合规的候选（wx 平台 mp3 320）。 */
function mk(over: Partial<Candidate> = {}): Candidate {
  return {
    id: "lx-source:wy:1",
    pluginId: "lx-source",
    platform: "wy",
    url: "https://cdn.example.com/1.mp3",
    sourceRank: 0,
    title: "爱在西元前",
    artist: "周杰伦",
    album: "范特西",
    ...over,
  };
}

function cfgOf(over: Partial<QualityConfig> = {}): QualityConfig {
  return { ...DEFAULT_QUALITY_CONFIG, ...over };
}

/** 由「目标有效比特率 + 时长」反推字节数，便于构造探针数据。 */
function bytesFor(kbps: number, durationSec: number): number {
  return Math.round((kbps * 1000 * durationSec) / 8);
}

describe("effectiveBitrateKbps", () => {
  it("正常换算:4,000,000 字节 / 100s = 320kbps", () => {
    expect(effectiveBitrateKbps(4_000_000, 100)).toBeCloseTo(320, 6);
  });

  it("duration = 0 返回 0(不可换算)", () => {
    expect(effectiveBitrateKbps(4_000_000, 0)).toBe(0);
  });

  it("字节数为 0 返回 0", () => {
    expect(effectiveBitrateKbps(0, 100)).toBe(0);
  });
});

describe("classifyTier", () => {
  it("24bit/96kHz flac → hires", () => {
    expect(classifyTier({ container: "flac", sampleRateHz: 96000, bitDepth: 24 })).toBe("hires");
  });

  it("24bit/48kHz flac 也算 hires(位深 > 16)", () => {
    expect(classifyTier({ container: "flac", sampleRateHz: 48000, bitDepth: 24 })).toBe("hires");
  });

  it("16bit/44.1kHz flac → lossless", () => {
    expect(classifyTier({ container: "flac", sampleRateHz: 44100, bitDepth: 16 })).toBe("lossless");
  });

  it("只给容器没给位深的 flac → lossless", () => {
    expect(classifyTier({ container: "flac" })).toBe("lossless");
  });

  it("320kbps mp3 → 320 档", () => {
    expect(classifyTier({ container: "mp3", bitrateKbps: 320 })).toBe("320");
  });

  it("1411kbps wav → lossless(按容器判定,不归到 320)", () => {
    expect(classifyTier({ container: "wav", bitrateKbps: 1411 })).toBe("lossless");
  });

  it("有损档位按「不超过的最近档」归类", () => {
    expect(classifyTier({ container: "mp3", bitrateKbps: 256 })).toBe("256");
    expect(classifyTier({ container: "mp3", bitrateKbps: 192 })).toBe("192");
    expect(classifyTier({ container: "mp3", bitrateKbps: 128 })).toBe("128");
    expect(classifyTier({ container: "mp3", bitrateKbps: 300 })).toBe("256");
    expect(classifyTier({ container: "mp3", bitrateKbps: 999 })).toBe("320");
  });

  it("缺字段 → unknown", () => {
    expect(classifyTier({})).toBe("unknown");
  });

  // ---- 「flac 只是容器，不代表无损」（产品定调 2026-10-11）----
  // 档位判定只看**有效码率**：已知码率却不达该容器下限的「有损转 flac」，不认无损档。
  it("已知码率 320kbps 的 flac（有损转 flac）→ 320 档，不给无损待遇", () => {
    expect(classifyTier({ container: "flac", bitrateKbps: 320, sampleRateHz: 44100, bitDepth: 16 })).toBe("320");
  });

  it("已知码率 699kbps 的 flac（差 1kbps）→ 仍不给无损档", () => {
    expect(classifyTier({ container: "flac", bitrateKbps: 699, sampleRateHz: 44100, bitDepth: 16 })).toBe("320");
  });

  it("已知码率 700kbps 的 flac（恰好达线）→ lossless", () => {
    expect(classifyTier({ container: "flac", bitrateKbps: 700, sampleRateHz: 44100, bitDepth: 16 })).toBe("lossless");
  });

  it("未压缩 wav 800kbps（< 1400）不给无损档 → 320", () => {
    expect(classifyTier({ container: "wav", bitrateKbps: 800 })).toBe("320");
  });

  it("未压缩 wav 1400kbps（达线）→ lossless", () => {
    expect(classifyTier({ container: "wav", bitrateKbps: 1400 })).toBe("lossless");
  });

  it("码率未知的 flac 仍按容器认无损（下载后探针再复核）", () => {
    expect(classifyTier({ container: "flac", sampleRateHz: 44100, bitDepth: 16 })).toBe("lossless");
  });

  it("TIER_RANK 单调:unknown 最低、hires 最高", () => {
    expect(TIER_RANK.unknown).toBeLessThan(TIER_RANK["128"]);
    expect(TIER_RANK["320"]).toBeLessThan(TIER_RANK.lossless);
    expect(TIER_RANK.lossless).toBeLessThan(TIER_RANK.hires);
  });
});

describe("isFakeLossless", () => {
  it("meta 模式:encoder 命中 Lavc → 判假", () => {
    const c = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, encoder: "Lavc58.134.100 flac" },
    });
    const r = isFakeLossless(c, cfgOf({ fakeLosslessDetect: "meta" }));
    expect(r.fake).toBe(true);
    expect(r.reason).toContain("Lavc");
  });

  it("bitrate 模式:有效比特率 612kbps < 700 → 判假", () => {
    const c = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, bytes: bytesFor(612, 100), durationSec: 100 },
    });
    const r = isFakeLossless(c, cfgOf({ fakeLosslessDetect: "bitrate" }));
    expect(r.fake).toBe(true);
    expect(r.reason).toBe("effective 612kbps < 700");
  });

  it("spectrum 模式:未实现,恒不判假", () => {
    const c = mk({ probed: { container: "flac", bitDepth: 16 } });
    const r = isFakeLossless(c, cfgOf({ fakeLosslessDetect: "spectrum" }));
    expect(r.fake).toBe(false);
    expect(r.reason).toBe("not-implemented");
  });

  it("off:恒不判假", () => {
    const c = mk({
      probed: { container: "flac", encoder: "Lavc58", bytes: bytesFor(320, 100), durationSec: 100 },
    });
    expect(isFakeLossless(c, cfgOf({ fakeLosslessDetect: "off" })).fake).toBe(false);
  });

  it("真无损不被误判:有效比特率 900kbps 的 flac", () => {
    const c = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, bytes: bytesFor(900, 100), durationSec: 100 },
    });
    const r = isFakeLossless(c, cfgOf({ fakeLosslessDetect: "bitrate" }));
    expect(r.fake).toBe(false);
    expect(r.reason).toBe("effective 900kbps >= 700");
  });

  it("meta 模式:encoder 未命中 / 缺失均不判假，reason 区分两种情形", () => {
    const withEncoder = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, encoder: "reference libFLAC 1.4.3" },
    });
    const r1 = isFakeLossless(withEncoder, cfgOf({ fakeLosslessDetect: "meta" }));
    expect(r1.fake).toBe(false);
    expect(r1.reason).toContain("未命中");

    const noEncoder = mk({ probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16 } });
    const r2 = isFakeLossless(noEncoder, cfgOf({ fakeLosslessDetect: "meta" }));
    expect(r2.fake).toBe(false);
    expect(r2.reason).toContain("未提供 encoder");
  });

  it("非无损容器不参与假无损判定", () => {
    const c = mk({ probed: { container: "mp3", bitrateKbps: 320 } });
    expect(isFakeLossless(c, cfgOf({ fakeLosslessDetect: "meta" })).fake).toBe(false);
  });
});

describe("meetsFloor", () => {
  it("合格样本:mp3 320kbps 通过默认门槛", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 320, durationSec: 240, sampleRateHz: 44100 } });
    expect(meetsFloor(c, cfgOf()).ok).toBe(true);
  });

  it("容器不在白名单 → 拒绝", () => {
    const c = mk({ declared: { container: "wma", bitrateKbps: 320 } });
    const r = meetsFloor(c, cfgOf({ allowedContainers: ["mp3", "flac"] }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("wma");
  });

  it("时长过短 → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 320, durationSec: 20 } });
    const r = meetsFloor(c, cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("短于下限");
  });

  it("采样率不足 → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 320, sampleRateHz: 22050 } });
    const r = meetsFloor(c, cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("采样率 22050Hz 低于下限 44100Hz");
  });

  it("时长超上限 → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 320, durationSec: 400, sampleRateHz: 44100 } });
    const r = meetsFloor(c, cfgOf({ maxDurationSec: 300 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("长于上限");
  });

  it("采样率超上限 → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 320, durationSec: 240, sampleRateHz: 96000 } });
    const r = meetsFloor(c, cfgOf({ maxSampleRateHz: 48000 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("高于上限");
  });

  it("档位不够 → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 192, durationSec: 240, sampleRateHz: 44100 } });
    const r = meetsFloor(c, cfgOf({ qualityFloor: "320", minBitrateKbps: 0 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于门槛");
  });

  it("比特率低于 minBitrateKbps → 拒绝", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 256, durationSec: 240, sampleRateHz: 44100 } });
    const r = meetsFloor(c, cfgOf({ qualityFloor: "any", minBitrateKbps: 320 }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于下限 320kbps");
  });

  it("标题命中排除关键词 → 拒绝", () => {
    const c = mk({
      title: "爱在西元前 (试听版)",
      declared: { container: "mp3", bitrateKbps: 320, durationSec: 240, sampleRateHz: 44100 },
    });
    const r = meetsFloor(c, cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("试听");
  });

  it("假无损不再单设闸：320kbps 的「flac」按真实码率归 320 档，any 门槛放行", () => {
    const c = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, bytes: bytesFor(320, 240), durationSec: 240 },
    });
    // 「flac 只是容器，不代表无损」：实测 320kbps 不达该容器下限 → 不认无损档
    expect(classifyTier(c.probed!)).toBe("320");
    expect(meetsFloor(c, cfgOf())).toEqual({ ok: true });
  });

  it("假无损在「洗版档」被档位门槛自然拦下（无须专门的「拒绝假无损」开关）", () => {
    const c = mk({
      probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, bytes: bytesFor(320, 240), durationSec: 240 },
    });
    const r = meetsFloor(c, cfgOf({ qualityFloor: "lossless" }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于门槛");
  });

});

describe("rankCandidates", () => {
  const mp3 = mk({
    id: "a:wy:1",
    sourceRank: 0,
    declared: { container: "mp3", bitrateKbps: 320, durationSec: 240, sampleRateHz: 44100 },
  });
  const flac = mk({
    id: "b:qq:1",
    sourceRank: 1,
    probed: { container: "flac", sampleRateHz: 44100, bitDepth: 16, bytes: bytesFor(900, 240), durationSec: 240 },
  });

  it("preferLossless:存在真无损时剔掉有损候选", () => {
    const out = rankCandidates([mp3, flac], cfgOf({ preferLossless: true }));
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe("b:qq:1");
  });

  it("preferLossless 关闭:两者都保留,无损排前面", () => {
    const out = rankCandidates([mp3, flac], cfgOf({ preferLossless: false }));
    expect(out).toHaveLength(2);
    expect(out[0]?.id).toBe("b:qq:1");
  });

  it("按 id 去重", () => {
    const dup = { ...mp3, url: "https://cdn.example.com/2.mp3" };
    const out = rankCandidates([mp3, dup, flac], cfgOf({ preferLossless: false }));
    expect(out).toHaveLength(2);
    expect(out.filter((c) => c.id === "a:wy:1")).toHaveLength(1);
  });

  it("过滤掉不达标的候选（显式 320 门槛：128kbps 被剔）", () => {
    const low = mk({
      id: "c:kg:1",
      declared: { container: "mp3", bitrateKbps: 128, durationSec: 240, sampleRateHz: 44100 },
    });
    const out = rankCandidates(
      [low, mp3],
      cfgOf({ preferLossless: false, qualityFloor: "320", minBitrateKbps: 320 }),
    );
    expect(out.map((c) => c.id)).toEqual(["a:wy:1"]);
  });

  it("缺省兜底门槛（any / 90kbps）：128kbps 不再被剔，但仍排在 320 之后", () => {
    const low = mk({
      id: "c:kg:1",
      declared: { container: "mp3", bitrateKbps: 128, durationSec: 240, sampleRateHz: 44100 },
    });
    const out = rankCandidates([low, mp3], cfgOf({ preferLossless: false }));
    expect(out.map((c) => c.id)).toEqual(["a:wy:1", "c:kg:1"]);
  });

  it("scoreCandidate:档位主导,信源优先级做小额惩罚", () => {
    const highRank = mk({
      sourceRank: 5,
      declared: { container: "mp3", bitrateKbps: 320, durationSec: 240, sampleRateHz: 44100 },
    });
    expect(scoreCandidate(mp3, cfgOf())).toBeGreaterThan(scoreCandidate(highRank, cfgOf()));
    expect(scoreCandidate(flac, cfgOf())).toBeGreaterThan(scoreCandidate(mp3, cfgOf()));
  });

  it("同一档位内**来源优先级**说话（v5.1.18：不再被比特率淹没）", () => {
    // 两条都是 256 档：gmd 318kbps 排在配置的第 2 位，lx 256kbps 第 1 位。
    const gmd = mk({
      id: "gmd:kg:1",
      sourceRank: 1,
      declared: { container: "mp3", bitrateKbps: 318, durationSec: 240, sampleRateHz: 44100 },
    });
    const lx = mk({
      id: "lx:kg:1",
      sourceRank: 0,
      declared: { container: "mp3", bitrateKbps: 256, durationSec: 240, sampleRateHz: 44100 },
    });
    const out = rankCandidates([gmd, lx], cfgOf({ preferLossless: false }));
    expect(out.map((c) => c.id)).toEqual(["lx:kg:1", "gmd:kg:1"]);
  });

  it("跨档位仍以音质优先（优先级不能把 320 拉到无损前面）", () => {
    const flacRankLast = mk({
      id: "z:qq:1",
      sourceRank: 3,
      declared: { container: "flac", bitrateKbps: 900, durationSec: 240, sampleRateHz: 44100, bitDepth: 16 },
    });
    const out = rankCandidates([mp3, flacRankLast], cfgOf({ preferLossless: false }));
    expect(out[0]?.id).toBe("z:qq:1");
  });

  it("scoreCandidate:命中排除关键词重罚", () => {
    const dirty = {
      ...mp3,
      title: "爱在西元前 DJ版",
    };
    expect(scoreCandidate(dirty, cfgOf())).toBeLessThan(scoreCandidate(mp3, cfgOf()) - 1000);
  });
});

describe("shouldUpgrade", () => {
  const cross = { upgradeCrossTierOnly: true, upgradeMinStepKbps: 64 };
  const sameTier = { upgradeCrossTierOnly: false, upgradeMinStepKbps: 64 };

  it("跨档且比特率提升足够 → true", () => {
    expect(shouldUpgrade({ tier: "320", bitrateKbps: 320 }, { tier: "lossless", bitrateKbps: 900 }, cross)).toBe(true);
  });

  it("同档(crossTierOnly) → false", () => {
    expect(shouldUpgrade({ tier: "320", bitrateKbps: 320 }, { tier: "320", bitrateKbps: 900 }, cross)).toBe(false);
  });

  it("允许同档但提升不足 → false", () => {
    expect(shouldUpgrade({ tier: "320", bitrateKbps: 320 }, { tier: "320", bitrateKbps: 330 }, sameTier)).toBe(false);
  });

  it("允许同档且提升足够 → true", () => {
    expect(shouldUpgrade({ tier: "320", bitrateKbps: 320 }, { tier: "320", bitrateKbps: 448 }, sameTier)).toBe(true);
  });

  it("降档 → false", () => {
    expect(shouldUpgrade({ tier: "lossless", bitrateKbps: 900 }, { tier: "320", bitrateKbps: 320 }, sameTier)).toBe(false);
  });

  it("比特率缺失时只比档位", () => {
    expect(shouldUpgrade({ tier: "320" }, { tier: "lossless" }, cross)).toBe(true);
  });
});

// ==================== tolerateUnknown（预筛宽容，修复「无质量声明候选被全量误杀」） ====================
describe("meetsFloor — tolerateUnknown", () => {
  it("默认（不给 opts）+ 无 declared/probed → 拒绝，reason 含「未声明容器」", () => {
    const c = mk(); // 无任何质量信息
    const r = meetsFloor(c, cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("未声明容器");
  });

  it("tolerateUnknown + 无任何质量信息 → 放行（交给探针复核）", () => {
    const c = mk();
    expect(meetsFloor(c, cfgOf(), { tolerateUnknown: true }).ok).toBe(true);
  });

  it("tolerateUnknown + 已声明坏容器（wma 不在白名单）→ 仍拒绝（可信信号不许漏过）", () => {
    const c = mk({ declared: { container: "wma", bitrateKbps: 320 } });
    const r = meetsFloor(c, cfgOf({ allowedContainers: ["mp3", "flac"] }), { tolerateUnknown: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("wma");
  });

  it("tolerateUnknown + 已声明 128kbps + qualityFloor 320 → 仍拒绝（低音质不许漏过）", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 128 } });
    const r = meetsFloor(c, cfgOf({ qualityFloor: "320" }), { tolerateUnknown: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于门槛");
  });

  it("tolerateUnknown + qualityFloor any + minBitrateKbps 320 + 声明 256kbps → 拒绝（走比特率闸）", () => {
    const c = mk({ declared: { container: "mp3", bitrateKbps: 256 } });
    const r = meetsFloor(
      c,
      cfgOf({ qualityFloor: "any", minBitrateKbps: 320 }),
      { tolerateUnknown: true },
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于下限 320kbps");
  });
});

describe("rankCandidates — 无质量声明（生产现场回归守卫）", () => {
  // 贴近真实：go-music-dl 只给 URL + 平台歌曲 id，不声明容器/比特率/采样率。
  function goMusicDl(id: string, rank: number): Candidate {
    return {
      id: `go-music-dl:kg:${id}`,
      pluginId: "go-music-dl",
      platform: "kg",
      url: `https://cdn.example.com/${id}.mp3`,
      sourceRank: rank,
      title: "Shape of You",
      artist: "Ed Sheeran",
    };
  }

  it("3 个完全无质量声明的候选 → 返回长度 3（不得为空）", () => {
    const out = rankCandidates(
      [
        goMusicDl("B6A303C9CDA8E6C4C0B2FB0B23A570C6", 0),
        goMusicDl("D1B2E5F7A8C9D0E1F2A3B4C5D6E7F8A9", 1),
        goMusicDl("0F1E2D3C4B5A69788796A5B4C3D2E1F0", 2),
      ],
      cfgOf(),
    );
    expect(out).toHaveLength(3);
    expect(out.map((c) => c.id)).toContain("go-music-dl:kg:B6A303C9CDA8E6C4C0B2FB0B23A570C6");
  });

  it("2 个无声明 + 1 个已声明 128kbps → 显式 320 门槛下返回 2（低音质不许漏过）", () => {
    const low = mk({
      id: "go-music-dl:kg:LOW128",
      pluginId: "go-music-dl",
      platform: "kg",
      declared: { container: "mp3", bitrateKbps: 128 },
    });
    const out = rankCandidates(
      [goMusicDl("AAAAAAAA000000000000000000000001", 0), goMusicDl("BBBBBBBB000000000000000000000002", 1), low],
      cfgOf({ qualityFloor: "320", minBitrateKbps: 320 }),
    );
    expect(out).toHaveLength(2);
    expect(out.map((c) => c.id)).not.toContain("go-music-dl:kg:LOW128");
  });

  it("2 个无声明 + 1 个已声明 128kbps → 缺省兜底门槛下三个都留（128 > 90 兜底线）", () => {
    const low = mk({
      id: "go-music-dl:kg:LOW128",
      pluginId: "go-music-dl",
      platform: "kg",
      declared: { container: "mp3", bitrateKbps: 128 },
    });
    const out = rankCandidates(
      [goMusicDl("AAAAAAAA000000000000000000000001", 0), goMusicDl("BBBBBBBB000000000000000000000002", 1), low],
      cfgOf(),
    );
    expect(out).toHaveLength(3);
    expect(out.map((c) => c.id)).toContain("go-music-dl:kg:LOW128");
  });
});

describe("rankCandidates — 过门槛者取最高音质（需求回归锁定）", () => {
  const N = 200;
  /** 由「有效比特率 + 时长」反推字节数构造一个有损候选（tier 由比特率归类）。 */
  function byEffBitrate(id: string, kbps: number): Candidate {
    return mk({
      id: `gmd:wy:${id}`,
      pluginId: "gmd",
      platform: "wy",
      url: `https://cdn.example.com/${id}.mp3`,
      title: "歌",
      declared: { container: "mp3", bytes: bytesFor(kbps, N), durationSec: N },
    });
  }
  /** 门槛放宽到「全部过闸」，专测排序本身（不改排序逻辑，只锁语义）。 */
  const loose = () =>
    cfgOf({ qualityFloor: "any", minBitrateKbps: 128, preferLossless: false });

  it("三个都过门槛（有效 1100/320/192kbps）→ 严格按音质降序，不因入参顺序改变", () => {
    const out = rankCandidates(
      [byEffBitrate("mid320", 320), byEffBitrate("low192", 192), byEffBitrate("hi1100", 1100)],
      loose(),
    );
    expect(out).toHaveLength(3);
    expect(out.map((c) => c.id)).toEqual(["gmd:wy:hi1100", "gmd:wy:mid320", "gmd:wy:low192"]);
  });

  it("已声明 flac（无损）胜过已声明 mp3 320", () => {
    const flac = mk({
      id: "gmd:wy:flac",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/f.flac",
      title: "歌",
      declared: { container: "flac" },
    });
    const out = rankCandidates([byEffBitrate("mp3320", 320), flac], loose());
    expect(out[0].id).toBe("gmd:wy:flac");
    expect(out.map((c) => c.id)).toEqual(["gmd:wy:flac", "gmd:wy:mp3320"]);
  });

  it("preferLossless=true 时：池中有无损 → 有损全被剔除", () => {
    const flac = mk({
      id: "gmd:wy:flac",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/f.flac",
      title: "歌",
      declared: { container: "flac" },
    });
    const out = rankCandidates([byEffBitrate("mp3320", 320), flac], cfgOf({ preferLossless: true }));
    expect(out.map((c) => c.id)).toEqual(["gmd:wy:flac"]);
  });
});

// ==================== declared 的比特率优先级（inspect 预探） ====================
//
// 背景：inspect 预探（go-music-dl /music/inspect）回传的 `bytes` 是服务端 `%.1f MB`
// 量化后的**近似值**（小文件误差可达 ±5%），而同一次应答里的 `bitrateKbps` 是服务端用
// **真实 Content-Range 字节数**算出的精确整型值 → declared 路径必须优先采信 bitrateKbps。
// 但**下载后 probed 的真实 bytes 仍压过一切声明值**（Requirement 3 复筛严格的基石）。
describe("declared 比特率优先级：精确 bitrateKbps 胜过被量化的 bytes，但 probed 仍压过声明", () => {
  const N = 200;
  const loose = () =>
    cfgOf({ qualityFloor: "any", minBitrateKbps: 128, preferLossless: false });

  /** declared：精确 128kbps，但 bytes 隐含 320kbps（量化后会虚高）。 */
  function quantized(): Candidate {
    return mk({
      id: "gmd:wy:q",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/q.mp3",
      title: "歌",
      declared: { container: "mp3", bitrateKbps: 128, bytes: bytesFor(320, N), durationSec: N },
    });
  }

  it("meetsFloor：按 128 判（低于 320 门槛被拒），不因 bytes 隐含 320 而放行", () => {
    const r = meetsFloor(quantized(), cfgOf({ qualityFloor: "320", minBitrateKbps: 320 }), {
      tolerateUnknown: true,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("128");
  });

  it("排序：128(声明)+bytes 隐含 320 排在真 320 之后", () => {
    const real = mk({
      id: "gmd:wy:real",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/r.mp3",
      title: "歌",
      declared: { container: "mp3", bitrateKbps: 320, durationSec: N },
    });
    const out = rankCandidates([quantized(), real], loose());
    expect(out.map((c) => c.id)).toEqual(["gmd:wy:real", "gmd:wy:q"]);
  });

  it("不变量：probed 的真实 bytes 仍然压过 declared 的高 bitrateKbps", () => {
    const declaredHi = mk({
      id: "gmd:wy:decl",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/d.mp3",
      title: "歌",
      declared: { container: "mp3", bitrateKbps: 1749, durationSec: N },
    });
    const probedLow = mk({
      id: "gmd:wy:prob",
      pluginId: "gmd",
      platform: "wy",
      url: "https://cdn.example.com/p.mp3",
      title: "歌",
      declared: { container: "mp3", bitrateKbps: 1749, durationSec: N },
      probed: { container: "mp3", bytes: bytesFor(128, N), durationSec: N }, // 下载后实测只有 128
    });
    const out = rankCandidates([probedLow, declaredHi], loose());
    expect(out[0].id).toBe("gmd:wy:decl"); // probedLow 按真实 128 判 → 排后
    expect(out[1].id).toBe("gmd:wy:prob");
  });
});

// ==================== isFakeLossless 分档阈值（压缩 700 / 未压缩 1400） ====================
//
// 阈值一律走 `losslessMinEffBitrate`：压缩无损（flac/alac/ape）≥700kbps，
// **未压缩无损（wav/aiff）恒 ≥1400kbps（≈CD 1411）** —— 与洗版档、与 classifyTier 同一套口径。
// 产品定调 2026-10-11：「flac 只是容器，不代表无损」，所以判定不再依赖 cfg 里的
// `uncompressedContainers` 白名单，wav/aiff 在任何配置下都按未压缩下限走。
describe("isFakeLossless — 未压缩无损分档", () => {
  function probedCand(container: string, bytes: number, durationSec = 100): Candidate {
    return mk({ probed: { container, bytes, durationSec } });
  }
  /** 洗版档的质量配置（与 buildUpgradeQuality 同口径，此处手写、避免与 upgrade.ts 互相依赖）。 */
  const upgradeCfg = () =>
    cfgOf({
      fakeLosslessDetect: "bitrate",
      fakeLosslessMinEffBitrate: 700,
      uncompressedContainers: ["wav", "aiff"],
      uncompressedMinKbps: 1400,
    });

  it("缺省配置下 wav 800kbps 也判假：wav/aiff 恒按 1400 未压缩下限", () => {
    const r = isFakeLossless(probedCand("wav", bytesFor(800, 100)), cfgOf({ fakeLosslessDetect: "bitrate" }));
    expect(r.fake).toBe(true);
    expect(r.reason).toContain("1400");
    expect(r.reason).toContain("未压缩无损下限");
  });

  it("洗版档：wav 800kbps < 1400 → 判假（理由点明未压缩下限）", () => {
    const r = isFakeLossless(probedCand("wav", bytesFor(800, 100)), upgradeCfg());
    expect(r.fake).toBe(true);
    expect(r.reason).toContain("1400");
    expect(r.reason).toContain("未压缩无损下限");
  });

  it("洗版档：wav 1411kbps ≥ 1400 → 不判假", () => {
    expect(isFakeLossless(probedCand("wav", bytesFor(1411, 100)), upgradeCfg()).fake).toBe(false);
  });

  it("洗版档：aiff 900kbps < 1400 → 判假", () => {
    expect(isFakeLossless(probedCand("aiff", bytesFor(900, 100)), upgradeCfg()).fake).toBe(true);
  });

  it("洗版档：flac 800kbps ≥ 700 → 不判假（压缩无损仍用 700 档）", () => {
    const r = isFakeLossless(probedCand("flac", bytesFor(800, 100)), upgradeCfg());
    expect(r.fake).toBe(false);
    expect(r.reason).toBe("effective 800kbps >= 700");
  });

  it("洗版档：flac 600kbps < 700 → 判假（压缩无损下限）", () => {
    const r = isFakeLossless(probedCand("flac", bytesFor(600, 100)), upgradeCfg());
    expect(r.fake).toBe(true);
    expect(r.reason).toBe("effective 600kbps < 700");
    expect(r.reason).not.toContain("未压缩"); // 非未压缩容器不带括号说明
  });

  it("洗版档：单声道 wav 705kbps 虽过 700 档，仍因 < 1400 判假", () => {
    expect(isFakeLossless(probedCand("wav", bytesFor(705, 100)), upgradeCfg()).fake).toBe(true);
  });
});


describe("DEFAULT_QUALITY_CONFIG — 兜底门槛（2026-10-10 默认调整）", () => {
  // 背景：链路已有「多源自动取最高音质」+「洗版回炉重搜无损」两道机制，
  // 320kbps 硬门槛会让「只找得到低码率源」的歌整首下不下来，失去兜底机会。
  it("缺省 = 不卡档位 + 兜底 90kbps", () => {
    expect(DEFAULT_QUALITY_CONFIG.qualityFloor).toBe("any");
    expect(DEFAULT_QUALITY_CONFIG.minBitrateKbps).toBe(90);
  });

  it("缺省放行 128kbps 有损候选（旧默认 320 会整首拒收）", () => {
    const c = mk({
      declared: { container: "mp3", bitrateKbps: 128, durationSec: 240, sampleRateHz: 44100 },
    });
    expect(meetsFloor(c, cfgOf())).toEqual({ ok: true });
  });

  it.each([192, 256, 320])("缺省放行 %dkbps 有损候选", (kbps) => {
    const c = mk({
      declared: { container: "mp3", bitrateKbps: kbps, durationSec: 240, sampleRateHz: 44100 },
    });
    expect(meetsFloor(c, cfgOf()).ok).toBe(true);
  });

  it("缺省仍拒绝 64kbps：归 unknown 档，兜底闸照样卡（不让下限形同虚设）", () => {
    const declared = { container: "mp3", bitrateKbps: 64, durationSec: 240, sampleRateHz: 44100 };
    expect(classifyTier(declared)).toBe("unknown");
    const r = meetsFloor(mk({ declared }), cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("低于下限 90kbps");
  });

  it("缺省放行「无质量声明」候选（预筛阶段，kbps=0 不触发兜底闸）", () => {
    expect(meetsFloor(mk(), cfgOf(), { tolerateUnknown: true }).ok).toBe(true);
  });

  it("缺省不改「未声明容器」的严格性：探针复筛阶段照旧拒绝", () => {
    const r = meetsFloor(mk(), cfgOf());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("未声明容器");
  });

  it("缺省无「拒绝假无损」开关：320kbps 的假 flac 按真实码率归 320 档、放行（落流媒体目录）", () => {
    const c = mk({
      probed: {
        container: "flac",
        sampleRateHz: 44100,
        bitDepth: 16,
        bytes: bytesFor(320, 240),
        durationSec: 240,
      },
    });
    expect(classifyTier(c.probed!)).toBe("320");
    expect(meetsFloor(c, cfgOf())).toEqual({ ok: true });
  });
});

describe("quality — 空值与边界分支", () => {
  it("losslessMinEffBitrate 容器缺省走压缩无损下限", () => {
    expect(losslessMinEffBitrate(undefined as any)).toBe(
      DEFAULT_QUALITY_CONFIG.fakeLosslessMinEffBitrate,
    );
  });

  it("isFakeLossless：无质量信息 / 非无损容器 / 无有效比特率", () => {
    expect(isFakeLossless(mk(), cfgOf()).reason).toContain("无质量信息");
    expect(isFakeLossless(mk({ declared: { container: "mp3", bitrateKbps: 320 } }), cfgOf()).reason).toContain("非无损容器");
    expect(isFakeLossless(mk({ declared: { container: "flac" } }), cfgOf()).reason).toContain("无有效比特率");
  });

  it("scoreCandidate / meetsFloor / rankCandidates：sourceRank 与标题版本边界", () => {
    const noRank = { ...mk({ title: "Song (Live)" }), sourceRank: undefined } as any;
    expect(scoreCandidate(noRank, cfgOf({ preferStudioVersion: true }))).toBeLessThan(
      scoreCandidate({ ...noRank, title: "Song" }, cfgOf({ preferStudioVersion: true })),
    );
    expect(
      meetsFloor(mk({ declared: { container: "flac", bitrateKbps: 900, sampleRateHz: 44100, durationSec: 240 } }), cfgOf({ qualityFloor: "lossless" })).ok,
    ).toBe(true);
    expect(rankCandidates([noRank], cfgOf())).toHaveLength(1);
  });
});
