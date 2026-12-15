// PATCH21 死链清理测试。
//
// 覆盖：
//   1. 阈值 0 = 关闭；未达阈值不动；
//   2. 达标：移除 web 行 + 歌单条目转未匹配（写明原因码）；
//   3. 快照回填：external_* 缺失时用 songs 行回填 —— 这是「一键在线匹配」能拉回来的前提
//      （match.ts 的候选集正是 `!playable && !songId && externalTitle 非空`）；
//   4. COALESCE 保护：条目原本带的 external_* 不被覆盖；
//   5. 本地/WebDAV 行受保护（有实体文件，绝不由下载流程删），且其台账行被一并清掉；
//   6. 关联清理：收藏 / 播放历史 / 音频分析一并删除（SQLite FK 开启，漏一张就删不掉整首）；
//   7. 幂等：台账行随歌曲一起清掉，二次调用不重复处理。
//
// 库表操作走真实 sqlite（tests/setup.ts 已按文件隔离 DATA_DIR 并建好全量 schema）。
// MUST be the first import。
import "../plugins/_env.js";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { sqlite } from "../../src/db/index.js";
import {
  downloadFailCount,
  ensureDownloadAttemptsTable,
  recordDownloadAttempt,
} from "../../src/services/fetch/attempts.js";
import { DEFAULT_FETCH_CONFIG } from "../../src/services/fetch/config.js";
import { MAX_PURGE_PER_RUN, deadSongUnavailableReason, purgeDeadSongs } from "../../src/services/fetch/deadSongPurge.js";

// 异常 / 降级分支（原用例只覆盖主路径）。四处副作用全是叶子模块，用「包装真实实现」
// 的方式 mock：默认透传真实行为（用例 6 仍要真删 audio_analysis），仅在 dm 标记置位时抛错。
const dm = vi.hoisted(() => ({
  analysisErr: null as unknown,
  coverErr: null as unknown,
  lyricErr: null as unknown,
  orphansErr: null as unknown,
}));

vi.mock("../../src/services/audio/analysisStore.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../src/services/audio/analysisStore.js")
  >();
  return {
    ...actual,
    deleteAnalysis: (rowId: string) => {
      if (dm.analysisErr !== null) throw dm.analysisErr;
      return actual.deleteAnalysis(rowId);
    },
  };
});

vi.mock("../../src/services/playlistCover.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/playlistCover.js")>();
  return {
    ...actual,
    deleteSongCover: (songId: string) => {
      if (dm.coverErr !== null) throw dm.coverErr;
      return actual.deleteSongCover(songId);
    },
  };
});

vi.mock("../../src/services/lyricsStore.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/lyricsStore.js")>();
  return {
    ...actual,
    deleteSongLyric: (songId: string) => {
      if (dm.lyricErr !== null) throw dm.lyricErr;
      return actual.deleteSongLyric(songId);
    },
  };
});

// scanner 仅用到 cleanupOrphans，且不在本门禁覆盖率范围内，直接以桩替换（避免加载重模块）。
vi.mock("../../src/services/source/scanner.js", () => ({
  cleanupOrphans: () => {
    if (dm.orphansErr !== null) throw dm.orphansErr;
  },
}));

// 顶层 beforeEach：每个用例前复位异常标记，避免 shuffle 下顺序耦合。
beforeEach(() => {
  dm.analysisErr = null;
  dm.coverErr = null;
  dm.lyricErr = null;
  dm.orphansErr = null;
});

let seq = 0;
const uid = (p: string) => `${p}-${++seq}`;

const cfgWith = (threshold: number) => ({
  ...DEFAULT_FETCH_CONFIG,
  deadSongPurgeThreshold: threshold,
});

function seedUser(id: string): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt) VALUES (?,?,?,?,?)`,
    )
    .run(id, id, "p", "s", "ss");
}

function seedPlaylist(id: string, ownerId: string): void {
  sqlite
    .prepare(`INSERT INTO playlists (id, name, owner_id) VALUES (?,?,?)`)
    .run(id, id, ownerId);
}

interface SongOver {
  type?: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
}

function seedSong(id: string, over: SongOver = {}): void {
  const type = over.type ?? "web";
  sqlite
    .prepare(
      `INSERT INTO songs (id, title, artist, album, duration, path, type) VALUES (?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      over.title ?? "T",
      over.artist ?? "A",
      over.album ?? "AL",
      over.duration ?? 200,
      `${type}:src:/x/${id}.flac`,
      type,
    );
}

