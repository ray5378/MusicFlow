// ==================== 音频身份统一闸门(audioIdentity)回归守卫 ====================
// 2026-12-20 统一口径:判官 / 换源兜底 / 导入门禁共用同一套音频身份判定。
//   ① 标题:严格规范化相等,或剥离说明性括号后缀后相等;含版本关键词的括号保留且必须一致;
//   ② 歌手:token 化后期望 token 全部被候选命中(合并歌手兼容);
//   ③ 标签:两侧都有值才比,缺失维度放行,专辑不强制;
//   ④ 时长:绝对差超容差判死(双向,偏长也拦);
//   ⑤ inspectAudioIdentityBuffer:解析失败保守放行(unknown),标签/时长超差判死。
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AUDIO_IDENTITY_DURATION_TOLERANCE_SEC,
  artistTokens,
  artistsLooseMatch,
  checkAudioTagIdentity,
  durationBeyondTolerance,
  fullTagArtist,
  inspectAudioIdentityBuffer,
  recoverGbkMojibake,
  stripDecorativeTitleBrackets,
  tagTitleVariants,
  titleHasVersionMarker,
  titlesLooseEqual,
} from "../../src/services/source/audioIdentity.js";

// 控制 inspectAudioIdentityBuffer 的 parseBuffer 返回。
const mm = vi.hoisted(() => ({
  fail: false,
  duration: 0,
  title: "",
  artist: "",
  artists: [] as string[],
  album: "",
}));
vi.mock("music-metadata", () => ({
  parseBuffer: async () => {
    if (mm.fail) throw new Error("mock parse failure");
    const common: Record<string, unknown> = {};
    if (mm.title) common.title = mm.title;
    if (mm.artist) common.artist = mm.artist;
    if (mm.artists.length) common.artists = mm.artists;
    if (mm.album) common.album = mm.album;
    return { format: { duration: mm.duration, bitrate: 0, container: "mp3" }, common };
  },
}));

beforeEach(() => {
  mm.fail = false;
  mm.duration = 0;
  mm.title = "";
  mm.artist = "";
  mm.artists = [];
  mm.album = "";
});

