import "../plugins/_env.js";
import { describe, it, expect, beforeEach } from "vitest";
import { sqlite, initDatabase } from "../../src/db/index.js";
import {
  buildOrder,
  applyIncremental,
  adaptiveBlockSize,
  artistIdentityOf,
} from "../../src/services/smartShuffle/algorithm.js";

initDatabase();

const UID = "u-shuffle-test";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function ensureUserAndSongs(songIds: string[]): void {
  sqlite.prepare("INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt) VALUES (?, ?, '', '', '')").run(UID, UID);
  for (const id of songIds) {
    sqlite.prepare("INSERT OR IGNORE INTO songs (id, title, path) VALUES (?, ?, ?)").run(id, id, `l:s:${id}.mp3`);
  }
}

/** 写入一首歌的最近播放时间(daysAgo 天前)。 */
function playAt(songId: string, daysAgo: number): void {
  const at = new Date(NOW - daysAgo * DAY).toISOString();
  sqlite.prepare("INSERT INTO play_history (user_id, song_id, played_at) VALUES (?, ?, ?)").run(UID, songId, at);
}

function item(songId: string, extra: Record<string, any> = {}) {
  return { entryKey: extra.entryKey ?? `k-${songId}`, songId, artist: extra.artist ?? `artist-${songId}`, artistId: extra.artistId ?? null, ...extra };
}

/** 设置歌曲的同曲多源组号与源类型。 */
function setGroup(songId: string, groupId: string, type: string): void {
  sqlite.prepare("UPDATE songs SET group_id = ?, type = ? WHERE id = ?").run(groupId, type, songId);
}

beforeEach(() => {
  sqlite.prepare("DELETE FROM play_history").run();
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run("core-smart-shuffle");
});

describe("artistIdentityOf / adaptiveBlockSize", () => {
  it("artistId 优先;否则 trim+小写;空返回 null", () => {
    expect(artistIdentityOf({ artistId: "aid-1", artist: "A" })).toBe("id:aid-1");
    expect(artistIdentityOf({ artistId: "", artist: "  Jay Chou " })).toBe("name:jay chou");
    expect(artistIdentityOf({ artist: "   " })).toBeNull();
  });

  it("块大小 = clamp(ceil(tailLen/10),1,8)", () => {
    expect(adaptiveBlockSize(0)).toBe(0);
    expect(adaptiveBlockSize(1)).toBe(1);
    expect(adaptiveBlockSize(10)).toBe(1);
    expect(adaptiveBlockSize(11)).toBe(2);
    expect(adaptiveBlockSize(80)).toBe(8);
    expect(adaptiveBlockSize(81)).toBe(8);
    expect(adaptiveBlockSize(100)).toBe(8);
  });
});

