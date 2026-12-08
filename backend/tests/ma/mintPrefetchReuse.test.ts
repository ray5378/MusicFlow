// ==================== 守卫：MA 适配层 sendspin mint 必须复用预取字节 ====================
// 回归 2026-12-08 切歌空档（240 双容器采样）：组/单设备 mint 旧实现直接 fetchRowBytes
// 对 WebDAV 行整曲重下 2.82s，而曲末预取的字节早就在内存（prefetchToken 首次命中）。
// 本守卫按**源码文本**钉住两处 mint 的「先查 prefetchToken、miss 才 fetchRowBytes」结构，
// 避免有人再改回漏网路径；行为层由 group/GroupPlayback 等集成测试与真机采样覆盖。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

function src(rel: string): string {
  return readFileSync(resolve(root, rel), "utf-8");
}

const MINT_SOURCES = [
  "src/services/group/protocolPlayer.ts",
  "src/services/plugin/renderers/sendspin.ts",
];

describe("MA 适配层 sendspin mint 复用预取字节（切歌空档守卫）", () => {
  for (const rel of MINT_SOURCES) {
    it(`${rel}: mint 先查 prefetchToken 并命中即返回`, () => {
      const code = src(rel);
      expect(code).toMatch(/const\s*\{\s*prefetchToken\s*\}\s*=\s*await\s*import\(/);
      expect(code).toMatch(/prefetchToken\(item\.songId\)/);
      expect(code).toMatch(/if\s*\(prefetchedToken\)\s*return/);
    });

    it(`${rel}: 用传入 baseUrl 拼对外地址，不用 127.0.0.1 回环`, () => {
      const code = src(rel);
      // prefetchHit() 返回 loopbackBase()=http://127.0.0.1，MA 跨容器不可达。
      expect(code).not.toMatch(/prefetchHit\(item\.songId\)/);
      expect(code).toMatch(/return\s*`\$\{baseUrl\.replace\(\/\\\/\+\$\/,\s*""\)\}\/rest\/membuf\/\$\{prefetchedToken\}`/);
    });

    it(`${rel}: 保留 fetchRowBytes 作为 miss 回退`, () => {
      const code = src(rel);
      expect(code).toMatch(/await\s+fetchRowBytes\(resolved\.row\)/);
    });
  }
});
