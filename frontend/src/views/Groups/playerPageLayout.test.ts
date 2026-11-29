import { describe, expect, it } from "vitest";
import {
  mergeLayout,
  moveItem,
  normalizeLayout,
  sortByOrder,
  type LayoutModuleSnapshot,
} from "./playerPageLayout";

const item = (key: string) => ({ key });
const keyOf = (x: { key: string }) => x.key;
const mod = (id: string, rowKeys: string[], skip = false): LayoutModuleSnapshot => ({ id, rowKeys, skip });

describe("normalizeLayout", () => {
  it("合法布局原样保留", () => {
    expect(normalizeLayout({ modules: ["local", "group"], rows: { local: ["a", "b"] } })).toEqual({
      modules: ["local", "group"],
      rows: { local: ["a", "b"] },
    });
  });

  it("非对象输入一律回空布局，不抛错", () => {
    for (const bad of [null, undefined, "x", 3, [], true]) {
      expect(normalizeLayout(bad)).toEqual({ modules: [], rows: {} });
    }
  });

  it("只保留字符串 key，非数组行组直接忽略", () => {
    expect(
      normalizeLayout({
        modules: ["local", 7, null],
        rows: { local: ["a", 1, null, "b"], dlna: "not-array", group: [] },
      }),
    ).toEqual({ modules: ["local"], rows: { local: ["a", "b"], group: [] } });
  });
});

describe("sortByOrder", () => {
  const items = [item("a"), item("b"), item("c")];

  it("按保存顺序重排", () => {
    expect(sortByOrder(items, ["c", "a", "b"], keyOf).map(keyOf)).toEqual(["c", "a", "b"]);
  });

  it("未记录的项保持相对顺序接在末尾", () => {
    expect(sortByOrder(items, ["b"], keyOf).map(keyOf)).toEqual(["b", "a", "c"]);
  });

  it("记录里多出的 key 不会凭空造出行", () => {
    expect(sortByOrder(items, ["zzz", "b"], keyOf).map(keyOf)).toEqual(["b", "a", "c"]);
  });

  it("没有保存顺序时保持原顺序", () => {
    expect(sortByOrder(items, [], keyOf).map(keyOf)).toEqual(["a", "b", "c"]);
  });

  it("不修改入参数组", () => {
    const src = [item("a"), item("b"), item("c")];
    sortByOrder(src, ["c", "a", "b"], keyOf);
    expect(src.map(keyOf)).toEqual(["a", "b", "c"]);
  });
});

describe("mergeLayout", () => {
  it("拖动后的可见顺序被收集为分区顺序", () => {
    const got = mergeLayout({ modules: ["local"], rows: { local: ["a", "b"] } }, [mod("local", ["b", "a"])]);
    expect(got.modules).toEqual(["local"]);
    expect(got.rows.local).toEqual(["b", "a"]);
  });

  it("离线设备保留原槽位，新设备接末尾", () => {
    const got = mergeLayout({ modules: [], rows: { local: ["a", "b", "c"] } }, [
      mod("local", ["c", "a", "d"]),
    ]);
    expect(got.rows.local).toEqual(["c", "b", "a", "d"]);
  });

  it("加载中/失败的分区不覆盖已存顺序，但仍计入分区顺序", () => {
    const got = mergeLayout({ modules: ["local"], rows: { local: ["b", "a"] } }, [mod("local", [], true)]);
    expect(got.modules).toEqual(["local"]);
    expect(got.rows.local).toEqual(["b", "a"]);
  });

  it("首次使用的分区按当前可见顺序落库", () => {
    const got = mergeLayout({ modules: [], rows: {} }, [mod("dlna", ["d2", "d1"])]);
    expect(got.rows.dlna).toEqual(["d2", "d1"]);
  });

  it("本次页面未出现的分区保持已存顺序", () => {
    const got = mergeLayout({ modules: ["local", "dlna"], rows: { local: ["a"], dlna: ["d1", "d2"] } }, [
      mod("local", ["a"]),
    ]);
    expect(got.modules).toEqual(["local"]);
    expect(got.rows.dlna).toEqual(["d1", "d2"]);
  });

  it("不修改传入的布局对象", () => {
    const saved = { modules: ["local"], rows: { local: ["a", "b"] } };
    mergeLayout(saved, [mod("local", ["b", "a"])]);
    expect(saved.rows.local).toEqual(["a", "b"]);
  });
});

describe("moveItem", () => {
  it("向后移动", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
  });

  it("向前移动", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
  });

  it("越界或原地不动返回等值副本，且不修改原数组", () => {
    const src = ["a", "b"];
    expect(moveItem(src, 0, 0)).toEqual(["a", "b"]);
    expect(moveItem(src, -1, 1)).toEqual(["a", "b"]);
    expect(moveItem(src, 0, 5)).toEqual(["a", "b"]);
    expect(src).toEqual(["a", "b"]);
    expect(moveItem(src, 0, 1)).not.toBe(src);
  });
});