describe("标题宽松等价(说明性括号剥离 / 版本括号保留)", () => {
  it("说明性括号后缀会被剥离", () => {
    expect(stripDecorativeTitleBrackets("不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）")).toBe("不潮不用花钱");
    expect(stripDecorativeTitleBrackets("七里香(电影主题曲)")).toBe("七里香");
    expect(stripDecorativeTitleBrackets("晴天【电影主题曲】")).toBe("晴天");
    expect(stripDecorativeTitleBrackets("A（说明）(Live)")).toBe("A(Live)");
    // 说明性括号剥离、版本括号保留（同一标题里两者共存）
    expect(stripDecorativeTitleBrackets("黄昏（纵然青丝如霜） (R&B版)")).toBe("黄昏 (R&B版)");
    // 书名号式括号也按说明性括号处理（版本词仍保留）
    expect(stripDecorativeTitleBrackets("「籠のなか」")).toBe("籠のなか");
    expect(stripDecorativeTitleBrackets("「Live」")).toBe("「Live」");
    // 整个标题被一对括号包住 ⇒ 取括号内文本，不能剥成空串
    expect(stripDecorativeTitleBrackets("(大乘天)")).toBe("大乘天");
  });

  it("含版本关键词的括号原样保留", () => {
    for (const s of [
      "夜曲 (Live)",
      "夜曲（现场版）",
      "晴天（伴奏）",
      "七里香(Remix)",
      "稻香 (Instrumental)",
      "告白气球（翻唱）",
      "安静（加速版）",
      "简单爱 (Acoustic)",
      "以父之名（DJ版）",
      // 2026-12-26 验证补全：XX版 / 语种 / 翻奏 等版本词不再被当说明性后缀剥离
      "七里香(日版)",
      "云与海 (粤语版)",
      "黄昏 (R&B版)",
      "无奈的思绪 (烟嗓版)",
      "康定情歌 (雷鬼版)",
      "我捅了爱情的马蜂窝 (男版)",
      "慌啥子嘛 (本山版)",
      "伪善者 (毒药版)",
      "缘尽 (港风女版)",
      "捉迷藏 (国语)",
      "轨迹 (翻奏: 周杰伦)",
      "谁说我不在乎 (对唱版)",
      "雨爱 (片段)",
      // 2026-12-26 第二轮验证补漏：变速倍率 / r&b 裸词
      "加油！（0.8x）",
      "你是我的眼 (1.2倍速)",
      "伤心太平洋 (r&b)",
      // 2026-12-26 第三轮验证补漏：英文版本词（Version/Mix/Edit/Original/Extended/TV Size）
      "Prisoner Of Love (Quiet Version)",
      "Middle Of The Night (Original Mix)",
      "Thursdays (Single Version)",
      "Shamisan (Album Mix)",
      "夜曲 (Radio Edit)",
      "ブルーウォーター (TV Size)",
      // 2026-12-26 第四轮验证补漏：乐器/舞曲/演唱形式类版本标注
      "捉泥鳅 (劲爆电音)",
      "在水中央(古筝)",
      "幺妹住在十三寨 (广场舞)",
      "時代を越える想い (Piano Concerto~Bonus Track)",
      "你最珍贵 (独唱)",
      "夜曲 (女声)",
      // 2026-12-26 第五轮验证补漏：ver. 缩写 / Remaster / 哼吟氛围
      "FEARLESS (Japanese ver.)",
      "Sunlight in the rain (Rock Ver.)",
      "Wedding Tango (2004 Digital Remaster)",
      "天空的脉络（哼吟氛围）",
      // 2026-12-26 第六轮验证补漏：Urban Beat 等编曲风格标注
      "最熟悉的陌生人 (Urban Beat)",
      "夜曲 (8D Audio)",
      // 2026-12-26 第七轮验证补漏：人声/风格/乐器标注
      "早知会心痛我就不该碰 (深情烟嗓)",
      "痴情冢 (萧)",
    ]) {
      expect(stripDecorativeTitleBrackets(s), s).toBe(s);
    }
  });

  it("2026-12-26 全库审计补漏：连写/日文/单字符语种/GBK 乱码括号同样保留", () => {
    for (const s of [
      "Astral Plane (Vanni G Radio Cut)",
      "五百年沧海桑田 (DJRemix)",
      "Live Like A Warrior (RichelloRemix)",
      "Nocturne in E-flat Major (Arr. For Mixed Ensemble)",
      "暖春将至（off vocal）",
      "BLAH! 2 (Slow|Explicit)",
      "BLAH! 2 (Stripped)",
      "Live at Wembley (On Stage)",
      "某某 (PT. 2)",
      "某某 (Flipped)",
      "某某 (Remode)",
      "某某 (Pinao)",
      "某某 (Chorus)",
      "某某 (Outro)",
      "某某 (Mandarin)",
      "某某 (Electro House)",
      "MANDALA (Slap House)",
      "Alegria (Deep House)",
      "Chasing You Tonight (PHONK)",
      "史诗FUNK",
      "某某 (rap)",
      "某某 (BASS顶级重低音)",
      "某某 (v1)",
      "心做し (カバー)",
      "某某 (ピアノ弾き語りライブ)",
      "某某 (アコースティックアレンジ)",
      "ブルーウォーター (TVサイズ)",
      "ideal white (TVsize)",
      "某某 (แจ๊ส)",
      "偏偏喜欢你 (粤)",
      "谋情害命(国)",
      "Para Para Sakura(¹úÓï)",
      "某某 (咚鼓)",
      "某某 (越南鼓)",
      "某某 (电子木鱼)",
      "某某 (重低音)",
      "某某 (不插电)",
      "某某 (人声)",
      "某某 (抒情)",
      "某某 (说唱)",
      "某某 (粤剧)",
      "某某 (京剧)",
      "某某 (云南打跳)",
      "某某 (Remastered)",
    ]) {
      expect(stripDecorativeTitleBrackets(s), s).toBe(s);
    }
    // 说明性括号仍正常剥离；歌名里含版本词字样不误伤
    expect(stripDecorativeTitleBrackets("小步舞曲(电影《蓝色大门》插曲)")).toBe("小步舞曲");
    expect(stripDecorativeTitleBrackets("夜的钢琴曲四")).toBe("夜的钢琴曲四");
    expect(stripDecorativeTitleBrackets("夏日时光")).toBe("夏日时光");
    expect(stripDecorativeTitleBrackets("落日微醺")).toBe("落日微醺");
  });

  it("2026-12-26 全库审计补漏：连写/日文/单字符语种/GBK 乱码括号版本缺口不放行", () => {
    expect(titlesLooseEqual("Astral Plane (Vanni G Radio Cut)", "Astral Plane")).toBe(false);
    expect(titlesLooseEqual("五百年沧海桑田 (DJRemix)", "五百年沧海桑田")).toBe(false);
    expect(titlesLooseEqual("Live Like A Warrior (RichelloRemix)", "Live Like A Warrior")).toBe(false);
    expect(titlesLooseEqual("Nocturne in E-flat Major (Arr. For Mixed Ensemble)", "Nocturne in E-flat Major")).toBe(false);
    expect(titlesLooseEqual("暖春将至（off vocal）", "暖春将至")).toBe(false);
    expect(titlesLooseEqual("BLAH! 2 (Slow|Explicit)", "BLAH! 2")).toBe(false);
    expect(titlesLooseEqual("BLAH! 2 (Stripped)", "BLAH! 2")).toBe(false);
    expect(titlesLooseEqual("某某 (PT. 2)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Flipped)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Remode)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Pinao)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Chorus)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Mandarin)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (Electro House)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (rap)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (v1)", "某某")).toBe(false);
    expect(titlesLooseEqual("心做し (カバー)", "心做し")).toBe(false);
    expect(titlesLooseEqual("某某 (ピアノ弾き語りライブ)", "某某")).toBe(false);
    expect(titlesLooseEqual("ブルーウォーター (TVサイズ)", "ブルーウォーター")).toBe(false);
    expect(titlesLooseEqual("ideal white (TVsize)", "ideal white")).toBe(false);
    expect(titlesLooseEqual("ideal white (TVsize)", "ideal white (TVSIZE)")).toBe(true);
    expect(titlesLooseEqual("偏偏喜欢你 (粤)", "偏偏喜欢你")).toBe(false);
    expect(titlesLooseEqual("谋情害命(国)", "谋情害命")).toBe(false);
    expect(titlesLooseEqual("Para Para Sakura(¹úÓï)", "Para Para Sakura")).toBe(false);
    expect(titlesLooseEqual("某某 (咚鼓)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (电子木鱼)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (重低音)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (不插电)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (说唱)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (粤剧)", "某某")).toBe(false);
    expect(titlesLooseEqual("某某 (云南打跳)", "某某")).toBe(false);
    // 两侧带同一版本标注仍通过
    expect(titlesLooseEqual("五百年沧海桑田 (DJRemix)", "五百年沧海桑田（DJ Remix）")).toBe(true);
    expect(titlesLooseEqual("偏偏喜欢你 (粤)", "偏偏喜欢你（粤）")).toBe(true);
    // 单字符语种仅整段精确：歌名里的「国/粤/日」等不误判为版本词
    expect(stripDecorativeTitleBrackets("夏日时光(演唱会)")).toBe("夏日时光(演唱会)");
    expect(titlesLooseEqual("某某 (国语版)", "某某（国语版）")).toBe(true);
  });

  it("版本词缺口不再放行：期望标题带版本词、标签只有主标题 ⇒ 不等", () => {
    expect(titlesLooseEqual("云与海 (粤语版)", "云与海")).toBe(false);
    expect(titlesLooseEqual("无奈的思绪 (烟嗓版)", "无奈的思绪")).toBe(false);
    expect(titlesLooseEqual("慌啥子嘛 (本山版)", "慌啥子嘛")).toBe(false);
    expect(titlesLooseEqual("黄昏（纵然青丝如霜） (R&B版)", "黄昏（纵然青丝如霜）")).toBe(false);
    expect(titlesLooseEqual("云与海 (粤语版)", "云与海（粤语版）")).toBe(true);
    expect(titlesLooseEqual("刀子 (伤感版)", "刀子（伤感版）")).toBe(true);
    // 标签带变速倍率/ r&b、期望是原版 ⇒ 不能放行
    expect(titlesLooseEqual("加油！", "加油！（0.8x）")).toBe(false);
    expect(titlesLooseEqual("伤心太平洋 (r&b)", "伤心太平洋")).toBe(false);
    expect(titlesLooseEqual("加油！（0.8x）", "加油！(0.8X)")).toBe(true);
    // 书名号式括号：期望「籠のなか」与标签 籠のなか 等价
    expect(titlesLooseEqual("「籠のなか」", "籠のなか")).toBe(true);
    expect(titlesLooseEqual("「籠のなか」", "Áý¤Î¤Ê¤«")).toBe(true);
    // 英文版本词缺口不再放行；两侧都有同一版本标注仍通过
    expect(titlesLooseEqual("Prisoner Of Love (Quiet Version)", "Prisoner Of Love")).toBe(false);
    expect(titlesLooseEqual("Thursdays (Single Version)", "Thursdays")).toBe(false);
    expect(titlesLooseEqual("Shamisan (Album Mix)", "Shamisan")).toBe(false);
    expect(titlesLooseEqual("夜曲 (Radio Edit)", "夜曲")).toBe(false);
    expect(titlesLooseEqual("Riddim (Original Mix)", "Riddim（Original Mix）")).toBe(true);
    // 乐器/舞曲/演唱形式类版本标注缺口同样不放行
    expect(titlesLooseEqual("捉泥鳅 (劲爆电音)", "捉泥鳅")).toBe(false);
    expect(titlesLooseEqual("在水中央", "在水中央(古筝)")).toBe(false);
    expect(titlesLooseEqual("幺妹住在十三寨 (广场舞)", "幺妹住在十三寨")).toBe(false);
    expect(titlesLooseEqual("時代を越える想い (Piano Concerto~Bonus Track)", "時代を越える想い")).toBe(false);
    // ver. 缩写 / Remaster / 哼吟氛围 缺口不放行
    expect(titlesLooseEqual("FEARLESS (Japanese ver.)", "FEARLESS")).toBe(false);
    expect(titlesLooseEqual("Sunlight In The Rain", "Sunlight in the rain (Rock Ver.)")).toBe(false);
    expect(titlesLooseEqual("Wedding Tango (2004 Digital Remaster)", "Wedding Tango")).toBe(false);
    expect(titlesLooseEqual("天空的脉络", "天空的脉络（哼吟氛围）")).toBe(false);
    expect(titlesLooseEqual("最熟悉的陌生人 (Urban Beat)", "最熟悉的陌生人")).toBe(false);
    expect(titlesLooseEqual("早知会心痛我就不该碰 (深情烟嗓)", "早知会心痛我就不该碰")).toBe(false);
    expect(titlesLooseEqual("痴情冢", "痴情冢 (萧)")).toBe(false);
    // Explicit 不是另一个录音版本，仍按说明性后缀剥离
    expect(stripDecorativeTitleBrackets("夜曲 (Explicit)")).toBe("夜曲");
  });

  it("titlesLooseEqual:严格相等 / 说明性括号等价 / 版本括号不等 / 空值不等", () => {
    expect(titlesLooseEqual("不潮不用花钱", "不潮不用花钱")).toBe(true);
    expect(titlesLooseEqual("不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）", "不潮不用花钱")).toBe(true);
    expect(titlesLooseEqual("不潮不用花钱", "不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）")).toBe(true);
    // 版本关键词括号必须一致:录音室版 ≠ Live 版。
    expect(titlesLooseEqual("夜曲 (Live)", "夜曲")).toBe(false);
    expect(titlesLooseEqual("夜曲", "夜曲 (Live)")).toBe(false);
    expect(titlesLooseEqual("夜曲(Live)", "夜曲（live）")).toBe(true);
    expect(titlesLooseEqual("", "夜曲")).toBe(false);
    expect(titlesLooseEqual("夜曲", "")).toBe(false);
  });

  it("繁简统一:比较前统一转简体(只做字形统一,不做别名/拆分放宽)", () => {
    expect(titlesLooseEqual("說好不哭", "说好不哭")).toBe(true);
    expect(titlesLooseEqual("12號", "12号")).toBe(true);
    expect(titlesLooseEqual("夜曲（現場版）", "夜曲（现场版）")).toBe(true);
    // 版本词仍须一致:繁体现场版 ≠ 录音室版。
    expect(titlesLooseEqual("夜曲（現場版）", "夜曲")).toBe(false);
  });
});

