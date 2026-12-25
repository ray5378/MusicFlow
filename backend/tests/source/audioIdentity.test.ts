// ==================== 音频身份统一闸门(audioIdentity)回归守卫 ====================
// 2026-12-20 统一口径:判官 / 换源兜底 / 导入门禁共用同一套音频身份判定。
//   ① 标题:严格规范化相等,或剥离说明性括号后缀后相等;含版本关键词的括号保留且必须一致;
//   ② 歌手:token 化后期望 token 全部被候选命中(合并歌手兼容);
//   ③ 标签:两侧都有值才比,缺失维度放行,专辑不强制;
//   ④ 时长:绝对差超容差判死(双向,偏长也拦);
//   ⑤ inspectAudioIdentityBuffer:解析失败保守放行(unknown),标签/时长超差判死。
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AUDIO_IDENTITY_DURATION_TOLERANCE_SEC,
  artistTokens,
  artistsLooseMatch,
  checkAudioTagIdentity,
  durationBeyondTolerance,
  inspectAudioIdentityBuffer,
  stripDecorativeTitleBrackets,
  titlesLooseEqual,
} from "../../src/services/source/audioIdentity.js";

// 控制 inspectAudioIdentityBuffer 的 parseBuffer 返回。
const mm = vi.hoisted(() => ({
  fail: false,
  duration: 0,
  title: "",
  artist: "",
  album: "",
}));
vi.mock("music-metadata", () => ({
  parseBuffer: async () => {
    if (mm.fail) throw new Error("mock parse failure");
    const common: Record<string, string> = {};
    if (mm.title) common.title = mm.title;
    if (mm.artist) common.artist = mm.artist;
    if (mm.album) common.album = mm.album;
    return { format: { duration: mm.duration, bitrate: 0, container: "mp3" }, common };
  },
}));

beforeEach(() => {
  mm.fail = false;
  mm.duration = 0;
  mm.title = "";
  mm.artist = "";
  mm.album = "";
});

describe("标题宽松等价(说明性括号剥离 / 版本括号保留)", () => {
  it("说明性括号后缀会被剥离", () => {
    expect(stripDecorativeTitleBrackets("不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）")).toBe("不潮不用花钱");
    expect(stripDecorativeTitleBrackets("七里香(日版)")).toBe("七里香");
    expect(stripDecorativeTitleBrackets("晴天【电影主题曲】")).toBe("晴天");
    expect(stripDecorativeTitleBrackets("A（说明）(Live)")).toBe("A(Live)");
  });

  it("含版本关键词的括号原样保留", () => {
    for (const s of [
      "夜曲 (Live)",
      "夜曲（现场版）",
      "晴天（伴奏）",
      "七里香(Remix)",
      "稻香 (Instrumental)",
      "告白气球（翻唱）",
      "安静（加速版）",
      "简单爱 (Acoustic)",
      "以父之名（DJ版）",
    ]) {
      expect(stripDecorativeTitleBrackets(s), s).toBe(s);
    }
  });

  it("titlesLooseEqual:严格相等 / 说明性括号等价 / 版本括号不等 / 空值不等", () => {
    expect(titlesLooseEqual("不潮不用花钱", "不潮不用花钱")).toBe(true);
    expect(titlesLooseEqual("不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）", "不潮不用花钱")).toBe(true);
    expect(titlesLooseEqual("不潮不用花钱", "不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）")).toBe(true);
    // 版本关键词括号必须一致:录音室版 ≠ Live 版。
    expect(titlesLooseEqual("夜曲 (Live)", "夜曲")).toBe(false);
    expect(titlesLooseEqual("夜曲", "夜曲 (Live)")).toBe(false);
    expect(titlesLooseEqual("夜曲(Live)", "夜曲（live）")).toBe(true);
    expect(titlesLooseEqual("", "夜曲")).toBe(false);
    expect(titlesLooseEqual("夜曲", "")).toBe(false);
  });

  it("繁简统一:比较前统一转简体(只做字形统一,不做别名/拆分放宽)", () => {
    expect(titlesLooseEqual("說好不哭", "说好不哭")).toBe(true);
    expect(titlesLooseEqual("12號", "12号")).toBe(true);
    expect(titlesLooseEqual("夜曲（現場版）", "夜曲（现场版）")).toBe(true);
    // 版本词仍须一致:繁体现场版 ≠ 录音室版。
    expect(titlesLooseEqual("夜曲（現場版）", "夜曲")).toBe(false);
  });
});

describe("歌手 token 与宽松匹配", () => {
  it("artistTokens 拆分合并歌手并规范化", () => {
    expect(artistTokens("林俊杰")).toEqual(["林俊杰"]);
    expect(artistTokens("林俊杰、容祖儿")).toEqual(["林俊杰", "容祖儿"]);
    expect(artistTokens("A / B")).toEqual(["a", "b"]);
    expect(artistTokens("周杰伦&费玉清")).toEqual(["周杰伦", "费玉清"]);
    expect(artistTokens("")).toEqual([]);
  });

  it("artistsLooseMatch:期望 token 全部命中 / 缺失放行 / 矛盾拒绝", () => {
    expect(artistsLooseMatch("林俊杰", "林俊杰")).toBe(true);
    expect(artistsLooseMatch("林俊杰", "林俊杰/容祖儿")).toBe(true);
    expect(artistsLooseMatch("林俊杰、容祖儿", "容祖儿 feat. 林俊杰")).toBe(true);
    expect(artistsLooseMatch("林俊杰", "容祖儿")).toBe(false);
    expect(artistsLooseMatch("", "容祖儿")).toBe(true); // 期望缺失 = 不比
    expect(artistsLooseMatch("林俊杰", "")).toBe(false); // 期望有值、候选缺失 ⇒ 不命中(调用方按两侧都有才比)
    expect(artistsLooseMatch("周杰伦", "周杰")).toBe(true); // 互为包含兼容简称
  });

  it("繁简统一:歌手 token 统一转简体后比较", () => {
    expect(artistTokens("周杰倫")).toEqual(["周杰伦"]);
    expect(artistsLooseMatch("周杰伦", "周杰倫")).toBe(true);
    expect(artistsLooseMatch("張學友", "张学友")).toBe(true);
  });
});

