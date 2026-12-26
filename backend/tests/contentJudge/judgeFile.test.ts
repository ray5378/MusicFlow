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
  allowTaglessPlayback: true,
  allowArtistAlias: true,
  durationDeltaSec: 3,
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

  it("标签身份矛盾 ⇒ identity；无标签默认仅 play 例外放行(标记 taglessPlayback)，download 仍 tagless", async () => {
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

    const ev = () => ({
      sizeBytes: 200 * 1024,
      sniff: { kind: "mp3" as const, audio: true },
      readMeta: async () => ({ common: {}, format: { duration: 200 } }),
    });
    // 默认打开「无标签允许播放」：play 放行且必须带 taglessPlayback 标记（调用方只做内存播放、不落盘）
    const noTagsPlay = await judgeContentEvidence(ev(), 200, { title: "目标歌", artist: "目标歌手" }, SETTINGS, "play");
    expect(noTagsPlay.dead).toBe(false);
    expect(noTagsPlay.taglessPlayback).toBe(true);
    expect(noTagsPlay.realTags?.title).toBe("");
    // 下载/洗版永久拒绝无标签，不受播放开关影响
    const noTagsDl = await judgeContentEvidence(ev(), 200, { title: "目标歌", artist: "目标歌手" }, SETTINGS, "download");
    expect(noTagsDl.dead).toBe(true);
    expect(noTagsDl.reason).toBe("tagless");
    expect(noTagsDl.taglessPlayback).toBeUndefined();
    expect(noTagsDl.realTags?.title).toBe("");
    // 关闭开关（设置或调用 opts 显式禁用，如锚点解析）⇒ 恢复 dead:tagless
    const noTagsSettingsOff = await judgeContentEvidence(
      ev(), 200, { title: "目标歌", artist: "目标歌手" }, { ...SETTINGS, allowTaglessPlayback: false }, "play",
    );
    expect(noTagsSettingsOff.dead).toBe(true);
    expect(noTagsSettingsOff.reason).toBe("tagless");
    const noTagsOptsOff = await judgeContentEvidence(
      ev(), 200, { title: "目标歌", artist: "目标歌手" }, SETTINGS, "play", { allowTaglessPlayback: false },
    );
    expect(noTagsOptsOff.dead).toBe(true);
    expect(noTagsOptsOff.reason).toBe("tagless");
  });

  it("repair 用途：无标签但有时长锚点可修复；全无锚点按 unverifiable 拒绝；身份矛盾仍 identity", async () => {
    const repairable = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      0,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "repair",
    );
    expect(repairable.dead).toBe(false);

    const noAnchor = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: {} }),
      },
      0,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "repair",
    );
    expect(noAnchor.dead).toBe(true);
    expect(noAnchor.reason).toBe("unverifiable");

    const conflict = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "别的歌", artist: "别的歌手" }, format: { duration: 200 } }),
      },
      0,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "repair",
    );
    expect(conflict.dead).toBe(true);
    expect(conflict.reason).toBe("identity");
  });

  it("时长超差 ⇒ preview（metadata 用 durationDeltaSec；码率推算用 bitrateDeltaSec）", async () => {
    const meta = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "t", artist: "a" }, format: { duration: 30 } }),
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
        readMeta: async () => ({ common: { title: "t", artist: "a" }, format: { bitrate: 128000 } }),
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

  it("默认 ±3 秒边界：|实际-基准| ≤ 3 通过，> 3 判 preview（双向）", async () => {
    const mk = (duration: number) =>
      judgeContentEvidence(
        {
          sizeBytes: 200 * 1024,
          sniff: { kind: "mp3", audio: true },
          readMeta: async () => ({ common: { title: "t", artist: "a" }, format: { duration } }),
        },
        200,
        {},
        SETTINGS,
      );
    expect((await mk(203)).dead).toBe(false);
    expect((await mk(197)).dead).toBe(false);
    expect((await mk(203.1)).dead).toBe(true);
    expect((await mk(196.9)).dead).toBe(true);
    const preview = await mk(203.1);
    expect(preview.reason).toBe("preview");
    expect(preview.via).toBe("metadata");
  });

  it("多歌手标签：common.artists 合并后与期望一致 ⇒ 通过；仍缺期望歌手 ⇒ identity 判死", async () => {
    const ok = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({
          common: { title: "有点甜", artist: "指尖笑", artists: ["指尖笑", "DJ鹏"] },
          format: { duration: 200 },
        }),
      },
      200,
      { title: "有点甜", artist: "指尖笑、DJ鹏" },
      SETTINGS,
    );
    expect(ok.dead).toBe(false);

    const missing = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({
          common: { title: "有点甜", artist: "指尖笑", artists: ["指尖笑", "DJ鹏"] },
          format: { duration: 200 },
        }),
      },
      200,
      { title: "有点甜", artist: "指尖笑、DJ鹏、第三人" },
      SETTINGS,
    );
    expect(missing.dead).toBe(true);
    expect(missing.reason).toBe("identity");
  });

  it("GBK 乱码标签恢复后身份一致 ⇒ 通过", async () => {
    const v = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "Ê®Äê", artist: "³ÂÞÈÑ¸" }, format: { duration: 200 } }),
      },
      200,
      { title: "十年", artist: "陈奕迅" },
      SETTINGS,
    );
    expect(v.dead).toBe(false);
  });

  it("版本词缺口：期望带版本词、标签只有主标题 ⇒ identity 判死（不允许放行）", async () => {
    const v = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "云与海", artist: "励志豪" }, format: { duration: 200 } }),
      },
      200,
      { title: "云与海 (粤语版)", artist: "励志豪" },
      SETTINGS,
    );
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("identity");
  });

  it("标签带变速倍率/ r&b、期望为原版 ⇒ identity 判死（第二轮验证补漏）", async () => {
    const slow = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "加油！（0.8x）", artist: "WongKarKwoo" }, format: { duration: 200 } }),
      },
      200,
      { title: "加油！", artist: "WongKarKwoo" },
      SETTINGS,
    );
    expect(slow.dead).toBe(true);
    expect(slow.reason).toBe("identity");

    const rnb = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "伤心太平洋", artist: "落日微醺" }, format: { duration: 200 } }),
      },
      200,
      { title: "伤心太平洋 (r&b)", artist: "落日微醺" },
      SETTINGS,
    );
    expect(rnb.dead).toBe(true);
    expect(rnb.reason).toBe("identity");
  });

  it("标签标题带曲目号/歌手名前缀 ⇒ 受控剥离后通过；内容不同仍 identity 判死", async () => {
    const ok = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "李浩丞-旧时光-原唱", artist: "李浩丞" }, format: { duration: 200 } }),
      },
      200,
      { title: "旧时光", artist: "老李民谣（李浩丞）" },
      SETTINGS,
    );
    expect(ok.dead).toBe(false);

    const wrong = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "李浩丞-晴天-原唱", artist: "李浩丞" }, format: { duration: 200 } }),
      },
      200,
      { title: "旧时光", artist: "老李民谣（李浩丞）" },
      SETTINGS,
    );
    expect(wrong.dead).toBe(true);
    expect(wrong.reason).toBe("identity");
  });

  it("英文版本词缺口 / 缩写歌手缺失 ⇒ identity 判死（第三轮验证补漏）", async () => {
    const ver = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "Prisoner Of Love", artist: "宇多田光" }, format: { duration: 200 } }),
      },
      200,
      { title: "Prisoner Of Love (Quiet Version)", artist: "宇多田光" },
      SETTINGS,
    );
    expect(ver.dead).toBe(true);
    expect(ver.reason).toBe("identity");

    // 缩写点号拆出的单字符 token 不能绕过严格多歌手校验
    const missingArtist = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({
          common: { title: "别勉强", artist: "G.E.M. 邓紫棋", artists: ["G.E.M. 邓紫棋"] },
          format: { duration: 200 },
        }),
      },
      200,
      { title: "别勉强", artist: "G.E.M.邓紫棋&Eric周兴哲" },
      SETTINGS,
    );
    expect(missingArtist.dead).toBe(true);
    expect(missingArtist.reason).toBe("identity");

    const fullDuet = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({
          common: { title: "别勉强", artist: "G.E.M. 邓紫棋", artists: ["G.E.M. 邓紫棋", "Eric周兴哲"] },
          format: { duration: 200 },
        }),
      },
      200,
      { title: "别勉强", artist: "G.E.M.邓紫棋&Eric周兴哲" },
      SETTINGS,
    );
    expect(fullDuet.dead).toBe(false);

    // 乐器/舞曲/演唱形式类版本标注不一致 ⇒ identity 判死（第四轮验证补漏）
    const guzheng = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "在水中央(古筝)", artist: "群星" }, format: { duration: 200 } }),
      },
      200,
      { title: "在水中央", artist: "群星" },
      SETTINGS,
    );
    expect(guzheng.dead).toBe(true);
    expect(guzheng.reason).toBe("identity");

    // ver. 缩写版本标注缺口 ⇒ identity 判死（第五轮验证补漏）
    const jpVer = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "FEARLESS", artist: "LE SSERAFIM" }, format: { duration: 200 } }),
      },
      200,
      { title: "FEARLESS (Japanese ver.)", artist: "LE SSERAFIM" },
      SETTINGS,
    );
    expect(jpVer.dead).toBe(true);
    expect(jpVer.reason).toBe("identity");

    // 编曲风格标注（Urban Beat）缺口 ⇒ identity 判死（第六轮验证补漏）
    const urbanBeat = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "最熟悉的陌生人", artist: "萧亚轩" }, format: { duration: 200 } }),
      },
      200,
      { title: "最熟悉的陌生人 (Urban Beat)", artist: "萧亚轩" },
      SETTINGS,
    );
    expect(urbanBeat.dead).toBe(true);
    expect(urbanBeat.reason).toBe("identity");

    // 无标签音频 + 期望标题带版本标注 ⇒ identity 判死（无法确认版本，fail-closed；无标签播放例外也不放行）
    const taglessLive = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love (Live)", artist: "王力宏" },
      SETTINGS,
    );
    expect(taglessLive.dead).toBe(true);
    expect(taglessLive.reason).toBe("identity");

    const taglessLiveDownload = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love (Live)", artist: "王力宏" },
      SETTINGS,
      "download",
    );
    expect(taglessLiveDownload.dead).toBe(true);
    expect(taglessLiveDownload.reason).toBe("identity");

    const taglessRemix = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Heartlines - Cheat Codes Remix", artist: "BROODS" },
      SETTINGS,
    );
    expect(taglessRemix.dead).toBe(true);
    expect(taglessRemix.reason).toBe("identity");

    // 无标签 + 普通标题：默认仅 play 例外放行（带 taglessPlayback 标记）；download 仍永久 tagless；repair 带锚点修复
    const taglessPlainPlay = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
      "play",
    );
    expect(taglessPlainPlay.dead).toBe(false);
    expect(taglessPlainPlay.taglessPlayback).toBe(true);

    const taglessPlainDownload = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
      "download",
    );
    expect(taglessPlainDownload.dead).toBe(true);
    expect(taglessPlainDownload.reason).toBe("tagless");

    const taglessRepair = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
      "repair",
    );
    expect(taglessRepair.dead).toBe(false);

    // 口径 B：标题或歌手缺任意一个即算无标签（仅有标题标签也算）
    const titleOnly = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "Forever Love" }, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
    );
    expect(titleOnly.dead).toBe(false);
    expect(titleOnly.taglessPlayback).toBe(true);

    const artistOnly = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { artist: "王力宏" }, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
    );
    expect(artistOnly.dead).toBe(false);
    expect(artistOnly.taglessPlayback).toBe(true);

    const bothTags = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "Forever Love", artist: "王力宏" }, format: { duration: 200 } }),
      },
      200,
      { title: "Forever Love", artist: "王力宏" },
      SETTINGS,
    );
    expect(bothTags.dead).toBe(false);
  });

  it("无标签播放例外仍受其余限制：试听片段/体积不足/硬地板/解析失败均判死", async () => {
    const sniff = { kind: "mp3" as const, audio: true };
    const preview = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff,
        readMeta: async () => ({ common: {}, format: { duration: 30 } }),
      },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "play",
    );
    expect(preview.dead).toBe(true);
    expect(preview.reason).toBe("preview");
    expect(preview.taglessPlayback).toBeUndefined();

    const tooSmall = await judgeContentEvidence(
      {
        sizeBytes: 10 * 1024,
        sniff,
        readMeta: async () => ({ common: {}, format: { duration: 200 } }),
      },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "play",
    );
    expect(tooSmall.dead).toBe(true);
    expect(tooSmall.reason).toBe("too-small-hard");

    const unverifiable = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff,
        readMeta: async () => null,
      },
      200,
      { title: "目标歌", artist: "目标歌手" },
      SETTINGS,
      "play",
    );
    expect(unverifiable.dead).toBe(true);
    expect(unverifiable.reason).toBe("unverifiable");
  });

  it("配置即时影响判死线（durationDeltaSec 可放宽）", async () => {
    const strict = await judgeContentEvidence(
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "mp3", audio: true },
        readMeta: async () => ({ common: { title: "t", artist: "a" }, format: { duration: 30 } }),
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
        readMeta: async () => ({ common: { title: "t", artist: "a" }, format: { duration: 30 } }),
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
      {
        sizeBytes: 200 * 1024,
        sniff: { kind: "ogg", audio: true },
        readMeta: async () => ({ common: { title: "t", artist: "a" }, format: {} }),
      },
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
    expect(getContentJudgeSettings().allowArtistAlias).toBe(true);
  });
});
