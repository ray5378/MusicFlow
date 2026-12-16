// ==================== isDecodable：ffmpeg 启动同步抛错（spawn throw）分支 ====================
//
// 独立文件 mock node:child_process 的 spawn 使其同步抛出 EACCES，锁死 integrity.ts 的
// `try { child = spawn(...) } catch { reject(new Error("无法启动 ffmpeg...")) }` 容错分支
// （真实环境 exec 不存在时通常是异步 error 事件，已在 integrity.test.ts 覆盖）。
import { describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    }),
  };
});

import { isDecodable } from "../../src/services/fetch/integrity.js";

describe("isDecodable — ffmpeg 无法启动", () => {
  it("spawn 同步抛错 → reject 带「无法启动 ffmpeg」提示", async () => {
    await expect(isDecodable("/tmp/not-used.mp3", 1_000)).rejects.toThrow(/无法启动 ffmpeg/);
  });
});
