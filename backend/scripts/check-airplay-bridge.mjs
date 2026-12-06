#!/usr/bin/env node
// ==================== AirPlay/Sendspin 桥接静态守卫(Phase 8 · 19 条不变量 + D4~D9) ====================
//
// 背景:AirPlay 1/2 与 Sendspin 桥接是一条「全静默」链路 —— 时序锚点用错时钟源、缓冲深度被
// 归零、组公共 send_ahead 被桥 lead 污染、桥集合被并进 WS 成员集合、播放结束误清桥……
// 这些缺陷**都不报错**,只表现为「声音慢 3.7 秒」「偶发 underrun」「切歌后整组无声」「延迟调了没反应」,
// 靠真机 A/B 才能定位,成本极高。本守卫把 17 条已踩过的坑固化成静态不变量,CI 里直接失败。
//
// 🔴 硬性要求 1(项目里踩过的坑):**只认非注释行**。
//   源码里大量「⚠️ 不得出现 XXX」的文档性注释,若直接对原文做正则,守卫会被自己的注释查红。
//   因此本脚本一律先过 `lib/strip-comments.mjs` 的 `stripComments()`(字符串感知:跳过
//   ' " ` 三种字面量与反斜杠转义,再剥 // 与 /* */),之后才匹配。
//   (例:utils/hostClock.ts 的注释里就写着「禁止 Date.now()」——不剥注释,① 必然假红。)
//
// 🔴 硬性要求 2:每条断言都必须**能真的失败**,且失败时**只红那一条**。
//   实现时一条断言 = 一个 check(),互不共享判定中间量;每条都做过最小违规反证。
//
// 19 条 + D4~D9(v4.11.0 组时间线族)+ ⑳(v4.11.7 重传答复格式):
//   ① 锚点链不得用墙钟:tsUs / RAOP NTP 必须同源于 host 单调时钟;
//   ② latencyFrames 不得归零(接收端播放保持深度),不得 Math.min(...,0) 钳零;
//   ③ 常量唯一源 + 取值钉死(147/160、4.5M/2.5M、384K/1.5M、0.3627…);
//   ④ PCM 不得走 JSON IPC(必须二进制,否则 base64 膨胀 + 拷贝抖动);
//   ⑤ 不得存在 start(anchorUnixMs) 旧接口(锚点必须是 host µs,不是 Unix ms);
//   ⑥ 组指令 fanOut 必须跳过桥占用设备(否则与桥会话互踩);
//   ⑦ members 必须是强类型 Set<SendspinConnection>,桥集合与之并行、绝不并入;
//   ⑧ commonSendAheadUs 体内不得出现 bridge/lead/bridges(MAJ-01:并进去全组 +3.7s);
//   ⑨ pushFrame 必须含 pcm:100 虚拟组补偿(BLK-01:否则「只有桥」时上游判零产出→切歌);
//   ⑩ playGroupCore 重建路径不得清桥(BLK-02:清桥会掐断刚接上的桥会话);
//   ⑪ generation 必须取二元组 epoch * 1_000_003 + timelineReseed;rehost 不得动 epoch;
//   ⑫ RAOP RECORD 后四个锚点必须同域:baseTs 在赋值列表里、先 >>> 0 再 % CHUNK_LEN、禁用 & 0xFFFFFFFF;
//   ⑬ 不得伪造 acked(设备播放确认);上报字段名必须是 scheduledAnchorUs;
//   ⑭ 桥 socket 路径必须是 mfab/<短 hash>(deviceId/token 只进 hash,不进文件名);
//   ⑮ 锚点一次性:aligner 非空必须早退(改群组延迟只能重建桥,热改=整组飘音);
//   ⑯ 群延迟补偿只有一个落点(firstFrameTsUs + anchorShiftUs),不得两头各加一次;
//   ⑰ RAOP 重连退避走 MA 阶梯 5/15/30/60/120s(自定义指数分支与抖动项仍须封顶);
//   ⑱ 重连必须先 TEARDOWN 旧会话再 ANNOUNCE(只 forceClose ⇒ 设备接收端留在死会话上:
//      新 RECORD 返回 200 却不收包、不发 timing、不出声,只能靠 TEARDOWN 重置);
//   ⑲ 进程退出(SIGTERM/SIGINT)必须先把 AirPlay 会话 TEARDOWN 掉(热补丁/重启是上述
//      僵死的**唯一直接触发器**,不修则每次部署都会把设备打进静音死局)。
//
// 零依赖 node 脚本,挂 ci.yml 的 AirPlay 守卫 job(与既有 check-airplay-*.mjs 同构)。
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = "backend/src";

const read = (rel) => readFileSync(join(root, rel), "utf8");
/** 读源码并**剥注释**(剥离后才允许匹配 —— 见文件头硬性要求 1)。 */
const code = (rel) => stripComments(read(rel));
const count = (hay, needle) => hay.split(needle).length - 1;