describe("歌手 token 与宽松匹配", () => {
  it("artistTokens 拆分合并歌手并规范化", () => {
    expect(artistTokens("林俊杰")).toEqual(["林俊杰"]);
    expect(artistTokens("林俊杰、容祖儿")).toEqual(["林俊杰", "容祖儿"]);
    expect(artistTokens("A / B")).toEqual(["a", "b"]);
    expect(artistTokens("周杰伦&费玉清")).toEqual(["周杰伦", "费玉清"]);
    expect(artistTokens("")).toEqual([]);
  });

  it("artistsLooseMatch:期望 token 全部命中 / 缺失放行 / 矛盾拒绝", () => {
    expect(artistsLooseMatch("林俊杰", "林俊杰")).toBe(true);
    expect(artistsLooseMatch("林俊杰", "林俊杰/容祖儿")).toBe(true);
    expect(artistsLooseMatch("林俊杰、容祖儿", "容祖儿 feat. 林俊杰")).toBe(true);
    expect(artistsLooseMatch("林俊杰", "容祖儿")).toBe(false);
    expect(artistsLooseMatch("", "容祖儿")).toBe(true); // 期望缺失 = 不比
    expect(artistsLooseMatch("林俊杰", "")).toBe(false); // 期望有值、候选缺失 ⇒ 不命中(调用方按两侧都有才比)
    expect(artistsLooseMatch("周杰伦", "周杰")).toBe(true); // 互为包含兼容简称
    // 缩写点号拆出的单字符 token（g/e/m）不能匹配任意含该字母的歌手，否则会绕过严格多歌手校验
    expect(artistsLooseMatch("G.E.M.邓紫棋&Eric周兴哲", "G.E.M. 邓紫棋")).toBe(false);
    expect(artistsLooseMatch("G.E.M.邓紫棋&Eric周兴哲", "G.E.M. 邓紫棋、Eric周兴哲")).toBe(true);
    expect(
      checkAudioTagIdentity({ title: "别勉强", artist: "G.E.M.邓紫棋&Eric周兴哲" }, { title: "别勉强", artist: "G.E.M. 邓紫棋" }).ok,
    ).toBe(false);
  });

  it("繁简统一:歌手 token 统一转简体后比较", () => {
    expect(artistTokens("周杰倫")).toEqual(["周杰伦"]);
    expect(artistsLooseMatch("周杰伦", "周杰倫")).toBe(true);
    expect(artistsLooseMatch("張學友", "张学友")).toBe(true);
  });
});

