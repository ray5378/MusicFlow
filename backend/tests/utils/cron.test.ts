// ==================== 5 段 cron 解析/匹配单测(P2-1) ====================
import { describe, it, expect } from "vitest";
import {
  validateCron,
  parseCron,
  cronMatches,
  cronMatchesDay,
  hasCronMatchBetween,
} from "../../src/utils/cron.js";

/** 本地时间构造(月份按 1-based 写,避免看错) */
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) =>
  new Date(y, mo - 1, d, h, mi, s, 0);

describe("validateCron / parseCron:语法与值域", () => {
  it("合法 5 段表达式通过", () => {
    for (const expr of [
      "* * * * *",
      "*/15 * * * *",
      "30 4 * * 1",
      "0-30/10 8-18 * * 1-5",
      "0,10,20 * * * *",
      "0 0 1 1 *",
      "0 0 * * 7", // 7=周日
      "5/15 * * * *", // a/n:a 起到上限步长 n
      "0 9 * * 1,3,5",
    ]) {
      expect(validateCron(expr), expr).toBeNull();
      expect(parseCron(expr), expr).not.toBeNull();
    }
  });

  it("非法表达式给出可读中文原因(段数/越界/步长/语法/别名扩展)", () => {
    const bad: Array<[string, RegExp]> = [
      ["", /为空/],
      ["   ", /为空/],
      ["* * * *", /5 段/],
      ["* * * * * *", /5 段/],
      ["60 * * * *", /越界/],
      ["* 24 * * *", /越界/],
      ["* * 0 * *", /越界/],
      ["* * 32 * *", /越界/],
      ["* * * 0 *", /越界/],
      ["* * * 13 *", /越界/],
      ["* * * * 8", /越界/],
      ["*/0 * * * *", /正整数/],
      ["*/1.5 * * * *", /步长/],
      ["*/x * * * *", /扩展|步长/],
      ["5-2 * * * *", /区间/],
      ["? * * * *", /扩展|通配/],
      ["MON * * * *", /扩展|通配/],
      ["0 0 * * 1#2", /扩展|通配/],
      ["1, * * * *", /空项|语法/],
      ["1,,2 * * * *", /空项/],
      ["1-2-3 * * * *", /语法/],
    ];
    for (const [expr, re] of bad) {
      const err = validateCron(expr);
      expect(err, `${expr} 应非法`).not.toBeNull();
      expect(err!, `${expr} => ${err}`).toMatch(re);
      expect(parseCron(expr), expr).toBeNull();
    }
  });
});

describe("cronMatches:标准 5 段匹配语义", () => {
  it("*/15 分钟步长", () => {
    const s = parseCron("*/15 * * * *")!;
    expect(cronMatches(s, at(2026, 12, 29, 10, 0))).toBe(true);
    expect(cronMatches(s, at(2026, 12, 29, 10, 15))).toBe(true);
    expect(cronMatches(s, at(2026, 12, 29, 10, 30))).toBe(true);
    expect(cronMatches(s, at(2026, 12, 29, 10, 45))).toBe(true);
    expect(cronMatches(s, at(2026, 12, 29, 10, 7))).toBe(false);
    expect(cronMatches(s, at(2026, 12, 29, 10, 14))).toBe(false);
  });

  it("固定时刻 + 星期几(2026-12-28 是周一,12-27 是周日)", () => {
    const mon = parseCron("30 4 * * 1")!;
    expect(cronMatches(mon, at(2026, 12, 28, 4, 30))).toBe(true);
    expect(cronMatches(mon, at(2026, 12, 29, 4, 30))).toBe(false); // 周二
    expect(cronMatches(mon, at(2026, 12, 28, 4, 31))).toBe(false);
    // 周字段 7 与 0 都表示周日
    const sun = parseCron("0 9 * * 7")!;
    expect(cronMatches(sun, at(2026, 12, 27, 9, 0))).toBe(true);
    expect(cronMatches(sun, at(2026, 12, 28, 9, 0))).toBe(false);
    const sun0 = parseCron("0 9 * * 0")!;
    expect(cronMatches(sun0, at(2026, 12, 27, 9, 0))).toBe(true);
  });

  it("月份字段过滤", () => {
    const s = parseCron("0 0 1 1 *")!;
    expect(cronMatches(s, at(2026, 1, 1, 0, 0))).toBe(true);
    expect(cronMatches(s, at(2026, 2, 1, 0, 0))).toBe(false);
  });

  it("仅日(DOM)受限:只匹配该日;仅周(DOW)受限:只匹配该星期", () => {
    const domOnly = parseCron("0 0 13 * *")!;
    expect(cronMatches(domOnly, at(2026, 1, 13, 0, 0))).toBe(true);
    expect(cronMatches(domOnly, at(2026, 1, 14, 0, 0))).toBe(false);
    const dowOnly = parseCron("0 0 * * 5")!;
    expect(cronMatches(dowOnly, at(2026, 1, 2, 0, 0))).toBe(true); // 2026-01-02 周五
    expect(cronMatches(dowOnly, at(2026, 1, 3, 0, 0))).toBe(false); // 周六
  });

  it("DOM 与 DOW 同时受限时取「或」语义(Vixie cron 口径)", () => {
    const s = parseCron("0 0 1 * 1")!;
    // 1 号(即使不是周一)命中
    expect(cronMatches(s, at(2026, 2, 1, 0, 0))).toBe(true); // 2026-02-01 周日
    // 任意周一命中(即使是 5 号)
    expect(cronMatches(s, at(2026, 1, 5, 0, 0))).toBe(true); // 2026-01-05 周一
    // 既非 1 号也非周一不命中
    expect(cronMatches(s, at(2026, 1, 6, 0, 0))).toBe(false);
  });

  it("DOM 以 * 开头(含 */n)视为不受限:与 DOW 组合时只按 DOW 匹配", () => {
    const s = parseCron("0 0 */2 * 1")!;
    expect(cronMatchesDay(s, at(2026, 1, 5, 0, 0))).toBe(true); // 周一,日期 5 非偶数仍命中
    expect(cronMatchesDay(s, at(2026, 1, 7, 0, 0))).toBe(false); // 周三(日期 7 也不满足 */2)
    expect(cronMatchesDay(s, at(2026, 1, 6, 0, 0))).toBe(false); // 周二
  });

  it("小时步长与列表", () => {
    const s = parseCron("10 */6 * * *")!;
    expect(cronMatches(s, at(2026, 1, 1, 0, 10))).toBe(true);
    expect(cronMatches(s, at(2026, 1, 1, 6, 10))).toBe(true);
    expect(cronMatches(s, at(2026, 1, 1, 12, 10))).toBe(true);
    expect(cronMatches(s, at(2026, 1, 1, 18, 10))).toBe(true);
    expect(cronMatches(s, at(2026, 1, 1, 5, 10))).toBe(false);
    const lst = parseCron("0 9 * * 1,3,5")!;
    expect(cronMatches(lst, at(2026, 1, 2, 9, 0))).toBe(true); // 周五
    expect(cronMatches(lst, at(2026, 1, 4, 9, 0))).toBe(false); // 周日
  });
});

