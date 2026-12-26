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
      expect(r.warnings.some((w) => w.includes("错误页") || w.includes("内容确定性判官拒绝"))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("判官永久开启不可关闭：未传 contentJudge 标志也强制执行判官（HTML 仍被拒绝）", async () => {
    const file = tmpFile("fake2.mp3", Buffer.from("<html>error page</html>"));
    try {
      const r = await verifyIntegrity({ file, expect: {} }, "length");
      expect(r.ok).toBe(false);
      expect(r.code).toBe("SOURCE_INVALID");
      expect(r.warnings.some((w) => w.includes("错误页") || w.includes("内容确定性判官拒绝"))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("判官通过时回传真实标签 realTags（供写入/修复/歌词封面锚点使用）", async () => {
    mm.fail = false;
    mm.common = { title: "目标歌", artist: "目标歌手", album: "目标专辑" };
    mm.duration = 200;
    const file = tmpFile("ok.flac", Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(200 * 1024, 0)]));
    try {
      const r = await verifyIntegrity(
        { file, expect: { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 200, skipDuration: true } },
        "length",
      );
      expect(r.ok).toBe(true);
      expect(r.realTags?.title).toBe("目标歌");
      expect(r.realTags?.artist).toBe("目标歌手");
      expect(r.realTags?.album).toBe("目标专辑");
      expect(r.realTags?.durationSec).toBe(200);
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

  it("下载/洗版无标签永久拒绝(tagless→DURATION_MISMATCH 非永久)；没有任何开关可以放行", async () => {
    mm.fail = false;
    mm.common = {};
    mm.duration = 200;
    const file = tmpFile("tagless.flac", Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(200 * 1024, 0)]));
    const exp = { contentJudge: true, title: "目标歌", artist: "目标歌手", durationSec: 200, skipDuration: true };
    try {
      // 默认 ⇒ 拒绝
      const r0 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r0.ok).toBe(false);
      expect(r0.code).toBe("DURATION_MISMATCH");
      expect(r0.warnings.some((w) => w.includes("reason=tagless"))).toBe(true);

      // 旧无标签开关字段即使被写入也无效（忽略并清理），仍然拒绝
      setContentJudgeSettings({ allowTaglessPlayback: true, allowTaglessDownload: true } as any);
      const r1 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r1.ok).toBe(false);
      expect(r1.code).toBe("DURATION_MISMATCH");
      expect(r1.warnings.some((w) => w.includes("reason=tagless"))).toBe(true);

      // 旧配置 enabled:false 也无法关闭判官
      setContentJudgeSettings({ enabled: false } as any);
      const r2 = await verifyIntegrity({ file, expect: exp }, "length");
      expect(r2.ok).toBe(false);
      expect(r2.code).toBe("DURATION_MISMATCH");
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
