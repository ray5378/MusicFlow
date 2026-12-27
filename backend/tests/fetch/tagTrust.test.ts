import { describe, it, expect } from "vitest";
import {
  artistTokens,
  albumIsPlaceholder,
  containsClose,
  isPlaceholderAlbum,
  nameCloseMatch,
  artistMatches,
  coverAllowed,
  needLyricByFile,
  normKey,
  writableAlbum,
} from "../../src/services/fetch/tagTrust.js";

describe("tagTrust — 基础归一", () => {
  it("normKey 去空白与标点、忽略大小写", () => {
    expect(normKey("  Hello, World! ")).toBe("helloworld");
    expect(normKey("（清晰版）")).toBe("清晰版");
  });

  it("歌手分词：任一 token 命中即一致；占位歌手不参与否决", () => {
    expect(artistMatches("王麟,新街口组合", "新街口组合/大宝Bles.P")).toBe(true);
    expect(artistMatches("何韵诗", "SNOW THA PRODUCT")).toBe(false);
    expect(artistMatches("Unknown Artist", "周杰伦")).toBe(true); // 占位歌手不否决
  });
});

describe("tagTrust — 专辑占位", () => {
  it("专辑=歌名 ⇒ 占位", () => {
    expect(albumIsPlaceholder("好奇心杀死猫", "好奇心杀死猫")).toBe(true);
    expect(albumIsPlaceholder("Unknown Album", "x")).toBe(true);
    expect(albumIsPlaceholder("", "x")).toBe(true);
    expect(albumIsPlaceholder("床边故事", "告白气球")).toBe(false);
  });

  it("writableAlbum：DB 可信就用 DB，DB 占位退回元数据，都不可用返回 null", () => {
    expect(writableAlbum({ dbAlbum: "床边故事", metaAlbum: "别的", title: "告白气球" })).toBe("床边故事");
    expect(writableAlbum({ dbAlbum: "告白气球", metaAlbum: "床边故事", title: "告白气球" })).toBe("床边故事");
    expect(writableAlbum({ dbAlbum: "告白气球", metaAlbum: "告白气球", title: "告白气球" })).toBeNull();
    expect(writableAlbum({ dbAlbum: "", metaAlbum: "", title: "告白气球" })).toBeNull();
  });
});

