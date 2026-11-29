// 播放器页统一接口(§20.6.4)。
//
// 模块清单 / 行 / 动态选项 / 统一扫描全部挂在这里,避免每新增协议就加一条路由。
// 本文件不出现任何协议字面量:模块 id 与动作 URL 都由插件下发。
import type { Hono } from "hono";
import { PERM, permMiddleware } from "./shared.js";
import { apiError, BusinessErrorCode } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import { playerPageContext } from "../../services/playerPage/context.js";
import {
  getPlayerPageOptions,
  getPlayerPageRows,
  listPlayerPageModules,
  scanPlayerPageModules,
} from "../../services/playerPage/registry.js";

const log = createLogger("playerPage");

function internal(c: any, what: string, e: unknown) {
  log.error(`[playerPage] ${what} failed: ${(e as any)?.message || e}`);
  return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.internal"), 500);
}

export function registerPlayerPage(app: Hono): void {
  // 当前用户可见模块(已按权限过滤、按 order 升序)。
  app.get("/v1/player-page/modules", (c) => {
    try {
      return c.json({ modules: listPlayerPageModules(playerPageContext(c)) });
    } catch (e) {
      return internal(c, "modules", e);
    }
  });

  // 某模块的归一化行;未知 id / 无权限 → 404(不区分,避免探测)。
  app.get("/v1/player-page/modules/:id/rows", async (c) => {
    try {
      const rows = await getPlayerPageRows(c.req.param("id")!, playerPageContext(c));
      if (!rows) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playerPage.moduleNotFound"), 404);
      return c.json({ rows });
    } catch (e) {
      return internal(c, "rows", e);
    }
  });

  // 动态选项(如群组成员候选)。
  app.get("/v1/player-page/options/:key", async (c) => {
    try {
      const options = await getPlayerPageOptions(c.req.param("key")!, playerPageContext(c));
      if (options === null) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playerPage.optionNotFound"), 404);
      return c.json({ options });
    } catch (e) {
      return internal(c, "options", e);
    }
  });

  // 触发所有可扫描模块;需 renderer.use(与原 /v1/dlna/scan、/v1/airplay/scan 一致)。
  app.post("/v1/player-page/scan", permMiddleware(PERM.RENDERER_USE), async (c) => {
    try {
      return c.json(await scanPlayerPageModules(playerPageContext(c)));
    } catch (e) {
      return internal(c, "scan", e);
    }
  });
}
