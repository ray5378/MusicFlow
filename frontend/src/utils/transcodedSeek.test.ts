import { describe, it, expect } from "vitest";
import {
  progressPercent,
  seekTargetFromLogical,
  toLogicalPosition,
} from "./transcodedSeek";

describe("Web 进度/seek 换算", () => {
  it("progressPercent：换歌瞬间旧位置 > 新曲时长时钳到 100，绝不越界", () => {
    // 上一首播到 204s，新曲时长 187s：未钳位会得 109.09 → el-slider 回吐 input(100)
    expect(progressPercent(204, 187)).toBe(100);
    expect(progressPercent(1000, 1)).toBe(100);
  });

  it("progressPercent：正常区间按比例返回", () => {
    expect(progressPercent(0, 200)).toBe(0);
    expect(progressPercent(50, 200)).toBe(25);
    expect(progressPercent(200, 200)).toBe(100);
  });

  it("progressPercent：时长未知/非法返回 0", () => {
    expect(progressPercent(10, 0)).toBe(0);
    expect(progressPercent(10, -1)).toBe(0);
    expect(progressPercent(10, NaN)).toBe(0);
    expect(progressPercent(NaN, 100)).toBe(0);
  });

  it("seekTargetFromLogical：0.1s 粒度与流内位置换算自洽", () => {
    const t = seekTargetFromLogical(258.5);
    expect(t.serverOffset).toBe(258.5);
    expect(t.sourcePosition).toBe(0);
    expect(toLogicalPosition(0.5, t.serverOffset, 259)).toBe(259);
  });

  it("toLogicalPosition：逻辑位置不超过总时长", () => {
    expect(toLogicalPosition(0.5, 258.5, 259)).toBe(259);
    expect(toLogicalPosition(10, 0, 5)).toBe(5);
  });
});
