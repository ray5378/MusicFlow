#!/usr/bin/env node
// ==================== 标签写入 + 标签修复链路守卫 ====================
//
// 本脚本锁的是「下载期写标签」与「标签修复」两条写入链路的**静默失效契约**。
// 这些契约的共同点是：断了不报错、不会让任何既有动态用例变红，只会悄悄产出脏数据、
// 丢数据或让候选池永不收敛 —— 只有在用户发现「封面没了 / 碟号是垃圾值 / 待修复永远不降」
// 时才暴露。故逐条用源码级断言钉死。
//
// 十四条规则：
//   R1 碟号纪律：成品文件**不写也不留** DISCNUMBER/DISCTOTAL。tagWriter 必须显式
//       清空继承来的碟号（`-metadata disc=`），且**不得**写入任何碟号值。
//   R2 保留内嵌封面：标签修复路径 keepSourceCover **恒为 true**；下载路径按 embedCover 判定。
//       否则「只补 genre/track」的重写会把源文件已有封面静默丢掉（2026-10-17 240 实测）。
//   R3 中文字形统一：provider 文本字段的简繁转换必须收敛到 tagWriter.applyTagsVariant
//       唯一实现，且下载期与修复期两条路径都真的调用它（默认简体）。
//   R4 终态不可得：真缺标签但各来源都拿不到的歌必须落 outcome='unobtainable' 标记（带 30 天
//       TTL 自愈），否则候选池永不收敛（实测 96% 未命中、池子无限膨胀）。
//   R5 待修口径：pending 必须 = 下载根内 DB 预筛「缺专辑/封面/歌词/歌名/歌手」集合。
//       2026-11-12 起标记不再阻止重试（终态不可得 30 天 TTL 自愈），故**不剔除**已标记：
//       剔除会让界面「待修复」小于实际处理量，与已修复数对不上。
//   R6 写入安全：容器白名单 + 原子写（tagtmp → rename，绝不原地覆盖）+ mp3 写 ID3v2.3。
//   R7 QQ 搜索端点：必须用 search_for_qq_cp（client_search_cp 在 240 生产恒 500、体 0 字节）。
//   R8 QQ 限流：基础间隔 1.2s + 300~800ms 随机抖动（防同出口 IP 高频被封）。
//   R9 风格来源：genre 必须取自 info.genre.content[].value（可读名），不得取 track_info.genre（数字码）。
//   R10 时长单位：统一为**秒**；网易云给毫秒必须 /1000 换算，否则时长闸门恒失败、拿不到封面/元数据。
//   R11 断点续跑：一轮全量扫可跑数小时，快照必须落 settings（ACTIVE_RUN_KEY）——含 pendingIds/
//       candidateIds/stopped/phase/currentFsPath；进程被杀/主动停止后从快照接着跑（不重头扫），
//       正常跑完清快照；sweep 的 scan/repair 两个循环头都要有停止检查，且**不得**把待处理清单整段清空。
//   R12 立刻停止：stopTagRepair 只置 stopRequested 标志、把快照 stopped 落盘、清半成品 tagtmp、
//       顺延 LAST_RUN_KEY（D2），**不等**本轮真正结束（不得 async/await 整轮）；另暴露 isTagRepairStopping。
//   R13 comment 双口径：下载期 comment 必须同时写「声明音质」（平台声明）与「源实测音质」
//       （转码前源探针 probed，与品质分流判据同一份），且不得退回只写声明的单口径旧写法。
//   R14 QQ 节流队列可复位：模块级全局 qqNextAt/qqTail 必须暴露 __resetTagProviderQueue，
//       且单测每个用例前复位 —— 否则假时钟用例会丢弃在途排队、永久卡死后续所有 QQ 请求
//       （2026-10-19 CI 实测单文件 805s、38 个用例各超时 20s，只在 shuffle 某顺序下偶发）。
//
// 零依赖 node 脚本（与 check-dead-song-purge.mjs 同款，共用 strip-comments），挂 ci.yml 守卫 job。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const TAGWRITER = "backend/src/services/fetch/tagWriter.ts";
const TAGREPAIR = "backend/src/services/fetch/tagRepair.ts";
const MARKER = "backend/src/services/fetch/tagRepairMarker.ts";
const ORCH = "backend/src/services/fetch/orchestrator.ts";
const CONFIG = "backend/src/services/fetch/config.ts";
const ROUTES = "backend/src/routes/api/fetch.ts";
const TAGPROVIDER = "backend/src/services/plugin/tagProvider.ts";
const TAGPROVIDER_TEST = "backend/tests/plugins/tagProvider.test.ts";
const ARTISTINFO = "backend/src/services/plugin/artistInfo.ts";
const ZH = "frontend/src/locales/zh-CN.json";
const EN = "frontend/src/locales/en-US.json";