interface EntryOver {
  playable?: number;
  externalSongId?: string | null;
  externalTitle?: string | null;
  externalArtist?: string | null;
  externalAlbum?: string | null;
  externalDuration?: number | null;
}

function seedEntry(playlistId: string, songId: string | null, over: EntryOver = {}): number {
  const r = sqlite
    .prepare(
      `INSERT INTO playlist_songs
         (playlist_id, song_id, position, playable,
          external_song_id, external_title, external_artist, external_album, external_duration)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      playlistId,
      songId,
      1,
      over.playable ?? (songId ? 1 : 0),
      over.externalSongId ?? null,
      over.externalTitle ?? null,
      over.externalArtist ?? null,
      over.externalAlbum ?? null,
      over.externalDuration ?? null,
    );
  return Number(r.lastInsertRowid);
}

/** 连续记 N 次永久失败（cooldownDays=0：只记不清）。 */
function failTimes(key: string, n: number, code = "INTEGRITY_FAILED"): void {
  for (let i = 0; i < n; i++) {
    recordDownloadAttempt(key, `b${i}`, "failed", 0, { errorCode: code, permanent: true });
  }
}

const songExists = (id: string): boolean =>
  !!sqlite.prepare(`SELECT id FROM songs WHERE id = ?`).get(id);

const entryOf = (id: number): Record<string, unknown> =>
  sqlite.prepare(`SELECT * FROM playlist_songs WHERE id = ?`).get(id) as Record<string, unknown>;

const countWhere = (sql: string, ...args: unknown[]): number =>
  Number((sqlite.prepare(sql).get(...args) as { n?: unknown } | undefined)?.n ?? 0);

describe("PATCH21 死链清理", () => {
  beforeEach(() => {
    // 台账表是惰性建的（首次 recordDownloadAttempt 才 CREATE），故先 ensure 再清空：
    // 否则前一个用例留下的失败计数会让后续的「候选数」断言失真。
    ensureDownloadAttemptsTable();
    sqlite.prepare(`DELETE FROM fetch_download_attempts`).run();
  });

  it("1. 阈值 0 = 关闭：不碰任何数据", () => {
    const s = uid("off");
    seedSong(s);
    failTimes(s, 3);

    const r = purgeDeadSongs(cfgWith(0));
    expect(r.enabled).toBe(false);
    expect(r.purged).toBe(0);
    expect(songExists(s)).toBe(true);
  });

  it("2. 未达阈值：不动（阈值 2，只失败 1 次）", () => {
    const s = uid("less");
    seedSong(s);
    failTimes(s, 1);

    const r = purgeDeadSongs(cfgWith(2));
    expect(r.purged).toBe(0);
    expect(songExists(s)).toBe(true);
  });

  it("3. 阈值 1：一击即移除 web 行，歌单条目转未匹配并回填快照", () => {
    const u = uid("u");
    const pl = uid("pl");
    seedUser(u);
    seedPlaylist(pl, u);
    const s = uid("dead");
    seedSong(s, { title: "歌名X", artist: "歌手Y", album: "专辑Z", duration: 231 });
    const eid = seedEntry(pl, s, { playable: 1 });

    failTimes(s, 1);

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(1);
    expect(r.playlistEntries).toBe(1);
    expect(r.details[0]?.songId).toBe(s);
    expect(songExists(s)).toBe(false);

    const e = entryOf(eid);
    expect(e.song_id).toBeNull();
    expect(e.playable).toBe(0);
    expect(String(e.unavailable_reason)).toContain("INTEGRITY_FAILED");
    // 快照回填 —— 「一键在线匹配」能把它拉回来的唯一依据，缺了这条就永远匹配不回来。
    expect(e.external_title).toBe("歌名X");
    expect(e.external_artist).toBe("歌手Y");
    expect(e.external_album).toBe("专辑Z");
    expect(e.external_duration).toBe(231);
  });

  it("4. COALESCE 保护：条目自带 external_* 时不被 songs 行覆盖，缺的才回填", () => {
    const u = uid("u");
    const pl = uid("pl");
    seedUser(u);
    seedPlaylist(pl, u);
    const s = uid("keep");
    seedSong(s, { title: "库内标题", artist: "库内歌手", album: "库内专辑" });
    const eid = seedEntry(pl, s, {
      playable: 1,
      externalTitle: "原有标题",
      externalArtist: "原有歌手",
    });

    failTimes(s, 1);
    expect(purgeDeadSongs(cfgWith(1)).purged).toBe(1);

    const e = entryOf(eid);
    expect(e.external_title).toBe("原有标题"); // 已有 → 保留
    expect(e.external_artist).toBe("原有歌手"); // 已有 → 保留
    expect(e.external_album).toBe("库内专辑"); // 原本为空 → 回填
  });

  it("5. 本地行受保护：不删，且台账行被一并清掉", () => {
    const s = uid("local");
    seedSong(s, { type: "local" });
    failTimes(s, 1);

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(0);
    expect(r.skippedLocal).toBe(1);
    expect(songExists(s)).toBe(true);
    expect(downloadFailCount(s)).toBe(0);
  });

  it("6. 关联清理：收藏 / 播放历史 / 音频分析一并删除（FK 开启，漏一张整首就删不掉）", () => {
    const u = uid("u");
    const pl = uid("pl");
    seedUser(u);
    seedPlaylist(pl, u);
    const s = uid("cascade");
    seedSong(s);
    sqlite.prepare(`INSERT INTO user_favorite_songs (user_id, song_id) VALUES (?,?)`).run(u, s);
    sqlite.prepare(`INSERT INTO play_history (user_id, song_id) VALUES (?,?)`).run(u, s);
    sqlite.prepare(`INSERT INTO audio_analysis (row_id) VALUES (?)`).run(s);

    failTimes(s, 1);
    const r = purgeDeadSongs(cfgWith(1));

    expect(r.purged).toBe(1);
    expect(countWhere(`SELECT COUNT(*) n FROM user_favorite_songs WHERE song_id = ?`, s)).toBe(0);
    expect(countWhere(`SELECT COUNT(*) n FROM play_history WHERE song_id = ?`, s)).toBe(0);
    expect(countWhere(`SELECT COUNT(*) n FROM audio_analysis WHERE row_id = ?`, s)).toBe(0);
  });

  it("7. 幂等：清理后台账行一并移除，二次调用不再处理", () => {
    const s = uid("idem");
    seedSong(s);
    failTimes(s, 1);

    expect(purgeDeadSongs(cfgWith(1)).purged).toBe(1);
    const r2 = purgeDeadSongs(cfgWith(1));
    expect(r2.candidates).toBe(0);
    expect(r2.purged).toBe(0);
  });

  it("8. C1：上游源失效（NO_CANDIDATE / HTTP_404）不再清理；仅 INTEGRITY_FAILED 计入", () => {
    const a = uid("nc");
    const b = uid("ig");
    const c = uid("nf");
    seedSong(a);
    seedSong(b);
    seedSong(c);
    failTimes(a, 1, "NO_CANDIDATE");
    failTimes(b, 1, "INTEGRITY_FAILED");
    failTimes(c, 1, "HTTP_404");

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(1);
    expect(songExists(a)).toBe(true);
    expect(songExists(b)).toBe(false);
    expect(songExists(c)).toBe(true);
  });
});

// 补充：边界 / 早退 / 异常处置分支（原有用例只覆盖了主路径）。
describe("PATCH21 死链清理 — 边界与早退分支", () => {
  beforeEach(() => {
    ensureDownloadAttemptsTable();
    sqlite.prepare(`DELETE FROM fetch_download_attempts`).run();
  });

  /** 直接落一条台账行（绕过 recordDownloadAttempt，以构造特殊键/空 errorCode）。 */
  function rawAttempt(songKey: string, failCount: number, errorCode: string | null = "INTEGRITY_FAILED"): void {
    sqlite
      .prepare(
        `INSERT INTO fetch_download_attempts (song_key, attempted_at, batch_id, status, error_code, fail_count)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(songKey, new Date().toISOString(), "b", "failed", errorCode, failCount);
  }

  it("9. 空 songKey 候选：命中早退 continue，不误删任何歌曲", () => {
    const s = uid("real");
    seedSong(s);
    rawAttempt("", 1); // 台账里混入一个空键（防御性早退分支）
    rawAttempt(s, 1);

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.candidates).toBe(2);
    expect(r.purged).toBe(1);
    expect(songExists(s)).toBe(false);
  });

  it("10. 台账键没有对应 songs 行：清掉台账后跳过，不新增删除", () => {
    rawAttempt("ghost-key", 1);

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.candidates).toBe(1);
    expect(r.purged).toBe(0);
    expect(downloadFailCount("ghost-key")).toBe(0);
  });

  it("11. errorCode 为 NULL（未归类失败）：C1 后不再清理；原因文案无码兜底仍可用", () => {
    const u = uid("u");
    const pl = uid("pl");
    seedUser(u);
    seedPlaylist(pl, u);
    const s = uid("nocode");
    seedSong(s, { title: "无码歌" });
    const eid = seedEntry(pl, s, { playable: 1 });
    rawAttempt(s, 1, null);

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(0);
    expect(songExists(s)).toBe(true);
    const e = entryOf(eid);
    expect(e.song_id).toBe(s);
    // 无码兜底文案仍保留（供未来其他调用/展示复用）
    expect(deadSongUnavailableReason(null)).toBe("下载永久失败，已从曲库移除");
  });

  it("12. 单轮上限：超过 MAX_PURGE_PER_RUN 的候选被推迟到下一轮", () => {
    const total = MAX_PURGE_PER_RUN + 1;
    for (let i = 0; i < total; i++) {
      const s = uid("many");
      seedSong(s);
      failTimes(s, 1);
    }

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.candidates).toBe(total);
    expect(r.purged).toBe(MAX_PURGE_PER_RUN);
    expect(r.deferred).toBe(1);
  }, 120_000);
});

