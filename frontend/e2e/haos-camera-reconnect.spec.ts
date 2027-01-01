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
}

async function trackMasterRequests(page: Page, onAttempt: (attempt: number) => Promise<"fail500" | "fail401" | "ok">) {
  const hits: number[] = [];
  let attempt = 0;
  await page.route("**/rest/api/v1/haos/camera/**/hls/**", async (route) => {
    const url = route.request().url();
    if (url.endsWith("master.m3u8")) {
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
  await expect(page.getByText("连接失败，正在自动重连…")).toBeVisible({ timeout: 10000 });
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
