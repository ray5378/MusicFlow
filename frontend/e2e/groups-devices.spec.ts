import { test, expect, type Page } from "@playwright/test";

// 播放器页(Groups)设备操作按钮的手机端守卫:
//  1. 完整交互链路:设备初始启用 → 点击「禁用」(确认弹窗) → 后端状态翻转 →
//     页面重载行 → 按钮变「恢复」(离线设备还出现「删除」)——全程在 390px 下断言
//     设备行不横向溢出、按钮不重叠、不遮住相邻内容。
//  2. 页面已默认走统一播放器页壳(PlayerPageShell):
//       GET /rest/api/v1/player-page/modules  → 模块清单(带 rowsUrl)
//       GET <rowsUrl>                          → 模块行(每个设备一行)
//     因此这里 mock 聚合接口下发行,不再 mock 旧的 GET /v1/dlna/devices 列表。
//     行上的「禁用/恢复」「删除」按钮调用统一台账端点
//     PUT /rest/api/v1/peers/:peerId/disabled 与 DELETE /rest/api/v1/peers/:peerId
//     (v5.1.0 A4 起 native 的 /v1/dlna/devices/* 已退役,这里 mock 必须跟真实一致,
//      否则断言全绿但链路早已断 —— 与 v5.1.5 删掉的 sendspin e2e 同类假绿)。
//     「重命名」是前端本地动作(clientAction: rename-peer → playerPrefs),不发请求。

const ADMIN = { username: "admin", password: "admin" };

// 状态机:初始为「启用」态,PUT /disabled 翻转,rows 返回当前状态。
// 设备2 初始离线 → 禁用后出现 恢复/重命名/删除 三按钮(最宽组合)。
let state = {
  devices: [
    {
      id: "dlna-dev-online",
      name: "HI-VI H5MKII 客厅蓝牙音箱 (WiFi)",
      displayName: "HI-VI H5MKII 客厅蓝牙音箱 (WiFi)",
      alias: "客厅主音箱",
      available: true,
      disabled: false,
      manufacturer: "Linkplay",
      model: "H5MKII",
    },
    {
      id: "dlna-dev-offline",
      name: "书房音箱 A300-长名字超长版本用于测试挤压",
      displayName: "书房音箱 A300-长名字超长版本用于测试挤压",
      alias: "旧书房音箱",
      available: false,
      disabled: false,
      manufacturer: "Linkplay",
      model: "A300",
    },
  ],
};

/** 按后端 dlna 插件的 playerPageRows() 形状,把设备状态转成模块行。 */
function dlnaRows() {
  return state.devices.map((d) => {
    const title = (d.alias || d.name || d.id).trim();
    const peerId = `dlna:${d.id}`;
    const actions: any[] = [
      {
        key: "output",
        labelKey: "groups.outputConfig",
        icon: "SlidersHorizontal",
        component: "audio-output",
        componentProps: { peerIds: [peerId], title },
      },
      {
        key: "rename",
        labelKey: "groups.rename",
        icon: "Pencil",
        clientAction: "rename-peer",
        componentProps: { peerId },
      },
      {
        key: "disabled",
        labelKey: d.disabled ? "groups.enable" : "groups.disable",
        icon: "CircleSlash",
        variant: d.disabled ? "default" : "danger",
        confirmKey: d.disabled ? "groups.enableConfirm" : "groups.disableConfirm",
        request: {
          method: "PUT",
          url: `/v1/peers/${peerId}/disabled`,
          body: { disabled: !d.disabled },
        },
        successKey: d.disabled ? "groups.enabledNamed" : "groups.disabledNamed",
      },
    ];
    if (!d.available) {
      actions.push({
        key: "delete",
        labelKey: "groups.delete",
        icon: "Trash2",
        variant: "danger",
        confirmKey: "groups.deleteDeviceConfirm",
        request: { method: "DELETE", url: `/v1/peers/${peerId}` },
        successKey: "groups.deviceDeleted",
      });
    }
    return {
      key: peerId,
      peerId,
      title,
      subtitle: d.manufacturer || d.model || "",
      icon: "Monitor",
      available: !!d.available,
      disabled: !!d.disabled,
      renamed: !!d.alias,
      tags: [
        ...(d.available ? [] : [{ textKey: "groups.offline", type: "warning" }]),
        ...(d.disabled ? [{ textKey: "common.disabled", type: "danger" }] : []),
        ...(d.alias ? [{ textKey: "groups.renamed", type: "warning" }] : []),
      ],
      actions,
    };
  });
}