describe("buildOrder 分层与起播", () => {
  it("严格分层:head 全部排在 tail 前;tail 按最久未播升序", () => {
    const ids = ["h1", "h2", "h3", "h4", "t1", "t2"];
    ensureUserAndSongs(ids);
    playAt("t1", 1); // 最近听过
    playAt("t2", 5); // 更久之前但仍在 7 天窗口内
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-user",
      items: ids.map((s) => item(s)),
      seed: 42,
      now: NOW,
    });
    expect(res.order).toHaveLength(6);
    expect(res.headCount).toBe(4);
    expect(res.tailCount).toBe(2);
    expect(res.startPos).toBe(0);
    expect(res.windowDays).toBe(7);
    // 前 4 个都是 head
    expect(new Set(res.order.slice(0, 4))).toEqual(new Set(["k-h1", "k-h2", "k-h3", "k-h4"]));
    // tail 2 首:blockSize=1 → 最久未播(t2, 5 天前)在前
    expect(res.order.slice(4)).toEqual(["k-t2", "k-t1"]);
  });

  it("head 随机打乱后 order[0] 即起播曲;所有条目不漏不重", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    ensureUserAndSongs(ids);
    const starts = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const res = buildOrder({ userId: UID, playlistId: "pl-user", items: ids.map((s) => item(s)), seed, now: NOW });
      expect([...new Set(res.order)].sort()).toEqual(ids.map((s) => `k-${s}`).sort());
      expect(res.order).toHaveLength(ids.length);
      starts.add(res.order[0]);
    }
    // 多个 seed 下起播曲不是固定同一首(随机性)
    expect(starts.size).toBeGreaterThan(1);
  });

  it("全部 tail:按块大小组织,块间最久未播在前", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `t${String(i).padStart(2, "0")}`);
    ensureUserAndSongs(ids);
    // t00 最久(11 天前) → t11 最近(0.5 天前);需要全部 tail,用全局默认窗口 30 天
    sqlite
      .prepare("INSERT INTO plugins (id, name, version, manifest, enabled, config) VALUES (?,?,?,?,1,?)")
      .run(
        "core-smart-shuffle",
        "core-smart-shuffle",
        "1.0.0",
        "{}",
        JSON.stringify({ defaultDays: 30 }),
      );
    ids.forEach((id, i) => playAt(id, 11 - i + 0.5));
    const res = buildOrder({ userId: UID, playlistId: "pl-long", items: ids.map((s) => item(s)), seed: 7, now: NOW });
    expect(res.windowDays).toBe(30);
    expect(res.headCount).toBe(0);
    expect(res.tailCount).toBe(12);
    // tailLen=12 → blockSize=2 → 6 个块,块间按时间升序:
    // 老块成员 {t00,t01} 在位置 0-1,新块 {t10,t11} 在末尾两格
    expect(new Set(res.order.slice(0, 2))).toEqual(new Set(["k-t00", "k-t01"]));
    expect(new Set(res.order.slice(10, 12))).toEqual(new Set(["k-t10", "k-t11"]));
  });

  it("同歌手间隔 8 首:候选充足时严格间隔,仅当剩余候选全被间隔阻塞时层内降级", () => {
    // A 歌手 2 首 + 9 首各自不同歌手(均属 head)
    const ids = ["a1", "a2", "b1", "c1", "d1", "e1", "f1", "g1", "h1", "i1", "j1"];
    ensureUserAndSongs(ids);
    const items = ids.map((s) => item(s, { artist: s.startsWith("a") ? "A" : s.toUpperCase(), artistId: null }));
    const artistOf = new Map(items.map((it) => [it.entryKey, it.artist]));
    for (let seed = 1; seed <= 20; seed++) {
      const res = buildOrder({ userId: UID, playlistId: "pl-user", items, seed, now: NOW });
      expect(res.headCount).toBe(items.length);
      const remaining = new Map(artistOf);
      const placed: string[] = [];
      for (const k of res.order) {
        const a = remaining.get(k)!;
        const recent = placed.slice(-8);
        const placeable = [...remaining.values()].some((x) => !recent.includes(x));
        if (placeable) expect(recent, `seed=${seed} 条目 ${k}`).not.toContain(a);
        placed.push(a);
        remaining.delete(k);
      }
    }
  });

  it("单歌手超限:全部同歌手时层内降级且所有条目保留", () => {
    const ids = ["s1", "s2", "s3", "s4"];
    ensureUserAndSongs(ids);
    const items = ids.map((s) => item(s, { artist: "Solo", artistId: "solo-id" }));
    const res = buildOrder({ userId: UID, playlistId: "pl-user", items, seed: 5, now: NOW });
    expect([...res.order].sort()).toEqual(ids.map((s) => `k-${s}`).sort());
    expect(res.headCount).toBe(4);
  });

  it("严格分层优先:head 内只有同歌手候选时层内降级,不提前取 tail", () => {
    ensureUserAndSongs(["a1", "a2", "t1"]);
    playAt("t1", 1);
    const items = [
      item("a1", { artist: "X" }),
      item("a2", { artist: "X" }),
      item("t1", { artist: "Y" }),
    ];
    const res = buildOrder({ userId: UID, playlistId: "pl-user", items, seed: 3, now: NOW });
    expect(new Set(res.order.slice(0, 2))).toEqual(new Set(["k-a1", "k-a2"]));
    expect(res.order[2]).toBe("k-t1");
  });
});