describe("tagTrust — 封面归属", () => {
  it("歌手不一致 ⇒ 拒绝（好奇心杀死猫 实例：SNOW THA PRODUCT）", () => {
    const d = coverAllowed({
      title: "好奇心杀死猫",
      artist: "何韵诗",
      dbAlbum: "好奇心杀死猫",
      metaAlbum: "PLAY",
      metaArtist: "SNOW THA PRODUCT",
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("歌手不一致");
  });

  it("歌手一致但专辑不同 ⇒ 拒绝（思念就像一条河流 实例：《追风少年》）", () => {
    const d = coverAllowed({
      title: "思念就像一条河流",
      artist: "吴奇隆",
      dbAlbum: "思念就像一条河流",
      metaAlbum: "追风少年",
      metaArtist: "吴奇隆",
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("专辑");
  });

  it("歌手与专辑都对齐 ⇒ 允许", () => {
    const d = coverAllowed({
      title: "告白气球",
      artist: "周杰伦",
      dbAlbum: "周杰伦的床边故事",
      metaAlbum: "周杰伦的床边故事",
      metaArtist: "周杰伦",
    });
    expect(d.allowed).toBe(true);
  });

  it("本曲专辑未知（空）且元数据专辑是别的专辑 ⇒ 拒绝（无从证明，宁缺勿错）", () => {
    const d = coverAllowed({
      title: "某单曲",
      artist: "某人",
      dbAlbum: "",
      metaAlbum: "某专辑",
      metaArtist: "某人",
    });
    expect(d.allowed).toBe(false);
  });

  it("本曲专辑未知时，即使元数据与封面同源也拒绝（吴奇隆《思念就像一条河流》踩过）", () => {
    const d = coverAllowed({
      title: "某单曲",
      artist: "某人",
      dbAlbum: "",
      metaAlbum: "某专辑",
      metaArtist: "某人",
      metaProvider: "tag-provider",
      coverProvider: "tag-provider",
    });
    expect(d.allowed).toBe(false);
  });

  it("没有元数据：外置来源拒绝，内置/未上报放行", () => {
    expect(
      coverAllowed({ title: "t", artist: "a", coverProvider: "lx-source", builtinCover: false }).allowed,
    ).toBe(false);
    expect(
      coverAllowed({ title: "t", artist: "a", coverProvider: "tag-provider", builtinCover: true }).allowed,
    ).toBe(true);
    expect(coverAllowed({ title: "t", artist: "a" }).allowed).toBe(true);
  });
});

describe("tagTrust — 歌词判定只看文件", () => {
  it("文件无词 ⇒ 需要补（不看 DB）", () => {
    expect(needLyricByFile(undefined)).toBe(true);
    expect(needLyricByFile("   ")).toBe(true);
    expect(needLyricByFile("[00:01.00]词")).toBe(false);
  });
});

describe("tagTrust — 异体字/人名近似", () => {
  it("同长度只差一个汉字且≥3 字 ⇒ 视为同一人（叶蒨文 vs 叶倩文）", () => {
    expect(nameCloseMatch("叶蒨文", "叶倩文")).toBe(true);
    expect(nameCloseMatch("张国荣", "张国荣")).toBe(true);
  });

  it("两字名差一个字 ⇒ 不认（王菲 vs 王非）", () => {
    expect(nameCloseMatch("王菲", "王非")).toBe(false);
  });

  it("长度不同 / 差两个字 / 含非汉字 ⇒ 不认", () => {
    expect(nameCloseMatch("A-Lin", "黄丽玲")).toBe(false);
    expect(nameCloseMatch("陈百强", "陈百强强")).toBe(false);
    expect(nameCloseMatch("周杰伦", "周杰偷")).toBe(true); // 只差一字，交给其它闸门兜底
  });

  it("containsClose：带括注/英文名也能命中（叶倩文(Sally Yeh) vs 叶蒨文）", () => {
    expect(containsClose("叶倩文sallyyeh", "叶蒨文")).toBe(true);
    expect(containsClose("周杰伦jaychou", "周杰伦")).toBe(true);
    expect(containsClose("卫兰janice", "叶蒨文")).toBe(false);
  });
});

describe("tagTrust — 封面 selfMeta 与同源分支", () => {
  it("selfMeta=true：外置来源拒绝、内置/未上报放行", () => {
    expect(
      coverAllowed({ title: "t", artist: "a", selfMeta: true, coverProvider: "lx", builtinCover: false }).allowed,
    ).toBe(false);
    expect(
      coverAllowed({ title: "t", artist: "a", selfMeta: true, coverProvider: "q", builtinCover: true }).allowed,
    ).toBe(true);
    expect(coverAllowed({ title: "t", artist: "a", selfMeta: true }).allowed).toBe(true);
  });

  it("专辑可对齐 + 同源命中 ⇒ 放行并给出原因", () => {
    const d = coverAllowed({
      title: "歌",
      artist: "甲",
      dbAlbum: "专辑A",
      metaAlbum: "专辑A",
      metaArtist: "甲",
      metaProvider: "q",
      coverProvider: "q",
    });
    expect(d.allowed).toBe(true);
    expect(d.reason).toContain("同一来源");
  });

  it("别名注入可救回艺名/本名差异", () => {
    const aliasMatch = (a: unknown, b: unknown) => String(a) === "A-Lin" && String(b) === "黄丽玲";
    const d = coverAllowed({
      title: "歌",
      artist: "A-Lin",
      dbAlbum: "专辑A",
      metaAlbum: "专辑A",
      metaArtist: "黄丽玲",
      aliasMatch,
    });
    expect(d.allowed).toBe(true);
  });

  it("isPlaceholderAlbum / writableAlbum 边界", () => {
    expect(isPlaceholderAlbum("unknown album")).toBe(true);
    expect(isPlaceholderAlbum("")).toBe(true);
    expect(writableAlbum({ dbAlbum: "  ", metaAlbum: "  ", title: "t" })).toBeNull();
    expect(writableAlbum({ dbAlbum: "专辑", metaAlbum: "", title: "t" })).toBe("专辑");
  });
});

describe("tagTrust — 空值与拒绝分支", () => {
  it("纯函数对 null/undefined 输入安全返回，不抛错", () => {
    expect(normKey(undefined)).toBe("");
    expect(artistTokens(undefined)).toEqual([]);
    expect(nameCloseMatch(undefined, "叶倩文")).toBe(false);
    expect(nameCloseMatch("叶倩文", undefined)).toBe(false);
    expect(containsClose(undefined, "叶倩文")).toBe(false);
    expect(containsClose("叶倩文 Sally Yeh", undefined)).toBe(false);
    expect(containsClose("叶倩文(Sally Yeh)", "叶蒨文")).toBe(true); // 异体字近似包含
    expect(containsClose("叶倩文", "ab")).toBe(false); // needle 过短不做窗口近似
    expect(isPlaceholderAlbum(undefined)).toBe(true);
    expect(albumIsPlaceholder(undefined, "歌")).toBe(true);
    expect(albumIsPlaceholder("专辑", undefined)).toBe(false);
    expect(writableAlbum({})).toBeNull();
  });

  it("selfMeta 外置来源拒图；歌手/专辑不一致与本曲专辑未知均拒，单曲名放行", () => {
    expect(coverAllowed({ selfMeta: true, builtinCover: false, coverProvider: "ext" }).allowed).toBe(false);
    expect(coverAllowed({ selfMeta: true, builtinCover: true }).allowed).toBe(true);
    expect(
      coverAllowed({ title: "歌", artist: "周杰伦", metaArtist: "其他歌手", dbAlbum: "专辑A", metaAlbum: "专辑A" }).allowed,
    ).toBe(false);
    expect(
      coverAllowed({ title: "歌", artist: "周杰伦", metaArtist: "周杰伦", dbAlbum: "专辑A", metaAlbum: "专辑B" }).allowed,
    ).toBe(false);
    expect(
      coverAllowed({ title: "歌", artist: "周杰伦", metaArtist: "周杰伦", dbAlbum: "", metaAlbum: "歌" }).allowed,
    ).toBe(true);
    expect(
      coverAllowed({ title: "歌", artist: "周杰伦", metaArtist: "周杰伦", dbAlbum: "", metaAlbum: "别的专辑" }).allowed,
    ).toBe(false);
  });
});
