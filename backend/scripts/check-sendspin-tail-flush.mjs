#!/usr/bin/env node
// ==================== Sendspin 换曲交接「Lost sync」末块交付守卫 ====================
//
// 背景(2026-11-30,240 真机):
//   曲末 FLAC 残块(`fed % 4096`)过去在换曲交接处被直接丢弃,设备于是固定落后
//   「残块样本数」的时长(实测 Lost sync 21–85ms,偏移量与残块逐一吻合)。
//
// 现行链路(三层缺一不可):
//   1. `encoding.ts::LibFlacEncoder.flush()` —— libFLAC finish 把不足一块的尾样本
//      按**真实样本数**写成合法短帧(`frameSamples` = 残块),**不补零**;
//   2. `server.ts::SendspinGroup.flushTail()` —— `return this.deliverChunks(tsUs, null)`,
//      复用 pushFrame 的 per-group 基线 / `deliveredByGroup` / `deliveredPeak` /
//      ring / 成员下发,尾块正好落在上一帧之后;
//   3. `streamEngine.ts` 的 `pushLoop` —— 在 `contentEnded && endReason !== "encoder-dead"`
//      时调 `flushTail(cursorUs)`,按返回尾样本数推进 `cursorUs`,下一曲锚点落在残块结束处。
//
// 两条被否决的反例(本守卫反向钉死,禁止回归):
//   · pump 里喂零补块 —— 零被 libFLAC 攒进下一块,末块仍未交付,退化成固定 85.2ms;
//   · 收尾直接 `sendAudio` —— 绕过组内 per-group 基线,时间线被顶前,实测 199.9ms+56ms 双跳。
//
// 零依赖 node 脚本,只读源码文本(先剥注释),挂 ci.yml 守卫 job。
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const SERVER = "backend/src/services/sendspin/server.ts";
const ENGINE = "backend/src/services/sendspin/streamEngine.ts";
const ENCODING = "backend/src/services/sendspin/encoding.ts";
const CONSTANTS = "backend/src/services/sendspin/constants.ts";
const DOC = "docs/sendspin-权威方案文档.md";

const server = stripComments(read(SERVER));
const engine = stripComments(read(ENGINE));
const encoding = stripComments(read(ENCODING));
const constants = stripComments(read(CONSTANTS));
const doc = read(DOC); // Markdown 原样读取(无 JS 注释语义)

let passed = 0;
let total = 0;
const failures = [];
function check(name, ok, detail) {
  total++;
  if (ok) {
    passed++;
    console.log("  PASS " + name);
  } else {
    failures.push(name + (detail ? " —— " + detail : ""));
    console.log("  FAIL " + name + (detail ? " —— " + detail : ""));
  }
}

/** 取 startNeedle 到 endNeedle(不含)之间的片段;找不到起点返回空串。 */
function sliceBetween(src, startNeedle, endNeedle) {
  const s = src.indexOf(startNeedle);
  if (s < 0) return "";
  const e = endNeedle ? src.indexOf(endNeedle, s + startNeedle.length) : -1;
  return src.slice(s, e > 0 ? e : undefined);
}

const flushTailBody = sliceBetween(server, "async flushTail(", "private async deliverChunks(");
const deliverBody = sliceBetween(server, "private async deliverChunks(", "private ringFor(");
const flacBody = sliceBetween(encoding, "export class LibFlacEncoder", "export interface LibFlacModule");
const opusBody = sliceBetween(encoding, "export class OpusEncoder", "export class PcmEncoder");

console.log("===== [1] server.ts::SendspinGroup.flushTail 复用 deliverChunks(tsUs, null) =====");
check("flushTail 方法存在(async flushTail(", flushTailBody.length > 0, "未找到 async flushTail(");
check(
  "flushTail 内部 return this.deliverChunks(tsUs, null)",
  /return\s+this\.deliverChunks\(\s*tsUs\s*,\s*null\s*\)/.test(flushTailBody),
  "未找到复用的 deliverChunks 调用",
);

console.log("===== [2] deliverChunks 按 pcm 分支 encode / flush,flush 不得喂零 =====");
check("deliverChunks 方法存在", deliverBody.length > 0, "未找到 private async deliverChunks(");
check(
  "deliverChunks 同时出现 await enc.encode( 与 await enc.flush(",
  deliverBody.includes("await enc.encode(") && deliverBody.includes("await enc.flush("),
  "缺少 encode 或 flush 调用",
);
check(
  "按 pcm 分支选择(pcm ? await enc.encode(…) : await enc.flush())",
  /chunks\s*=\s*pcm\s*\?\s*await\s+enc\.encode\([\s\S]*?\)\s*:\s*await\s+enc\.flush\(\)/.test(deliverBody),
  "未见 pcm 分支选择,可能把 flush 改成了别的路径",
);
check(
  "flush 分支不得喂零补块(无 new Float32Array)",
  !/new\s+Float32Array/.test(deliverBody),
  "deliverChunks 内出现 new Float32Array(疑似把补零当产出)",
);

