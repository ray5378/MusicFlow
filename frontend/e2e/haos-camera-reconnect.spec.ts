import { expect, test, type Page } from "@playwright/test";
import { loginAsAdmin } from "./auth";

const STATUS = {
  configured: true,
  connected: true,
  state: "connected",
  haVersion: "2026.12.4",
  lastError: null,
  lastSyncAt: null,
  reconnectAttempt: 0,
  entityCount: 1,
  areaCount: 0,
  toggleDomains: [],
};
const DASHBOARD = {
  version: 1,
  dashboard: {
    views: [
      {
        id: "v1",
        title: "Default",
        sections: [
          {
            id: "s1",
            cards: [{ id: "c1", type: "camera", entities: ["camera.test_stream"] }],
          },
        ],
      },
    ],
    entityOverrides: {},
  },
};
const EMPTY_M3U8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ENDLIST\n";

async function prepare(page: Page) {
  await loginAsAdmin(page);
  // HAOS WS 置为静默已连接，避免本地后端 HA 未配置推送覆盖 mock 的 connected 状态。
  await page.addInitScript(() => {
    const Orig = window.WebSocket;
    class NoopWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = Orig.OPEN;
      constructor(url: string | URL) {
        if (!String(url).includes("/ws/haos")) return new Orig(url as any);
      }
      send() {}
      close() {
        this.readyState = Orig.CLOSED;
      }
      addEventListener() {}
      removeEventListener() {}
    }
    (window as any).WebSocket = NoopWebSocket;
  });
  await page.route("**/rest/api/v1/nav", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        entries: [{ id: "haos", path: "/haos", icon: "mdi:home-assistant", title: "HAOS" }],
        order: [],
      }),
    }),
  );
  await page.route("**/rest/api/v1/haos/status", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(STATUS) }),
  );
  await page.route("**/rest/api/v1/haos/dashboard", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(DASHBOARD) }),
  );
  // 默认仅支持 hls:双轨升级路径不影响既有退避/鉴权用例;WebRTC 用例内自行覆盖为 web_rtc。
  await page.route("**/rest/api/v1/haos/camera/**/capabilities", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ frontend_stream_types: ["hls"], two_way_audio: false }),
    }),
  );
  // 摄像头 HLS 统一走 media-ticket(?token=...):默认 mock 票据接口,避免用例依赖真实后端。
  await page.route("**/rest/api/v1/auth/media-ticket", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ticket: "t0", expiresIn: 3600 }) }),
  );
}

async function trackMasterRequests(page: Page, onAttempt: (attempt: number) => Promise<"fail500" | "fail401" | "ok">) {
  const hits: number[] = [];
  let attempt = 0;
  await page.route("**/rest/api/v1/haos/camera/**/hls/**", async (route) => {
    const url = route.request().url();
    // 修复后 master 请求带 ?token=<media-ticket>,按 pathname 判定而非整串 endsWith。
    if (new URL(url).pathname.endsWith("master.m3u8")) {
      hits.push(Date.now());
      attempt += 1;
      const action = await onAttempt(attempt);
      if (action === "fail500") {
        await route.fulfill({ status: 500, body: "upstream down" });
        return;
      }
      if (action === "fail401") {
        await route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthorized"}' });
        return;
      }
    }
    await route.fulfill({
      status: 200,
      contentType: "application/vnd.apple.mpegurl",
      body: EMPTY_M3U8,
    });
  });
  return hits;
}

test("摄像头取流失败按退避自动重连，恢复后停止重试", async ({ page }) => {
  await prepare(page);
  const hits = await trackMasterRequests(page, async (n) => (n <= 2 ? "fail500" : "ok"));
  await page.goto("/haos");
  // 失败态由画面左上角状态角标表达：仍显示「连接中」并出现「重试」按钮（旧「连接失败，正在自动重连…」提示已并入角标）。
  await expect(page.locator(".haos-camera__live")).toContainText("连接中", { timeout: 10000 });
  await expect(page.locator(".haos-camera__live-retry")).toBeVisible({ timeout: 10000 });
  await expect.poll(() => hits.length, { timeout: 22000 }).toBeGreaterThanOrEqual(3);
  const gap = hits[1] - hits[0];
  expect(gap, "首轮退避 3s ±20%").toBeGreaterThanOrEqual(2200);
  expect(gap, "首轮退避 3s ±20%").toBeLessThanOrEqual(5000);
  const settled = hits.length;
  await page.waitForTimeout(2500);
  expect(hits.length, "成功解析 manifest 后不再重连").toBe(settled);
});

test("401 鉴权失效立即刷令牌重试，不进入退避", async ({ page }) => {
  await prepare(page);
  const hits = await trackMasterRequests(page, async (n) => (n === 1 ? "fail401" : "ok"));
  await page.goto("/haos");
  await expect.poll(() => hits.length, { timeout: 8000 }).toBeGreaterThanOrEqual(2);
  expect(hits[1] - hits[0], "401 应 0ms 立即重试").toBeLessThan(1200);
});

