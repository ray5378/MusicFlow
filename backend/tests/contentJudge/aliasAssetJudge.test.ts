// 判官别名严格适配 + L1 歌词/封面资产判定 + L9 导入封面候选消费 专项测试。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { aliasNorm } from "../../src/services/artistAlias.js";
import { strictAliasRelated, aliasDisplayNames, makeArtistAliasMatcher } from "../../src/services/contentJudge/alias.js";
import { judgeContentEvidence } from "../../src/services/contentJudge/judge.js";
import {
  judgeAssetIdentity,
  judgeCoverAsset,
  judgeLyricAsset,
  judgeLyricContent,
} from "../../src/services/contentJudge/assetJudge.js";
import {
  rememberRealTags,
  rememberPendingCover,
  getPendingCover,
  getRealTagsAnchor,
  clearContentJudgeAnchorCache,
} from "../../src/services/contentJudge/anchor.js";
import type { ContentJudgeRealTags, ContentJudgeSettings } from "../../src/services/contentJudge/types.js";

const SETTINGS_ON: ContentJudgeSettings = {
  allowArtistAlias: true,
  durationDeltaSec: 3,
  bitrateDeltaSec: 10,
  minAudioKB: 64,
  precheckWaitMs: 3000,
};
const SETTINGS_OFF: ContentJudgeSettings = { ...SETTINGS_ON, allowArtistAlias: false };

const cacheRemoteCoverMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/playlistCover.js", () => ({
  cacheRemoteCover: cacheRemoteCoverMock,
  resolveCoverFile: () => null,
  withCoverLimit: (fn: () => Promise<unknown>) => fn(),
}));

const { consumePendingCover } = await import("../../src/services/covers.js");

function addAlias(alias: string, canonical: string, kind: "alias" | "member_of" = "alias"): void {
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO artist_alias (alias, alias_norm, canonical, canonical_norm, kind, source, updated_at) VALUES (?,?,?,?,?,?,?)",
    )
    .run(alias, aliasNorm(alias), canonical, aliasNorm(canonical), kind, "test", "");
}

const ANCHOR: ContentJudgeRealTags = {
  title: "歌名",
  artist: "黄丽玲",
  album: "真专辑",
  albumArtist: "黄丽玲",
  trackNo: 1,
  trackTotal: 10,
  year: 2024,
  genre: "Pop",
  lyric: "",
  hasCover: false,
  durationSec: 200,
};

const L5 = "[00:01.00]一\n[00:10.00]二\n[00:20.00]三\n[00:30.00]四\n[00:40.00]五";

function fakeMeta(common: any, duration = 200) {
  return {
    sizeBytes: 200 * 1024,
    sniff: { kind: "mp3", audio: true },
    readMeta: async () => ({ common, format: { duration } }),
  };
}

beforeEach(() => {
  clearContentJudgeAnchorCache();
  cacheRemoteCoverMock.mockReset();
  cacheRemoteCoverMock.mockResolvedValue("c1.jpg");
});