// 异常与降级分支：删音频分析 / 封面 / 歌词文件失败、事务删行失败、清理孤立失败。
// 均只记日志、不中断整轮（安全边界：清理失败不得回滚已完成的移除）。
describe("PATCH21 死链清理 — 异常与降级分支", () => {
  beforeEach(() => {
    ensureDownloadAttemptsTable();
    sqlite.prepare(`DELETE FROM fetch_download_attempts`).run();
  });

  it("13. 删音频分析抛错（Error）：忽略并继续移除", () => {
    const s = uid("eanalysis");
    seedSong(s);
    failTimes(s, 1);
    dm.analysisErr = new Error("analysis boom");

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(1);
    expect(songExists(s)).toBe(false);
  });

  it("14. 删音频分析抛错（非 Error）：err 归一化为字符串", () => {
    const s = uid("eanalysisraw");
    seedSong(s);
    failTimes(s, 1);
    dm.analysisErr = "raw-analysis";

    expect(purgeDeadSongs(cfgWith(1)).purged).toBe(1);
  });

  it("15. 删封面抛错：忽略，移除照常", () => {
    const s = uid("ecover");
    seedSong(s);
    failTimes(s, 1);
    dm.coverErr = new Error("cover boom");

    const r = purgeDeadSongs(cfgWith(1));
    expect(r.purged).toBe(1);
    expect(r.lyrics).toBe(0); // 封面抛错后歌词清理被短路
  });

  it("16. 删歌词抛错：忽略，移除照常", () => {
    const s = uid("elyric");
    seedSong(s);
    failTimes(s, 1);
    dm.lyricErr = new Error("lyric boom");

    expect(purgeDeadSongs(cfgWith(1)).purged).toBe(1);
  });

  it("17. 事务删行失败：计入 errors，不中断整轮", () => {
    const s = uid("eouter");
    seedSong(s);
    failTimes(s, 1);
    // 临时触发器拦截 songs 删除，制造事务内异常 → 走外层 catch（随后必须清理触发器）。
    sqlite
      .prepare(
        `CREATE TRIGGER tmp_block_song_del BEFORE DELETE ON songs
           BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
      )
      .run();
    try {
      const r = purgeDeadSongs(cfgWith(1));
      expect(r.errors).toBe(1);
      expect(r.purged).toBe(0);
      expect(songExists(s)).toBe(true);
    } finally {
      sqlite.prepare(`DROP TRIGGER IF EXISTS tmp_block_song_del`).run();
    }
  });

  it("18. 清理孤立专辑/艺人失败：已完成的移除不被掩盖", () => {
    const s = uid("eorphans");
    seedSong(s);
    failTimes(s, 1);
    dm.orphansErr = new Error("orphans boom");

    expect(purgeDeadSongs(cfgWith(1)).purged).toBe(1);
  });
});
