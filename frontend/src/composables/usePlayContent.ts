import { usePlayerStore } from "@/stores/player";
import api from "@/api";

function sub(albumRes: any): any[] {
  return albumRes?.data?.["subsonic-response"]?.album?.song || [];
}

// ---- 歌单自动匹配节流（与后端 services/playlist/autoMatch.ts 的 TTL 对齐）----
// 「播放全部」会顺带对歌单做一次在线自动匹配（让历史上被门禁拦下的曲目自愈）。
// 同一歌单 24h 内只允许自动跑一次：反复点「播放全部」会连续打在线源（实测 71 条约
// 91s，连点即 429）。手动「批量匹配」按钮不受此限制。
const AUTO_MATCH_TTL_MS = 24 * 60 * 60 * 1000;
const lastAutoMatchAt = new Map<string, number>();

/** 该歌单是否处在自动匹配的节流窗口内。 */
export function isAutoMatchThrottled(playlistId: string): boolean {
  const at = lastAutoMatchAt.get(playlistId);
  return !!at && Date.now() - at < AUTO_MATCH_TTL_MS;
}

/** 记下「刚自动匹配过」，开启下一轮 24h 节流窗口。 */
export function markAutoMatch(playlistId: string): void {
  lastAutoMatchAt.set(playlistId, Date.now());
  if (lastAutoMatchAt.size > 500) {
    const now = Date.now();
    for (const [k, v] of lastAutoMatchAt) if (now - v >= AUTO_MATCH_TTL_MS) lastAutoMatchAt.delete(k);
    if (lastAutoMatchAt.size > 500) lastAutoMatchAt.clear();
  }
}

/** `/v1/play` 的 type 取值（与后端 services/content.ts 一一对应）。 */
type ContentType = "playlist" | "album" | "artist";

export function usePlayContent() {
  const player = usePlayerStore();

  // 「整份内容一次点播」的统一入口：先声明队列来源，再起播。
  //
  // 为什么要声明：投屏（DLNA/群组）起播有两条通道 ——
  //   主通道 POST /rest/api/v1/play {peerId, type, id, songId}（几百字节）
  //   兜底通道 POST /v1/peers/:id/queue/play {items, startIndex}（整队，MB 级）
  // 声明了来源，startCastPlayback 才能走主通道；不声明就退化成整队推送，
  // 而整队推送在公网入口会被 Lucky WAF 的体积闸门 403 掉（≈300 首即触发）。
  //
  // 本机播放时 contentOrigin 只是被忽略（无副作用），故无需分支。
  function playWholeContent(type: ContentType, id: string, songs: any[]) {
    player.setContentOrigin(type, id);
    player.playQueue(songs, 0);
  }

  /// 歌单全量分解结果。`playable` 是权威可播队列（顺序 = 后端 position 序），
  /// `unmatched` 是「曲库中未找到」的占位行（带 entryId，可送去在线源现场匹配）。
  interface PlaylistTracks {
    all: any[];
    playable: any[];
    unmatched: any[];
  }

  // 分页拉全量 tracks（而非只吃首屏窗口）。这是歌单「播放全部」的唯一正确数据源：
  //
  //  - 顺序 = 后端 `orderBy(position, id)`，与投屏 resolveContentSongs 同源；
  //  - 包含未匹配占位行（`isMatched:false` 且带 `entryId`），现场匹配的输入就靠它；
  //  - 不受 useInfiniteList 窗口化影响 —— 旧写法只播首屏 ~1000 行，尾部静默丢弃。
  //
  // pageSize 取后端上限 200（此前 100，请求数减半）。
  async function fetchPlaylistTracks(id: string): Promise<PlaylistTracks> {
    const all: any[] = [];
    const pageSize = 200;
    let total = Infinity;
    for (let page = 1; (page - 1) * pageSize < total; page++) {
      const res = await api.get(`/rest/api/v1/playlists/${id}/tracks`, {
        params: { page, pageSize },
      });
      const data = res.data || {};
      total = data.total || 0;
      const items: any[] = data.items || [];
      all.push(...items);
      if (!items.length) break; // 防御：空页立即收尾，避免 total 漂移导致死循环
    }
    const playable = all.filter((s: any) => !!s && s.playable !== false && s.isMatched !== false);
    const unmatched = all.filter((s: any) => !!s && s.isMatched === false);
    return { all, playable, unmatched };
  }

  async function fetchPlaylistSongs(id: string): Promise<any[]> {
    return (await fetchPlaylistTracks(id)).playable;
  }

  async function fetchAlbumSongs(id: string): Promise<any[]> {
    const res = await api.get(`/rest/getAlbum?id=${id}&f=json`);
    return sub(res);
  }

  // Artist songs = union of every album's tracks (mirrors Artists/Detail playAllSongs).
  async function fetchArtistSongs(id: string): Promise<any[]> {
    const res = await api.get(`/rest/getArtist?id=${id}&f=json`);
    const albums = res.data?.["subsonic-response"]?.artist?.album || [];
    const all: any[] = [];
    for (const al of albums) {
      const r = await api.get(`/rest/getAlbum?id=${al.id}&f=json`);
      all.push(...sub(r));
    }
    return all;
  }

  async function playPlaylist(id: string) {
    const songs = await fetchPlaylistSongs(id);
    if (songs.length) playWholeContent("playlist", id, songs);
    return songs.length;
  }

  /** 洗牌播放整张歌单(关键词漫游等每次点击都要重新洗牌的场景):
   *  本机:取全量可播歌曲 → Fisher–Yates 洗牌 → 入队播放;
   *  投屏:声明 playlist 来源并强制 playMode='shuffle'(/v1/play 透传)。 */
  async function playShuffledPlaylist(id: string) {
    const songs = await fetchPlaylistSongs(id);
    if (!songs.length) return 0;
    const shuffled = songs.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    player.setContentOrigin("playlist", id, { playMode: "shuffle" });
    player.playQueue(shuffled, 0);
    return shuffled.length;
  }
  async function playAlbum(id: string) {
    const songs = await fetchAlbumSongs(id);
    if (songs.length) playWholeContent("album", id, songs);
    return songs.length;
  }
  async function playArtist(id: string) {
    const songs = await fetchArtistSongs(id);
    if (songs.length) playWholeContent("artist", id, songs);
    return songs.length;
  }

  return { fetchPlaylistTracks, fetchPlaylistSongs, fetchAlbumSongs, fetchArtistSongs, playWholeContent, playPlaylist, playShuffledPlaylist, playAlbum, playArtist };
}