const MODULES = [
  {
    id: "dlna",
    pluginId: "dlna-renderer",
    titleKey: "groups.dlnaDevices",
    emptyKey: "groups.noDlnaDevices",
    icon: "Monitor",
    order: 20,
    supportsScan: true,
    layout: "list",
    rowsUrl: "/v1/player-page/modules/dlna/rows",
    moduleActions: [],
  },
];

async function loginAsAdmin(page: Page) {
  const resp = await page.request.post("/rest/api/v1/auth/login", { data: ADMIN });
  expect(resp.ok(), "登录接口应成功(admin/admin)").toBeTruthy();
  const data = await resp.json();
  await page.addInitScript((d) => {
    localStorage.setItem("token", d.token);
    localStorage.setItem("username", d.username);
    localStorage.setItem("isAdmin", String(d.isAdmin));
    localStorage.setItem("userSalt", d.subsonicSalt || d.subsonicToken || "");
    localStorage.setItem("userId", String(d.id));
    localStorage.setItem("mustChangePassword", "false");
  }, data);
}

/** 在页面内测量设备行布局问题,返回问题描述数组(空 = 干净)。 */
async function measureRows(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const pageOverflow =
      document.documentElement.scrollWidth - document.documentElement.clientWidth;
    if (pageOverflow > 1) out.push(`页面横向溢出 ${pageOverflow}px`);
    const rows = Array.from(document.querySelectorAll(".device-row"));
    rows.forEach((row, ri) => {
      const rb = (row as HTMLElement).getBoundingClientRect();
      if (rb.right > window.innerWidth + 1)
        out.push(`设备行#${ri} 右缘 ${Math.round(rb.right)}px 越出视口`);
      if (rb.bottom > window.innerHeight + 1)
        out.push(`设备行#${ri} 下缘 ${Math.round(rb.bottom)}px 越出视口(底部被遮)`);
      const btns = Array.from(row.querySelectorAll("button")).map((b) =>
        b.getBoundingClientRect()
      );
      for (let i = 0; i < btns.length; i++) {
        if (btns[i].right > rb.right + 1)
          out.push(`设备行#${ri} 按钮#${i} 越出设备行右缘 ${Math.round(btns[i].right - rb.right)}px`);
        for (let j = i + 1; j < btns.length; j++) {
          const a = btns[i], b = btns[j];
          const overlap =
            a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
          if (overlap) out.push(`设备行#${ri} 按钮#${i} 与 #${j} 重叠`);
        }
      }
      const next = (row as HTMLElement).nextElementSibling as HTMLElement | null;
      if (next && next.classList.contains("device-row")) {
        const nb = next.getBoundingClientRect();
        if (nb.top < rb.bottom - 1)
          out.push(`设备行#${ri} 与 #${ri + 1} 重叠(${Math.round(rb.bottom - nb.top)}px)`);
      }
      const info = row.querySelector(".device-row-info") as HTMLElement | null;
      const actions = row.querySelector(".device-row-actions") as HTMLElement | null;
      if (info && actions) {
        const ib = info.getBoundingClientRect();
        const ab = actions.getBoundingClientRect();
        // 仅当二者在垂直方向也重叠(即同一行)时才算遮挡——窄屏下操作按钮整行
        // 换行到信息区下方属正常布局,不能用纯水平位置误报。
        const verticallyOverlap = ab.top < ib.bottom - 1 && ab.bottom > ib.top + 1;
        if (verticallyOverlap && ab.left < ib.right - 1)
          out.push(`设备行#${ri} 操作按钮与信息区重叠(${Math.round(ib.right - ab.left)}px)`);
      }
    });
    return out;
  });
}

