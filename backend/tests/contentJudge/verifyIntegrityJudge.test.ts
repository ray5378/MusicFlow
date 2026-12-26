// ==================== 下载/洗版完整性校验接入内容确定性判官 ====================
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyIntegrity } from "../../src/services/fetch/integrity.js";
import {
  resetContentJudgeSettings,
  setContentJudgeSettings,
} from "../../src/services/contentJudge/config.js";

// 元数据解析默认失败：用来验证判官 fail-closed（解析不出 ⇒ unverifiable 拒绝）；
// 无标签下载用例临时关闭 fail 并返回空标签。
const mm = vi.hoisted(() => ({
  fail: true,
  common: {} as Record<string, string>,
  duration: 200,
}));
vi.mock("music-metadata", () => {
  const parse = async () => {
    if (mm.fail) throw new Error("mock parse failure");
    return { format: { duration: mm.duration, bitrate: 0, container: "flac" }, common: mm.common };
  };
  return { parseFile: parse, parseStream: parse, parseBuffer: parse };
});

afterEach(() => {
  mm.fail = true;
  mm.common = {};
  mm.duration = 200;
  resetContentJudgeSettings();
});

function tmpFile(name: string, content: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-intjudge-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe("verifyIntegrity × 内容确定性判官", () => {
  it("contentJudge=true 时，HTML 错误页被内容判官拒绝为 SOURCE_INVALID（非永久）", async () => {
    const file = tmpFile("fake.mp3", Buffer.from("<html>error page</html>"));
    try {
      const r = await verifyIntegrity(
        { file, expect: { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 200, skipDuration: true } },
        "length",
      );
      expect(r.ok).toBe(false);
      expect(r.code).toBe("SOURCE_INVALID");
      expect(r.warnings.some((w) => w.includes("内容确定性判官拒绝"))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("contentJudge 未开启时保持旧语义（length 档只看字节数）", async () => {
    const file = tmpFile("fake2.mp3", Buffer.from("<html>error page</html>"));
    try {
      const r = await verifyIntegrity({ file, expect: {} }, "length");
      expect(r.ok).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("contentJudge=true 且体积不足 ⇒ 判官拒绝为 DURATION_MISMATCH（非永久，避免误删歌）", async () => {
    const file = tmpFile("tiny.flac", Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(1024, 0)]));
    try {
      const r = await verifyIntegrity(
        { file, expect: { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 200, skipDuration: true } },
        "length",
      );
      expect(r.ok).toBe(false);
      expect(r.code).toBe("DURATION_MISMATCH");
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("contentJudge=true 且元数据解析失败 ⇒ unverifiable 拒绝为 SOURCE_INVALID（非永久）", async () => {
    const file = tmpFile(
      "unparseable.flac",
      Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(200 * 1024, 0)]),
    );
    try {
      const r = await verifyIntegrity(
        { file, expect: { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 10, skipDuration: true } },
        "length",
      );
      expect(r.ok).toBe(false);
      expect(r.code).toBe("SOURCE_INVALID");
      expect(r.warnings.some((w) => w.includes("reason=unverifiable"))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("下载/洗版无标签默认拒绝(tagless→DURATION_MISMATCH 非永久)；只开播放开关无效，开下载开关才放行", async () => {
    mm.fail = false;
    mm.common = {};
    mm.duration = 200;
    const file = tmpFile("tagless.flac", Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(200 * 1024, 0)]));
    const exp = { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 200, skipDuration: true };
    try {
      // 默认两个开关都关 ⇒ 拒绝
      const r0 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r0.ok).toBe(false);
      expect(r0.code).toBe("DURATION_MISMATCH");
      expect(r0.warnings.some((w) => w.includes("reason=tagless"))).toBe(true);

      // 只开「无标签允许播放」⇒ 下载/洗版仍拒绝（开关独立）
      setContentJudgeSettings({ allowTaglessPlayback: true });
      const r1 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r1.ok).toBe(false);
      expect(r1.code).toBe("DURATION_MISMATCH");

      // 打开「无标签允许下载」⇒ 放行
      setContentJudgeSettings({ allowTaglessDownload: true });
      const r2 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r2.ok).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