console.log("===== [3] deliverChunks 仍用组基线记账(禁止绕过) =====");
check("使用 this.deliveredByGroup.get(key)", deliverBody.includes("this.deliveredByGroup.get(key)"), "未见组基线累计读取");
check("维护 this.deliveredPeak", deliverBody.includes("this.deliveredPeak"), "未见 deliveredPeak 记账");
check("成员下发仍走 c.sendAudio(", deliverBody.includes("c.sendAudio("), "未见成员下发路径");

console.log("===== [4] streamEngine.ts 收尾调用 flushTail 并推进 cursorUs =====");
check("pushLoop 调用 flushTail(cursorUs)", /flushTail\(cursorUs\)/.test(engine), "未找到 flushTail(cursorUs)");
check("声明 const tailSamples", /const\s+tailSamples\b/.test(engine), "未找到 const tailSamples");
check(
  "cursorUs += … 含 tailSamples",
  /cursorUs\s*\+=[^\n;]*tailSamples/.test(engine),
  "未找到按尾样本推进 cursorUs",
);
check(
  '收尾条件 contentEnded && endReason !== "encoder-dead"',
  /contentEnded\s*&&\s*endReason\s*!==\s*"encoder-dead"/.test(engine),
  "未找到收尾条件",
);

console.log("===== [5] 反例缺失(streamEngine.ts 全文) =====");
check("不得出现 sendAudio( (绕过组基线)", !engine.includes("sendAudio("), "出现 sendAudio(,绕过了组基线");
check("不得出现 tailStartUs", !engine.includes("tailStartUs"), "出现 tailStartUs");
check(
  "不得出现把喂入量当产出的 ': seg.length / CHANNELS' 回退",
  !/:\s*seg\.length\s*\/\s*CHANNELS/.test(engine),
  "出现 ': seg.length / CHANNELS' 三元回退",
);

console.log("===== [6] encoding.ts::LibFlacEncoder 收尾契约(不补零) =====");
check(
  "LibFlacEncoder 类体内 FLAC__stream_encoder_finish(this.encId)",
  flacBody.includes("FLAC__stream_encoder_finish(this.encId)"),
  "未找到 finish 调用",
);
check("LibFlacEncoder 类体内 rebuildStream()", flacBody.includes("rebuildStream()"), "未找到 rebuildStream()");
check("LibFlacEncoder 类体内不得出现 padded(补零只允许 OpusEncoder)", !flacBody.includes("padded"), "LibFlacEncoder 内出现 padded");
check("padded 仅存在于 OpusEncoder(补零位置确认)", opusBody.includes("padded"), "OpusEncoder 内未找到 padded");

console.log("===== [7] 常量数值(STALL_GRACE_US / FLAC_BLOCK_SIZE) =====");
const stallSrc = constants + "\n" + engine + "\n" + encoding;
const stallMatch = stallSrc.match(/export\s+const\s+STALL_GRACE_US\s*=\s*([\d_]+)/);
const stallVal = stallMatch ? Number(stallMatch[1].replace(/_/g, "")) : NaN;
check(
  "STALL_GRACE_US >= 100000(现状定义在 streamEngine.ts)",
  Number.isFinite(stallVal) && stallVal >= 100000,
  "实际=" + (stallMatch ? stallMatch[1] : "未找到"),
);
const flacSrc = encoding + "\n" + constants;
const flacBlockMatch = flacSrc.match(/export\s+const\s+FLAC_BLOCK_SIZE\s*=\s*([\d_]+)/);
const flacBlockVal = flacBlockMatch ? Number(flacBlockMatch[1].replace(/_/g, "")) : NaN;
check(
  "FLAC_BLOCK_SIZE === 1024",
  // 2026-12-05 方向2:单帧压到 ≈2KB,规避 ESP-IDF httpd WS 大帧 recv_frame 失败。
  flacBlockVal === 1024,
  "实际=" + (flacBlockMatch ? flacBlockMatch[1] : "未找到"),
);

console.log("===== [8] 权威文档锚点仍在 =====");
check("文档含「2.10.1 曲末 FLAC 末块交付」", doc.includes("2.10.1 曲末 FLAC 末块交付"), "锚点缺失");
check("文档含「7.9 时间线与曲末残块验收」", doc.includes("7.9 时间线与曲末残块验收"), "锚点缺失");

if (failures.length) {
  console.error("\n[Sendspin 换曲交接末块守卫] FAIL:" + failures.length + " 项");
  for (const f of failures) console.error("  - " + f);
}
console.log("\nOK " + passed + "/" + total);
if (failures.length) process.exitCode = 1;
