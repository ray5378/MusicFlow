// ==================== 守卫:MA 适配层 mint 只铸稳定签名地址 ====================
// 2026-12-08 240 事故:mint 阶段把整曲取进**进程内存**并把随机 token
// (`/rest/membuf/<16B 随机>`)交给 MA。MF 一重启内存表就空,而 MA 把 URL 存进
// 队列项并每 10s 重试 ⇒ 恒 403「Invalid or expired membuf token」,MA 侧表现为
// 「无法播放」且不会自愈(MA 不会主动重新向 MF 要地址)。
//
// 新契约(本守卫钉死):
//   1. mint **只签名**:URL 由 (songId[, deviceId]) 决定,跨进程/跨重启恒定;
//   2. mint 阶段**不下载字节、不注册内存条目**(下载下沉到路由请求时);
//   3. 路由 `/rest/membuf/:token`、`/rest/dlna/stream/:token` 认签名 token 并
//      现取字节,且整曲回源**单飞**(MA 每 10s 重试,不允许并发多份下载)。
// 行为层由 tests/rest/stableStreamRoute.test.ts(模拟重启后同一 URL 仍可取流)覆盖。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

function src(rel: string): string {
  return readFileSync(resolve(root, rel), "utf-8");
}

const MEM_MINT_SOURCES = [
  "src/services/group/protocolPlayer.ts",
  "src/services/plugin/renderers/sendspin.ts",
];

describe("MA 适配层 mint 交出稳定签名地址(2026-12-08 重启后 403 事故守卫)", () => {
  for (const rel of MEM_MINT_SOURCES) {
    it(`${rel}: mint 返回 mintStableMemStreamUrl(baseUrl, item.songId)`, () => {
      expect(src(rel)).toMatch(/return\s+mintStableMemStreamUrl\(baseUrl,\s*item\.songId\)/);
    });

    it(`${rel}: mint 阶段不得下载字节(fetchRowBytes / registerMemStream 一律不得出现)`, () => {
      const code = src(rel);
      expect(code).not.toContain("fetchRowBytes");
      expect(code).not.toContain("registerMemStream");
    });

    it(`${rel}: 不得再交回进程内随机 token 地址`, () => {
      expect(src(rel)).not.toMatch(/\/rest\/membuf\/\$\{(token|prefetchedToken)\}/);
    });
  }

  it("DLNA 渲染器(MA 分支):签名 mem 地址(B 方案后三协议统一原始字节)", () => {
    const code = src("src/services/plugin/renderers/dlna.ts");
    // [B 方案 2026-12-10] 不再交 cast 地址:`/rest/dlna/stream` 会把 MF 的解码 +
    // 转码 + `-af` 整链跑一遍,MA 再处理一次就是双重处理,而且 MA 的 output plan
    // 反而被跳过(音色只在 MF 侧生效、在 MA 侧是死的)。现在只交原始字节。
    expect(code).toMatch(/mintStableMemStreamUrl\(baseUrl,\s*item\.songId\)/);
    expect(code).not.toMatch(/mintStableCastStreamUrl\(/);
    // 旧的进程内会话表 mint 不得回潮(重启后整表清空)
    expect(code).not.toMatch(/mint:\s*\(item, baseUrl\) => createCastSession\(/);
  });

  it("AirPlay 渲染器(MA 分支):签名 mem 地址(不再走 MF 自己的 airplay/stream)", () => {
    const code = src("src/services/plugin/renderers/airplay.ts");
    expect(code).toMatch(/mintStableMemStreamUrl\(baseUrl,\s*item\.songId\)/);
    // 不得回潮到 `/rest/airplay/stream`(MF 自己解码 + 转码 + `-af` 的旧链)
    expect(code).not.toMatch(/createAirPlaySession\(item\.songId/);
  });

  it("路由侧:两条出流端都认签名 token,并单飞回源", () => {
    const code = src("src/routes/rest/index.ts");
    expect(code).toMatch(/resolveStableStreamToken\(token,\s*"mem"\)/);
    expect(code).toMatch(/resolveStableStreamToken\(token,\s*"cast"\)/);
    // 单飞口径(方案A 2026-12-11)：按**条目实例**驱动，不按 songId 记账 ——
    // 后者在条目被清扫重建后会漏驱动新条目，首字节窗口耗尽即假 502
    // (tests/rest/stableStreamRoute.test.ts 可稳定复现)。
    // 2026-12-23 P2:驱动器占用统一到 bufferedFetch 的 claimFillDriver(按条目实例单飞)。
    expect(code).toMatch(/claimFillDriver\(fill\)/);
    expect(code).toMatch(/function driveFillOnce\(fill: MemFill/);
    // 预取命中优先(不因改成稳定地址就丢掉内存直出)
    expect(code).toMatch(/prefetchToken\(songId\)/);
  });
});