const errors = [];
let checks = 0;

function textOf(rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    errors.push(`缺少文件：${rel}`);
    return "";
  }
  return readFileSync(abs, "utf8");
}

/** 只取**有效代码行**（剔除注释、去首尾空白、丢空行）—— 注释里提到符号不算接线。 */
function liveLines(text) {
  return stripComments(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** 断言：某个文件的有效代码行里**至少有一行**匹配 re。 */
function mustMatch(rel, re, why) {
  checks += 1;
  const text = textOf(rel);
  if (!text) return;
  if (!liveLines(text).some((l) => re.test(l))) errors.push(`${rel}: ${why}`);
}

/** 断言：某个文件的有效代码行里**没有任何一行**匹配 re。 */
function mustNotMatch(rel, re, why) {
  checks += 1;
  const text = textOf(rel);
  if (!text) return;
  const hit = liveLines(text).find((l) => re.test(l));
  if (hit) errors.push(`${rel}: ${why} —— 命中: ${hit.slice(0, 120)}`);
}

/** 原样子串（用于 JSON 文案这类没有注释概念的文件）。 */
function mustHave(rel, needle, why) {
  checks += 1;
  const text = textOf(rel);
  if (!text) return;
  if (!text.includes(needle)) errors.push(`${rel}: ${why}`);
}

// ---------- R1 碟号纪律 ----------
mustMatch(
  TAGWRITER,
  /args\.push\("-metadata", "disc="\);/,
  "必须显式清空继承来的碟号（-metadata disc=），否则成品会带回源文件的垃圾碟号（如实测 240 的 DISCNUMBER=18439392929）",
);
mustNotMatch(
  TAGWRITER,
  /disc=\$\{/,
  "不得写入任何碟号值（碟号纪律：成品不写也不留 DISCNUMBER/DISCTOTAL）",
);
mustMatch(
  TAGWRITER,
  /export const TAGGABLE_CONTAINERS = new Set\(\["mp3", "flac", "m4a", "mp4", "ogg", "opus"\]\);/,
  "容器白名单必须仍是 mp3/flac/m4a/mp4/ogg/opus（改动会静默放弃/误写标签）",
);

// ---------- R2 保留内嵌封面 ----------
mustMatch(
  TAGWRITER,
  /keepSourceCover\?: boolean/,
  "buildTagArgs 必须保留 keepSourceCover 开关（源封面保留的开关键）",
);
mustMatch(
  TAGWRITER,
  /"-map", "0:v\?"/,
  "不给新封面但保留源封面时，必须带可选映射 `-map 0:v?`（否则只映射 0:a 会静默丢弃已有内嵌封面）",
);
mustMatch(
  TAGREPAIR,
  /writeTags\(fsPath, tags, \{ keepSourceCover: true \}\)/,
  "标签修复写入必须恒 keepSourceCover=true（补 genre/track 等缺失标签的重写绝不能丢封面，2026-10-17 实测）",
);
mustMatch(
  ORCH,
  /deps\.writeTags\(cachePath, tags, \{ keepSourceCover: cfg\.embedCover !== false \}\)/,
  "下载期写入必须在「不换封面」时按 embedCover 保留源封面",
);

// ---------- R3 中文字形统一（两条写入路径） ----------
mustMatch(
  TAGWRITER,
  /export function applyTagsVariant\(tags: SongTags, variant: ChineseVariant \| undefined\): void \{/,
  "简繁字形转换必须收敛到 applyTagsVariant 唯一实现（下载期/修复期共用，避免两边漂移）",
);
mustMatch(
  TAGREPAIR,
  /applyTagsVariant\(tags, currentFetchConfig\(\)\.chineseVariant\)/,
  "标签修复写盘前必须调用 applyTagsVariant（否则修复写入的文本可能透出繁体）",
);
mustMatch(
  ORCH,
  /applyTagsVariant\(tags, cfg\.chineseVariant\)/,
  "下载期写盘前必须调用 applyTagsVariant（两条写入路径口径必须一致）",
);
mustMatch(CONFIG, /chineseVariant: "simplified",/, "默认字形必须是简体（simplified）");
mustMatch(
  ROUTES,
  /chineseVariant !== "traditional"/,
  "配置 PUT 必须钳制 chineseVariant 只能取 simplified/traditional",
);

// ---------- R4 终态不可得 ----------
mustMatch(
  TAGREPAIR,
  /markTagRepairDone\(fsPath, srcId \?\? "tag-repair", platformId, "unobtainable"\)/,
  "真缺但各来源都拿不到的歌必须落 outcome='unobtainable' 标记（否则候选池永不收敛、无限重扫）",
);
mustMatch(
  TAGREPAIR,
  /markTagRepairDone\(fsPath, srcId \?\? "tag-repair", platformId\);/,
  "真正写入修复后必须落完成标记（否则修过的歌下轮仍被当候选重扫）",
);
mustMatch(
  MARKER,
  /const UNOBTAINABLE_TTL_MS = 30 \* 24 \* 3_600_000;/,
  "终态不可得标记必须带 30 天 TTL（防断网/平台抽风把整库永久标记且可自愈）",
);
mustMatch(
  MARKER,
  /Date\.now\(\) - at > UNOBTAINABLE_TTL_MS/,
  "unobtainable 标记命中判定必须真的应用 TTL（超期放行重探）",
);
mustMatch(
  MARKER,
  /export function getTagRepairUnobtainableCount\(\): number \{/,
  "必须提供终态不可得计数（供管理端展示）",
);
mustMatch(
  ORCH,
  /if \(builtinTagSrc\) markTagRepairDone\(fr\.finalPath, builtinTagSrc\);/,
  "下载期由内置来源插件打标签后必须落完成标记（否则修复期重复跑一遍相同的取值）",
);

// ---------- R5 待修口径（预筛 − 已标记） ----------
mustMatch(
  MARKER,
  /export function getTagRepairMarkedPaths\(\): string\[\] \{/,
  "必须提供「全部已落标记 fs_path」读取（pending 口径的唯一数据源，纯 DB 不 stat）",
);
mustMatch(
  TAGREPAIR,
  /const pending = selectMediaMissingRows\(\)\.filter\(\(r\) => \{/,
  "pending 必须来自 DB 预筛 selectMediaMissingRows（缺专辑/封面/歌词/歌名/歌手）",
);
mustMatch(
  TAGREPAIR,
  /return Boolean\(fsPath && inDownloadRoots\(fsPath, cfg\) && !terminal\.has\(fsPath\)\);/,
  "pending 必须按下载根目录过滤并剔除终态不可得（范围外 / 已判死的不计入待修，否则数字永远降不下来）",
);
mustMatch(
  TAGREPAIR,
  /const terminal = new Set\(getTagRepairTerminalPaths\(\)\);/,
  "pending 剔除必须来自 DB-only 的终态全集（getTagRepairTerminalPaths：unobtainable + TTL）",
);
mustMatch(
  MARKER,
  /export function getTagRepairTerminalPaths\(\): string\[\] \{/,
  "必须提供「终态不可得 fs_path」批量读取（pending 口径的数据源，纯 DB 不 stat）",
);

// ---------- R5b 终态收敛（2026-11-15）：判死的歌不再每轮重探 ----------
// 值：215 首判死歌每轮白跑 21 分钟、白打平台 215 次，待修数永远压不下去。
mustMatch(
  MARKER,
  /export function isTagRepairTerminal\(fsPath: string\): boolean \{/,
  "必须提供逐首终态判定（unobtainable + 文件未变 + 30 天 TTL）",
);
mustMatch(
  MARKER,
  /if \(String\(row\.outcome \?\? ""\) !== "unobtainable"\) return false;/,
  "终态判定只认 unobtainable ——「已达标(fixed)」标记不得阻止重扫（文件可能又缺别的维度）",
);
mustMatch(
  TAGREPAIR,
  /if \(!force && isTagRepairTerminal\(fsPath\)\) \{/,
  "常规扫候选必须跳过终态不可得（force=管理端强制重试时可绕过）",
);
mustMatch(
  TAGREPAIR,
  /const embedded = terminal \? null : await probeEmbedded\(fsPath\);/,
  "全量扫必须先判终态再探针（判死的歌不做文件头精探）",
);
// 封面回写：内嵌已有封面必须在**探针后无条件**回写专辑行，不能只在「写标签成功」后回写
// （只缺歌词且各来源都拿不到时会提前 return，回写被整段跳过 → 每轮又被当「缺封面」重选）。
mustMatch(
  TAGREPAIR,
  /if \(embedded\.cover\) await syncAlbumCoverFromEmbedded\(fsPath, row\.album_id\);/,
  "内嵌已有封面必须在探针后无条件回写 albums.cover_art（否则 unobtainable 提前 return 会把回写整个跳过）",
);

// ---------- R6 写入安全 ----------
mustMatch(TAGWRITER, /renameSync\(tmp, target\);/, "标签写入必须原子替换（tagtmp → rename，绝不原地覆盖）");
mustMatch(TAGWRITER, /tmpPathFor\(target, "tagtmp"\)/, "必须写临时文件再替换，失败时原文件字节/mtime 不动");
mustMatch(TAGWRITER, /"-id3v2_version", "3"/, "mp3 必须写 ID3v2.3（缺省 ID3v2.4 部分车机/DLNA 读不出）");

// ---------- R7 QQ 搜索端点 ----------
mustMatch(
  TAGPROVIDER,
  /c\.y\.qq\.com\/soso\/fcgi-bin\/search_for_qq_cp/,
  "QQ 搜索必须用真搜索端点 search_for_qq_cp",
);
mustNotMatch(
  TAGPROVIDER,
  /client_search_cp/,
  "不得退回 client_search_cp（240 生产实测恒 HTTP 500、响应体 0 字节，导致 QQ 侧 0 候选、未获取率虚高）",
);
mustNotMatch(
  ARTISTINFO,
  /client_search_cp/,
  "歌手信息链路同样不得使用 client_search_cp（同族 search_for_qq_cp 才 200）",
);

// ---------- R8 QQ 限流 ----------
mustMatch(
  TAGPROVIDER,
  /MF_QQ_MIN_GAP_MS \?\? 1200/,
  "QQ 侧全局最小间隔必须默认 1.2s（防同出口 IP 高频被风控封禁）",
);
mustMatch(
  TAGPROVIDER,
  /300 \+ Math\.random\(\) \* 500/,
  "QQ 限流必须叠加 300~800ms 随机抖动（固定间隔仍可能触发风控）",
);

// ---------- R14 QQ 节流队列可复位（测试隔离，防 CI 假红） ----------
// QQ 节流队列是模块级全局（qqNextAt/qqTail）。一旦某个用例切假时钟再切回，队列里排队中的
// `setTimeout` 会随假时钟被丢弃 → `qqTail` 永不 settle → 该测试文件后续**所有** QQ 请求
// 全部卡死（2026-10-19 CI 实测：单文件 66 个用例中 38 个各超时 20s、文件耗时 805s，
// 把 15 分钟的覆盖率门禁作业拖红，且只在 sequence.shuffle 的某一种顺序下偶发）。
// 这条契约同样是**静默失效**：删掉复位后单测在多数顺序下仍全绿，只有在 CI 打乱到
// 「限流用例紧跟超时用例」时才红，故必须静态钉死。
mustMatch(
  TAGPROVIDER,
  /export function __resetTagProviderQueue\(\): void \{/,
  "必须导出 __resetTagProviderQueue（测试用队列复位入口）",
);
mustMatch(
  TAGPROVIDER,
  /^qqNextAt = 0;$/,
  "__resetTagProviderQueue 必须把 qqNextAt 清零（否则后续用例仍要补等上一次限流间隔）",
);
mustMatch(
  TAGPROVIDER,
  /^qqTail = Promise\.resolve\(\);$/,
  "__resetTagProviderQueue 必须把 qqTail 置回已解决（否则残留的在途排队会永久卡死后续请求）",
);
mustMatch(
  TAGPROVIDER_TEST,
  /__resetTagProviderQueue\(\);/,
  "tagProvider 单测必须每个用例前复位 QQ 队列（与 memo 复位同理，消除跨用例共享状态）",
);

// ---------- R9 风格来源 ----------
mustMatch(
  TAGPROVIDER,
  /info\?\.genre\?\.content/,
  "genre 必须取自与 track_info 同级的 info.genre.content[].value（可读风格名）",
);
mustMatch(
  TAGPROVIDER,
  /const genre = pickGenre\(detail\?\.info\);/,
  "QQ 详情必须经 pickGenre(info) 取值（不得改用 track_info.genre 的数字码）",
);

// ---------- R10 时长单位（统一秒） ----------
mustMatch(
  TAGPROVIDER,
  /const dtMs = Number\(s\?\.dt \?\? s\?\.duration\) \|\| 0;/,
  "网易云时长原值是毫秒（dt/duration），必须先取原值再统一换算",
);
mustMatch(
  TAGPROVIDER,
  /durationSec: Math\.round\(dtMs \/ 1000\),/,
  "网易云给的是毫秒，必须 /1000 换算成秒（否则时长闸门恒失败 → 拿不到封面/元数据）",
);
mustMatch(
  TAGPROVIDER,
  /function durationOk\(songDurationSec: number \| null \| undefined, intervalSec: any/,
  "时长一致性判定必须以「秒」为入参（旧实现误当毫秒 /1000，差两个数量级）",
);
mustMatch(
  TAGPROVIDER,
  /const platforms: TagPlatform\[\] = \["qq", "netease", "kugou", "kuwo"\];/,
  "平台优先级必须 QQ 在前（网易云/酷狗/酷我依次兜底）",
);

// ---------- R11 断点续跑（快照落盘 + 停止/被杀后接着跑） ----------
// 一轮全量扫动辄数千首、可跑数小时：若只靠内存态，进程被杀/用户点停止就丢全部进度，
// 候选池只能重头再扫一遍。故快照必须持久化到 settings（ACTIVE_RUN_KEY），正常跑完再清掉。
mustMatch(
  TAGREPAIR,
  /export const ACTIVE_RUN_KEY = "fetch\.tagrepair\.activeRun";/,
  "必须有进行中一轮的快照 key ACTIVE_RUN_KEY=fetch.tagrepair.activeRun（进程重启不丢进度）",
);
mustMatch(
  TAGREPAIR,
  /export const TAG_REPAIR_RESUME_DELAY_MS = 60_000;/,
  "必须有 boot 恢复续跑的延迟常量 TAG_REPAIR_RESUME_DELAY_MS（避开启动瞬间 CPU/IO 抢跑）",
);
mustMatch(
  TAGREPAIR,
  /export interface TagRepairRunSnapshot \{/,
  "必须有快照结构 TagRepairRunSnapshot（断点续跑的数据载体）",
);
mustMatch(
  TAGREPAIR,
  /phase: "scan" \| "repair";/,
  "快照必须记录 phase（scan/repair），续跑才知道从哪一阶段接着跑",
);
mustMatch(
  TAGREPAIR,
  /pendingIds: string\[\];/,
  "快照必须记录 pendingIds（当前阶段待处理清单，缺了就没法续跑）",
);
mustMatch(
  TAGREPAIR,
  /candidateIds: string\[\];/,
  "快照必须记录 candidateIds（scan 命中候选，scan 结束才整体转入 pendingIds）",
);
mustMatch(
  TAGREPAIR,
  /currentFsPath: string \| null;/,
  "快照必须记录 currentFsPath（停止/启动时据此清理遗留的半成品 tagtmp）",
);
mustMatch(
  TAGREPAIR,
  /stopped: boolean;/,
  "快照必须记录 stopped（区分「主动停止」不自动复活 / 进程被杀可续跑）",
);
mustMatch(
  TAGREPAIR,
  /function loadActiveRun\(\): TagRepairRunSnapshot \| null \{/,
  "必须有快照读取 loadActiveRun（boot 恢复与查询空闲时从 settings 回读）",
);
mustMatch(
  TAGREPAIR,
  /function saveActiveRun\(snap: TagRepairRunSnapshot\): void \{/,
  "必须有快照落盘 saveActiveRun（checkpoint 的唯一写入口）",
);
mustMatch(
  TAGREPAIR,
  /function clearActiveRun\(\): void \{/,
  "必须有快照清除 clearActiveRun（正常跑完/主动停止复活判定后清）",
);
mustMatch(
  TAGREPAIR,
  /function checkpoint\(force = false\): void \{/,
  "必须有 checkpoint（每 N 首/每 30s 节流落盘，force 立即落），否则进度只在内存、被杀即丢",
);
mustMatch(
  TAGREPAIR,
  /export function resumeInterruptedTagRepair\(\): \{ resumed: boolean; mode\?: TagRepairMode \} \{/,
  "必须有 boot 续跑入口 resumeInterruptedTagRepair（进程重启后从快照接着跑，不重头扫）",
);
mustMatch(
  TAGREPAIR,
  /export function getTagRepairActiveRun\(\): TagRepairRunSnapshot \| null \{/,
  "必须暴露进行中快照 getTagRepairActiveRun（供 API/UI 展示中途进度）",
);
mustMatch(
  TAGREPAIR,
  /export function hasResumableActiveRun\(\): boolean \{/,
  "必须暴露 hasResumableActiveRun（调度 tick 防抢跑：有可续跑快照就跳过定时兜底、避免重复劳动）",
);
mustMatch(
  TAGREPAIR,
  /clearActiveRun\(\);/,
  "正常跑完必须清快照（clearActiveRun()），否则下次 boot/查询会误判为「有一轮可续跑」并重复起跑",
);
mustMatch(
  TAGREPAIR,
  /stopRequested = false;/,
  "runTagRepairOnce 的 finally 必须复位 stopRequested，否则一轮结束后 UI 的「停止中…」永久挂着",
);
// 停止检查必须覆盖 scan/repair 两个阶段（至少两处停止判断）。
// E2 后 repair 阶段改为并发池：scan 循环头仍是 `if (stopRequested) break;`，
// repair 池在取下一项前为 `if (stopRequested) return;`（协作式停止，不打断在途写入）。
// 两处缺一不可：漏掉 scan → 停止后仍扫完整段；漏掉 repair 池 → 停止后仍继续修后面的歌。
{
  checks += 1;
  const text = textOf(TAGREPAIR);
  if (text) {
    const hits = liveLines(text).filter((l) => /if \(stopRequested\) (?:break|return);/.test(l)).length;
    if (hits < 2) {
      errors.push(
        `${TAGREPAIR}: sweep 的 scan/repair 两个阶段都要有停止检查 \`if (stopRequested) break;\` / \`return;\`（至少 2 处），实测 ${hits} 处`,
      );
    }
  }
}
mustNotMatch(
  TAGREPAIR,
  /\.pendingIds = \[\];/,
  "不得把待处理清单整段清空（如停止/sweep 返回前 `pendingIds = []`）—— 那会丢弃未处理候选、让续跑变成重头再扫",
);
mustMatch(
  TAGREPAIR,
  /progress\.total = preserve \? progress\.checked \+ total : total;/,
  "续跑（preserve=true）时进度分母必须是「本段已处理 + 本阶段剩余」（progress.total = checked + total）——直接覆盖会让分母小于已处理数，进度提前冲到 100%、界面「待修复」（= total - checked）提前归零，而实际仍有候选在跑",
);
// 上一条件只保证「正确写法在位」，钉不死「又冒出一处错误覆盖」：若有人在别处补一句
// `progress.total = total;`（例如另起一条 resuming 分支），分母仍会被改成剩余数而不被察觉。
// 故用反向断言把旧实现本身钉死为非法（与上面的 mustMatch 形成双向锁定）。
mustNotMatch(
  TAGREPAIR,
  /progress\.total = total;/,
  "不得出现 `progress.total = total;` 的裸覆盖（续跑时 progress.checked 仍保留本段已处理计数，直接覆盖会让分母小于已处理数 → 进度提前 100%、「待修复」提前归零）",
);

// ---------- R12 立刻停止（仅置标志，不等整轮结束） ----------
mustMatch(
  TAGREPAIR,
  /export function stopTagRepair\(\): \{ requested: boolean; running: boolean \} \{/,
  "必须有立刻停止入口 stopTagRepair（返回 { requested, running }）",
);
mustMatch(
  TAGREPAIR,
  /if \(!repairing\) return \{ requested: false, running: false \};/,
  "stopTagRepair 未在跑时必须直接返回 { requested:false, running:false }（无事可停）",
);
mustMatch(
  TAGREPAIR,
  /stopRequested = true;/,
  "stopTagRepair 必须置 stopRequested=true（sweep 的循环头据此立刻退出）",
);
mustMatch(
  TAGREPAIR,
  /activeSnapshot\.stopped = true;/,
  "stopTagRepair 必须把快照 stopped 置真（供 boot 识别为「主动停止」不复活）",
);
mustMatch(
  TAGREPAIR,
  /saveActiveRun\(activeSnapshot\);/,
  "stopTagRepair 必须立刻落盘快照（不等 checkpoint 节流），否则停止态可能没落盘",
);
mustMatch(
  TAGREPAIR,
  /setSetting\(LAST_RUN_KEY, String\(Date\.now\(\)\)\);/,
  "stopTagRepair 必须推进 LAST_RUN_KEY（D2：顺延定时兜底扫，避免刚停又被定时拉起重扫同一轮）",
);
mustMatch(
  TAGREPAIR,
  /cleanupSnapshotTmpPaths\(activeSnapshot\)|cleanupTagTmp\(activeSnapshot\?\.currentFsPath/,
  "stopTagRepair 必须清理在写的半成品 tagtmp（cleanupTagTmp / cleanupSnapshotTmpPaths），否则留下坏文件",
);
mustMatch(
  TAGREPAIR,
  /export function isTagRepairStopping\(\): boolean \{/,
  "必须暴露 isTagRepairStopping（UI 据此显示「停止中…」）",
);
// 反向断言：stopTagRepair 是「仅置标志、不等本轮结束」的同步函数 —— 故不得被改成 async。
// （不能直接反断言 `await runTagRepairOnce`：调度器 tick 里合法地 await 了它。）
mustNotMatch(
  TAGREPAIR,
  /export async function stopTagRepair/,
  "stopTagRepair 必须同步返回（仅置标志、不等整轮结束）；改成 async 去 await 本轮跑完会让「停止」按钮卡到整轮结束",
);

// ---------- R13 comment 双口径（声明 + 源实测） ----------
// 2026-10-19 产品调定：下载期 comment 必须**同时**写「平台声明档位」与「下载后源实测档位」。
// 只写声明值会让「声明 mp3/128kbps、成品却落进无损目录」看起来像 bug（240 实测：酷狗把无损源
// 虚标成 mp3/128，源实测 flac/817 才是分流依据）。这条契约断了不报错、不会让任何动态用例变红，
// 只会让文件里的说明与实际不符 —— 故用「正向两条 + 反向一条」钉死，防止退回单口径。
mustMatch(
  ORCH,
  /声明音质:\$\{describeQuality\(cand\.declared\)\}/,
  "comment 必须保留「声明音质」口径（平台声明值：回答「平台说给了什么」）",
);
mustMatch(
  ORCH,
  /源实测音质:\$\{describeQuality\(probed\)\}/,
  "comment 必须补「源实测音质」口径，且实测值必须取转码前的**源探针** probed（与品质分流判据 isLosslessGradeSource 同一份），不得换成成品探针或 declared",
);
mustNotMatch(
  ORCH,
  /声明音质:\$\{describeQuality\(cand\.declared\)\} 取链时间/,
  "不得退回「只写声明音质」的单口径旧写法（声明与源实测并列才能自证「128K 为何落无损目录」）",
);

// ---------- 自检：守卫必须真的扫到了东西 ----------
if (checks < 65) {
  console.error(`✗ 守卫自身失效：只执行了 ${checks} 条检查 —— 扫描逻辑或文件路径约定已变，请先修守卫本身`);
  process.exit(1);
}

if (errors.length > 0) {
  console.error(`\n标签写入/修复链路守卫：发现问题（这些破坏全都静默且不可逆）（${errors.length} 处 / 共 ${checks} 条检查）:`);
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
console.log(`✅ 标签写入/修复链路守卫通过：${checks} 条检查（只认非注释行）—— 碟号纪律 / 保留内嵌封面 / 简繁统一 / 终态不可得 / 待修口径 / 原子写 / QQ 端点与限流 / 风格与时长单位 / 断点续跑 / 立刻停止 / comment 双口径 全部在位`);