describe("歌手别名严格适配层", () => {
  beforeEach(() => {
    addAlias("A-Lin", "黄丽玲", "alias");
    addAlias("阿玲", "黄丽玲", "alias");
    addAlias("黄家驹", "Beyond", "member_of");
  });

  it("只认 kind='alias'：别名↔正名/同正名别名互通；member_of 与近似字拒绝", () => {
    expect(strictAliasRelated("A-Lin", "黄丽玲")).toBe(true);
    expect(strictAliasRelated("黄丽玲", "A-Lin")).toBe(true);
    expect(strictAliasRelated("A-Lin", "阿玲")).toBe(true);
    expect(strictAliasRelated("黄家驹", "Beyond")).toBe(false); // member_of 不放行
    expect(strictAliasRelated("叶蒨文", "叶倩文")).toBe(false); // 近似字不放行
    expect(strictAliasRelated("查无此人", "黄丽玲")).toBe(false);
  });

  it("别名展示名只返回 alias 表且不包含 member_of", () => {
    expect(aliasDisplayNames("黄丽玲")).toContain("A-Lin");
    expect(aliasDisplayNames("黄丽玲")).not.toContain("黄家驹");
    expect(aliasDisplayNames("Beyond")).toEqual([]);
  });

  it("判官：别名开启时通过、关闭时 identity 拒绝；多歌手缺一个 token 仍拒绝", async () => {
    const ok = await judgeContentEvidence(
      fakeMeta({ title: "歌名", artist: "A-Lin" }),
      200,
      { title: "歌名", artist: "黄丽玲" },
      SETTINGS_ON,
      "download",
    );
    expect(ok.dead).toBe(false);

    const off = await judgeContentEvidence(
      fakeMeta({ title: "歌名", artist: "A-Lin" }),
      200,
      { title: "歌名", artist: "黄丽玲" },
      SETTINGS_OFF,
      "download",
    );
    expect(off.dead).toBe(true);
    expect(off.reason).toBe("identity");

    addAlias("张惠妹", "阿妹", "alias");
    const multiOk = await judgeContentEvidence(
      fakeMeta({ title: "歌名", artist: "A-Lin、张惠妹" }),
      200,
      { title: "歌名", artist: "黄丽玲、阿妹" },
      SETTINGS_ON,
      "download",
    );
    expect(multiOk.dead).toBe(false);

    const multiMissing = await judgeContentEvidence(
      fakeMeta({ title: "歌名", artist: "A-Lin、别人" }),
      200,
      { title: "歌名", artist: "黄丽玲、阿妹" },
      SETTINGS_ON,
      "download",
    );
    expect(multiMissing.dead).toBe(true);
    expect(multiMissing.reason).toBe("identity");

    const matcherOff = makeArtistAliasMatcher(false);
    expect(matcherOff("a-lin", "黄丽玲")).toBe(false);
  });
});

describe("L1 歌词/封面资产判定", () => {
  beforeEach(() => {
    addAlias("A-Lin", "黄丽玲", "alias");
  });

  it("歌词候选：证据身份 + 内容全部通过才 ok；别名开关生效", () => {
    const cand = { title: "歌名", artist: "A-Lin", album: "真专辑", durationSec: 200 };
    expect(judgeLyricAsset(ANCHOR, cand, L5, SETTINGS_ON).ok).toBe(true);
    expect(judgeLyricAsset(ANCHOR, cand, L5, SETTINGS_OFF).reason).toBe("artist");

    // 证据缺失/超时长/标题不一致/歌手不一致
    expect(judgeAssetIdentity(ANCHOR, { title: "歌名" }, "lyric", SETTINGS_ON).reason).toBe("evidence-missing");
    expect(judgeAssetIdentity(ANCHOR, null, "lyric", SETTINGS_ON).reason).toBe("evidence-missing");
    expect(judgeAssetIdentity(null, cand, "lyric", SETTINGS_ON).reason).toBe("anchor-missing");
    expect(judgeAssetIdentity(ANCHOR, { ...cand, durationSec: 260 }, "lyric", SETTINGS_ON).reason).toBe("duration");
    expect(judgeAssetIdentity(ANCHOR, { ...cand, durationSec: null }, "lyric", SETTINGS_ON).reason).toBe("duration-missing");
    expect(judgeAssetIdentity(ANCHOR, { ...cand, title: "别的歌" }, "lyric", SETTINGS_ON).reason).toBe("title");
    expect(judgeAssetIdentity(ANCHOR, { ...cand, artist: "别人" }, "lyric", SETTINGS_ON).reason).toBe("artist");
  });

  it("歌词内容：占位/过短/[ti:]/[ar:]/时间戳越界一律拒绝", () => {
    expect(judgeLyricContent(ANCHOR, "暂无歌词", SETTINGS_ON).reason).toBe("lyric-placeholder");
    expect(judgeLyricContent(ANCHOR, "[00:01.00]一\n[00:02.00]二", SETTINGS_ON).reason).toBe("lyric-too-short");
    expect(judgeLyricContent(ANCHOR, `[ti:别的歌]\n${L5}`, SETTINGS_ON).reason).toBe("lyric-title");
    expect(judgeLyricContent(ANCHOR, `[ar:别人]\n${L5}`, SETTINGS_ON).reason).toBe("lyric-artist");
    expect(judgeLyricContent(ANCHOR, `${L5}\n[09:00.00]太晚`, SETTINGS_ON).reason).toBe("lyric-timestamp");
    expect(judgeLyricContent(ANCHOR, `[ti:歌名]\n[ar:A-Lin]\n${L5}`, SETTINGS_ON).ok).toBe(true);
  });

  it("封面候选：需专辑对齐；缺专辑/专辑不一致拒绝，一致通过", () => {
    const cand = { title: "歌名", artist: "A-Lin", album: "真专辑", durationSec: 200 };
    expect(judgeCoverAsset(ANCHOR, cand, SETTINGS_ON).ok).toBe(true);
    expect(judgeCoverAsset(ANCHOR, { ...cand, album: "别的专辑" }, SETTINGS_ON).reason).toBe("album");
    expect(judgeCoverAsset(ANCHOR, { ...cand, album: "" }, SETTINGS_ON).reason).toBe("album-missing");
    expect(judgeCoverAsset(ANCHOR, { ...cand, album: "Unknown Album" }, SETTINGS_ON).reason).toBe("album-missing");
    // 锚点无专辑时不强制专辑对齐
    expect(judgeCoverAsset({ ...ANCHOR, album: "" }, { ...cand, album: "" }, SETTINGS_ON).ok).toBe(true);
  });
});

