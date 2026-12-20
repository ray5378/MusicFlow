// 关键词漫游接口(关键词列表 / 关键词命中歌单分页)。
// 权限与 /v1/genres 一致:LIBRARY_BROWSE;插件停用时列表返回空 items(+disabled),
// 详情接口按 404 处理(三端对空 items 自然隐藏入口)。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  PERM,
  apiError,
  apiErrorStatus,
  permMiddleware,
} from "./shared.js";
import {
  getKeywordsForUser,
  getKeywordPlaylists,
  isKeywordRoamEnabled,
} from "../../services/plugin/keywordRoam.js";

export function registerKeywords(app: Hono): void {
  app.use("/v1/keywords", permMiddleware(PERM.LIBRARY_BROWSE));
  app.use("/v1/keywords/*", permMiddleware(PERM.LIBRARY_BROWSE));

  // GET /v1/keywords:全部关键词(按配置顺序,含 0 计数),计数按当前用户可见范围计算。
  app.get("/v1/keywords", (c) => {
    const user = c.get("user") as any;
    const res = getKeywordsForUser(user?.id);
    if (res.disabled) return c.json({ success: true, items: [], disabled: true });
    return c.json({ success: true, items: res.items });
  });

  // GET /v1/keywords/:id/playlists:某关键词命中的歌单分页(只含歌单,不含歌曲)。
  app.get("/v1/keywords/:id/playlists", (c) => {
    const user = c.get("user") as any;
    const id = c.req.param("id")!;
    if (!isKeywordRoamEnabled()) {
      return c.json(
        apiError(BusinessErrorCode.NOT_FOUND, "errors.keyword.notFound"),
        apiErrorStatus(BusinessErrorCode.NOT_FOUND),
      );
    }
    const res = getKeywordPlaylists(id, user?.id, {
      page: parseInt(c.req.query("page") || "1", 10) || 1,
      pageSize: parseInt(c.req.query("pageSize") || "20", 10) || 20,
      query: c.req.query("query"),
    });
    if (!res) {
      return c.json(
        apiError(BusinessErrorCode.NOT_FOUND, "errors.keyword.notFound"),
        apiErrorStatus(BusinessErrorCode.NOT_FOUND),
      );
    }
    return c.json({ success: true, ...res });
  });
}
