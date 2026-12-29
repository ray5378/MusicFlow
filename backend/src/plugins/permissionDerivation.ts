// ==================== 能力 → 权限推导（唯一实现源） ====================
//
// 外置插件若漏写 plugin.json 的 permissions(尤其 `net`),沙箱里所有走
// host.http / host.net 的能力(搜索/歌词/封面/推荐…)会被权限门控静默拒绝。
// 这里按 capabilities 推导出必需权限,与声明权限取并集:无论开发者是否手写
// 对权限,平台都自动补齐,根除「漏写 permissions 静默失效」问题。
//
// 根因(2026-12):本表原在 discovery.ts 内;manifest 契约校验(manifestConsistency.ts)
// 也需要同一份推导结果来判断「index.js 是否超出 plugin.json 授权」,故下沉为
// 独立模块,discovery.ts 继续 re-export derivePermissions 保持既有引用不变。
//
// 映射依据(backend/src/plugins/sandbox.ts 的 hostAsync 调用点):
//   host.http → net,host.storage → storage,host.fs → fs,host.command → command,
//   host.net → net,host.ws → websocket,host.jsenv → jsenv,host.songs → songs:read,
//   host.comm → inter-plugin。具体能力的 impl 内部会调用哪些 host.* 由插件决定,
// 这里取「该能力可能用到」的最小权限集(网络型能力一律 net)。

const CAP_PERMISSIONS: Record<string, string[]> = {
  // qrLogin:扫码登录走 host.http 取/轮询平台二维码 + host.storage 存会话与绑定态。
  qrLogin: ["net", "storage"],
  // 源 / 在线能力:实现几乎都走 host.http 取数据 → net
  search: ["net"],
  playlistSearch: ["net"], // searchPlaylists 走 host.http
  songSearch: ["net"], // searchSongs 走 host.http
  artistSearch: ["net"], // searchArtists 走 host.http
  albumSearch: ["net"], // searchAlbums 走 host.http
  recommend: ["net"],
  playlistSongs: ["net"],
  stream: ["net"], // 兜底流可能走 host.http;即使仅构造 URL,补 net 也无害
  webRotation: [], // 核心 purge 定时器触发,插件无需权限
  autoMatch: ["net"],
  lyricProvider: ["net"], // searchLyrics 走 host.http
  coverProvider: ["net"], // searchCover 走 host.http
  lyrics: ["net"], // legacy source-lyrics
  scrobbler: ["net"], // onPlay/onScrobble 通常上报到外部服务
  artistInfo: ["net"], // fetchArtistInfo 走 host.http
  playlistImport: ["net"], // fetchPlaylist 走 host.http
  // 文件型:解析上传的歌单文件需要 host.fs
  playlistFile: ["fs"],
  // 调度型:持久化候选池 / 重新拉取需要 storage,部分实现会联网
  dailyPlaylist: ["storage", "net"],
  localPlaylist: ["storage"],
  playlistSync: ["storage", "net"],
  playlistCleanup: ["playlists:read", "playlists:write"],
  // 设备投射:发现/投送设备走网络
  renderer: ["net"],
};

/** 按 capabilities 推导插件需要的权限集合(去重)。 */
export function derivePermissions(caps: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const c of caps || []) {
    for (const p of CAP_PERMISSIONS[c] || []) out.add(p);
  }
  return [...out];
}