describe("锚点", () => {
  it("当前曲锚点钉 order[0] 且豁免分层;其后严格分层;锚点歌手算已出现 1 次", () => {
    // 锚点 a0(artist A,刚播过属 tail);head 有 a1(artist A) + b..j(各自歌手)
    const ids = ["a0", "a1", "b1", "c1", "d1", "e1", "f1", "g1", "h1", "i1"];
    ensureUserAndSongs(ids);
    playAt("a0", 1);
    const items = ids.map((s) =>
      item(s, { artist: s.startsWith("a") ? "A" : s.toUpperCase() }),
    );
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-user",
      items,
      mode: "anchor",
      anchorEntryKey: "k-a0",
      seed: 11,
      now: NOW,
    });
    expect(res.anchorEntryKey).toBe("k-a0");
    expect(res.startPos).toBe(0);
    expect(res.order[0]).toBe("k-a0");
    // a1 与锚点同为歌手 A:必须与 a0 间隔至少 8 首 → 在 10 项序列中只能排最后一位(下标 9)
    expect(res.order.indexOf("k-a1")).toBe(9);
    expect(res.order).toHaveLength(10);
  });

  it("指定曲锚点按 entryKey 定位(重复曲目不用 songId)", () => {
    ensureUserAndSongs(["s1"]);
    const items = [
      { entryKey: "e1", songId: "s1", artist: "A" },
      { entryKey: "e2", songId: "s1", artist: "A" },
      { entryKey: "e3", songId: "s2", artist: "B" },
    ];
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-user",
      items,
      mode: "anchor",
      anchorEntryKey: "e2",
      now: NOW,
    });
    expect(res.order[0]).toBe("e2");
    expect(new Set(res.order)).toEqual(new Set(["e1", "e2", "e3"]));
  });

  it("锚点不存在时回退整列随机且不抛错", () => {
    ensureUserAndSongs(["s1", "s2"]);
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-user",
      items: [item("s1"), item("s2")],
      anchorEntryKey: "missing-key",
      now: NOW,
    });
    expect(res.anchorEntryKey).toBeNull();
    expect(res.order).toHaveLength(2);
  });
});

describe("非法输入与自校验", () => {
  it("entryKey 缺失/重复抛错(消费方据此降级)", () => {
    expect(() =>
      buildOrder({ userId: UID, playlistId: "p", items: [{ songId: "s1" } as any], now: NOW }),
    ).toThrow(/entryKey/);
    expect(() =>
      buildOrder({
        userId: UID,
        playlistId: "p",
        items: [{ entryKey: "dup", songId: "s1" }, { entryKey: "dup", songId: "s2" }],
        now: NOW,
      }),
    ).toThrow(/duplicate/);
  });

  it("空列表返回空序列", () => {
    const res = buildOrder({ userId: UID, playlistId: "p", items: [], now: NOW });
    expect(res.order).toEqual([]);
    expect(res.startPos).toBe(0);
  });

  it("全局默认窗口生效:同一首 10 天前播过的歌在 7 天窗口属 head,调成 30 天后所有歌单都属 tail", () => {
    ensureUserAndSongs(["x", "y"]);
    sqlite
      .prepare("INSERT INTO plugins (id, name, version, manifest, enabled, config) VALUES (?,?,?,?,1,?)")
      .run("core-smart-shuffle", "core-smart-shuffle", "1.0.0", "{}", JSON.stringify({ defaultDays: 7 }));
    playAt("x", 10);
    const items = [item("x"), item("y", { artist: "unknown" })];
    // 默认窗口 7 天: x 在窗口外 → head
    let res = buildOrder({ userId: UID, playlistId: "pl-default", items, seed: 1, now: NOW });
    expect(res.tailCount).toBe(0);
    // 全局窗口改成 30 天(无逐歌单覆盖): 任意歌单 x 都在窗口内 → tail;y 未听 → head
    sqlite
      .prepare("UPDATE plugins SET config = ? WHERE name = 'core-smart-shuffle'")
      .run(JSON.stringify({ defaultDays: 30 }));
    res = buildOrder({ userId: UID, playlistId: "pl-other", items, seed: 1, now: NOW });
    expect(res.windowDays).toBe(30);
    expect(res.tailCount).toBe(1);
    expect(res.order[0]).toBe("k-y");
    expect(res.order[1]).toBe("k-x");
  });
});

