// ==================== 主进程 V8 堆上限设置 ====================
//
// 背景(2026-12-22):
//   - Dockerfile 默认 NODE_OPTIONS=--max-old-space-size=256(之前 180/160 在 240 实测
//     会触顶 OOM 自动重启);
//   - 用户要求上限可在「设置 → 内存回收」里配,不再写进 docker-compose。
//
// 为什么是「落 settings 表 + 写文件 + 重启时由 entrypoint 读取」:
//   --max-old-space-size 是 Node/V8 启动参数,运行中无法可靠热改。因此:
//     1) 保存时写 settings 表(memory.max_old_space_mb)作为真源;
//     2) 同步写 data/heap-limit.txt(纯数字,单位 MB)供 entrypoint.sh 在 exec node 前
//        读取并注入 NODE_OPTIONS=--max-old-space-size=<N>;
//     3) 文件缺失/非法/越界时 entrypoint 回退默认 256MB(与 Dockerfile 默认一致);
//     4) 运行中的当前进程只在下次重启后应用新值(设置页会提示/提供「保存并重启服务」)。
//
// 默认 256MB:240 实测主进程 heapUsed 峰值约 125MB(180MB 上限余量过小会 OOM),
// 256MB 约 2 倍余量且远小于整机内存;范围 128–1024MB,避免误填 0/超大值。

import fs from "node:fs";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { getDataDir } from "../../utils/env.js";
import { getSetting, setSetting } from "../settings.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("HEAP");

export const HEAP_LIMIT_SETTING_KEY = "memory.max_old_space_mb";
export const HEAP_LIMIT_DEFAULT_MB = 256;
export const HEAP_LIMIT_MIN_MB = 128;
export const HEAP_LIMIT_MAX_MB = 1024;
export const HEAP_LIMIT_FILE_NAME = "heap-limit.txt";

/** 解析并校验堆上限(MB):必须是 128–1024 的整数(数值或数字字符串),否则 null。 */
export function parseHeapLimitMB(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n < HEAP_LIMIT_MIN_MB || n > HEAP_LIMIT_MAX_MB) return null;
  return n;
}

/** heap-limit.txt 绝对路径(与 entrypoint.sh 读取路径一致:DATA_DIR 或 /app/backend/data)。 */
export function heapLimitFilePath(): string {
  return path.join(getDataDir(), HEAP_LIMIT_FILE_NAME);
}

/** 当前已保存配置(非法/缺失回退默认 256MB)。 */
export function getHeapLimitMB(): number {
  const raw = getSetting(HEAP_LIMIT_SETTING_KEY, String(HEAP_LIMIT_DEFAULT_MB));
  return parseHeapLimitMB(raw) ?? HEAP_LIMIT_DEFAULT_MB;
}

/** 当前运行进程实际生效的堆上限(来自 V8 heap_size_limit,用于设置页只读展示)。 */
export function effectiveHeapLimitMB(): number {
  try {
    return Math.round(getHeapStatistics().heap_size_limit / 1024 / 1024);
  } catch {
    return 0;
  }
}

/** 原子写 data/heap-limit.txt(临时文件 + rename),供 entrypoint 重启读取。 */
export function writeHeapLimitFile(mb: number): boolean {
  try {
    const file = heapLimitFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${mb}\n`, "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch (e: any) {
    log.warn(`写入 heap-limit.txt 失败: ${e?.message || e}`);
    return false;
  }
}

/** 保存设置:校验 → 写 settings 表 → 写 heap-limit.txt。非法输入拒绝(不落库)。 */
export function setHeapLimitMB(input: unknown): { ok: true; heapLimitMB: number } | { ok: false; error: string } {
  const mb = parseHeapLimitMB(input);
  if (mb === null) {
    return { ok: false, error: `heapLimitMB 必须为 ${HEAP_LIMIT_MIN_MB}–${HEAP_LIMIT_MAX_MB} 的整数` };
  }
  setSetting(HEAP_LIMIT_SETTING_KEY, String(mb));
  const written = writeHeapLimitFile(mb);
  log.info(`主进程堆上限已保存为 ${mb}MB${written ? "" : "(heap-limit.txt 写入失败,重启将回退默认值)"}`);
  return { ok: true, heapLimitMB: mb };
}

/** 启动时同步:确保 heap-limit.txt 与 settings 真源一致(避免手删/旧版本遗留漂移)。 */
export function syncHeapLimitFileOnBoot(): void {
  const mb = getHeapLimitMB();
  try {
    const file = heapLimitFilePath();
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
    if (cur !== String(mb)) writeHeapLimitFile(mb);
  } catch {
    writeHeapLimitFile(mb);
  }
}