describe("checkAudioTagIdentity:标题+歌手强校验,专辑不强制,缺标签放行", () => {
  it("标题矛盾 ⇒ reason=title", () => {
    const r = checkAudioTagIdentity(
      { title: "不潮不用花钱", artist: "林俊杰" },
      { title: "未知", artist: "容祖儿" },
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
    expect(r.expected).toBe("不潮不用花钱");
    expect(r.actual).toBe("未知");
  });

  it("标题一致、歌手矛盾 ⇒ reason=artist", () => {
    const r = checkAudioTagIdentity({ title: "未知", artist: "林俊杰" }, { title: "未知", artist: "容祖儿" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("artist");
    expect(r.expected).toBe("林俊杰");
    expect(r.actual).toBe("容祖儿");
  });

  it("标题带说明性括号、标签只有主标题 ⇒ 通过", () => {
    const r = checkAudioTagIdentity(
      { title: "不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）", artist: "林俊杰" },
      { title: "不潮不用花钱", artist: "林俊杰" },
    );
    expect(r.ok).toBe(true);
  });

  it("版本括号不一致 ⇒ 标题矛盾", () => {
    const r = checkAudioTagIdentity({ title: "夜曲 (Live)" }, { title: "夜曲" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
  });

  it("缺标签 / 缺期望维度 ⇒ 放行", () => {
    expect(checkAudioTagIdentity({ title: "未知", artist: "容祖儿" }, {}).ok).toBe(true);
    expect(checkAudioTagIdentity({}, { title: "未知", artist: "容祖儿" }).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "", artist: "容祖儿" }, { title: "未知", artist: "容祖儿" }).ok).toBe(true);
  });

  it("专辑不强制:专辑不同不影响通过", () => {
    const r = checkAudioTagIdentity(
      { title: "未知", artist: "容祖儿", album: "Joey" },
      { title: "未知", artist: "容祖儿", album: "另一个专辑" },
    );
    expect(r.ok).toBe(true);
  });

  it("繁简同歌异体:标题/歌手统一简体后通过", () => {
    const r = checkAudioTagIdentity(
      { title: "說好不哭", artist: "周杰倫" },
      { title: "说好不哭", artist: "周杰伦" },
    );
    expect(r.ok).toBe(true);
  });
});

describe("时长容差(双向)", () => {
  it("默认容差 3 秒;边界等于容差放过、超过判死;无有效值不可判", () => {
    expect(AUDIO_IDENTITY_DURATION_TOLERANCE_SEC).toBe(3);
    expect(durationBeyondTolerance(200, 197, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 203, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 196.9, 3)).toBe(true);
    expect(durationBeyondTolerance(200, 203.1, 3)).toBe(true);
    expect(durationBeyondTolerance(0, 200, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 0, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 100, 5)).toBe(true); // 容差可配置
  });
});

describe("inspectAudioIdentityBuffer(整曲字节统一身份检查)", () => {
  const buf = Buffer.alloc(1024);

  it("标签矛盾 ⇒ ok=false(标题/歌手)", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
    expect(r.actual).toBe("未知");
  });

  it("歌手矛盾但标题一致 ⇒ ok=false reason=artist", async () => {
    mm.title = "不潮不用花钱";
    mm.artist = "容祖儿";
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("artist");
  });

  it("时长超容差(偏短或偏长)⇒ ok=false reason=duration", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    // 期望 233 的容差 ±3:实际 229 / 237 都判死
    mm.duration = 229;
    const short = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(short.ok).toBe(false);
    expect(short.reason).toBe("duration");
    expect(short.actualSec).toBe(229);
    mm.duration = 237;
    const long = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(long.ok).toBe(false);
    expect(long.reason).toBe("duration");
  });

  it("时长在容差内 / 标签一致 ⇒ ok=true 并带 actualSec", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    mm.duration = 235.5; // 差 2.5 ≤ 3
    const r = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(r.ok).toBe(true);
    expect(r.actualSec).toBe(235.5);
  });

  it("自定义容差 opts.durationToleranceSec 生效", async () => {
    mm.duration = 226; // 差 7
    const strict = await inspectAudioIdentityBuffer(buf, { durationSec: 233 }, { durationToleranceSec: 3 });
    expect(strict.ok).toBe(false);
    const loose = await inspectAudioIdentityBuffer(buf, { durationSec: 233 }, { durationToleranceSec: 8 });
    expect(loose.ok).toBe(true);
  });

  it("parseBuffer 解析失败 ⇒ 保守放行(unknown)", async () => {
    mm.fail = true;
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r).toEqual({ ok: true, unknown: true });
  });

  it("无标签无期望时长 ⇒ 放行", async () => {
    const r = await inspectAudioIdentityBuffer(buf, {});
    expect(r.ok).toBe(true);
  });
});
