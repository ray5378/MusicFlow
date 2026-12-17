// DLNA 协议专属路由 —— 2026-12-10 阶段二（native 退役）后仅剩一条。
//
// 其余 25 条路由已删除：设备管理（列表/扫描/改名/删除/禁用）与传输控制
// （play/pause/stop/seek/volume/mute/status）以及设备队列（queue/play/enqueue/next/
// prev/active/play-mode/deactivate）在 MA 渲染器架构下全部归 MA 承担 —— MA 模式下
// 设备表的 avTransportUrl/renderingControlUrl 恒空，这些原生 SOAP 调用必然抛错。
// MF 的前端、HA 集成、卡片一律走统一 `/v1/peers/:peerId` 通道（实测前端对
// `/rest/api/v1/dlna/*` 零调用，集成/卡片 0 引用）。
//
// 保留下来的这一条是 **Flutter 客户端 DLNA 投屏**在用的
// （`MusicFlow-client: lib/core/constants/api_constants.dart::dlnaStreamUrl`）：
// 客户端在本地 SSDP 发现设备后向 MF 要一个免鉴权流地址 —— 部分渲染器
// （如 OpenWrt 上的 GMediaRender）拉流时无法携带 Subsonic 的 u/t/s 鉴权参数，
// 只能拉纯 URL 的流。token 短期有效（6h），出流走 `/rest/dlna/stream/:token`。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  and,
  apiError,
  apiErrorStatus,
  db,
  ensurePlayableStream,
  eq,
  getDlnaBaseUrl,
  probeLocalSourceOk,
  songs,
} from "./shared.js";
import { createCastSession } from "../../services/castSession.js";

export function registerDlna(app: Hono): void {
  app.post("/v1/dlna/stream-url", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const songId = body.songId;
    if (!songId) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.songIdRequired"), 400);
    const song = db.select().from(songs).where(eq(songs.id, songId)).get();
    if (!song) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.song.notFound"), 404);
    // 投前预检（P1-2）：签发 token 前确认这首歌当前真的有可用音源，全类型覆盖 ——
    //  - web 行（在线插件源）：有本地缓存文件即可播；否则 ensurePlayableStream 做
    //    Range 探测 + 多源换源（失败会回写可用链，命中即缓存，后续投播零成本）；
    //  - local/webdav 行：probeLocalSourceOk（本地 existsSync 零成本 / WebDAV HEAD
    //    带 5 分钟失败记忆）；主源不可用但组内有 web 备选时放行 —— 流播时会经
    //    resolvePreferredSong 自动切换，预检不越权替它做决定。
    // 验不过 → 409「无可用音源」：客户端收到后直接跳下一首，设备不再吃死链干等。
    {
      const fs = await import("fs");
      let playable = false;
      if ((song.type || "local") === "web") {
        if (song.cachePath && fs.existsSync(song.cachePath)) {
          playable = true;
        } else if (song.pluginEntry) {
          // 投前预检：换源预算 15s（与后台统一），客户端 Dio 超时 30s 内可完整跑完，
          // 命中即回写 songs.url，设备后续拉流走快路径。
          playable = !!(await ensurePlayableStream(song as any));
        } else {
          playable = !!song.url;
        }
      } else if (await probeLocalSourceOk(song as any)) {
        playable = true;
      } else if (song.groupId) {
        playable = !!db
          .select({ id: songs.id })
          .from(songs)
          .where(and(eq(songs.groupId, song.groupId), eq(songs.type, "web")))
          .limit(1)
          .get();
      }
      if (!playable) {
        return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.song.noPlayableSource"), apiErrorStatus(BusinessErrorCode.CONFLICT));
      }
    }
    const deviceId = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : "client-cast";
    const { token, expiresAt } = createCastSession(songId, deviceId, getDlnaBaseUrl(c));
    return c.json({ token, streamUrl: `/rest/dlna/stream/${token}`, expiresAt });
  });
}
