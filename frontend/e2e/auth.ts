import { expect, type Page } from "@playwright/test";

/** 后端 seed 的初始管理员(弱口令,首次登录被服务端强制改密)。 */
export const ADMIN = { username: "admin", password: "admin" };
/** e2e 把 admin 改成的强口令(整轮 e2e 共用一个临时库,首个用例改密后其余复用)。 */
const STRONG_PASSWORD = "MfE2ePass-2027";
/** 会话凭据走 HttpOnly cookie;用 cookie 访问 JSON API 时必须带的自定义头(服务端 CSRF 门槛)。 */
export const WEB_HEADERS = { "X-MF-Requested-With": "web" };

async function tryLogin(page: Page, password: string) {
  return page.request.post("/rest/api/v1/auth/login", {
    data: { username: ADMIN.username, password },
  });
}

// 记住本 worker 上一次成功的口令，避免每个用例都先试旧口令触发登录限流锁号。
let knownPassword: string | null = null;

/**
 * 登录管理员并准备页面上下文:
 *  1) 2027-01-01 起登录下发 HttpOnly cookie(page.request 与浏览器上下文共享 cookie),
 *     不再依赖 localStorage 里的 token;
 *  2) 服务端强制首次改密:admin/admin 登录后 mustChangePassword=true 时,先把口令改成
 *     强口令再重新登录(两个并行 project 可能竞争改密,失败一方直接换新口令登录)。
 */
export async function loginAsAdmin(page: Page) {
  const ordered = knownPassword === STRONG_PASSWORD
    ? [STRONG_PASSWORD, ADMIN.password]
    : [ADMIN.password, STRONG_PASSWORD];
  let used = ordered[0];
  let resp = await tryLogin(page, used);
  if (!resp.ok()) {
    used = ordered[1];
    resp = await tryLogin(page, used);
  }
  expect(resp.ok(), "登录接口应成功(admin/admin 或已改密的强口令)").toBeTruthy();
  knownPassword = used;
  let data = await resp.json();
  if (data.mustChangePassword) {
    await page.request.put(`/rest/api/v1/users/${data.id}/password`, {
      headers: { Authorization: `Bearer ${data.token}` },
      data: { oldPassword: ADMIN.password, newPassword: STRONG_PASSWORD },
    });
    resp = await tryLogin(page, STRONG_PASSWORD);
    expect(resp.ok(), "改密后应能用新口令登录").toBeTruthy();
    knownPassword = STRONG_PASSWORD;
    data = await resp.json();
  }
  const authHeaders = { Authorization: `Bearer ${data.token}` };
  // 每次导航前写入 localStorage,使 app 以 admin 身份启动且不跳改密页(仅界面画像,凭据在 cookie)。
  await page.addInitScript((d) => {
    localStorage.setItem("username", d.username);
    localStorage.setItem("isAdmin", String(d.isAdmin));
    localStorage.setItem("userId", String(d.id));
    localStorage.setItem("mustChangePassword", "false");
  }, data);
  return { data, authHeaders };
}
