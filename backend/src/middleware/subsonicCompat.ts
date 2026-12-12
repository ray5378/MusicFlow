import type { Context, Hono, Next } from "hono";

const VIEW_SUFFIX = ".view";

/**
 * Subsonic / OpenSubsonic 兼容层:`.view` 后缀 + 表单 POST 重放。
 *
 * ## 为什么在入口做,而不是给每个路由补一条 POST 注册
 * Subsonic 规范要求**所有端点同时接受 GET 与 POST**,参数可放 query 或表单体。
 * 本仓 `/rest/index.ts` 里的上百个路由历史上只写了 `restRoutes.get(...)`,而
 * `libopensonic` —— 也就是 MA 的 `opensubsonic` provider 用的客户端 —— 默认
 * `use_views=True`(每条请求带 `.view`)并且**用 POST 表单**请求信息类端点。
 *
 * 现场后果(2026-12-12,MA ↔ MF 的 OpenSubsonic POC):
 *   `POST /rest/getSong.view` → 404 ⇒ MA 拿不到 Track 详情,队列里只剩 MF 下发的
 *   `mem` id,UI 上曲名是一串 base64(`eyJrIjoibWVtIiwi…`)、歌手 `[unknown]`、无封面。
 *
 * 逐个给路由补 POST 需要改上百处注册点,而且 `.view` 别名在 Hono `app.route()`
 * 的路由快照语义下补不进去(见 index.ts 里 `registerRestViewAliases` 的注释)。
 * 所以在入口统一归一化一次,handler 一个字都不动 —— 它们全部通过 `getParam()`
 * 读「query + form 合并参数」,归一化后参数只会更全。
 *
 * ## 边界
 *  - 只作用于挂载点 `/rest/*`;`/rest/api/*` 是 MF 自己的 JSON API,原样放行;
 *  - 只搬**表单**(`application/x-www-form-urlencoded` / `multipart/form-data`,
 *    以及无 content-type 的空体 POST);JSON body 的 POST 不猜语义,直接放行;
 *  - `stream` / `download` 这类二进制响应端点客户端一律 GET,重放也只发生在
 *    参数型表单 POST,不会把音频体搬进 query。
 */
export function subsonicCompat(app: Hono<any>) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const rawPath = c.req.path;
    // MF 自有 JSON API(鉴权走请求头/JSON body),与 Subsonic 语义无关。
    if (rawPath.startsWith("/rest/api/")) return next();

    const method = c.req.method;
    const hasViewSuffix = rawPath.endsWith(VIEW_SUFFIX);

    // GET / HEAD 带 `.view`:剥后缀原样重放(无 body,可直接复刻请求)。
    if (hasViewSuffix && (method === "GET" || method === "HEAD")) {
      const url = new URL(c.req.url);
      url.pathname = url.pathname.slice(0, -VIEW_SUFFIX.length);
      return app.fetch(new Request(url.toString(), c.req.raw));
    }

    if (method === "POST" || method === "PUT") {
      const contentType = (c.req.header("content-type") || "").toLowerCase();
      const isFormBody =
        contentType === "" ||
        contentType.includes("application/x-www-form-urlencoded") ||
        contentType.includes("multipart/form-data");
      if (!isFormBody) return next();

      const parsed = (await c.req.parseBody().catch(() => ({}))) as Record<
        string,
        string | File | (string | File)[]
      >;
      const url = new URL(c.req.url);
      if (hasViewSuffix) url.pathname = url.pathname.slice(0, -VIEW_SUFFIX.length);
      for (const [key, value] of Object.entries(parsed)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          // 文件字段(upload 之类)塞不进 query,跳过:参数型端点不收文件体。
          if (typeof item === "string") url.searchParams.append(key, item);
        }
      }
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-type");
      headers.delete("content-length");
      headers.delete("transfer-encoding");
      return app.fetch(new Request(url.toString(), { method: "GET", headers }));
    }

    return next();
  };
}