describe("L9 导入封面待验证候选消费", () => {
  beforeEach(() => {
    addAlias("A-Lin", "黄丽玲", "alias");
    sqlite.exec("DELETE FROM songs WHERE id LIKE 'pc-%'");
    sqlite
      .prepare("INSERT INTO songs (id, title, artist, path, suffix, type) VALUES (?,?,?,?,?,?)")
      .run("pc-1", "歌名", "黄丽玲", "web:p:/1", "mp3", "web");
    sqlite
      .prepare("INSERT INTO songs (id, title, artist, path, suffix, type) VALUES (?,?,?,?,?,?)")
      .run("pc-2", "歌名", "黄丽玲", "web:p:/2", "mp3", "web");
  });

  it("无锚点不消费候选；判官通过后按候选证据过 L1 再缓存并回写封面", async () => {
    rememberPendingCover("pc-1", "https://img/c.jpg", {
      title: "歌名", artist: "A-Lin", album: "真专辑", durationSec: 200,
    });
    expect(await consumePendingCover("pc-1")).toBeNull();
    expect(getPendingCover("pc-1")?.url).toBe("https://img/c.jpg");
    expect(cacheRemoteCoverMock).not.toHaveBeenCalled();

    rememberRealTags("pc-1", ANCHOR, "play");
    expect(getRealTagsAnchor("pc-1")?.title).toBe("歌名");
    const ref = await consumePendingCover("pc-1");
    expect(ref).toBe("c1.jpg");
    expect(cacheRemoteCoverMock).toHaveBeenCalledTimes(1);
    expect(getPendingCover("pc-1")).toBeNull();
    const row = sqlite.prepare("SELECT cover_art FROM songs WHERE id = 'pc-1'").get() as any;
    expect(row.cover_art).toBe("c1.jpg");
  });

  it("候选证据不匹配锚点 → 丢弃候选且不缓存不写库", async () => {
    rememberRealTags("pc-2", ANCHOR, "play");
    rememberPendingCover("pc-2", "https://img/bad.jpg", {
      title: "别的歌", artist: "别人", album: "别的专辑", durationSec: 200,
    });
    expect(await consumePendingCover("pc-2")).toBeNull();
    expect(cacheRemoteCoverMock).not.toHaveBeenCalled();
    expect(getPendingCover("pc-2")).toBeNull();
    const row = sqlite.prepare("SELECT cover_art FROM songs WHERE id = 'pc-2'").get() as any;
    expect(row.cover_art ?? null).toBeNull();
  });
});