test("连续 401 只立即重试一次，随后转入退避避免 0ms 循环", async ({ page }) => {
  await prepare(page);
  const hits = await trackMasterRequests(page, async () => "fail401");
  await page.goto("/haos");
  await expect.poll(() => hits.length, { timeout: 8000 }).toBeGreaterThanOrEqual(2);
  expect(hits[1] - hits[0], "首次 401 应立即刷令牌重试").toBeLessThan(1200);
  await expect.poll(() => hits.length, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
  const gap = hits[2] - hits[1];
  expect(gap, "再次 401 应进入 3s 退避").toBeGreaterThanOrEqual(2200);
  expect(gap, "再次 401 应进入 3s 退避").toBeLessThanOrEqual(5000);
});

test("页面隐藏期间取消重连定时器，恢复可见立即重连", async ({ page }) => {
  await prepare(page);
  const hits = await trackMasterRequests(page, async () => "fail500");
  await page.goto("/haos");
  await expect.poll(() => hits.length, { timeout: 8000 }).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const beforeHide = hits.length;
  await page.waitForTimeout(5000);
  expect(hits.length, "隐藏期间零重试").toBe(beforeHide);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => hits.length, { timeout: 6000 }).toBeGreaterThan(beforeHide);
});

// HEVC 播放列表(无 HEVC 解码的浏览器会 MSE 拒绝 → hls.js fatal MEDIA_ERROR):
// 对齐 HA 的降级路径 —— 编解码类 fatal 切 MJPEG 兜底,而不是无限退避重连黑屏。
const HEVC_MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS=\"hvc1.1.6.L150\"\nsub.m3u8\n";
const HEVC_SUB =
  "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nseg0.m4s\n";
// 1x1 JPEG(最小合法图片,保证 <img> 可触发 load)。
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

test("浏览器不支持流编码时降级 MJPEG 兜底(对齐 HA)", async ({ page }) => {
  await prepare(page);
  const masterHits: number[] = [];
  await page.route("**/rest/api/v1/haos/camera/**/hls/master.m3u8*", (r) => {
    masterHits.push(Date.now());
    void r.fulfill({ status: 200, contentType: "application/vnd.apple.mpegurl", body: HEVC_MASTER });
  });
  await page.route("**/rest/api/v1/haos/camera/**/hls/sub.m3u8", (r) =>
    void r.fulfill({ status: 200, contentType: "application/vnd.apple.mpegurl", body: HEVC_SUB }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/hls/seg0.m4s", (r) =>
    void r.fulfill({ status: 200, contentType: "video/iso.segment", body: "segdata" }),
  );
  await page.route("**/rest/api/v1/auth/media-ticket", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ticket: "t0", expiresIn: 3600 }) }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/mjpeg*", (r) =>
    r.fulfill({ status: 200, contentType: "image/jpeg", body: Buffer.from(TINY_JPEG_B64, "base64") }),
  );
  await page.goto("/haos");
  await expect(page.locator("img.haos-camera__video"), "编解码失败后应切到 MJPEG 兜底").toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(4000);
  expect(masterHits.length, "MJPEG 兜底成功后不再重试 HLS master").toBe(1);
});

// 有效 H.264 播放列表 + 真实 fMP4 分段(ffmpeg 生成,见 e2e/fixtures/camera/):
// MSE 接受 avc 且分段可播,hls 正常挂载不报 fatal,用于验证「升级失败静默留在 HLS」。
import { readFileSync } from "node:fs";
import path from "node:path";
const AVC_MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.64001f"\nsub.m3u8\n';
const AVC_SUB_LIVE =
  '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:0.4,\nseg0.m4s\n#EXTINF:0.4,\nseg1.m4s\n';
const FIXTURES = (name: string) => path.resolve(process.cwd(), "e2e/fixtures/camera", name);

test("WebRTC 升级协商失败时静默留在 HLS", async ({ page }) => {
  await prepare(page);
  // 覆盖默认 capabilities:声明支持 web_rtc(触发后台升级),但 offer 接口失败。
  await page.route("**/rest/api/v1/haos/camera/**/capabilities", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ frontend_stream_types: ["web_rtc", "hls"], two_way_audio: false }),
    }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/webrtc/client-config", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configuration: {} }) }),
  );
  const offerHits: number[] = [];
  await page.route("**/rest/api/v1/haos/camera/**/webrtc/offer", (r) => {
    offerHits.push(Date.now());
    void r.fulfill({ status: 502, body: "relay down" });
  });
  const masterHits: number[] = [];
  await page.route("**/rest/api/v1/haos/camera/**/hls/master.m3u8*", (r) => {
    masterHits.push(Date.now());
    void r.fulfill({ status: 200, contentType: "application/vnd.apple.mpegurl", body: AVC_MASTER });
  });
  await page.route("**/rest/api/v1/haos/camera/**/hls/sub.m3u8", (r) =>
    void r.fulfill({ status: 200, contentType: "application/vnd.apple.mpegurl", body: AVC_SUB_LIVE }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/hls/init.m4s", (r) =>
    void r.fulfill({ status: 200, contentType: "video/mp4", body: readFileSync(FIXTURES("init.mp4")) }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/hls/seg0.m4s", (r) =>
    void r.fulfill({ status: 200, contentType: "video/iso.segment", body: readFileSync(FIXTURES("seg0.m4s")) }),
  );
  await page.route("**/rest/api/v1/haos/camera/**/hls/seg1.m4s", (r) =>
    void r.fulfill({ status: 200, contentType: "video/iso.segment", body: readFileSync(FIXTURES("seg1.m4s")) }),
  );
  await page.goto("/haos");
  await expect.poll(() => masterHits.length, { timeout: 8000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => offerHits.length, { timeout: 8000 }).toBe(1, "升级失败只静默尝试一次");
  await page.waitForTimeout(5000);
  const placeholderVisible = await page.locator(".haos-camera__placeholder").isVisible().catch(() => false);
  expect(placeholderVisible, "升级失败静默留在 HLS,不进错误占位").toBe(false);
  expect(masterHits.length, "HLS 正常播放后不再重连").toBe(1);
});