/** 新壳用 ElMessageBox 做二次确认(按钮文案 = common.confirm「确定」)。 */
async function confirmDialog(page: Page) {
  await page.locator(".el-message-box__btns").getByRole("button", { name: "确定" }).click();
}

test("播放器页设备禁用交互链路:手机端(390px)不溢出且不遮挡相邻内容", async ({ page }) => {
  await loginAsAdmin(page);

  // mock 聚合接口:模块清单 + 每个模块的行;动作接口照旧走真实 URL。
  await page.route("**/rest/api/v1/player-page/modules", (route) =>
    route.fulfill({ json: { modules: MODULES } })
  );
  await page.route("**/rest/api/v1/player-page/modules/dlna/rows", (route) =>
    route.fulfill({ json: { rows: dlnaRows() } })
  );
  // PUT /v1/peers/:peerId/disabled 翻转对应设备并回包;随后壳会重新拉 rows。
  // peerId 形如 `dlna:dlna-dev-online`,URL 里带冒号但不含斜杠。
  await page.route("**/rest/api/v1/peers/*/disabled", async (route) => {
    const url = route.request().url();
    const peerId = decodeURIComponent(url.match(/peers\/([^/]+)\/disabled/)?.[1] || "");
    const id = peerId.replace(/^dlna:/, "");
    const body = route.request().postDataJSON() || {};
    state = {
      devices: state.devices.map((d) =>
        d.id === id ? { ...d, disabled: !!body.disabled } : d
      ),
    };
    await route.fulfill({ json: { success: true } });
  });
  // DELETE /v1/peers/:peerId —— 离线设备行上的「删除」按钮(当前用例不点,占位以防漏 mock)。
  await page.route("**/rest/api/v1/peers/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const url = route.request().url();
    const id = decodeURIComponent(url.match(/peers\/([^/]+)$/)?.[1] || "").replace(/^dlna:/, "");
    state = { devices: state.devices.filter((d) => d.id !== id) };
    await route.fulfill({ json: { success: true } });
  });

  await page.goto("/groups", { waitUntil: "load" });
  // 用更窄的 360px 视口模拟小屏手机(390 默认之外的最坏情况)。
  await page.setViewportSize({ width: 360, height: 800 });
  await page.locator(".device-row").first().waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(300);

  const all = (await measureRows(page)).slice();
  const stage = (name: string) => `[${name}]`;

  // 阶段 1:启用态(按钮=禁用/重命名)
  expect(
    (await measureRows(page)).join("\n"),
    `${stage("启用态")} 设备行存在溢出/遮挡`
  ).toBe("");

  // 阶段 2:禁用「离线设备」(最宽组合 → 恢复/重命名/删除)
  const offlineRow = page.locator(".device-row").nth(1);
  await offlineRow.getByRole("button", { name: "禁用" }).click();
  await confirmDialog(page);
  await page.waitForTimeout(400); // PUT → 重载列表 → 重新渲染
  expect(
    (await measureRows(page)).join("\n"),
    `${stage("禁用离线设备后")} 设备行存在溢出/遮挡(恢复/重命名/删除组合)`
  ).toBe("");

  // 阶段 3:再禁用「在线设备」(恢复/重命名组合)
  const onlineRow = page.locator(".device-row").first();
  await onlineRow.getByRole("button", { name: "禁用" }).click();
  await confirmDialog(page);
  await page.waitForTimeout(400);
  expect(
    (await measureRows(page)).join("\n"),
    `${stage("禁用在线设备后")} 设备行存在溢出/遮挡`
  ).toBe("");

  // 阶段 4:恢复(反向链路)第一个设备 → 布局仍干净
  await page.locator(".device-row").first().getByRole("button", { name: "恢复" }).click();
  await confirmDialog(page);
  await page.waitForTimeout(400);
  expect(
    (await measureRows(page)).join("\n"),
    `${stage("恢复设备后")} 设备行存在溢出/遮挡`
  ).toBe("");

  // 截图留档(失败时随报告上传)
  await page.screenshot({ path: "test-results/groups-devices-mobile.png", fullPage: true });
  expect(all).toEqual([]); // 占位保持类型
});