describe("checkAudioTagIdentity:标题+歌手强校验,专辑不强制,缺标签放行", () => {
  it("标题矛盾 ⇒ reason=title", () => {
    const r = checkAudioTagIdentity(
      { title: "不潮不用花钱", artist: "林俊杰" },
      { title: "未知", artist: "容祖儿" },
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
    expect(r.expected).toBe("不潮不用花钱");
    expect(r.actual).toBe("未知");
  });

  it("标题一致、歌手矛盾 ⇒ reason=artist", () => {
    const r = checkAudioTagIdentity({ title: "未知", artist: "林俊杰" }, { title: "未知", artist: "容祖儿" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("artist");
    expect(r.expected).toBe("林俊杰");
    expect(r.actual).toBe("容祖儿");
  });

  it("标题带说明性括号、标签只有主标题 ⇒ 通过", () => {
    const r = checkAudioTagIdentity(
      { title: "不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）", artist: "林俊杰" },
      { title: "不潮不用花钱", artist: "林俊杰" },
    );
    expect(r.ok).toBe(true);
  });

  it("版本括号不一致 ⇒ 标题矛盾", () => {
    const r = checkAudioTagIdentity({ title: "夜曲 (Live)" }, { title: "夜曲" });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
  });

  it("缺标签 / 缺期望维度 ⇒ 放行", () => {
    expect(checkAudioTagIdentity({ title: "未知", artist: "容祖儿" }, {}).ok).toBe(true);
    expect(checkAudioTagIdentity({}, { title: "未知", artist: "容祖儿" }).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "", artist: "容祖儿" }, { title: "未知", artist: "容祖儿" }).ok).toBe(true);
  });

  it("期望标题带版本标注但音频无标题标签 ⇒ 判死(fail-closed)；普通标题仍放行", () => {
    const live = checkAudioTagIdentity({ title: "Forever Love (Live)", artist: "王力宏" }, {});
    expect(live.ok).toBe(false);
    expect(live.reason).toBe("title");
    expect(live.expected).toBe("Forever Love (Live)");
    expect(live.actual).toBe("");
    // 仅有歌手标签、无标题标签，同样无法确认版本 ⇒ 判死
    expect(checkAudioTagIdentity({ title: "Forever Love (Live)", artist: "王力宏" }, { artist: "王力宏" }).ok).toBe(false);
    // 破折号后缀 Remix 同样算版本标注
    expect(checkAudioTagIdentity({ title: "Heartlines - Cheat Codes Remix", artist: "BROODS" }, {}).ok).toBe(false);
    // 普通标题(含说明性括号/歌名含乐器词)无标签仍按原策略放行
    expect(checkAudioTagIdentity({ title: "Forever Love", artist: "王力宏" }, {}).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "小步舞曲(电影《蓝色大门》插曲)", artist: "陈绮贞" }, {}).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "夜的钢琴曲四", artist: "石进" }, {}).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "加速度", artist: "瞿颖" }, {}).ok).toBe(true);
  });

  it("titleHasVersionMarker：版本标注识别与歌名误伤保护", () => {
    for (const s of [
      "岁月神偷（Live版）",
      "Forever Love (Live)",
      "踏雪 (DJ阿卓版)",
      "五百年沧海桑田 (DJRemix)",
      "Heartlines - Cheat Codes Remix",
      "蜜蜂 demo",
      "Hey! Baby - Single Version",
      "Temple 降调",
      "Always You-Slowed",
      "潘多拉パンドーラー-inst.",
      "小宇0.9x",
      "《Keep On Fighting》完整版",
      "越来越 现场版（老薛）",
      "偏偏喜欢你 (粤)",
      "ideal white (TVsize)",
      "某某 (v1)",
    ]) {
      expect(titleHasVersionMarker(s), s).toBe(true);
    }
    for (const s of [
      "",
      "风不温柔",
      "民谣在路上",
      "小步舞曲(电影《蓝色大门》插曲)",
      "夜的钢琴曲四",
      "加速度",
      "Radio",
      "Intro",
      "miss the good part.",
      "莫扎特--第三号小提琴协奏曲第三乐章",
      "Sonata No. 13 in B-flat Major for Piano, KV. 333 (315c):III. Allegretto grazioso",
      "落日微醺",
      "某某 (Explicit)",
    ]) {
      expect(titleHasVersionMarker(s), s).toBe(false);
    }
  });

  it("专辑不强制:专辑不同不影响通过", () => {
    const r = checkAudioTagIdentity(
      { title: "未知", artist: "容祖儿", album: "Joey" },
      { title: "未知", artist: "容祖儿", album: "另一个专辑" },
    );
    expect(r.ok).toBe(true);
  });

  it("繁简同歌异体:标题/歌手统一简体后通过", () => {
    const r = checkAudioTagIdentity(
      { title: "說好不哭", artist: "周杰倫" },
      { title: "说好不哭", artist: "周杰伦" },
    );
    expect(r.ok).toBe(true);
  });
});

