// ==================== 在线歌曲来源解析(songSourceInfo) ====================
// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect } from "vitest";
import {
  songSourceInfo,
  serializeSongRow,
  sanitizeDisplayComment,
  stripSourceProvenanceFromTags,
} from "../../src/utils/songSource.js";

describe("songSourceInfo", () => {
  it("非 web 类型一律返回空来源(前端不显示徽标)", () => {
    expect(songSourceInfo({ type: "local", path: "/a/b.mp3" })).toEqual({
      isWeb: false,
      sourcePlatform: "",
      sourcePluginId: "",
    });
    expect(songSourceInfo({ type: "webdav", path: "webdav:/x.mp3", pluginEntry: "p" }).isWeb).toBe(false);
    expect(songSourceInfo({}).isWeb).toBe(false);
  });

  it("web 类型:从 source_data.source 取平台", () => {
    const r = songSourceInfo({
      type: "web",
      pluginEntry: "go-music-dl",
      sourceData: JSON.stringify({ source: "netease", id: "1" }),
    });
    expect(r).toEqual({ isWeb: true, sourcePlatform: "netease", sourcePluginId: "go-music-dl" });
  });

  it("extra.streamSource 优先(换源出流平台覆盖登记值)", () => {
    const r = songSourceInfo({
      type: "web",
      pluginEntry: "p",
      sourceData: JSON.stringify({ source: "netease", extra: { streamSource: "qq" } }),
    });
    expect(r.sourcePlatform).toBe("qq");
  });

  it("extra.streamSource 为空串时不覆盖", () => {
    const r = songSourceInfo({
      type: "web",
      sourceData: JSON.stringify({ source: "netease", extra: { streamSource: "" } }),
    });
    expect(r.sourcePlatform).toBe("netease");
  });

  it("source_data 损坏(JSON 解析失败)→ 走 path 兜底,不抛错", () => {
    const r = songSourceInfo({ type: "web", pluginEntry: "p", sourceData: "{not-json", path: "web:p:kugou" });
    expect(r.sourcePlatform).toBe("kugou");
    expect(r.sourcePluginId).toBe("p");
  });

  it("无 source 时按 path 约定 'web:<plugin>:<source>' 兜底", () => {
    expect(songSourceInfo({ type: "web", path: "web:plugin-x:qq" }).sourcePlatform).toBe("qq");
  });

  it("早期 path 缺 source('web:<plugin>')→ 平台落空串", () => {
    expect(songSourceInfo({ type: "web", path: "web:plugin-x" }).sourcePlatform).toBe("");
  });

  it("path 兜底时 cand === plugin 视为无平台", () => {
    expect(songSourceInfo({ type: "web", path: "web:same:same" }).sourcePlatform).toBe("");
  });

  it("既无 source 也无 path → 平台空串但 isWeb 仍为 true", () => {
    const r = songSourceInfo({ type: "web", pluginEntry: "p" });
    expect(r.isWeb).toBe(true);
    expect(r.sourcePlatform).toBe("");
    expect(r.sourcePluginId).toBe("p");
  });

  it("pluginEntry 缺失 → sourcePluginId 空串", () => {
    expect(songSourceInfo({ type: "web", sourceData: JSON.stringify({ source: "qq" }) }).sourcePluginId).toBe("");
  });
});

describe("serializeSongRow — 路径与备注展示过滤", () => {
  const base = {
    id: "s1",
    title: "T",
    artist: "A",
    album: "B",
    duration: 200,
    bitRate: 1000,
    suffix: "flac",
    contentType: "audio/flac",
    size: 100,
    type: "local",
    path: "l:dl-648:/MUSIC/LOSSLESS/A/B.flac",
  };

  it("列表行带真实 path(客户端歌曲信息不再显示 —)", () => {
    const row = serializeSongRow(base);
    expect(row.path).toBe("l:dl-648:/MUSIC/LOSSLESS/A/B.flac");
  });

  it("自造取链备注不展示；普通备注原样保留", () => {
    const generated = "来源:kg 声明音质:flac/1189kbps 源实测音质:flac/1183kbps/48kHz/16bit 取链时间:2026-10-21T14:42:41.358Z";
    expect(serializeSongRow({ ...base, comment: generated }).comment).toBe("");
    expect(serializeSongRow({ ...base, comment: "我的备注" }).comment).toBe("我的备注");
    expect(sanitizeDisplayComment(undefined)).toBe("");
  });

  it("原始标签里的同类备注被递归剔除，其余标签保留", () => {
    const generated = "来源:kg 声明音质:flac/1189kbps 源实测音质:flac/1183kbps/48kHz/16bit 取链时间:2026-10-21T14:42:41.358Z";
    const tags = stripSourceProvenanceFromTags({
      title: "FAYA",
      comment: [{ text: generated }],
      native: { TITLE: "FAYA", DESCRIPTION: generated },
    });
    expect(tags).toEqual({ title: "FAYA", native: { TITLE: "FAYA" } });
  });
});
