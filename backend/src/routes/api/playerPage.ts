// 播放器页统一接口(§20.6.4)。
//
// 当前只提供「统一扫描」:切换器 / 播放器页壳共用一个入口,按插件声明逐模块返回结果。
// 模块列表与行数据接口随 B3/B4 落地,统一挂在本文件下,避免每新增协议就加一条路由。
import type { Hono } from "hono";
import { PERM, permMiddleware } from "./shared.js";
import { scanAllPlayerTargets } from "../../services/playerPage/scan.js";

export function registerPlayerPage(app: Hono): void {
  // 触发所有「可扫描」来源;需 renderer.use(与原 /v1/dlna/scan、/v1/airplay/scan 一致)。
  app.post("/v1/player-page/scan", permMiddleware(PERM.RENDERER_USE), async (c) => {
    return c.json(await scanAllPlayerTargets());
  });
}