describe("多歌手标签合并 / GBK 乱码修复 / 标签标题装饰（2026-12-26 验证修复）", () => {
  it("fullTagArtist:优先合并 common.artists(ID3v2 以 / 分隔被拆开的多歌手)", () => {
    expect(fullTagArtist({ artist: "指尖笑", artists: ["指尖笑", "DJ鹏"] })).toBe("指尖笑、DJ鹏");
    expect(fullTagArtist({ artist: "周杰伦", artists: ["周杰伦", "张惠妹"] })).toBe("周杰伦、张惠妹");
    expect(fullTagArtist({ artist: "林俊杰" })).toBe("林俊杰");
    expect(fullTagArtist({ artist: "", artists: [] })).toBe("");
    expect(fullTagArtist(undefined)).toBe("");
  });

  it("checkAudioTagIdentity:标签截断为第一位歌手时按 artists 合并后通过", () => {
    const r = checkAudioTagIdentity(
      { title: "有点甜", artist: "指尖笑、DJ鹏" },
      { title: "有点甜", artist: "指尖笑、DJ鹏" },
    );
    expect(r.ok).toBe(true);
    // 合并后仍缺期望歌手 ⇒ 维持严格判死
    expect(
      checkAudioTagIdentity({ title: "有点甜", artist: "指尖笑、DJ鹏、第三人" }, { title: "有点甜", artist: "指尖笑、DJ鹏" }).ok,
    ).toBe(false);
  });

  it("inspectAudioIdentityBuffer:common.artists 合并后比对(不再因 common.artist 截断误杀)", async () => {
    mm.title = "有点甜";
    mm.artist = "指尖笑";
    mm.artists = ["指尖笑", "DJ鹏"];
    mm.duration = 200;
    const r = await inspectAudioIdentityBuffer(buf1024, { title: "有点甜", artist: "指尖笑、DJ鹏", durationSec: 200 });
    expect(r.ok).toBe(true);
  });

  it("recoverGbkMojibake:GBK 字节被按 Latin-1 解码的中文标签恢复；正常西文不误改", () => {
    expect(recoverGbkMojibake("µÚÒ»¿Î")).toBe("第一课");
    expect(recoverGbkMojibake("Ê®Äê")).toBe("十年");
    expect(recoverGbkMojibake("Ãµ×Ó")).toBe("玫子");
    expect(recoverGbkMojibake("Åí¼Ñ»Û")).toBe("彭佳慧");
    expect(recoverGbkMojibake("ÏëÄãÏëµ½ÃÎÀïÍ·")).toBe("想你想到梦里头");
    // GBK 里的日文假名（の/な/か）同样按 CJK 计入，不能因汉字占比低而放弃恢复
    expect(recoverGbkMojibake("Áý¤Î¤Ê¤«")).toBe("笼のなか");
    expect(recoverGbkMojibake("Björk")).toBe("Björk");
    expect(recoverGbkMojibake("Café")).toBe("Café");
    expect(recoverGbkMojibake("第一课")).toBe("第一课");
    expect(recoverGbkMojibake("")).toBe("");
  });

  it("titlesLooseEqual/checkAudioTagIdentity:GBK 乱码标签恢复后与期望一致 ⇒ 通过", () => {
    expect(titlesLooseEqual("第一课", "µÚÒ»¿Î")).toBe(true);
    expect(titlesLooseEqual("十年", "Ê®Äê")).toBe(true);
    const r = checkAudioTagIdentity({ title: "十年", artist: "陈奕迅" }, { title: "Ê®Äê", artist: "³ÂÞÈÑ¸" });
    expect(r.ok).toBe(true);
  });

  it("tagTitleVariants:剥离曲目号/歌手名/原唱等标注，但内容部分不放宽", () => {
    expect(tagTitleVariants("05_当一切结束时请再次喊醒我")).toContain("当一切结束时请再次喊醒我");
    expect(tagTitleVariants("02 A Secluded Path")).toContain("A Secluded Path");
    expect(tagTitleVariants("08-误入东南亚迷幻之地-7Revive", "7Revive", "7Revive")).toContain("误入东南亚迷幻之地");
    expect(tagTitleVariants("李浩丞-旧时光-原唱", "老李民谣（李浩丞）", "李浩丞")).toContain("旧时光");
    expect(tagTitleVariants("沙娅《悲爱》", "沙娅", "沙娅")).toContain("悲爱");
    expect(tagTitleVariants("Drive - Runyu and Trinidad", "钱润玉Runyu、Trinidad Cardona", "钱润玉、Trinidad Cardona")).toContain("Drive");
    // 《》外不是歌手名/曲目号 ⇒ 不提取，避免把无关标题放过
    expect(tagTitleVariants("《大乘天》曲作者的感恩吟唱", "程池", "程池")).not.toContain("大乘天");
    // 单字符 token 不能把普通内容段误判为歌手名（"Love" 不含单字符 token 的包含匹配）
    expect(tagTitleVariants("Love - G.E.M.", "夜曲", "G.E.M.")).not.toContain("夜曲");
    // 歌手名段里还夹带版本词（钢琴版）⇒ 不是纯歌手标注，不能整段剥离
    expect(tagTitleVariants("后会无期-文武贝钢琴版", "后会无期", "文武贝")).not.toContain("后会无期");
    expect(
      checkAudioTagIdentity({ title: "后会无期", artist: "文武贝" }, { title: "后会无期-文武贝钢琴版", artist: "文武贝" }).ok,
    ).toBe(false);
  });

  it("checkAudioTagIdentity:标签标题带曲目号/歌手名前缀时通过；内容不同仍判死", () => {
    expect(checkAudioTagIdentity({ title: "旧时光", artist: "老李民谣（李浩丞）" }, { title: "李浩丞-旧时光-原唱", artist: "李浩丞" }).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "误入东南亚迷幻之地", artist: "7Revive" }, { title: "08-误入东南亚迷幻之地-7Revive", artist: "7Revive" }).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "悲爱", artist: "沙娅" }, { title: "沙娅《悲爱》", artist: "沙娅" }).ok).toBe(true);
    expect(checkAudioTagIdentity({ title: "Drive (feat. Trinidad Cardona)", artist: "钱润玉Runyu、Trinidad Cardona" }, { title: "Drive - Runyu and Trinidad", artist: "钱润玉、Trinidad Cardona" }).ok).toBe(true);
    // 反例：曲目号/歌手名剥离后内容不同，不能放过
    expect(checkAudioTagIdentity({ title: "夜曲", artist: "周杰伦" }, { title: "晴天-周杰伦", artist: "周杰伦" }).ok).toBe(false);
    expect(checkAudioTagIdentity({ title: "夜曲", artist: "周杰伦" }, { title: "05_晴天", artist: "周杰伦" }).ok).toBe(false);
  });
});