describe("hasCronMatchBetween:(from, to] 区间是否跨过匹配分钟点", () => {
  it("边界:起点那一分钟不算,终点那一分钟算", () => {
    const hourly = parseCron("0 * * * *")!;
    expect(hasCronMatchBetween(hourly, at(2026, 1, 1, 9, 59, 30).getTime(), at(2026, 1, 1, 10, 0, 0).getTime())).toBe(true);
    // 10:00:00 作为起点(闭开)→ 10:00 不算;区间内无其它匹配点
    expect(hasCronMatchBetween(hourly, at(2026, 1, 1, 10, 0, 0).getTime(), at(2026, 1, 1, 10, 0, 59).getTime())).toBe(false);
    expect(hasCronMatchBetween(hourly, at(2026, 1, 1, 10, 0, 1).getTime(), at(2026, 1, 1, 11, 0, 0).getTime())).toBe(true);
    expect(hasCronMatchBetween(hourly, at(2026, 1, 1, 10, 0, 1).getTime(), at(2026, 1, 1, 10, 59, 59).getTime())).toBe(false);
  });

  it("每日定点跨天判定", () => {
    const daily = parseCron("0 3 * * *")!;
    expect(hasCronMatchBetween(daily, at(2026, 1, 1, 10, 0).getTime(), at(2026, 1, 2, 2, 59).getTime())).toBe(false);
    expect(hasCronMatchBetween(daily, at(2026, 1, 1, 10, 0).getTime(), at(2026, 1, 2, 3, 0).getTime())).toBe(true);
    // 跨多天:区间内存在匹配即 true(调度器只补跑一次)
    expect(hasCronMatchBetween(daily, at(2026, 1, 1, 0, 0).getTime(), at(2026, 1, 5, 0, 0).getTime())).toBe(true);
    // 跨月:每月 1 日 00:00
    const monthly = parseCron("0 0 1 * *")!;
    expect(hasCronMatchBetween(monthly, at(2026, 1, 31, 12, 0).getTime(), at(2026, 2, 1, 0, 0).getTime())).toBe(true);
    expect(hasCronMatchBetween(monthly, at(2026, 1, 1, 0, 0, 1).getTime(), at(2026, 1, 31, 23, 59).getTime())).toBe(false);
  });

  it("非法区间(to<=from)恒 false", () => {
    const s = parseCron("* * * * *")!;
    const t = at(2026, 1, 1, 10, 0).getTime();
    expect(hasCronMatchBetween(s, t, t)).toBe(false);
    expect(hasCronMatchBetween(s, t, t - 1000)).toBe(false);
    expect(hasCronMatchBetween(s, NaN, t)).toBe(false);
  });
});