describe("applyIncremental 按 entryKey 增量映射", () => {
  it("删歌:从序列移除并重映射游标", () => {
    const r = applyIncremental({
      beforeKeys: ["a", "b", "c", "d"],
      afterKeys: ["a", "b", "d"],
      order: ["c", "d", "b", "a"],
      pos: 2, // 当前 b
    });
    expect(r.order).toEqual(["d", "b", "a"]);
    expect(r.pos).toBe(1); // b 前移一位,仍是当前曲
    expect(r.removed).toEqual(["c"]);
  });

  it("删当前曲:游标落到原位置(下一首)", () => {
    const r = applyIncremental({
      beforeKeys: ["a", "b", "c"],
      afterKeys: ["a", "c"],
      order: ["a", "b", "c"],
      pos: 1, // 当前 b
    });
    expect(r.order).toEqual(["a", "c"]);
    expect(r.pos).toBe(1); // 下一首 c
  });

  it("加歌:插入当前游标之后(下一首即播)", () => {
    const r = applyIncremental({
      beforeKeys: ["a", "b", "c"],
      afterKeys: ["a", "b", "c", "n1", "n2"],
      order: ["a", "b", "c"],
      pos: 0, // 当前 a
    });
    expect(r.order).toEqual(["a", "n1", "n2", "b", "c"]);
    expect(r.pos).toBe(0);
    expect(r.added).toEqual(["n1", "n2"]);
  });

  it("append 模式:追加到末尾", () => {
    const r = applyIncremental({
      beforeKeys: ["a", "b"],
      afterKeys: ["a", "b", "n"],
      order: ["b", "a"],
      pos: 0,
      insertMode: "append",
    });
    expect(r.order).toEqual(["b", "a", "n"]);
  });

  it("无变化保持原序列与游标", () => {
    const r = applyIncremental({
      beforeKeys: ["a", "b", "c"],
      afterKeys: ["a", "b", "c"],
      order: ["c", "a", "b"],
      pos: 2,
    });
    expect(r.order).toEqual(["c", "a", "b"]);
    expect(r.pos).toBe(2);
    expect(r.added).toEqual([]);
    expect(r.removed).toEqual([]);
  });

  it("重复曲目(不同 entryKey)互不影响", () => {
    const r = applyIncremental({
      beforeKeys: ["s1#1", "s1#2", "s2#1"],
      afterKeys: ["s1#1", "s1#2", "s2#1"],
      order: ["s1#2", "s2#1", "s1#1"],
      pos: 1,
    });
    expect(r.order).toEqual(["s1#2", "s2#1", "s1#1"]);
    expect(r.pos).toBe(1);
  });
});

describe("同曲多源组归一", () => {
  it("同组多源只输出播放优选优先级最高的代表源,且组内任一源播过则全组进 tail", () => {
    const ids = ["sg-web", "sg-local", "sg-webdav", "sg-head", "sg-tail"];
    ensureUserAndSongs(ids);
    setGroup("sg-web", "sg-g1", "web");
    setGroup("sg-local", "sg-g1", "local");
    setGroup("sg-webdav", "sg-g1", "webdav");
    setGroup("sg-head", "sg-g2", "local");
    setGroup("sg-tail", "sg-g3", "local");
    playAt("sg-web", 1); // 只播过 web 源,整组都应算听过
    playAt("sg-tail", 5);
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-group",
      items: ids.map((s) => item(s)),
      seed: 3,
      now: NOW,
    });
    expect(res.order).toEqual(["k-sg-head", "k-sg-tail", "k-sg-local"]);
    expect(res.headCount).toBe(1);
    expect(res.tailCount).toBe(2);
  });

  it("同组只有同一 songId 的显式重复条目时全部保留", () => {
    ensureUserAndSongs(["sg-d1", "sg-d2"]);
    setGroup("sg-d1", "sg-dup", "local");
    setGroup("sg-d2", "sg-dup", "web");
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-dup",
      items: [
        { entryKey: "e1", songId: "sg-d1", artist: "A" },
        { entryKey: "e2", songId: "sg-d1", artist: "A" },
        { entryKey: "e3", songId: "sg-d2", artist: "A" },
      ],
      now: NOW,
    });
    expect(new Set(res.order)).toEqual(new Set(["e1", "e2"]));
  });

  it("锚点落在被去重源上时改挂同组代表源", () => {
    ensureUserAndSongs(["sg-a1", "sg-a2"]);
    setGroup("sg-a1", "sg-anchor", "local");
    setGroup("sg-a2", "sg-anchor", "web");
    const res = buildOrder({
      userId: UID,
      playlistId: "pl-anchor-group",
      items: [
        { entryKey: "a1", songId: "sg-a1", artist: "A" },
        { entryKey: "a2", songId: "sg-a2", artist: "A" },
      ],
      mode: "anchor",
      anchorEntryKey: "a2",
      now: NOW,
    });
    expect(res.order).toEqual(["a1"]);
    expect(res.anchorEntryKey).toBe("a1");
  });
});
