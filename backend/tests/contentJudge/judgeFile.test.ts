// ==================== 内容确定性判官：纯判定 + 文件适配器回归 ====================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  judgeContentEvidence,
  judgeFile,
} from "../../src/services/contentJudge/judge.js";
import { getContentJudgeSettings } from "../../src/services/contentJudge/config.js";

const SETTINGS = {
  enabled: true,
  durationDeltaSec: 2,
  bitrateDeltaSec: 10,
  minAudioKB: 64,
  precheckWaitMs: 3000,
};

function tmpFile(name: string, content: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-judge-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe("judgeContentEvidence：内容身份判定", () => {
  it("非音频魔数 ⇒ not-audio（先于体积判定）", async () => {
    const v = await judgeContentEvidence(
      { sizeBytes: 100, sniff: { kind: "text", audio: false }, readMeta: async () => null },
      200,
      { title: "t", artist: "a" },
      SETTINGS,
    );
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("not-audio");
  });

  it("标签身份矛盾 ⇒ identity（标题/歌手不匹配；缺标签放行）", async () => {
    const wrong = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "别的歌", artist: "别的歌手" }, format: { duration: 200 } }),
      },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
    );
    expect(wrong.dead).toBe(true);
    expect(wrong.reason).toBe("identity");

    const noTags = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
    );
    expect(noTags.dead).toBe(false);
  });

  it("时长超差 ⇒ preview（metadata 用 durationDeltaSec；码率推算用 bitrateDeltaSec）", async () => {
    const meta = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 30 } }),
      },
      200,
      {},
      SETTINGS,
    );
    expect(meta.dead).toBe(true);
    expect(meta.reason).toBe("preview");
    expect(meta.via).toBe("metadata");

    // 5MB / 128kbps ≈ 312.5s，与 200s 差 112.5s > 10s ⇒ preview via bitrate
    const bitrate = await judgeContentEvidence(
      {
        sizeBytes: 5 * 1024 * 1024,
        sniff: { kind: "ogg", audio: true },
        readMeta: async () => ({ common: {}, format: { bitrate: 128000 } }),
      },
      200,
      {},
      SETTINGS,
    );
    expect(bitrate.dead).toBe(true);
    expect(bitrate.reason).toBe("preview");
    expect(bitrate.via).toBe("bitrate");
  });

  it("体积不足：硬算术下界优先 too-small-hard，否则 too-small", async () => {
    const hard = await judgeContentEvidence(
      { sizeBytes: 1000, sniff: { kind: "mp3", audio: true }, readMeta: async () => null },
      10, // 10s * 4000 bytes/s = 40000 > 1000
      {},
      SETTINGS,
    );
    expect(hard.dead).toBe(true);
    expect(hard.reason).toBe("too-small-hard");

    const weak = await judgeContentEvidence(
      { sizeBytes: 50 * 1024, sniff: { kind: "mp3", audio: true }, readMeta: async () => null },
      10,
      {},
      SETTINGS,
    );
    expect(weak.dead).toBe(true);
    expect(weak.reason).toBe("too-small");
  });

  it("配置即时影响判死线（durationDeltaSec 可放宽）", async () => {
    const strict = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 30 } }),
      },
      200,
      {},
      SETTINGS,
    );
    expect(strict.dead).toBe(true);
    const relaxed = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 30 } }),
      },
      200,
      {},
      { ...SETTINGS, durationDeltaSec: 300 },
    );
    expect(relaxed.dead).toBe(false);
  });

  it("fail-closed：metadata 解析失败 / 无时长无码率 ⇒ unverifiable（不再保守放过）", async () => {
    const parseFail = await judgeContentEvidence(
      { sizeBytes: 200 * 1024, sniff: { kind: "mp3", audio: true }, readMeta: async () => null },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
    );
    expect(parseFail.dead).toBe(true);
    expect(parseFail.reason).toBe("unverifiable");

    const noInfo = await judgeContentEvidence(
      { sizeBytes: 200 * 1024, sniff: { kind: "ogg", audio: true }, readMeta: async () => ({ common: {}, format: {} }) },
      200,
      {},
      SETTINGS,
    );
    expect(noInfo.dead).toBe(true);
    expect(noInfo.reason).toBe("unverifiable");
  });
});

describe("judgeFile：下载/洗版落盘文件适配器", () => {
  it("HTML 错误页文件 ⇒ not-audio（不加载整曲进内存）", async () => {
    const file = tmpFile("bad.mp3", Buffer.from("<html>error page</html>"));
    try {
      const v = await judgeFile(file, 200, { title: "t", artist: "a" });
      expect(v.dead).toBe(true);
      expect(v.reason).toBe("not-audio");
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("过小音频文件 ⇒ too-small-hard / too-small", async () => {
    const head = Buffer.from("fLaC", "latin1");
    const file = tmpFile("tiny.flac", Buffer.concat([head, Buffer.alloc(1024, 0)]));
    try {
      const v = await judgeFile(file, 10, {});
      expect(v.dead).toBe(true);
      expect(["too-small-hard", "too-small"]).toContain(v.reason);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("默认配置可用；文件不存在/不可读 ⇒ fail-closed 判 unverifiable（不再保守放过）", async () => {
    const v = await judgeFile("/nonexistent/mf-judge-absent.mp3", 200, { title: "t", artist: "a" });
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("unverifiable");
    expect(getContentJudgeSettings().enabled).toBe(true);
  });
});