const buf1024 = Buffer.alloc(1024);

describe("时长容差(双向)", () => {
  it("默认容差 3 秒;边界等于容差放过、超过判死;无有效值不可判", () => {
    expect(AUDIO_IDENTITY_DURATION_TOLERANCE_SEC).toBe(3);
    expect(durationBeyondTolerance(200, 197, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 203, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 196.9, 3)).toBe(true);
    expect(durationBeyondTolerance(200, 203.1, 3)).toBe(true);
    expect(durationBeyondTolerance(0, 200, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 0, 3)).toBe(false);
    expect(durationBeyondTolerance(200, 100, 5)).toBe(true); // 容差可配置
  });
});

describe("inspectAudioIdentityBuffer(整曲字节统一身份检查)", () => {
  const buf = Buffer.alloc(1024);

  it("标签矛盾 ⇒ ok=false(标题/歌手)", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("title");
    expect(r.actual).toBe("未知");
  });

  it("歌手矛盾但标题一致 ⇒ ok=false reason=artist", async () => {
    mm.title = "不潮不用花钱";
    mm.artist = "容祖儿";
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("artist");
  });

  it("时长超容差(偏短或偏长)⇒ ok=false reason=duration", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    // 期望 233 的容差 ±3:实际 229 / 237 都判死
    mm.duration = 229;
    const short = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(short.ok).toBe(false);
    expect(short.reason).toBe("duration");
    expect(short.actualSec).toBe(229);
    mm.duration = 237;
    const long = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(long.ok).toBe(false);
    expect(long.reason).toBe("duration");
  });

  it("时长在容差内 / 标签一致 ⇒ ok=true 并带 actualSec", async () => {
    mm.title = "未知";
    mm.artist = "容祖儿";
    mm.duration = 235.5; // 差 2.5 ≤ 3
    const r = await inspectAudioIdentityBuffer(buf, { title: "未知", artist: "容祖儿", durationSec: 233 });
    expect(r.ok).toBe(true);
    expect(r.actualSec).toBe(235.5);
  });

  it("自定义容差 opts.durationToleranceSec 生效", async () => {
    mm.duration = 226; // 差 7
    const strict = await inspectAudioIdentityBuffer(buf, { durationSec: 233 }, { durationToleranceSec: 3 });
    expect(strict.ok).toBe(false);
    const loose = await inspectAudioIdentityBuffer(buf, { durationSec: 233 }, { durationToleranceSec: 8 });
    expect(loose.ok).toBe(true);
  });

  it("parseBuffer 解析失败 ⇒ 保守放行(unknown)", async () => {
    mm.fail = true;
    const r = await inspectAudioIdentityBuffer(buf, { title: "不潮不用花钱", artist: "林俊杰", durationSec: 233 });
    expect(r).toEqual({ ok: true, unknown: true });
  });

  it("无标签无期望时长 ⇒ 放行", async () => {
    const r = await inspectAudioIdentityBuffer(buf, {});
    expect(r.ok).toBe(true);
  });
});