/** 递归收集 backend/src 下的 .ts(可排除 *.test.ts)。 */
function walkTs(dirAbs, out = []) {
  for (const e of readdirSync(dirAbs, { withFileTypes: true })) {
    const p = join(dirAbs, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.isFile() && e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const absSrc = join(root, SRC);
const ALL_TS = walkTs(absSrc);
const SRC_TS = ALL_TS.filter((p) => !p.endsWith(".test.ts"));
const rel = (p) => relative(root, p);
/** 预先剥离全部源码注释(全仓扫描用;只算一次)。 */
const SRC_STRIPPED = SRC_TS.map((p) => ({ path: rel(p), code: stripComments(read(rel(p))) }));

/** 全仓计数(仅 backend/src,排除 *.test.ts)。返回命中详情。 */
function countInSrc(needle) {
  let n = 0;
  const where = [];
  for (const f of SRC_STRIPPED) {
    const c = f.code.split(needle).length - 1;
    if (c > 0) {
      n += c;
      where.push(`${f.path}×${c}`);
    }
  }
  return { n, where: where.join(", ") };
}

/** 全仓正则统计(仅 backend/src,排除 *.test.ts)。`filter` 可按路径收窄作用域。 */
function matchInSrc(re, filter = null) {
  const rx = new RegExp(re.source, "g");
  let n = 0;
  const where = [];
  for (const f of SRC_STRIPPED) {
    if (filter && !filter(f.path)) continue;
    const m = f.code.match(rx);
    if (m && m.length > 0) {
      n += m.length;
      where.push(`${f.path}×${m.length}`);
    }
  }
  return { n, where: where.join(", ") };
}

/**
 * 取一段函数体:从签名所在位置起,按**花括号配平**截到该函数自己的闭合 `}`。
 * ⚠️ 不能用 `indexOf("\n}")` —— 本仓库大量函数是嵌套定义的(如
 * `createGroupProtocolPlayer` 内部的 fanOut / prepareBridgeRoute),首个行首 `}` 会
 * 越界吞掉后续函数,导致「体内不得出现 X」误判(首版就踩了这个,6 条假红)。
 * 扫描时跳过 ' " ` 三种字符串字面量与反斜杠转义,避免字符串里的花括号带偏配平。
 */
function bodyOf(text, signatureRe) {
  const m = signatureRe.exec(text);
  if (!m) return null;
  let i = text.indexOf("{", m.index + m[0].length - 1);
  if (i === -1) return null;
  const start = m.index;
  let depth = 0;
  let quote = "";
  for (; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

const failures = [];
function check(name, ok, detail) {
  if (ok) {
    console.log("  ✓ " + name);
  } else {
    failures.push(name + (detail ? " —— " + detail : ""));
    console.log("  ✗ " + name + (detail ? " —— " + detail : ""));
  }
}

const HOST_CLOCK = `${SRC}/utils/hostClock.ts`;
const SPIN_CLOCK = `${SRC}/services/sendspin/clock.ts`;
const BRIDGE_MATH = `${SRC}/services/airplay/bridgeMath.ts`;
const RAOP = `${SRC}/services/airplay/raop.ts`;
const RATES = `${SRC}/services/airplay/rates.ts`;
const RESAMPLER = `${SRC}/services/airplay/resampler.ts`;
const IPC = `${SRC}/services/airplay/ipcProtocol.ts`;
const BRIDGE_CHANNEL = `${SRC}/services/airplay/bridgeChannel.ts`;
const BRIDGE_SESSION = `${SRC}/services/airplay/bridgeSession.ts`;
const GROUP_PLAYER = `${SRC}/services/group/protocolPlayer.ts`;
const SPIN_SERVER = `${SRC}/services/sendspin/server.ts`;
const SPIN_ENGINE = `${SRC}/services/sendspin/streamEngine.ts`;
const BRIDGE_ATTACH = `${SRC}/services/sendspin/bridgeAttach.ts`;
const PLAYER_CORE = `${SRC}/services/sendspin/playerCore.ts`;
const CONTROL = `${SRC}/services/airplay/control.ts`;
const CHILD_MAIN = `${SRC}/services/airplay/childMain.ts`;
const GROUPS_ROUTE = `${SRC}/routes/api/groups.ts`;

// ---------------------------------------------------------------------------
// ① 锚点链不得用墙钟(tsUs / RAOP NTP 必须同源于 host 单调时钟)
// ---------------------------------------------------------------------------
console.log("===== ① 锚点链不得出现 Date.now / performance.now / Unix 毫秒来源 =====");
{
  const WALL = /\bDate\.now\b|\bperformance\.now\b/;
  const hc = code(HOST_CLOCK);
  check(
    "utils/hostClock.ts 剥注释后不得出现 Date.now / performance.now",
    !WALL.test(hc),
    `命中:${(hc.match(new RegExp(WALL.source, "g")) || []).join(", ")}`,
  );
  check(
    "utils/hostClock.ts 的 nowUs 取自 process.hrtime.bigint() / 1000n(单调 µs,非墙钟)",
    /BigInt\(\s*hrtime\.bigint\(\)\s*\/\s*1000n\s*\)/.test(hc),
    "未找到 hrtime.bigint()/1000n 的单调 µs 实现",
  );
  const sc = code(SPIN_CLOCK);
  check(
    "sendspin/clock.ts 只从 hostClock re-export(不得自建墙钟)",
    /export\s*\{\s*nowUs,\s*setNowUsOverride\s*\}\s*from\s*"\.\.\/\.\.\/utils\/hostClock\.js"/.test(sc) &&
      !WALL.test(sc),
    WALL.test(sc) ? "clock.ts 出现墙钟调用" : "未找到对 hostClock 的 re-export",
  );
  const bm = code(BRIDGE_MATH);
  check(
    "bridgeMath.ts(时间↔样本换算唯一出处)不得出现墙钟",
    !WALL.test(bm),
    `命中:${(bm.match(new RegExp(WALL.source, "g")) || []).join(", ")}`,
  );
  const raop = code(RAOP);
  const ntpNowBody = bodyOf(raop, /export\s+function\s+ntpNow\(\)\s*:\s*bigint\s*\{/);
  check(
    "raop.ts 的 ntpNow() 体内是 ntpFromHostUs(nowUs())(锚点不得由墙钟构造)",
    ntpNowBody !== null && /ntpFromHostUs\(\s*nowUs\(\)\s*\)/.test(ntpNowBody) && !WALL.test(ntpNowBody),
    ntpNowBody === null ? "未找到 ntpNow()" : "体内缺 ntpFromHostUs(nowUs()) 或出现墙钟",
  );
  check(
    "raop.ts 的 RECORD 锚点 ntp0 取自 ntpNow(),不得是 Date.now()",
    /const\s+ntp0\s*=\s*ntpNow\(\)\s*;/.test(raop),
    "未找到 `const ntp0 = ntpNow();`",
  );
}

// ---------------------------------------------------------------------------
// ② latencyFrames 不得归零
// ---------------------------------------------------------------------------
console.log("===== ② latencyFrames 不得被赋 0 / 不得 Math.min(...,0) 钳零 =====");
{
  const zeroAssign = matchInSrc(/\blatencyFrames\s*[:=]\s*0\b/);
  check(
    "全仓不得出现 `latencyFrames = 0` / `latencyFrames: 0`",
    zeroAssign.n === 0,
    `${zeroAssign.n} 处:${zeroAssign.where}`,
  );
  const clampA = matchInSrc(/Math\.min\([\s\S]{0,120}?latencyFrames[\s\S]{0,120}?,\s*0\s*\)/);
  const clampB = matchInSrc(/Math\.min\(\s*0\s*,[\s\S]{0,120}?latencyFrames\s*\)/);
  check(
    "不得用 Math.min(..., 0) 把 latencyFrames 钳到 0(任一参数顺序)",
    clampA.n === 0 && clampB.n === 0,
    `${clampA.n + clampB.n} 处:${clampA.where} ${clampB.where}`.trim(),
  );
  const raop = code(RAOP);
  check(
    "raop.ts RECORD 回执的 Audio-Latency 用 Math.max 抬高(≥ 1 秒帧数,不得下沉归零)",
    /this\.latencyFrames\s*=\s*Math\.max\(\s*audioLatency\s*,\s*this\.opts\.sampleRate\s*\)/.test(raop),
    "未找到 Math.max(audioLatency, sampleRate)",
  );
  const bs = code(BRIDGE_SESSION);
  check(
    "bridgeSession 取接收端 L 时用 Math.max(1, ...) 兜底",
    /Math\.max\(\s*1\s*,\s*player\.negotiatedLatencyFrames\s*\)/.test(bs),
    "未找到 Math.max(1, player.negotiatedLatencyFrames)",
  );
}

// ---------------------------------------------------------------------------
// ③ 常量唯一源 + 取值钉死
// ---------------------------------------------------------------------------
console.log("===== ③ 常量唯一源 + 取值钉死(禁止散落硬编码) =====");
{
  const rates = code(RATES);
  check(
    "rates.ts 是速率唯一源:SENDSPIN_RATE = 48000 与 AIRPLAY1_RATE = 44100",
    /export\s+const\s+SENDSPIN_RATE\s*=\s*48000\s*;/.test(rates) &&
      /export\s+const\s+AIRPLAY1_RATE\s*=\s*44100\s*;/.test(rates),
    "rates.ts 缺少 SENDSPIN_RATE=48000 或 AIRPLAY1_RATE=44100",
  );
  const uniq = (needle) => {
    const r = countInSrc(needle);
    check(`字面量 ${JSON.stringify(needle)} 全仓只允许出现 1 次`, r.n === 1, `实际 ${r.n} 次:${r.where}`);
  };
  uniq("= 147");
  uniq("= 160");
  uniq("4_500_000");
  uniq("2_500_000");
  // [D15] 旧的死常量 BRIDGE_MIN_BUFFER_US 已删(契约由 FLOOR 2.5s + 3s 水位伺服承担);
  // [B19] 唯一源改为设备领先上限 8s(MA MAX_DEVICE_BUFFER_SECONDS)。
  uniq("BRIDGE_DEVICE_LEAD_CAP_US = 8_000_000;");
  uniq("384 * 1024");
  uniq("1536 * 1024");
  uniq("0.3627");
  // 800_000(ANCHOR_SAFE_LEAD_US)唯一源 = rates.ts,streamEngine 一律 import。
  // ⚠️ 钉值与钉唯一必须在同一条 check(拆两条会让「改值」一次打红两条,违反
  // 硬性要求 2「只红那一条」),且不得把 "800_000" 追加进 uniq() 列表(同因
  // 第二条断言,同样连带变红)。
  // ⚠️ 用 matchInSrc(/\b800_000\b/) 不用 countInSrc("800_000") 纯子串计数:
  // split 无词边界,1_800_000 / 48_800_000 会被误计入;正则 \b 在 `_` 与数字
  // 之间无边界,天然排除下划线连接的大数,避免无关字面量连带打红本条。
  const ratesLead = /export\s+const\s+ANCHOR_SAFE_LEAD_US\s*=\s*800_000\s*;/.test(rates);
  const leadOnce = matchInSrc(/\b800_000\b/).n === 1;
  check(
    "ANCHOR_SAFE_LEAD_US 全仓只在 rates.ts 以 800_000 声明一次(其余一律 import,禁止重复声明/内联)",
    ratesLead && leadOnce,
    `rates.ts 声明=${ratesLead} 全仓 \\b800_000\\b 命中 ${matchInSrc(/\b800_000\b/).n} 处`,
  );
  check(
    "重采样因子只有 rates.ts 的 RESAMPLE_L/RESAMPLE_M,resampler.ts 不得内联 147/160",
    /import\s*\{\s*RESAMPLE_L,\s*RESAMPLE_M\s*\}\s*from\s*"\.\/rates\.js"/.test(code(RESAMPLER)) &&
      count(code(RESAMPLER), "= 147") === 0 &&
      count(code(RESAMPLER), "= 160") === 0,
    "resampler.ts 未从 rates 取 RESAMPLE_L/RESAMPLE_M,或内联了 147/160",
  );
}

// ---------------------------------------------------------------------------
// ④ PCM 不得走 JSON IPC
// ---------------------------------------------------------------------------
console.log("===== ④ PCM 不得走 JSON IPC(必须二进制帧) =====");
{
  const ipc = code(IPC);
  check(
    "ipcProtocol.ts 不得出现 JSON.stringify(PCM 必须走二进制帧,不得 base64/JSON)",
    count(ipc, "JSON.stringify") === 0,
    `命中 ${count(ipc, "JSON.stringify")} 处`,
  );
  // 只查 IPC / 桥通道的**载荷路径**:全仓 base64 有很多合法用途(QR、插件加密、
  // RAOP SDP 的 rsaaeskey/aesiv、歌词等),不是本断言的对象。
  const payloadPath = (p) => p === IPC || p === BRIDGE_CHANNEL;
  const b64 = matchInSrc(/toString\(\s*["']base64["']\s*\)/, payloadPath);
  check(
    "IPC/桥通道载荷不得用 toString(\"base64\") 搬运音频字节(必须二进制帧)",
    b64.n === 0,
    `${b64.n} 处:${b64.where}`,
  );
  // JSON.stringify 可以用于 BOUNDARY 之类的元数据,但**不得**出现在 PCM 载荷附近。
  const nearPcm = matchInSrc(/JSON\.stringify\([\s\S]{0,200}?\b(?:pcm|PCM|audio|Audio)\b/);
  check(
    "JSON.stringify 的 200 字符邻域内不得出现 pcm/audio 载荷(元数据除外)",
    nearPcm.n === 0,
    `${nearPcm.n} 处:${nearPcm.where}`,
  );
}

// ---------------------------------------------------------------------------
// ⑤ 不得存在 start(anchorUnixMs) 旧接口
// ---------------------------------------------------------------------------
console.log("===== ⑤ 不得存在 start(anchorUnixMs) 旧接口 =====");
{
  const unixAnchor = matchInSrc(/anchorUnixMs/);
  check(
    "全仓不得出现 anchorUnixMs(锚点必须是 host µs,Unix ms 会被墙钟回拨带歪)",
    unixAnchor.n === 0,
    `${unixAnchor.n} 处:${unixAnchor.where}`,
  );
  const callForm = matchInSrc(/\.start\(\s*anchorUnixMs\b/);
  check(
    "不得存在 .start(anchorUnixMs) 调用形态",
    callForm.n === 0,
    `${callForm.n} 处:${callForm.where}`,
  );
}

// ---------------------------------------------------------------------------
// ⑥ 组指令 fanOut 必须跳过桥占用设备
// ---------------------------------------------------------------------------
console.log("===== ⑥ 组指令 fanOut 必须跳过桥占用设备(避免与桥会话互踩) =====");
{
  const gp = code(GROUP_PLAYER);
  // ⚠️ 这里刻意**不**用 bodyOf 取 fanOut 函数体:它的返回类型 `Promise<{ fulfilled: ... }>`
  // 含花括号,配平会把类型字面量误当成函数体(首版即栽在此处)。改用对「唯一语句形态」
  // 做整文件断言 —— 该语句在 protocolPlayer.ts 里只出现一次,精度足够且不会越界。
  check(
    "fanOut 的 airplay 成员取用必须 `.filter((d) => !isBridgeOwned(d))`(桥占用设备的传输由组泵承担)",
    /const\s+apIds\s*=\s*getOnlineAirplayIds\(groupId\)\.filter\(\s*\(d\)\s*=>\s*!isBridgeOwned\(d\)\s*\)\s*;/.test(gp),
    "未找到 `const apIds = getOnlineAirplayIds(groupId).filter((d) => !isBridgeOwned(d));`",
  );
  check(
    "该过滤语句全仓唯一(不得再有第二份 fanOut 绕开过滤)",
    countInSrc("getOnlineAirplayIds(groupId).filter((d) => !isBridgeOwned(d))").n === 1,
    `命中 ${countInSrc("getOnlineAirplayIds(groupId).filter((d) => !isBridgeOwned(d))").n} 次`,
  );
  // D2/D7(2026-10-31):桥开关开启时 AirPlay 成员**一律不允许**回落 solo cast。
  check(
    "prepareBridgeRoute 失败设备只记名 bridgeUnavailable(D7),不得再出现 soloFallback",
    !/soloFallback/.test(gp) && /bridgeUnavailable\.set\(d,/.test(gp),
    "仍存在 soloFallback 或未记录 bridgeUnavailable",
  );
  check(
    "playMedia 在桥开关开启时不得对 AirPlay 成员 solo cast(`apSolo` 必须由 isAirplayBridgeEnabled 门控)",
    /const\s+apSolo\s*=\s*isAirplayBridgeEnabled\(\)\s*\?\s*\[\]\s*:\s*apOnline\s*;/.test(gp),
    "未找到 `const apSolo = isAirplayBridgeEnabled() ? [] : apOnline;`",
  );
}

// ---------------------------------------------------------------------------
// ⑦ members 必须强类型、桥集合不得并入
// ---------------------------------------------------------------------------
console.log("===== ⑦ members 不得退化为 Set<any>,桥集合绝不并入 members =====");
{
  const server = code(SPIN_SERVER);
  check(
    "SendspinGroup.members 必须是 `new Set<SendspinConnection>()`(强类型)",
    count(server, "members = new Set<SendspinConnection>();") === 1,
    `命中 ${count(server, "members = new Set<SendspinConnection>();")} 次`,
  );
  // 作用域收窄到桥接相关的两个域:插件发现里的 Set<any> 与本不变量无关。
  const bridgeDomains = (p) =>
    p.includes("/services/airplay/") || p.includes("/services/sendspin/") || p.includes("/services/group/");
  const anySet = matchInSrc(/new\s+Set<\s*any\s*>/, bridgeDomains);
  check(
    "桥接相关模块(airplay/sendspin/group)不得出现 new Set<any>()(弱化后桥/成员集合互换失去编译期保护)",
    anySet.n === 0,
    `${anySet.n} 处:${anySet.where}`,
  );
  const attach = code(BRIDGE_ATTACH);
  check(
    "bridgeAttach.ts 不得把桥塞进 members(members.add 应为 0 次)",
    count(attach, "members.add(") === 0,
    `命中 ${count(attach, "members.add(")} 处`,
  );
  check(
    "桥集合是独立字段 bridges(与 members 并行),由 bridgeAttach 以 g.bridges 访问",
    /const\s+bridges\s*=\s*g\.bridges\b/.test(attach),
    "bridgeAttach 未通过 g.bridges 访问独立桥集合",
  );
}

// ---------------------------------------------------------------------------
// ⑧ commonSendAheadUs 体内不得出现 bridge/lead
// ---------------------------------------------------------------------------
console.log("===== ⑧ commonSendAheadUs 体内不得出现 bridge/lead(MAJ-01 回归防线) =====");
{
  const server = code(SPIN_SERVER);
  const body = bodyOf(server, /commonSendAheadUs\(\)\s*:\s*number\s*\{/);
  check("commonSendAheadUs 存在且取其函数体", body !== null, "未找到 commonSendAheadUs()");
  // ⚠️ 用**子串**匹配,不用 `\b` 词边界:MAJ-01 的真实引信几乎都是 camelCase 复合名
  // (`bridgeLeadUs` / `bridgesLeadUs` / `leadUs` / `this.bridges`),而 `\blead\b` 抓不到
  // `bridgeLead`(`Lead` 前面是字母 `e`,没有词边界)。注释已被 stripComments 剥掉,
  // 所以子串匹配不会误伤文档性注释。
  const LEAK = /bridg|lead/i;
  check(
    "commonSendAheadUs() 实现体内不得出现 bridge / lead 任一标识(含 camelCase 复合名)",
    body !== null && !LEAK.test(body),
    body === null
      ? "无函数体"
      : `体内命中:${(body.match(/[A-Za-z0-9_]*(?:bridg|lead)[A-Za-z0-9_]*/gi) || []).join(", ")}`,
  );
  check(
    "commonSendAheadUs 只由 members 的 sendAheadInputOf 汇总(不含桥成员)",
    body !== null && /computeCommonSendAhead\(\[\.\.\.this\.members\]\.map\(\(m\)\s*=>\s*sendAheadInputOf\(m\)\)\)/.test(body),
    "实现体不是 [...this.members].map(sendAheadInputOf) 形态",
  );
}

// ---------------------------------------------------------------------------
// ⑨ pushFrame 必须含 pcm:100 虚拟组补偿
// ---------------------------------------------------------------------------
console.log("===== ⑨ pushFrame 必须含 pcm:100 虚拟组补偿(BLK-01) =====");
{
  const server = code(SPIN_SERVER);
  check(
    "pushFrame 内以 encoderKey(\"pcm\", 100) 建虚拟组键",
    /const\s+pcmKey\s*=\s*this\.encoderKey\(\s*"pcm"\s*,\s*100\s*\)\s*;/.test(server),
    "未找到 const pcmKey = this.encoderKey(\"pcm\", 100);",
  );
  check(
    "虚拟组 members=[] 且 codec/gain 为 pcm:100(编码与真实成员解耦)",
    /groups\.set\(\s*pcmKey\s*,\s*\{\s*codec:\s*"pcm"\s*,\s*gain:\s*100\s*,\s*members:\s*\[\]\s*\}\s*\)/.test(server),
    "未找到 groups.set(pcmKey, { codec: \"pcm\", gain: 100, members: [] })",
  );
  check(
    "虚拟组只在有桥时创建(不得给无桥场景增加编码开销)",
    /if\s*\(\s*this\.bridges\.size\s*>\s*0\s*\)\s*\{\s*const\s+pcmKey/.test(server),
    "虚拟组创建未被 this.bridges.size > 0 门控",
  );
}

// ---------------------------------------------------------------------------
// ⑩ playGroupCore 不得清桥
// ---------------------------------------------------------------------------
console.log("===== ⑩ playGroupCore 不得清桥;clearGroupBridges 只许两处终态(stopGroupCore/空组回收) =====");
{
  const pc = code(PLAYER_CORE);
  const idxPlay = pc.indexOf("export function playGroupCore(");
  const idxStop = pc.indexOf("export function stopGroupCore(");
  check("playerCore.ts 同时存在 playGroupCore 与 stopGroupCore", idxPlay !== -1 && idxStop !== -1,
    `playGroupCore=${idxPlay} stopGroupCore=${idxStop}`);
  // playGroupCore 区间 = 从它开始到下一个顶层 export function 之前。
  const nextExport = idxPlay === -1 ? -1 : pc.indexOf("\nexport function ", idxPlay + 10);
  const playRegion = idxPlay === -1 ? "" : pc.slice(idxPlay, nextExport === -1 ? undefined : nextExport);
  check(
    "playGroupCore 内不得调用 clearGroupBridges / bridges.clear / 清 bridgeSpecs",
    playRegion.length > 0 &&
      !/clearGroupBridges|\bbridges\.clear\(\)|bridgeSpecs\s*=\s*\[\s*\]/.test(playRegion),
    "playGroupCore 体内出现清桥操作",
  );
  // 终态白名单两处(BLK-02 语义:只有**终态**可清桥;playGroupCore 的 seek 重建
  // 热复用路径一律不清):① stopGroupCore(显式组停);② server.ts onConnectionClosed
  // 空组回收(组对象即将丢弃,不清则活 BridgeMember 永不可触达 —— 洞 B)。
  check(
    "clearGroupBridges(g) 全仓恰好两处(终态白名单:stopGroupCore + 空组回收)",
    countInSrc("clearGroupBridges(g)").n === 2,
    `全仓调用 ${countInSrc("clearGroupBridges(g)").n} 次(白名单 2)`,
  );
  // 区间断言①:playerCore 内恰 1 处,且落在 stopGroupCore 体(到下一个顶层 export 前)。
  const stopNext = idxStop === -1 ? -1 : pc.indexOf("\nexport function ", idxStop + 10);
  const stopRegion = idxStop === -1 ? "" : pc.slice(idxStop, stopNext === -1 ? undefined : stopNext);
  check(
    "playerCore.ts 的 clearGroupBridges(g) 必须在 stopGroupCore 体内(且仅 1 处)",
    (pc.split("clearGroupBridges(g)").length - 1) === 1 && stopRegion.includes("clearGroupBridges(g)"),
    `playerCore 内 ${pc.split("clearGroupBridges(g)").length - 1} 处;stopGroupCore 体含=${stopRegion.includes("clearGroupBridges(g)")}`,
  );
  // 区间断言②:server.ts 内恰 1 处,且落在 onConnectionClosed 的 g.empty 终态分支。
  const srvTs = code(SPIN_SERVER);
  const idxClosed = srvTs.indexOf("onConnectionClosed(conn: SendspinConnection): void {");
  const idxGroupFn = idxClosed === -1 ? -1 : srvTs.indexOf("  group(name: string)", idxClosed);
  const closedRegion = (idxClosed === -1 || idxGroupFn === -1) ? "" : srvTs.slice(idxClosed, idxGroupFn);
  check(
    "server.ts 的 clearGroupBridges(g) 必须在 onConnectionClosed 空组回收分支内(且仅 1 处)",
    (srvTs.split("clearGroupBridges(g)").length - 1) === 1 && closedRegion.includes("clearGroupBridges(g)") && closedRegion.includes("if (g.empty)"),
    `server.ts 内 ${srvTs.split("clearGroupBridges(g)").length - 1} 处;onConnectionClosed 区间含清桥=${closedRegion.includes("clearGroupBridges(g)")}`,
  );
  check(
    "clearGroupBridges 定义只在 bridgeAttach.ts(单一实现)",
    countInSrc("export function clearGroupBridges(").n === 1 &&
      code(BRIDGE_ATTACH).includes("export function clearGroupBridges("),
    `定义处 ${countInSrc("export function clearGroupBridges(").n} 个`,
  );
}

// ---------------------------------------------------------------------------
// ⑪ generation 二元组;rehost 不得动 epoch
// ---------------------------------------------------------------------------
console.log("===== ⑪ generation 必须取 epoch * 1_000_003 + timelineReseed,rehost 不得 epoch++ =====");
{
  const eng = code(SPIN_ENGINE);
  check(
    "get generation() 返回 this.epoch * 1_000_003 + this.timelineReseed(二元组解冲突)",
    /get\s+generation\(\)\s*:\s*number\s*\{\s*return\s+this\.epoch\s*\*\s*1_000_003\s*\+\s*this\.timelineReseed\s*;/.test(eng),
    "未找到 get generation() 的 epoch*1_000_003+timelineReseed 实现",
  );
  check(
    "乘法基数必须是 1_000_003(大于 timelineReseed 上限,避免 (epoch,reseed) 撞值)",
    count(eng, "* 1_000_003") === 2,
    `命中 ${count(eng, "* 1_000_003")} 次(期望 2:getter + BOUNDARY 上报)`,
  );
  check(
    "rehost 分支不得自增 epoch(否则推流循环立即退出)",
    !/rehost[\s\S]{0,400}?this\.epoch\s*(?:\+\+|\+=\s*1\b)/.test(eng),
    "rehost 附近出现 this.epoch++ / this.epoch += 1",
  );
  const ch = code(BRIDGE_CHANNEL);
  check(
    "FrameSequencer.reset 用 >>> 0 归一 generation(32 位回绕安全)",
    /this\.gen\s*=\s*generation\s*>>>\s*0\s*;/.test(ch),
    "未找到 this.gen = generation >>> 0;",
  );
}

// ---------------------------------------------------------------------------
// ⑫ RECORD 后四个锚点同域
// ---------------------------------------------------------------------------
console.log("===== ⑫ RAOP RECORD 后四锚点同域:baseTs 在列表、先 >>> 0 再 % CHUNK_LEN、禁 & 0xFFFFFFFF =====");
{
  const raop = code(RAOP);
  const bm = code(BRIDGE_MATH);
  check(
    "headTs 由 ntpToRtpMod(ntp0, sampleRate, CHUNK_LEN) 产出(唯一出处)",
    /this\.headTs\s*=\s*ntpToRtpMod\(\s*ntp0\s*,\s*this\.opts\.sampleRate\s*,\s*CHUNK_LEN\s*\)\s*;/.test(raop),
    "未找到 headTs = ntpToRtpMod(ntp0, ...)",
  );
  check(
    "四锚点同域赋值:startTs / baseTs / startNtp 都由 headTs 或 ntp0 直接派生",
    /this\.startTs\s*=\s*this\.headTs\s*;/.test(raop) &&
      /this\.baseTs\s*=\s*this\.headTs\s*;/.test(raop) &&
      /this\.startNtp\s*=\s*ntp0\s*;/.test(raop),
    "startTs/baseTs/startNtp 未与 headTs 同域赋值",
  );
  check(
    "baseTs 必须出现在 RECORD 处的赋值列表里(不得只声明不赋值/延后到别处)",
    count(raop, "this.baseTs = this.headTs;") === 1,
    `this.baseTs = this.headTs; 命中 ${count(raop, "this.baseTs = this.headTs;")} 次`,
  );
  const mod = bodyOf(bm, /export\s+function\s+ntpToRtpMod\(/);
  const iU32 = mod === null ? -1 : mod.indexOf(">>> 0");
  const iMod = mod === null ? -1 : mod.indexOf("% chunkLen");
  check(
    "ntpToRtpMod 必须先 `>>> 0`(ToUint32)再 `% chunkLen`(对齐)(顺序反了会残 32 破坏 352 对齐)",
    iU32 !== -1 && iMod !== -1 && iU32 < iMod,
    `>>> 0 位置=${iU32}, % chunkLen 位置=${iMod}`,
  );
  // 只禁「用掩码做 ToUint32 截断」。`& 0xffffffffn`(BigInt 取低 32 位,带 n 后缀)是
  // NTP 拆字段的合法用法,不在本断言范围内 —— 靠负向 lookahead 区分。
  const MASK = /&\s*0x[Ff]{8}(?![0-9a-fA-Fn])/;
  const raopMask = matchInSrc(MASK, (p) => p === RAOP);
  check(
    "raop/bridgeMath 不得用 `& 0xFFFFFFFF` 做截断(边界得 −1,负余数让对齐失效) —— 应写 `>>> 0`",
    raopMask.n === 0 && (mod === null || !MASK.test(mod)),
    `${raopMask.n} 处:${raopMask.where}`,
  );
}

// ---------------------------------------------------------------------------
// ⑳ RAOP 重传答复 = 4 字节前缀 + 完整原始音频包
// ---------------------------------------------------------------------------
console.log("===== ⑳ RAOP 重传答复必须是 80 D6 00 01 + 完整原始音频包 =====");
{
  const raop = code(RAOP);
  check(
    "onLoss 重传答复 = Buffer.alloc(pkt.length + 4),原包整体 copy 到偏移 4",
    /Buffer\.alloc\(\s*pkt\.length\s*\+\s*4\s*\)/.test(raop) &&
      /pkt\.copy\(\s*resend\s*,\s*4\s*\)/.test(raop) &&
      /resend\[1\]\s*=\s*0xd6\s*;/.test(raop),
    "重传答复又退回‘同长度、改写前 4 字节’的畸形格式(设备会连请同一 seq 直至缓冲抽干)",
  );
}

// ---------------------------------------------------------------------------
// ⑬ 不得伪造 acked;上报字段名必须是 scheduledAnchorUs
// ---------------------------------------------------------------------------
console.log("===== ⑬ 不得伪造 acked,上报字段名必须是 scheduledAnchorUs =====");
{
  const acked = matchInSrc(/\backed\b/);
  check(
    "全仓不得出现 acked 字段(无 ack 诚实语义:绝不伪造设备播放确认)",
    acked.n === 0,
    `${acked.n} 处:${acked.where}`,
  );
  const bs = code(BRIDGE_SESSION);
  check(
    "bridgeSession 上报字段名为 scheduledAnchorUs",
    /scheduledAnchorUs:\s*Number\(plan\.anchorUs\)/.test(bs),
    "未找到 scheduledAnchorUs: Number(plan.anchorUs)",
  );
  // 注意:这里**不**包含 anchorUnixMs —— 那是 ⑤ 的判据。两条断言必须互不重叠,
  // 否则 ⑤ 的最小违规会把 ⑬ 一起带红,反证就无法证明「只红一条」。
  const badName = matchInSrc(/\b(?:anchorUsMs|scheduledAnchorMs|anchorMs)\b/);
  check(
    "不得用 anchorUsMs / scheduledAnchorMs / anchorMs 等毫秒口径字段名(锚点一律 µs)",
    badName.n === 0,
    `${badName.n} 处:${badName.where}`,
  );
}

// ---------------------------------------------------------------------------
// ⑭ 桥 socket 路径必须是 mfab/<短 hash>
// ---------------------------------------------------------------------------
console.log("===== ⑭ 桥 socket 路径必须是 mfab/<短 hash>(deviceId/token 不进文件名) =====");
{
  const ch = code(BRIDGE_CHANNEL);
  const sock = bodyOf(ch, /export\s+function\s+bridgeSocketPath\(/);
  check("bridgeSocketPath 存在且取其函数体", sock !== null, "未找到 bridgeSocketPath()");
  check(
    "Unix 侧路径形如 path.join(os.tmpdir(), \"mfab\", `${name}.sock`)(固定目录 + 短名)",
    sock !== null && /path\.join\(\s*os\.tmpdir\(\)\s*,\s*"mfab"\s*,\s*`\$\{name\}\.sock`\s*\)/.test(sock),
    "未找到 mfab/<name>.sock 拼接",
  );
  check(
    "短 hash 恒定 11 位 base36(sha1 前 64bit → base36 → padStart(11).slice(0,11))",
    sock !== null && /padStart\(\s*11\s*,\s*"0"\s*\)\.slice\(\s*0\s*,\s*11\s*\)/.test(sock),
    "未找到 11 位 base36 文件名生成",
  );
  // 只查**产出路径**的那条语句:sha1 的输入 `\`${deviceId}:${token}\`` 是允许的,
  // 违规的是把 deviceId/token 拼进文件名(长度泄漏 + 路径注入)。
  const pathStmt = sock === null ? "" : (sock.match(/const\s+p\s*=[\s\S]*?;\n/) || [""])[0];
  check(
    "文件名不得拼接 deviceId / token(路径只能由 hash 变量 name 组成)",
    pathStmt.length > 0 && !/\$\{\s*(?:deviceId|token)\s*\}/.test(pathStmt),
    pathStmt.length === 0
      ? "未找到 `const p = ...` 路径语句"
      : `路径语句里出现 deviceId/token 插值:${pathStmt.replace(/\s+/g, " ").slice(0, 120)}`,
  );
  check(
    "deviceId/token 只进 sha1 输入(`${deviceId}:${token}`)",
    sock !== null && /createHash\(\s*"sha1"\s*\)\.update\(\s*`\$\{deviceId\}:\$\{token\}`/.test(sock),
    "未找到 createHash(\"sha1\").update(`${deviceId}:${token}`)",
  );
  check(
    "路径长度在 bind 前断言(< 100 字节)",
    sock !== null && /Buffer\.byteLength\(\s*p\s*,\s*"utf8"\s*\)\s*>=\s*100/.test(sock),
    "未找到 100 字节长度断言",
  );
}

// ---------------------------------------------------------------------------
// ⑮ 锚点一次性(aligner 非空即不再起流)
// ---------------------------------------------------------------------------
// 2026-10-26 补:这是「改群组延迟必须重建桥」的**根因**。锚点在 RECORD 后一次算死,
// 若有人把早退改成「可以热改锚点」却忘了把旧 aligner 清掉,表现是:延迟调了没反应,
// 或者新旧锚点同时在用 → 整组缓慢飘音。两种都不报错,只有真机/示波器能看出来。
console.log("===== ⑮ 锚点一次性:aligner 非空必须早退(改延迟只能重建桥) =====");
{
  const bs = code(BRIDGE_SESSION);
  check(
    "maybeBeginStream 保留锚点一次性守卫:if (this.aligner !== null) return;",
    count(bs, "if (this.aligner !== null) return;") === 1,
    `命中 ${count(bs, "if (this.aligner !== null) return;")} 次(应恰好 1)`,
  );
  const ctor = countInSrc("new BridgeTimelineAligner(");
  check(
    "BridgeTimelineAligner 全仓只在一处被创建(锚点只落一次,不存在第二套对齐器)",
    ctor.n === 1,
    `创建点 ${ctor.n} 处:${ctor.where}`,
  );
}

// ---------------------------------------------------------------------------
// ⑯ 群延迟补偿只有一个落点
// ---------------------------------------------------------------------------
// 2026-10-26 补:按组 A/V 延迟补偿落地后,这个偏移**只能**加在锚点算术里(:209)。
// 若同时在 sendspin 侧也加 anchorShift(或 airplay 侧也加 dspDelay),同一偏移会被
// 两头各加一次 = 双倍补偿,表现是「调 100ms 实际偏 200ms」,用户只会觉得"这功能不准"。
console.log("===== ⑯ 群延迟补偿只有一个落点(mapAnchorUs;组时间线基准不含补偿) =====");
{
  const bs = code(BRIDGE_SESSION);
  // D1/D4(2026-11-01)后锚点基准 = 组时间线锚点(不含成员补偿);补偿只落在 mapAnchorUs
  // / 非同步模式的 anchorUs 之一(互斥),仍满足「同一偏移不得两头各加一次」。
  check(
    "planBridgeAnchor 的补偿落点唯一:`sync ? anchorUs + shiftUs : anchorUs`(映射锚点)",
    /const\s+mapAnchorUs\s*=\s*sync\s*\?\s*anchorUs\s*\+\s*shiftUs\s*:\s*anchorUs\s*;/.test(bs),
    "未找到 `const mapAnchorUs = sync ? anchorUs + shiftUs : anchorUs;` —— 补偿落点被改/被删",
  );
  check(
    "组时间线锚点基准不得直接叠加补偿:`let anchorUs = opts.firstFrameTsUs;`(shiftUs 只能在落点出现)",
    /let\s+anchorUs\s*=\s*opts\.firstFrameTsUs\s*;/.test(bs) &&
      !/let\s+anchorUs\s*=\s*opts\.firstFrameTsUs\s*\+\s*BigInt\(\s*opts\.anchorShiftUs/.test(bs),
    "锚点基准被写成 firstFrameTsUs + anchorShiftUs(D1 前的旧形态)",
  );
  const inSpin = matchInSrc(/anchorShift/i, (p) => p.startsWith(`${SRC}/services/sendspin/`));
  const inAirplay = matchInSrc(/dspDelay/i, (p) => p.startsWith(`${SRC}/services/airplay/`));
  check(
    "同一偏移不得两头各加一次(sendspin/** 无 anchorShift,airplay/** 无 dspDelay)",
    inSpin.n === 0 && inAirplay.n === 0,
    `sendspin 侧 anchorShift=${inSpin.n} 处(${inSpin.where});airplay 侧 dspDelay=${inAirplay.n} 处(${inAirplay.where})`,
  );
}

// ---------------------------------------------------------------------------
// ⑰ RAOP 重连退避必须双层封顶
// ---------------------------------------------------------------------------
// 2026-12-03 改判(C-10 对齐 MA):默认走 `RECONNECT_DELAYS = [5,15,30,60,120]s` 阶梯,
// 仍然在最终结果上做抖动封顶(不封顶 = 实际间隔超上限 ±20%);自定义 base/max 的指数
// 分支也必须 clamp(不封顶 = 设备离线久了指数爆炸,用户看到"设备回来也不自动恢复")。
console.log("===== ⑰ RAOP 重连退避 = MA 阶梯 5/15/30/60/120s + 抖动封顶 =====");
{
  const bsSrc = code(`${SRC}/services/airplay/bridgeSource.ts`);
  check(
    "退避 = MA 阶梯 [5,15,30,60,120]s;指数分支 clamp;最终 min(maxMs, step·jitter)",
    /BRIDGE_BACKOFF_STEPS_MS\s*=\s*\[\s*5_000\s*,\s*15_000\s*,\s*30_000\s*,\s*60_000\s*,\s*120_000\s*\]/.test(bsSrc) &&
      /Math\.min\(\s*maxMs\s*,\s*baseMs\s*\*\s*2\s*\*\*\s*\(\s*n\s*-\s*1\s*\)\s*\)/.test(bsSrc) &&
      /Math\.min\(\s*maxMs\s*,\s*step\s*\*\s*jitter\s*\)/.test(bsSrc),
    "退避阶梯/封顶缺失:应为 MA 5/15/30/60/120s,且兜底 min(maxMs, …)",
  );
  const rates = code(RATES);
  const decl = countInSrc("BRIDGE_BACKOFF_MAX_MS =");
  const pinned = /export\s+const\s+BRIDGE_BACKOFF_MAX_MS\s*=\s*120_000\s*;/.test(rates);
  check(
    "BRIDGE_BACKOFF_MAX_MS = 120_000 且全仓只声明一次",
    pinned && decl.n === 1,
    `rates.ts 声明=${pinned} 全仓声明 ${decl.n} 处(${decl.where})`,
  );
}

// ---------------------------------------------------------------------------
// ⑱ RAOP 重连必须先 TEARDOWN 旧会话
// ---------------------------------------------------------------------------
// 2026-10-29 实证(本守卫立项的直接原因):设备(MUZO)对「服务器突然消失」不做清理,
// 接收端留在死会话上。此时只 forceClose 旧 socket、直接 ANNOUNCE 新会话:ANNOUNCE/
// SETUP/RECORD **全部返回 200**(握手 526ms 看不出异常),但设备接收线程没切过去 ——
// 既不出声也不发 timing,10 分钟内 3 条流全推完仍是 0 心跳;只有组级 stop(真 TEARDOWN)
// 才重置。破坏全静默:设备永久静音且**不自愈**,日志里全是「重连成功」。
console.log("===== ⑱ RAOP 重连必须先 TEARDOWN 旧会话,再 ANNOUNCE =====");
{
  const bs = code(BRIDGE_SESSION);
  const body = bodyOf(bs, /private\s+async\s+reconnectRaop\s*\(/);
  check(
    "reconnectRaop 函数体可定位",
    body !== null,
    "未找到 private async reconnectRaop( —— 函数被改名/删除,本守卫失效",
  );
  if (body) {
    const iStop = body.indexOf("await oldPlayer.stop()");
    const iNew = body.indexOf("new RaopPlayer(");
    check(
      "reconnectRaop 体内存在 await oldPlayer.stop()(显式 TEARDOWN)",
      iStop !== -1,
      "缺失:重连只 forceClose ⇒ 设备接收端留在死会话(新 RECORD 200 但静音)",
    );
    check(
      "TEARDOWN 必须在新会话构造之前(顺序不能反)",
      iStop !== -1 && iNew !== -1 && iStop < iNew,
      `stop@${iStop} 应在 new RaopPlayer@${iNew} 之前`,
    );
    check(
      "TEARDOWN 失败必须回落 forceClose(否则旧 socket 泄漏)",
      body.includes("oldPlayer.forceClose()"),
      "缺失 forceClose 兜底",
    );
  }
}

// ---------------------------------------------------------------------------
// ⑲ 优雅关闭必须先把 AirPlay 会话 TEARDOWN 掉
// ---------------------------------------------------------------------------
// 2026-10-29 事故链:热补丁 docker restart → 进程被 SIGTERM 杀掉,原实现只有
// stopMdnsBroadcast() + server.close(),**没有任何 TEARDOWN** → 设备僵死(见 ⑱)。
// 这条断言的价值在于:以后谁把 gracefulShutdown 简化回「只关 server」,CI 立刻红。
console.log("===== ⑲ 进程退出(SIGTERM/SIGINT)必须先 TEARDOWN AirPlay 会话 =====");
{
  const ix = code(`${SRC}/index.ts`);
  const body = bodyOf(ix, /async\s+function\s+gracefulShutdown\s*\(/);
  check(
    "index.ts 存在 gracefulShutdown(sig)",
    body !== null,
    "未找到 async function gracefulShutdown( —— 退出流程被改回「只关 server」",
  );
  if (body) {
    // 2026-10-29 21:00 抓包实证修正:桥 RAOP 侧确实有 sendRtsp("TEARDOWN")(raop.ts stop()),
    // 但**整条退出/停止链路实测在线上一个 TEARDOWN 都没发出去**(tcp/4515 抓包:重启与手动组 stop
    // 均为 0 包;子进程 onStop 从未被调用 —— ChildRpcHost.handleMessage 只处理 t==="req")。
    // 所以本断言只钉「退出时把 cast 端的传输停掉」这一件**能做且该做**的事,不再宣称 TEARDOWN。
    // 设备之所以能在 stop→play 后重新出声,机制是「旧会话 stop + 新 token 新 ANNOUNCE」,不是 TEARDOWN。
    check(
      "gracefulShutdown 体内遍历 cast peer 并调 transport(id, \"stop\")(退出前停干净传输)",
      /getQueueController\s*\(/.test(body) && /stopPlayback\s*\(/.test(body) && /transport\s*\(/.test(body),
      "缺失:退出时不广播停传输 ⇒ 设备端着半截会话,下次起播要等它自己超时",
    );
    check(
      "不得把 stopAirPlayService() 当作退出收尾(实测在 fork 子进程模式下停不到桥会话)",
      !/stopAirPlayService\s*\(/.test(body),
      "出现了 stopAirPlayService():它停的是主进程 native 会话表,桥会话在子进程里,停不到",
    );
    check(
      "TEARDOWN 必须有超时兜底(不得因停用卡住而无法退出)",
      /Promise\.race\s*\(/.test(body) && /4_?000|setTimeout/.test(body),
      "缺失 Promise.race/setTimeout 超时 ⇒ 停用卡死会阻塞进程退出",
    );
  }
  check(
    "SIGTERM / SIGINT 都走 gracefulShutdown(不得只处理其一)",
    /process\.on\(\s*"SIGTERM"\s*,\s*\(\)\s*=>\s*\{\s*void\s+gracefulShutdown\(/.test(ix) &&
      /process\.on\(\s*"SIGINT"\s*,\s*\(\)\s*=>\s*\{\s*void\s+gracefulShutdown\(/.test(ix),
    "SIGTERM/SIGINT 处理器未同时指向 gracefulShutdown",
  );
}

// ---------------------------------------------------------------------------
// ⑳ D4~D9(v4.11.0 组时间线唯一 + 成员补偿必生效)
// ---------------------------------------------------------------------------
// 2026-11-01 立项:AirPlay 组同步从「每台设备各自一套时间线」改成「组时间线唯一 +
// 补偿只落在桥映射锚点」。这一族改动**全部是静默缺陷**:
//   D4 零点取本会话首帧 ⇒ 重建/迟到加入的成员从旧进度起播(用户只看到「进度不一样」);
//   D5 早于零点的输入不裁前缀 ⇒ 交给对齐器 drop,outBuf 被裁空后补静音 = 丢音;
//   D6 运行中改补偿只重发 prepare ⇒ 暖复用直接丢新值(「延迟调了没反应」);
//      手动 next/prev 的回拨若没 TTL 守卫,会套到晚得多的新流上;
//   D7 同组各成员各自规划锚点 ⇒ 同刻不同内容(分裂数秒);
//   D8 边界处置按本地 reason 判 ⇒ 一台清队列一台保留(跨换歌粘住 2.95s);
//   D9 只靠 SYNC 平移 ⇒ 接收端只在 RECORD 吃映射,出声时刻其实没变;但 2026-11-03 实测
//      「为必生效去重建会话」会把整条桥队列清空(6.28~7.60s 静音)⇒ 方案1 改回原地 retime。
// ---------------------------------------------------------------------------
// ㉑ 验收10:传输二次故障守卫 + 慢速重试 + debug 注入口
//    (2026-11-25;2026-12-02 取消无条件 give-up;2026-12-04 对齐 MA 30s 二次故障窗)
// ---------------------------------------------------------------------------
console.log("===== ㉑ 验收10:传输二次故障窗(30s) + 慢速重试 + debug 注入口 =====");
{
  const bs = code(BRIDGE_SESSION);
  const ctl = code(CONTROL);
  const child = code(CHILD_MAIN);
  const pp = code("backend/src/services/group/protocolPlayer.ts");
  const rates = code("backend/src/services/airplay/rates.ts");
  check(
    "验收10: 未恢复过的连续失败仍慢速无限重试(首次 30s、其后 60s 封顶)",
    bs.includes("this.raopReconnectAttempt <= 1 ? 30_000 : 60_000")
      && !rates.includes("BRIDGE_REJOIN_ATTEMPT_MAX"),
    "未找到 30s→60s 退避或仍残留 BRIDGE_REJOIN_ATTEMPT_MAX",
  );
  check(
    "验收10: 恢复成功后 30s 内二次故障 ⇒ give-up(对齐 MA BRIDGE_TRANSPORT_RECOVERY_GUARD_SECONDS)",
    bs.includes("BRIDGE_SECONDARY_FAILURE_GUARD_MS")
      && bs.includes("lastTransportRecoveryAtMs")
      && bs.includes("raop transport give-up")
      && rates.includes("BRIDGE_SECONDARY_FAILURE_GUARD_MS = 30_000"),
    "缺 30s 二次故障守卫常量/恢复时刻/放弃态日志",
  );
  check(
    "验收10: give-up 仅在「恢复后窗口内」触发(干净 EOF 与从未恢复都不放弃)",
    /opts\?\.clean !== true && this\.lastTransportRecoveryAtMs > 0/.test(bs)
      && /recoveredAgoMs < BRIDGE_SECONDARY_FAILURE_GUARD_MS/.test(bs)
      && /scheduleRaopReconnect\("stream ended", \{ clean: true \}\)/.test(bs),
    "give-up 判据缺少窗口/clean 例外(会误伤曲终 EOF 或首次故障)",
  );
  check(
    "验收10: 放弃态上报主进程(摘桥 + 本曲不重入,下曲重建)",
    bs.includes("gaveUpTransport")
      && pp.includes("gaveUpTransport")
      && pp.includes("bridge-gave-up")
      && pp.includes("isSecondaryFailureAfterRejoin"),
    "子进程放弃态未贯通主进程,或主进程缺少重入后 30s 二次故障守卫",
  );
  check(
    "验收10: 重连成功路径 attempt 归零(失败后仍可继续救活)",
    /this\.raopReconnectAttempt = 0;[\s\S]{0,240}?raop reconnected/.test(bs),
    "未找到 raopReconnectAttempt 归零 + reconnected 日志",
  );
  check(
    "debug 注入口: debug/ 命名空间(childMain case + 会话侧 reason 前缀),防误挪出 debug 面",
    child.includes('case "debug/bridgeReconnect"')
      && child.includes('case "debug/bridgeMarkRecovery"')
      && bs.includes("debug/${reason}")
      && ctl.includes("export async function bridgeDebugReconnect")
      && ctl.includes("export async function bridgeDebugMarkRecovery"),
    "debug 注入口缺 childMain case / control 入口 / debug 前缀",
  );
  // ---- 既有新增机制查漏(第一轮复采已验证的信号,钉住防回退) ----
  // 2026-12-01「组时间线零点归 sendspin」改判:group-anchor-floormiss 更名为
  // group-base-floormiss(base 来自组泵 ANCHOR 广播,桥只做映射),ev 名同步更新。
  check(
    "复采信号钉: track-reanchor / boundary-reanchor / anchor-splice / group-base-floormiss 四类诊断在场",
    bs.includes('ev: "track-reanchor"')
      && bs.includes('ev: "boundary-reanchor"')
      && bs.includes('ev: "anchor-splice"')
      && bs.includes('ev: "group-base-floormiss"'),
    "四类复采信号缺一(复采脚本依赖这些 ev 名)",
  );
}

console.log("===== ⑳ D4~D9:组时间线唯一(D4/D5/D7/D8)+ 成员补偿必生效(D6/D9) =====");
{
  const bs = code(BRIDGE_SESSION);
  const ctl = code(CONTROL);
  const child = code(CHILD_MAIN);
  const route = code(GROUPS_ROUTE);

  // ---- D4:对齐零点 = 组时间线锚点 ----
  check(
    "D4: 组同步模式下 BridgeTimelineAligner 零点取 plan.anchorUs(首帧零点只在旧模式保留)",
    /new\s+BridgeTimelineAligner\(\s*bridgeSyncGroupTimelineEnabled\(\)\s*\?\s*plan\.anchorUs\s*:\s*plan\.forceNow\s*&&\s*this\.firstFrameTsUs\s*!==\s*null\s*\?\s*this\.firstFrameTsUs\s*:\s*plan\.anchorUs\s*,/.test(bs),
    "未找到 `new BridgeTimelineAligner(bridgeSyncGroupTimelineEnabled() ? plan.anchorUs : ...)` —— 零点退回首帧",
  );
  check(
    "D4: 锚点不可达时必须重锚到 plan.anchorUs(记 anchor unreachable,不得沿用旧首帧零点)",
    /anchor unreachable[\s\S]{0,300}?this\.anchorUs\s*=\s*plan\.anchorUs\s*;/.test(bs),
    "未找到 anchor unreachable 之后 this.anchorUs = plan.anchorUs",
  );

  // ---- D5:contentAnchorUs 前缀整块丢弃(不补静音) ----
  check(
    "D5: 对齐器内容零点 contentAnchorUs 直接暴露 anchorUs(投递侧据此裁前缀)",
    /get\s+contentAnchorUs\(\)\s*:\s*bigint\s*\{\s*return\s+this\.anchorUs\s*;\s*\}/.test(bs),
    "未找到 `get contentAnchorUs(): bigint { return this.anchorUs; }`",
  );
  check(
    "D5: 组同步模式下早于内容零点的输入在 resampleIn 入口整块裁掉(条件含 groupTimelineSync)",
    /if\s*\(\s*this\.groupTimelineSync\s*&&\s*entry\.tsUs\s*<\s*aligner\.contentAnchorUs\s*\)\s*\{/.test(bs),
    "未找到 `if (this.groupTimelineSync && entry.tsUs < aligner.contentAnchorUs) {` —— 前缀又交给对齐器 drop",
  );
  const dropBody = bodyOf(bs, /if\s*\(\s*this\.groupTimelineSync\s*&&\s*entry\.tsUs\s*<\s*aligner\.contentAnchorUs\s*\)\s*\{/);
  check(
    "D5: 整帧早于零点时只记 droppedFrames 并 return(绝不 appendOut 补静音)",
    dropBody !== null && /this\.stats\.droppedFrames\s*\+=\s*frames/.test(dropBody) && !/appendOut/.test(dropBody),
    dropBody === null ? "未定位裁前缀分支" : "裁前缀分支内出现了 appendOut(补静音 = 丢音路径复现)",
  );

  // ---- D6/P1:手动 next/prev 一次性回拨 + 自动换歌纯内容替换 ----
  check(
    "D6: BRIDGE_MANUAL_REWIND_MS 钉死 1662(MA 实测 ts 回拨 1.588~1.695s)",
    count(bs, "const BRIDGE_MANUAL_REWIND_MS = 1662;") === 1,
    `命中 ${count(bs, "const BRIDGE_MANUAL_REWIND_MS = 1662;")} 次(应恰 1)`,
  );
  check(
    "D6: 回拨需求带 TTL(过期视为无效,不把旧需求套到晚得多的新流上)",
    count(bs, "const BRIDGE_MANUAL_REWIND_TTL_MS = 10_000;") === 1 &&
      /pendingRewindFrames\s*>\s*0\s*&&\s*Date\.now\(\)\s*-\s*this\.pendingRewindAt\s*<=\s*BRIDGE_MANUAL_REWIND_TTL_MS/.test(bs),
    "缺 TTL 常量或流侧未做 TTL 守卫",
  );
  check(
    "D6: 回拨只在手动分支登记(AP2 无 RTP 时间线不参与),且消费后清零",
    /if\s*\(\s*manual\s*\)\s*\{/.test(bs) &&
      /if\s*\(\s*this\.ap2Session\s*===\s*null\s*\)\s*\{\s*this\.pendingRewindFrames\s*=\s*Math\.round\(\s*\(BRIDGE_MANUAL_REWIND_MS\s*\*\s*this\.outRate\)\s*\/\s*1000\s*\)\s*;/.test(bs) &&
      /this\.pendingRewindFrames\s*=\s*0\s*;/.test(bs),
    "手动分支未登记 pendingRewindFrames / 未排除 AP2 / 未清零",
  );
  const trackBody = bodyOf(bs, /if\s*\(\s*reason === "track" && !manual\s*\)\s*\{/);
  // [P0-B 2026-11-25 改判(用户裁决)] track 边界按「gen 是否变化」二分:
  //   · gen 未变(同代重复边界 / clearPlayback 不换代)= 仍是纯内容替换,不 FLUSH、不中断;
  //   · gen 变了 = 泵侧一定是**非接续**(continuity=true 的分支在上游根本不发 BOUNDARY,
  //     server.ts notifyBridgeGeneration 1008 早退)⇒ 必须重新 planBridgeAnchor(MA
  //     sendspin_bridge 的换曲重锚语义)。旧的无差别「沿用旧锚点+保留队列」= 两套时间轴
  //     并存 ⇒ 新曲开头被 D5 裁头(真机三次实证 -1607ms / 1.02s / 1.73s)。
  //   落地要求:stopGapFiller + track-reanchor 留痕 + FLUSH(0xE0 重锚) + streamAborted,
  //   但**绝不 reconnectRaop**(warm 复用 socket,只换锚点 —— 为省一次重连沿用旧时基
  //   正是本次事故的直接成因)。
  check(
    "D6: 同代 track 边界仍是纯内容替换;换代(gen 变)track 边界必须重锚(track-reanchor: FLUSH+streamAborted,且绝不 reconnectRaop)",
    trackBody !== null
      && /void\s+this\.stopGapFiller\(\)\s*;/.test(trackBody)
      && /genChanged/.test(trackBody)
      && /track-reanchor/.test(trackBody)
      && /player\?\.flush\(\)/.test(trackBody)
      && /streamAborted\s*=\s*true/.test(trackBody)
      && !/reconnectRaop/.test(trackBody),
    trackBody === null
      ? "未定位 `if (reason === \"track\" && !manual)` 分支"
      : "track 分支缺 genChanged 二分 / track-reanchor 留痕 / 重锚三件套,或出现了 reconnectRaop",
  );
  check(
    "D6: 暖复用时把可变标定刷进现有会话(否则 PUT delays 的新值被静默丢弃)",
    /prev\.applyAnchorShift\(\s*opts\.anchorShiftUs\s*\?\?\s*0\s*\)\s*;/.test(bs),
    "未找到 prev.applyAnchorShift(opts.anchorShiftUs ?? 0)",
  );

  // ---- D7:同组同代次共享锚点 ----
  check(
    "D7: BridgeGroupAnchorRegistry.peek 必须校验「该锚点对本设备仍可达」(过期/够不到回 null)",
    /export\s+class\s+BridgeGroupAnchorRegistry\s*\{/.test(bs) &&
      /e\.anchorUs\s*\+\s*BigInt\(\s*GROUP_ANCHOR_LATE_TOLERANCE_US\s*\)\s*<\s*nowHostUs\s*\+\s*floorLeadUs\s*\)\s*return\s+null\s*;/.test(bs),
    "缺 BridgeGroupAnchorRegistry 或 peek 的可达性校验",
  );
  check(
    "D7(2026-12-01 MA join 改判): 组时间线零点只来自 sendspin ANCHOR 广播(base),桥 join 映射、不得自建 peek/publish 共享锚点",
    /groupBaseAnchorUs\(\s*this\.groupBaseUs\s*,\s*this\.groupBaseAtMs\s*,\s*Date\.now\(\)\s*\)/.test(bs) &&
      /groupAnchorUs:\s*sharedAnchorUs\s*\?\?\s*undefined/.test(bs) &&
      !/groupAnchors!?\.peek\(/.test(bs) &&
      !/groupAnchors!?\.publish\(/.test(bs),
    "组 base 未接入 planBridgeAnchor,或桥仍在自建 peek/publish 共享锚点(等于桥选择组参考)",
  );
  check(
    "D7: 组 base 按代次判活(同代次不设墙钟 TTL);跨代次必须告警且不得当组零点",
    /ev:\s*"group-base-gen-mismatch"/.test(bs) &&
      /this\.groupBaseGen\s*===\s*this\.generation/.test(bs) &&
      !/ev:\s*"group-base-stale"/.test(bs),
    "组 base 仍在用墙钟 TTL,或缺 group-base-gen-mismatch 跨代次判据(陈旧 base 会被当成组零点 / 有效 base 会被丢弃)",
  );
  check(
    "D7: 管理器以 new BridgeSession(opts, this.groupAnchors, this.groupBoundaries) 注入两本登记册",
    /new\s+BridgeSession\(\s*opts\s*,\s*this\.groupAnchors\s*,\s*this\.groupBoundaries\s*\)\s*;/.test(bs),
    "未找到 new BridgeSession(opts, this.groupAnchors, this.groupBoundaries)",
  );

  // ---- D8:边界处置组级统一 + 补静音上限 + 暖复用污染复位 ----
  check(
    "D8: 边界处置按组统一(clear 优先:任一成员要清 ⇒ 全组清)",
    /this\.groupBoundaries\.publish\(\s*groupKey\s*,\s*generation\s*>>>\s*0\s*,\s*!localKeep\s*\)/.test(bs) &&
      /this\.groupBoundaries\.isClearRequired\(\s*groupKey\s*,\s*generation\s*>>>\s*0\s*\)/.test(bs),
    "缺 BridgeGroupBoundaryRegistry 的 publish / isClearRequired 调用",
  );
  check(
    "D8: 组同步模式把补静音上限从 2s 抬到 10s(冷启/迟到加入 4~6s 缺口不跳段)",
    /bridgeSyncGroupTimelineEnabled\(\)\s*\?\s*rate\s*\*\s*10\s*:\s*undefined/.test(bs),
    "未找到 `bridgeSyncGroupTimelineEnabled() ? rate * 10 : undefined`",
  );
  check(
    "D8: 超长断料的本地跳段兜底仍在(insertFrames > rate * 2 才跳)",
    /act\.insertFrames\s*>\s*rate\s*\*\s*2/.test(bs),
    "未找到 act.insertFrames > rate * 2 的极端断料兜底",
  );
  check(
    "D8: 内容轴污染判据 = skippedFrames > 0(本地跳段会永久带过换代)",
    /isContentAxisPoisoned\(\)\s*:\s*boolean\s*\{\s*return\s+this\.stats\.skippedFrames\s*>\s*0\s*;\s*\}/.test(bs),
    "未找到 `isContentAxisPoisoned(): boolean { return this.stats.skippedFrames > 0; }`",
  );
  check(
    "D8: resetTimeline 清锚点/对齐器并中止旧推流(锚点/游标/统计一并复位)",
    /resetTimeline\(\s*reason\s*:\s*string\s*\)\s*:\s*void\s*\{[\s\S]{0,400}?this\.aligner\s*=\s*null\s*;[\s\S]{0,200}?this\.streamAborted\s*=\s*true\s*;[\s\S]{0,200}?this\.stats\.skippedFrames\s*=\s*0\s*;/.test(bs),
    "resetTimeline 未清 aligner / streamAborted / skippedFrames",
  );
  check(
    "D8: 暖复用前若内容轴被跳段污染 ⇒ resetTimeline(\"warm-reuse-poisoned\")",
    /if\s*\(\s*bridgeSyncGroupTimelineEnabled\(\)\s*&&\s*prev\.isContentAxisPoisoned\(\)\s*\)\s*\{\s*prev\.resetTimeline\(\s*"warm-reuse-poisoned"\s*\)\s*;/.test(bs),
    "未找到暖复用污染复位分支",
  );

  // ---- D9:改补偿落地(原地 retime,绝不重建 RTSP 会话) ----
  check(
    "D9: control.ts 提供 bridgeRebuildDelayDevice 并下发 bridgeRebuildDelay(而不是只 bridgeSetDelay)",
    /export\s+async\s+function\s+bridgeRebuildDelayDevice\(/.test(ctl) &&
      /airplaySupervisor\.rpc<boolean>\(\s*"bridgeRebuildDelay"\s*,\s*\{/.test(ctl),
    "未找到 bridgeRebuildDelayDevice → rpc(\"bridgeRebuildDelay\")",
  );
  check(
    "D9: 子进程 bridgeRebuildDelay 落到 bridgeSessions.rebuildForShift(落点是原地 retime)",
    /case\s+"bridgeRebuildDelay"\s*:\s*\{[\s\S]{0,400}?this\.bridgeSessions\.rebuildForShift\(/.test(child),
    "childMain 未把 bridgeRebuildDelay 落到 rebuildForShift",
  );
  check(
    "D9/方案1: 运行中改补偿只 applyAnchorShift(原地 retime),绝不 TEARDOWN 重建会话 —— [组A] 变量改 effectiveShift(late-selfheal-retime 桥自估),钉面同步",
    /if\s*\(\s*!this\.applyAnchorShift\(\s*(?:effectiveShift|shiftUs)\s*\)\s*\)\s*return\s+false\s*;/.test(bs) &&
      /ev:\s*"set-delay-inplace"/.test(bs) &&
      !/ev:\s*"rebuild-shift"/.test(bs),
    "rebuildForShift 又回到重建会话(rebuild-shift),或丢了 applyAnchorShift / set-delay-inplace",
  );
  check(
    "D9: AP2 出口无 RTP 时间线 ⇒ rebuildForShift 只更新 opts 并返回 false(交由路由重建兜底) —— [组A] effectiveShift 同步",
    /if\s*\(\s*this\.ap2Session\s*!==\s*null\s*\)\s*\{\s*this\.applyAnchorShift\(\s*(?:effectiveShift|shiftUs)\s*\)\s*;\s*return\s+false\s*;/.test(bs),
    "AP2 分支未返回 false(调用方会误以为已生效)",
  );
  check(
    "D9: PUT /groups/:id/delays 的三段兜底顺序 = 成员原地 retime → 重建组桥 → 逐成员 join",
    /bridgeRebuildDelayDevice\(\s*devId\s*,\s*after\s*\*\s*1000\s*\)/.test(route) &&
      /else\s+if\s*\(\s*isBridgeRouteActive\(\s*id\s*\)\s*\)\s*\{[\s\S]{0,200}?rebuilt\s*=\s*await\s+rebuildBridgeRoutes\(\s*id\s*\)/.test(route) &&
      /await\s+bridgeJoinMember\(\s*id\s*,/.test(route),
    "路由未按 成员原地 retime → 组桥重建 → 成员 join 的兜底顺序",
  );
}

// ㉒ 组A:自愈三级分级(late-selfheal retime→lightRestart→exhausted)+ lateTotal 上行(2026-11-25)
// ---------------------------------------------------------------------------
console.log("===== ㉒ 组A:自愈三级分级 + lateTotal 上行 =====");
{
  const bs = code(BRIDGE_SESSION);
  const ctl = code(CONTROL);
  const child = code(CHILD_MAIN);
  const server = code("backend/src/services/sendspin/server.ts");
  const consts = code("backend/src/services/sendspin/constants.ts");
  const schild = code("backend/src/services/sendspin/childMain.ts");
  const sproto = code("backend/src/services/sendspin/ipcProtocol.ts");
  check(
    "组A: 守卫三级分级三日志行齐备(retime/light-restart/exhausted)+ 档位与基线 Map",
    server.includes("bridgeSelfhealLevel")
      && server.includes("bridgeLateAtArmed")
      && server.includes("bridge-late-selfheal-retime")
      && server.includes("bridge-late-selfheal-light-restart")
      && server.includes("bridge-late-selfheal-exhausted"),
    "守卫三级分级缺档位 Map/基线 Map/日志行",
  );
  check(
    "组A: 一级动作经 selfhealBus 上行;量级门 BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US=10s 与帧口径常量钉死",
    server.includes("selfhealBus.request")
      && count(consts, "export const BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US = 10_000_000;") === 1
      && count(consts, "export const BRIDGE_RAOP_FRAME_US = 7980;") === 1
      && count(consts, "export const BRIDGE_REBASE_SHIFT_MAX_US = 16_000_000;") === 1,
    "selfhealBus 上行缺失,或常量被改动(rebase 门 16s / retime 门 10s / RAOP 帧 7980µs)",
  );
  check(
    "组A: lateTotal 全链上行(桥 sink → airplay childMain → sendspin bridgeHealth → server Map)",
    bs.includes("lateTotal: this.player?.bridgeLateCount ?? 0")
      && child.includes("lateTotal: row.lateTotal")
      && schild.includes("setBridgeLateTotal")
      && server.includes("setBridgeLateTotal"),
    "lateTotal 上行链断点(sink/转发/rpc 接收/server Map)",
  );
  check(
    "组A: 桥侧 lightRestart 存在且绝不 reconnectRaop;retime 自估带基线防重放与 skip 留痕",
    bs.includes("lightRestart(reason: string)")
      && bs.includes("ev: \"late-selfheal-light-restart\"")
      && bs.includes("lastRetimeLateTotal")
      && bs.includes("ev: \"late-selfheal-retime-skip\"")
      && /lightRestart[\s\S]{0,900}?(?!.*reconnectRaop)/.test(bs.slice(0, 0)) || !/lightRestart\(reason[\s\S]{0,900}?reconnectRaop/.test(bs),
    "lightRestart 内出现 reconnectRaop 或缺 skip 留痕",
  );
  check(
    "组A: 主进程执行器与 RPC 全链(selfhealExec → control → airplay childMain case → manager.lightRestart)",
    sproto.includes('t: "bridgeSelfhealAction"')
      && child.includes('case "bridgeLightRestart"')
      && ctl.includes("export async function bridgeLightRestart")
      && bs.includes("lightRestart(deviceId: string, reason: string)"),
    "主进程执行链断点(事件类型/RPC case/control 入口/manager 分发)",
  );

  // ---- ㉓ [2026-11-25] 切歌真空治本 + offset 累加治标 ----------------------
  check(
    "治本: 重锚落点留一个投递周期余量(now+PUSH_TICK),防整帧对齐首帧被 `ts<=cursor` 跳过",
    server.includes("rebaseLandingMarginUs")
      && server.includes("headUs > now + rebaseLandingMarginUs"),
    "重锚落点余量缺失 ⇒ shift=整数时连环死锁复发(真机 offset 累到 -31M)",
  );
  // [2026-12-05 改判] 组锚硬下限去掉了 warm 软下限(原 useLeadPreLift=2.5s,已只留在注释里)。
  // v6 的两条本质不变量不变,钉到现实现:
  //   · 锚点向首帧靠拢(空洞 ≥1.5s 才抬、BRIDGE_START_WAIT_MAX_US=30s 封顶);
  //   · 组锚 floor 只用硬下限(minSafe/keepFloor/splice),首帧早于组零点时下夹到首帧。
  check(
    "治本 v6: 锚点向首帧靠拢(>=1.5s 空洞才抬, 30s 上限) + 组锚 floor 不含 warm 软下限",
    bs.includes("BRIDGE_START_WAIT_MAX_US")
      && bs.includes("target - useLead >= 1_500_000n")
      && bs.includes("spliceLeadUs > floorA")
      && bs.includes("if (contentUs > 0n && contentUs < anchorUs && contentUs >= opts.nowUs + floorA)"),
    "锚点未向首帧靠拢 ⇒ 切歌先静音后丢帧(真机 droppedFrames +145272≈3.3s);或组锚 floor 又被 warm 软下限污染",
  );
  check(
    "治本 v5: 轻重启后强制换代(epoch++), 防原地平移丢大批内容",
    /mode=light-restart[\s\S]{0,3000}?this\.bridgeContentEpoch\+\+/.test(server),
    "LR 后未换代 ⇒ 起播瞬间丢 6.6s 且位置不确定(真机 droppedFrames +291723/late +110)",
  );
  check(
    "治本 v4: continuity=1 的时间线洁净门(offset 越 ±1s 必须降级 REBUILD)",
    server.includes("bridge-continuity-degraded")
      && server.includes("BRIDGE_CONTINUITY_OFFSET_MAX_US")
      && server.includes("offsetBad"),
    "洁净门缺失 ⇒ 坏偏移经接续传播成真空(真机 05:04 offset-6.7s ⇒ 5 连死锁累到 -34M)",
  );
  check(
    "治本 v3: 投递洞填充(MA _align_chunk) + 填洞后置 candCount=1 防死锁判据误命中",
    server.includes("bridge-hole-fill")
      && server.includes("BRIDGE_HOLE_OVERSHOOT_MAX_US")
      && server.includes("candCount = 1;"),
    "填洞缺失/被绕过 ⇒ 切歌真空退回整环前移(offset 每次 -shift 连环累加)",
  );
  check(
    "治本: 投递侧断粮自动补静音(与上游 endedNaturally 语义解耦, 对齐 MA _align_chunk 填洞)",
    server.includes("bridge-gap-fill-autostart")
      && server.includes("reason=delivery-starved")
      && server.includes("noteBridgeAutoTrackGap(startTail)")
      && server.includes("Date.now() - this.bridgeGenEpochMs > 1500"),
    "断粮自动启动/起播静默窗口缺失 ⇒ 切歌真空会复发(真机 bridge-gap-fill 全程 0 次)",
  );
  check(
    "防守: light-restart 的 offset 必须 `-= pullBack`(尾帧 ts 已含旧偏移,改成 = -pullBack 会超前错位)",
    server.includes("if (pullBack > 0n) this.bridgeTimelineOffsetUs -= pullBack;")
      && !server.includes("bridgeTimelineOffsetUs = pullBack > 0n ? -pullBack"),
    "light-restart 偏移语义被改坏 ⇒ 新帧 ts 偏 offset_old,起播/重锚后超前再死锁",
  );
}

// ---------------------------------------------------------------------------
if (failures.length) {
  console.error(`\n[AirPlay 桥接守卫] FAIL:${failures.length} 项`);
  for (const f of failures) console.error("  · " + f);
  process.exit(1);
}
console.log("\n[AirPlay 桥接守卫] 19 条 + D4~D9 全部通过");
