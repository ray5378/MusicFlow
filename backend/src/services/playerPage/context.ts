// 播放器页上下文:把 Hono 的登录态换算成插件可用的 ctx(权限只在服务端算)。
import type { Context } from "hono";
import type { PlayerPageContext } from "../../plugins/types.js";
import { hasPerm, PERM } from "../access.js";
import { sanitizeClientId } from "../../utils/peerId.js";

export function playerPageContext(c: Context): PlayerPageContext {
  const user: any = c.get("user");
  const userId: string = user?.id ?? "";
  const isAdmin = !!user?.isAdmin;
  return {
    userId,
    isAdmin,
    clientId: sanitizeClientId(c.req.header("x-mf-client-id")) ?? sanitizeClientId(c.req.query("clientId")),
    perms: {
      use: hasPerm(userId, isAdmin, PERM.RENDERER_USE),
      manage: hasPerm(userId, isAdmin, PERM.RENDERER_MANAGE),
    },
  };
}
