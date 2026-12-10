#!/usr/bin/env node
// ==================== AirPlay ↔ DLNA 双协议互斥守卫（MA-Only 版）====================
//
// 历史（保留根因，别删）:AirPlay 起播前必须让同一物理设备(同 host 的 DLNA renderer)
// 彻底让出音频输入,且必须做两件事缺一不可:① 冻结该 DLNA 队列的自动推进
// (QueueController.stopPlayback);② 对同 host 的 DLNA renderer 下发 SOAP Stop + 清内存
// 媒体态(stopDevicePlayback)。只做 ② 会造成二阶反杀:设备 Stop 后经 GENA 上报 IDLE,
// 而 DLNA 队列仍 active → PlaybackTracker 判「自然放完」→ advance → 重新 castToDevice
// → 互斥再 TEARDOWN 掉刚建立的 AirPlay 会话。用户可见 =「AirPlay 刚出声约 1 秒就被
// 切走」。破坏完全静默,不报错不崩溃。
//
// 2026-12-10 L3-b-2：这套互斥的**实现主体已整块删除**。MA-Only 下 MF 不持有任何
// AirPlay 会话(RAOP/RTSP 握手、RTP 推流、ffmpeg 解码全在 MA 的 airplay provider),
// 因此:
//   · `yieldSiblingDlnaForAirPlay`（正向互斥助手）、`stopAirPlaySessionsForHost` /
//     `hasActiveAirPlaySessionForHost` / `stopAirPlaySession`（反向互斥取值面）已删；
//   · `dlna/control.ts::castToDevice` 不再可能「停掉同 host AirPlay 会话」——
//     它连会话表都读不到。互斥责任整体移交 MA（MA 自己的 airplay provider 知道
//     它在哪些 host 上出流）。
//
// 本守卫的职责因此**反转**：从「钉死互斥必须实现」变成「钉死已删实现不得复活」。
// 为什么仍要在 CI 钉：任何人凭旧文档/旧注释把 `castToAirPlayDevice` 或
// `stopAirPlaySessionsForHost` 加回 MF，都会造出「MA 在出流、MF 也在出流」的双写
// 撕裂态 —— 症状同样是无声/被切走，且比原来更难定位（两套会话互相拆台）。
//
// 零依赖 node 脚本,挂 ci.yml 的守卫 job(与 check-* 系列同款)。
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const AIRPLAY = "backend/src/services/airplay/control.ts";
const DLNA = "backend/src/services/dlna/control.ts";

const failures = [];
function check(name, ok, detail) {
  if (ok) {
    console.log("  ✓ " + name);
  } else {
    failures.push(name + (detail ? " —— " + detail : ""));
    console.log("  ✗ " + name + (detail ? " —— " + detail : ""));
  }
}
const count = (hay, needle) => hay.split(needle).length - 1;

const apCode = stripComments(read(AIRPLAY));
const dlnaCode = stripComments(read(DLNA));

console.log("===== R1 native 互斥/会话入口不得在 airplay/control.ts 复活 =====");
const FORBIDDEN_AP = [
  "yieldSiblingDlnaForAirPlay",
  "stopAirPlaySessionsForHost",
  "hasActiveAirPlaySessionForHost",
  "stopAirPlaySession",
  "castToAirPlayDevice",
  "castViaChild",
  "startSession",
  "handleAirplaySessionEnded",
];
for (const sym of FORBIDDEN_AP) {
  check(
    `control.ts 未导出 ${sym}(MA-Only:本进程无 AirPlay 会话)`,
    !new RegExp(`export\\s+(async\\s+)?function\\s+${sym}\\s*\\(`).test(apCode),
    `又导出了 ${sym}`,
  );
}

console.log("===== R2 dlna/control.ts 不得再「停同 host AirPlay 会话」=====");
// 反向互斥的取值面已删：再出现动态 import airplay/control.js 去停会话 = 复活死路，
// 且会在 MA 正在出流时把 MF 自己造出来的空会话当权威。
check(
  "castToDevice 不再动态 import airplay/control.js 停会话",
  !/await\s+import\("\.\.\/airplay\/control\.js"\)/.test(dlnaCode),
  "castToDevice 内仍有 `await import(\"../airplay/control.js\")`",
);
check(
  "dlna/control.ts 整体不再引用 stopAirPlaySessionsForHost",
  count(dlnaCode, "stopAirPlaySessionsForHost") === 0,
  `残留 ${count(dlnaCode, "stopAirPlaySessionsForHost")} 处`,
);

console.log("===== R3 互斥责任已移交 MA(不得在 MF 侧另起一套)=====");
// 说明性断言：把「归 MA 管」的结论钉在代码注释里，防止后人把注释也删了只剩净代码。
check(
  "dlna/control.ts 明确记录「互斥归 MA」的取舍",
  /互斥|MA 侧|MA 的 airplay provider/.test(read(DLNA)),
  "缺少互斥归属说明",
);

console.log("");
if (failures.length) {
  console.log(`✗ AirPlay↔DLNA 双协议互斥守卫失败 ${failures.length} 项:`);
  for (const f of failures) console.log("   - " + f);
  process.exit(1);
}
console.log("✓ AirPlay↔DLNA 双协议互斥守卫(MA-Only)全部通过");
