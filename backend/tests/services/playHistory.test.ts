// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { playHistory, songs, users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { recordPlay } from "../../src/services/playHistory.js";

beforeAll(() => {
  initDatabase();
  sqlite.prepare("UPDATE users SET is_active=0").run();
  sqlite.prepare("INSERT OR IGNORE INTO users (id,username,password,salt,subsonic_salt,pass_enc,is_admin,is_active,created_at,updated_at) VALUES ('u-ph','ph','','s','ss','',0,1,?,?)").run(new Date().toISOString(), new Date().toISOString());
  sqlite.prepare("INSERT OR IGNORE INTO users (id,username,password,salt,subsonic_salt,pass_enc,is_admin,is_active,created_at,updated_at) VALUES ('u-other','ph2','','s','ss','',0,1,?,?)").run(new Date().toISOString(), new Date().toISOString());
});
beforeEach(() => {
  sqlite.prepare("DELETE FROM play_history").run();
  sqlite.prepare("DELETE FROM songs WHERE id IN ('ph-s1','ph-s2','ph-st','ph-g1','ph-g2','ph-g3')").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count) VALUES ('ph-s1','歌','/p1','A','B',200,'music',0)").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count) VALUES ('ph-s2','歌2','/p2','A','B',200,'music',0)").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count) VALUES ('ph-st','学','/p3','A','B',200,'study',0)").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count,group_id,type) VALUES ('ph-g1','同曲','/p4','A','B',200,'music',0,'ph-group','webdav')").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count,group_id,type) VALUES ('ph-g2','同曲','/p5','A','B',200,'music',0,'ph-group','web')").run();
  sqlite.prepare("INSERT INTO songs (id,title,path,artist,album,duration,kind,play_count,group_id,type) VALUES ('ph-g3','别曲','/p6','A','B',200,'music',0,'ph-other','web')").run();
});

describe("服务端出流记录播放历史(不采信设备侧上报)", () => {
  it("出流即记一条:服务端出了哪首歌给哪个用户就写历史 + playCount+1", () => {
    // 服务端出流时不知道播放时长,只看「出了哪首、出给谁」——无进度参数也照记。
    expect(recordPlay("u-ph", "ph-s1", { trigger: "stream" })).toBe("inserted");
    const rows = db.select().from(playHistory).where(eq(playHistory.userId, "u-ph")).all() as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].songId).toBe("ph-s1");
    expect((db.select().from(songs).where(eq(songs.id, "ph-s1")).get() as any).playCount).toBe(1);
  });

  it("10min 窗口内重复出流(seek 重拉/投屏重投)只刷新 played_at,playCount 不累加", () => {
    recordPlay("u-ph", "ph-s1", { trigger: "stream" });
    expect(recordPlay("u-ph", "ph-s1", { trigger: "cast" })).toBe("refreshed");
    expect((db.select().from(playHistory).where(eq(playHistory.userId, "u-ph")).all() as any[]).length).toBe(1);
    expect((db.select().from(songs).where(eq(songs.id, "ph-s1")).get() as any).playCount).toBe(1);
  });

  it("学习音频不写音乐历史", () => {
    expect(recordPlay("u-ph", "ph-st", { trigger: "cast" })).toBe("skipped");
    expect((db.select().from(playHistory).all() as any[]).length).toBe(0);
  });

  it("未入库的歌曲(出流端点搜索即播)不写历史", () => {
    expect(recordPlay("u-ph", "not-in-db", { trigger: "stream" })).toBe("skipped");
    expect((db.select().from(playHistory).all() as any[]).length).toBe(0);
  });

  it("不同用户/不同曲各自独立", () => {
    recordPlay("u-ph", "ph-s1", { trigger: "stream" });
    recordPlay("u-ph", "ph-s2", { trigger: "stream" });
    recordPlay("u-other", "ph-s1", { trigger: "cast" });
    expect((db.select().from(playHistory).all() as any[]).length).toBe(3);
  });

  it("空 user/song 参数跳过", () => {
    expect(recordPlay("", "ph-s1")).toBe("skipped");
    expect(recordPlay("u-ph", "")).toBe("skipped");
  });

  it("同组多源 10min 内连播只记一条:保留原 song_id、只刷 played_at、playCount 不重复 +1", () => {
    expect(recordPlay("u-ph", "ph-g1", { trigger: "stream" })).toBe("inserted");
    expect(recordPlay("u-ph", "ph-g2", { trigger: "stream" })).toBe("refreshed");
    const rows = db.select().from(playHistory).where(eq(playHistory.userId, "u-ph")).all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].songId).toBe("ph-g1");
    expect((db.select().from(songs).where(eq(songs.id, "ph-g1")).get() as any).playCount).toBe(1);
    expect((db.select().from(songs).where(eq(songs.id, "ph-g2")).get() as any).playCount).toBe(0);
  });

  it("同组超过 10min 再播算真实重听,新增一条历史", () => {
    expect(recordPlay("u-ph", "ph-g1")).toBe("inserted");
    sqlite.prepare("UPDATE play_history SET played_at = ? WHERE user_id = 'u-ph'").run(new Date(Date.now() - 11 * 60 * 1000).toISOString());
    expect(recordPlay("u-ph", "ph-g2")).toBe("inserted");
    expect((db.select().from(playHistory).where(eq(playHistory.userId, "u-ph")).all() as any[]).length).toBe(2);
    expect((db.select().from(songs).where(eq(songs.id, "ph-g2")).get() as any).playCount).toBe(1);
  });

  it("不同组互不影响;无 group_id 仍按 song_id 去重", () => {
    recordPlay("u-ph", "ph-g1");
    recordPlay("u-ph", "ph-g3");
    recordPlay("u-ph", "ph-s1");
    expect(recordPlay("u-ph", "ph-s2")).toBe("inserted");
    expect((db.select().from(playHistory).where(eq(playHistory.userId, "u-ph")).all() as any[]).length).toBe(4);
  });
});
