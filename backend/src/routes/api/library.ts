// 自动生成 —— 由 index.ts 物理拆分而来（library 域，20 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  PERM,
  SCRAPE_JOB_ID,
  albumCoverRef,
  albums,
  and,
  apiError,
  apiErrorStatus,
  artists,
  artistsMissingCovers,
  artistsMissingInfo,
  asc,
  attachGroupSources,
  buildArtistList,
  count,
  db,
  deleteSongDb,
  desc,
  eq,
  genres,
  getArtistList,
  inArray,
  like,
  log,
  or,
  path,
  permMiddleware,
  resolveLyricContent,
  resolveSongCover,
  runBatchJob,
  scrapeArtist,
  scrapeJobs,
  serializeSongRow,
  songs,
  sql,
  userFavoriteAlbums,
  userFavoriteArtists,
  users,
} from "./shared.js";
import { translate } from "../../i18n.js";
import { songsSearchPrefilterCondition } from "../../utils/searchFts.js";
import { stripSourceProvenanceFromTags } from "../../utils/songSource.js";
import { refreshGenresCacheIfStale } from "../../db/index.js";

// ==================== 列表查询的可复用实现 ====================
// 把「歌曲/专辑/艺术家」列表处理器的查询实现从路由中抽出为「入参即原始 query
// 字符串」的纯函数,供路由直接调用 —— 不复制 SQL,也不重写排序/分页逻辑。

/** 歌曲分页(与 /v1/songs 同源实现)。 */
export function buildSongsPage(qp: {
  page?: string; pageSize?: string; query?: string; genre?: string;
  sort?: string; sortField?: string; order?: string;
}): { total: number; page: number; pageSize: number; items: any[] } {
  const page = Math.max(1, parseInt(qp.page || "1") || 1);
  const pageSize = Math.min(2000, Math.max(1, parseInt(qp.pageSize || "50") || 50));
  const query = (qp.query || "").trim();
  const genre = (qp.genre || "").trim();
  // sort=recentAdded: 最新添加入库的歌曲（按入库时间倒序，封顶 500 首，新入库自动进入列表）
  const sort = (qp.sort || "").trim();
  const recentAdded = sort === "recentAdded";
  // 通用排序:sortField(名称/时长/入库时间/艺术家/专辑/播放次数) + order(asc|desc)
  const sortField = (qp.sortField || "").trim();
  const sortOrder = (qp.order || "asc").toLowerCase() === "desc" ? "desc" : "asc";
  const SORT_COLUMNS: Record<string, unknown> = {
    name: songs.title,
    duration: songs.duration,
    addedAt: songs.createdAt,
    artist: songs.artist,
    album: songs.album,
    playCount: songs.playCount,
  };
  // 排序字段对应的排序列;未知字段回退为按名称
  const sortCol = (SORT_COLUMNS[sortField] || songs.title) as any;
  const orderBy = sortOrder === "desc" ? desc(sortCol) : asc(sortCol);
  // ==================== 搜索相关度排序(2026-12-02) ====================
  // 旧行为:带 query 时也按「标题字面序」排(默认 sortField=name)。SQLite 按 UTF-8
  // 字节序比较中文,完全不对应"命中程度":搜「泪海」共 53 首,专辑名叫《泪海》但
  // 歌名无关的曲目(《不要用我的爱来伤害我》《八月一日加减法》…)排在前 14,
  // 真正的《泪海》(许茹芸)掉到第 15 位 —— 而 App 本地搜索只取前 12 条,原唱
  // 一条都看不到。
  // 现在:query 非空且用户**没有显式指定排序字段**时,按相关度分档:
  //   0 歌名完全等于 → 1 歌手名完全等于 → 2 歌名前缀 → 3 歌手前缀
  //   → 4 专辑名完全等于 → 5 歌名包含 → 6 歌手包含 → 7 专辑包含
  // 同档按标题、id 升序(加 id 是为了分页稳定,避免同档次顺序漂移)。
  // 显式 sortField(网页端默认 name)与 sort=recentAdded 一律保持原语义。
  const explicitSort = !!sortField && !!SORT_COLUMNS[sortField];
  const searchOrder: any[] | null = query && !explicitSort
    ? [
        sql`CASE
          WHEN lower(trim(${songs.title})) = lower(${query}) THEN 0
          WHEN lower(trim(${songs.artist})) = lower(${query}) THEN 1
          WHEN ${songs.title} LIKE ${query + "%"} THEN 2
          WHEN ${songs.artist} LIKE ${query + "%"} THEN 3
          WHEN lower(trim(${songs.album})) = lower(${query}) THEN 4
          WHEN ${songs.title} LIKE ${"%" + query + "%"} THEN 5
          WHEN ${songs.artist} LIKE ${"%" + query + "%"} THEN 6
          ELSE 7 END`,
        asc(songs.title),
        asc(songs.id),
      ]
    : null;
  const pageOrder: any[] = searchOrder ?? [orderBy];
  // SQL-level filtering + pagination (avoids loading the whole table into memory)
  // 分区隔离:音乐面恒带 kind='music',学习内容只在学习入口出现。
  const conds: any[] = [eq(songs.kind, "music")];
  if (genre) conds.push(eq(songs.genre, genre));
  if (query) {
    const q = `%${query}%`;
    conds.push(or(like(songs.title, q), like(songs.artist, q), like(songs.album, q)));
    // FTS5 trigram（3 字及以上）+ 窄表（1~2 字）预筛：把候选行从全表降到命中集；
    // 上面的 LIKE 条件仍保留做最终语义校验，所以结果与纯 LIKE 完全一致。
    const prefilterCond = songsSearchPrefilterCondition(query);
    if (prefilterCond) conds.push(prefilterCond);
  }
  const where = conds.length > 0 ? (conds.length === 1 ? conds[0] : and(...conds)) : undefined;
  // 最近添加模式最多只取 500 首（超出部分不算在总数内）
  const RECENT_ADDED_CAP = 500;
  const start = (page - 1) * pageSize;
  // Fast SQL count for the total
  const totalRow = where
    ? db.select({ n: sql<number>`count(*)` }).from(songs).where(where).get()
    : db.select({ n: sql<number>`count(*)` }).from(songs).get();
  const rawTotal = totalRow?.n ?? 0;
  const total = recentAdded ? Math.min(RECENT_ADDED_CAP, rawTotal) : rawTotal;
  // 最近添加模式的分页不超出 500 首范围
  const safeStart = recentAdded ? Math.min(start, Math.max(0, total - pageSize)) : start;
  // SQL-level pagination
  const pageSongs = recentAdded
    ? (where
        ? db.select().from(songs).where(where).orderBy(desc(songs.createdAt)).limit(pageSize).offset(safeStart).all()
        : db.select().from(songs).orderBy(desc(songs.createdAt)).limit(pageSize).offset(safeStart).all())
    : (where
        ? db.select().from(songs).where(where).orderBy(...pageOrder).limit(pageSize).offset(start).all()
        : db.select().from(songs).orderBy(...pageOrder).limit(pageSize).offset(start).all());
  // Batch album existence lookups for songs without their own cover (avoids N+1
  // album queries on every page). 这里只判定专辑行是否存在,不判断它有没有封面:
  // 具体图片一律由 getCoverArt 的 al- 分支解析(专辑自带封面 → 回退同专辑首支带
  // 封面曲目),与专辑详情页头部同源。此前在此判空,导致「专辑头部有封面、曲目行
  // 却空白」——头部那张图正是二级回退借来的。
  const coverAlbumIds = [...new Set(pageSongs.filter((s) => !s.coverArt && s.albumId).map((s) => s.albumId as string))];
  const coverMap = coverAlbumIds.length
    ? new Map(db.select({ id: albums.id }).from(albums).where(inArray(albums.id, coverAlbumIds)).all().map((a) => [a.id, `al-${a.id}` as string]))
    : new Map<string, string>();
  const items = pageSongs.map(s => serializeSongRow(
    s,
    s.coverArt ? `so-${s.id}` : (s.albumId ? coverMap.get(s.albumId) : undefined),
  ));
  // 组内多源:一次查询页内所有 group_id 的成员行,按组合并附加(前端按此合并展示)
  const pageGroupIds = [...new Set(pageSongs.filter((s) => s.groupId).map((s) => s.groupId as string))];
  if (pageGroupIds.length) {
    try {
      // group_id 没有索引:15 万行生产库实测 inArray(songs.groupId, ...) 走 SCAN,
      // 一页 38 个组就要 2.4~3.5s。group_key 有 idx_songs_group_key,但两者不等价
      // (同一个 group_key 可跨多个 group_id,直接用 key 会多带其它组的行),
      // 故用 group_key 索引先筛、再用 group_id 精确过滤,实测 3517ms → 34ms。
      const pageGroupKeys = [...new Set(pageSongs.filter((s) => s.groupId && s.groupKey).map((s) => s.groupKey as string))];
      const memberRows = pageGroupKeys.length
        ? db.select().from(songs).where(and(inArray(songs.groupKey, pageGroupKeys), inArray(songs.groupId, pageGroupIds))).all()
        : db.select().from(songs).where(inArray(songs.groupId, pageGroupIds)).all();
      attachGroupSources(items, memberRows, resolveSongCover);
    } catch (e) {
      // 组查询失败不影响列表主体,来源合并降级为单行展示
      log.error("歌曲组内多源查询失败", { err: (e as Error)?.message || e });
    }
  }
  return { total, page, pageSize, items };
}

/** 专辑分页(与 /v1/albums 同源实现)。 */
export function buildAlbumsPage(qp: {
  page?: string; pageSize?: string; query?: string;
}, userId?: string): { total: number; page: number; pageSize: number; items: any[] } {
  const page = Math.max(1, parseInt(qp.page || "1") || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(qp.pageSize || "50") || 50));
  const query = (qp.query || "").trim();
  // SQL-level filter (name/artist LIKE) + ORDER BY created_at DESC + pagination,
  // so we no longer load the whole albums table into memory on every request.
  const where = query
    ? or(like(albums.name, `%${query}%`), like(albums.artist, `%${query}%`))
    : undefined;
  const totalRow = where
    ? db.select({ n: sql<number>`count(*)` }).from(albums).where(where).get()
    : db.select({ n: sql<number>`count(*)` }).from(albums).get();
  const total = totalRow?.n ?? 0;
  const start = (page - 1) * pageSize;
  // 搜索相关度(2026-12-02):专辑搜索旧行为按入库时间倒序,与命中程度无关 ——
  // 《泪海》在 8 张命中专辑里排最后。改为:名称完全等于 → 歌手完全等于 → 名称前缀
  // → 歌手前缀 → 其余;同档按名称、id 升序。无 query 时保持入库时间倒序。
  const albumOrder: any[] = query
    ? [
        sql`CASE
          WHEN lower(trim(${albums.name})) = lower(${query}) THEN 0
          WHEN lower(trim(${albums.artist})) = lower(${query}) THEN 1
          WHEN ${albums.name} LIKE ${query + "%"} THEN 2
          WHEN ${albums.artist} LIKE ${query + "%"} THEN 3
          ELSE 4 END`,
        asc(albums.name),
        asc(albums.id),
      ]
    : [desc(albums.createdAt)];
  const rows = where
    ? db.select().from(albums).where(where).orderBy(...albumOrder).limit(pageSize).offset(start).all()
    : db.select().from(albums).orderBy(...albumOrder).limit(pageSize).offset(start).all();
  // 收藏标记:按当前页专辑 ID 批量查收藏表(避免每行一次查询)。
  const albumStarredSet = new Set<string>();
  if (userId && rows.length) {
    const favs = db.select({ albumId: userFavoriteAlbums.albumId }).from(userFavoriteAlbums)
      .where(and(eq(userFavoriteAlbums.userId, userId), inArray(userFavoriteAlbums.albumId, rows.map(r => r.id)))).all();
    for (const f of favs) albumStarredSet.add(f.albumId);
  }
  const items = rows.map(a => ({
    id: a.id, name: a.name, artist: a.artist, artistId: a.artistId, year: a.year,
    songCount: a.songCount, duration: a.duration, playCount: a.playCount,
    coverArt: albumCoverRef(a),
    starred: albumStarredSet.has(a.id) ? true : undefined,
  }));
  return { total, page, pageSize, items };
}

/** 艺术家分页(与 /v1/artists 同源实现,复用同一个 artistListCache)。 */
export function buildArtistsPage(qp: {
  page?: string; pageSize?: string; query?: string;
}, userId?: string): { total: number; page: number; pageSize: number; items: any[] } {
  const page = Math.max(1, parseInt(qp.page || "1") || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(qp.pageSize || "50") || 50));
  const query = (qp.query || "").trim();
  // Push the name search to SQL to shrink the working set; the final sort stays
  // in JS (localeCompare) so Chinese/locale ordering is preserved exactly.
  // 无限滚动每块都调此端点:全量取数+排序是每块延迟主因(17k 行实测 ~90ms)。
  // 按 query 缓存「排好序的完整数组」,滚动期间各块直接切片复用;写入后缓存失效。
  const cacheKey = query.toLowerCase();
  const rows = (getArtistList(cacheKey) as typeof artists.$inferSelect[]) || buildArtistList(cacheKey, query);
  const total = rows.length;
  const start = (page - 1) * pageSize;
  const pageRows = rows.slice(start, start + pageSize);
  // 收藏标记:按当前页艺人 ID 批量查收藏表(避免每行一次查询)。
  // 2026-12-15:此前把「全部」艺人 id(生产 3 万+)塞进 inArray,再只展示其中一页 ——
  // 240 实测 /v1/artists?page=1 533ms。改为先切片,只查本页 id(≤200)。
  const artistStarredSet = new Set<string>();
  if (userId && pageRows.length) {
    const favs = db.select({ artistId: userFavoriteArtists.artistId }).from(userFavoriteArtists)
      .where(and(eq(userFavoriteArtists.userId, userId), inArray(userFavoriteArtists.artistId, pageRows.map(r => r.id)))).all();
    for (const f of favs) artistStarredSet.add(f.artistId);
  }
  const items = pageRows.map(a => ({
    id: a.id, name: a.name, albumCount: a.albumCount, coverArt: a.coverArt ? `ar-${a.id}` : undefined,
    scrapeMissing: a.scrapeMissing === 1,
    starred: artistStarredSet.has(a.id) ? true : undefined,
  }));
  return { total, page, pageSize, items };
}

export function registerLibrary(app: Hono): void {
app.use("/v1/songs", permMiddleware(PERM.LIBRARY_BROWSE));

app.use("/v1/genres", permMiddleware(PERM.LIBRARY_BROWSE));

app.use("/v1/albums", permMiddleware(PERM.LIBRARY_BROWSE));

app.use("/v1/artists", permMiddleware(PERM.LIBRARY_BROWSE));

app.use("/v1/stats", permMiddleware(PERM.LIBRARY_BROWSE));

app.use("/v1/song-search", permMiddleware(PERM.LIBRARY_SEARCH));

app.use("/v1/artist-search", permMiddleware(PERM.LIBRARY_SEARCH));

app.use("/v1/album-search", permMiddleware(PERM.LIBRARY_SEARCH));

app.get("/v1/stats", (c) => {
  const songCount = db.select({ n: sql<number>`count(*)` }).from(songs).where(eq(songs.kind, "music")).get()?.n ?? 0;
  // 只取数量就不要把整表捞回来:albums 6 万行 / artists 数万行,`.all().length`
  // 会把每一列都反序列化一遍(守卫 R3)。count(*) 走索引,几十微秒。
  const albumCount = db.select({ n: sql<number>`count(*)` }).from(albums).get()?.n ?? 0;
  const artistCount = db.select({ n: sql<number>`count(*)` }).from(artists).get()?.n ?? 0;
  const userCount = db.select({ n: sql<number>`count(*)` }).from(users).get()?.n ?? 0;
  return c.json({ songCount, albumCount, artistCount, userCount });
});

// ==================== Songs (paginated + searchable) ====================

app.get("/v1/songs", (c) => {
  return c.json(buildSongsPage({
    page: c.req.query("page"),
    pageSize: c.req.query("pageSize"),
    query: c.req.query("query"),
    genre: c.req.query("genre"),
    sort: c.req.query("sort"),
    sortField: c.req.query("sortField"),
    order: c.req.query("order"),
  }));
});

// 单曲详情:在列表行字段之上补两类「体积大、不适合逐行返回」的东西 ——
// ① tags:扫描时从文件头落库的全部原始标签 JSON(平均 0.5~2KB,含封面/歌词长度摘录);
// ② lyrics 概况:是否已有歌词、是否为带时间轴的 LRC、字符数(歌词正文仍走原有
//   歌词接口/文件,不在详情里回传)。
// 前端「歌曲信息」弹窗据此展示原始标签;列表接口刻意不返回这两个字段。

app.get("/v1/songs/:id", (c) => {
  const id = c.req.param("id")!;
  const song = db.select().from(songs).where(eq(songs.id, id)).get();
  if (!song) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.song.notFound"), 404);
  const row = serializeSongRow(song, resolveSongCover(song));
  let tags: Record<string, unknown> | null = null;
  const rawTags = (song as any).tags;
  if (typeof rawTags === "string" && rawTags.trim()) {
    try {
      const parsed = JSON.parse(rawTags);
      if (parsed && typeof parsed === "object") {
        // 历史自造取链备注(「来源:... 取链时间:...」)不展示;普通备注/标签原样保留。
        tags = stripSourceProvenanceFromTags(parsed as Record<string, unknown>);
      }
    } catch {
      // tags 损坏(手工改库/半截写入)时降级为 null,不影响详情主体
      tags = null;
    }
  }
  // 歌词:库里只有「文件引用」或「存在性标注」,正文在 online-lyrics/<id>.lrc 或源文件里。
  // 内嵌歌词只标注(has_lyrics=1)不存正文 → 这类歌 present=true 但 length/timed 取不到,
  // 时间轴判断仅在歌词文件实际存在时有效。
  const lyricsRef = (song as any).lyrics || "";
  const hasLyrics = (song as any).hasLyrics === 1 || !!lyricsRef;
  const lyricsBody = lyricsRef ? resolveLyricContent(lyricsRef) || "" : "";
  return c.json({
    ...row,
    /** 文件在源上的路径(歌曲信息里用来看来源文件) */
    path: song.path || "",
    tags,
    lyrics: {
      present: hasLyrics,
      /** 是否有可读的歌词正文(内嵌歌词只标注存在性时为 false) */
      inLibrary: lyricsBody.length > 0,
      timed: /\[\d{1,2}:\d{2}/.test(lyricsBody),
      length: lyricsBody.length,
    },
  });
});

// 删除库内单曲(含插件匹配的 web 歌曲):级联清理歌单条目/收藏/播放历史后删除,
// 再清理孤儿专辑/艺人。web 歌曲删除后需重新搜索匹配才会回来;本地歌曲由媒体源
// 重新扫描时会自然恢复(删除只移除记录,不触碰源文件)。

app.delete("/v1/songs/:id", (c) => {
  const id = c.req.param("id")!;
  const ok = deleteSongDb(id);
  if (!ok) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.song.notFound"), 404);
  return c.json({ success: true });
});

// 批量删除库内歌曲:级联清理歌单/收藏/播放历史后删除记录,并清理孤儿专辑/艺人。
// 前端「多选 → 从音乐库删除」仅针对 web 歌曲;本地歌曲由媒体源重扫自动恢复。

app.post("/v1/songs/delete", async (c) => {
  const body = await c.req.json().catch(() => ({}) as any);
  const ids = Array.isArray(body?.ids) ? body.ids.map((v: unknown) => String(v)).filter(Boolean) : [];
  if (ids.length === 0) return c.json({ success: true, deleted: 0 });
  let deleted = 0;
  for (const id of ids) {
    if (deleteSongDb(id)) deleted++;
  }
  return c.json({ success: true, deleted });
});

// 删除单曲的级联清理:先清关联表,再删歌曲记录与孤儿数据。返回是否存在该曲。
// export 供单测直调(P0-6 回写联动不断言路由层,只断言"删行即清回写")。

app.get("/v1/genres", (c) => {
  const page = Math.max(1, parseInt(c.req.query("page") || "1") || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("pageSize") || "50") || 50));
  const query = (c.req.query("query") || "").trim();
  // 只读 genres 统计表(30s TTL 惰性重建);不再每次请求扫 songs 做 GROUP BY。
  refreshGenresCacheIfStale();
  const mapped = db.select({
    id: genres.id,
    name: genres.name,
    songCount: genres.songCount,
  }).from(genres)
    .where(sql`${genres.songCount} > 0`)
    .orderBy(sql`${genres.songCount} DESC, ${genres.name} ASC`)
    .all()
    .filter((r) => !!r.name)
    .map((r) => ({ id: r.id, name: r.name as string, songCount: Number(r.songCount || 0) }));
  const filtered = query ? mapped.filter(g => (g.name || "").toLowerCase().includes(query.toLowerCase())) : mapped;
  const total = filtered.length;
  const start = (page - 1) * pageSize;
  return c.json({ total, page, pageSize, items: filtered.slice(start, start + pageSize) });
});

// ==================== Albums (paginated + searchable) ====================

app.get("/v1/albums", (c) => {
  return c.json(buildAlbumsPage({
    page: c.req.query("page"),
    pageSize: c.req.query("pageSize"),
    query: c.req.query("query"),
  }, c.get("user")?.id));
});

// ==================== Artists (paginated + searchable) ====================

app.get("/v1/artists", (c) => {
  return c.json(buildArtistsPage({
    page: c.req.query("page"),
    pageSize: c.req.query("pageSize"),
    query: c.req.query("query"),
  }, c.get("user")?.id));
});

// 取全量/搜索艺术家并做 JS localeCompare 排序(保留中文序),结果按 query 缓存供后续块复用。

app.post("/v1/artists/scrape", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const name = (body.name || "").trim();
  try {
    if (name) {
      const result = await scrapeArtist(name, body.artistId || undefined);
      if (!result) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.artist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
      return c.json({ success: true, name: result.name, platform: result.platform, coverArt: result.coverArt, bio: result.bio || undefined });
    }
    // Full scrape: all artists missing covers, run in background with progress
    if (scrapeJobs.get(SCRAPE_JOB_ID)?.status === "running") {
      return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.scraper.busy"), apiErrorStatus(BusinessErrorCode.CONFLICT));
    }
    const missing = artistsMissingCovers();
    const job = { status: "running", startedAt: new Date().toISOString(), progress: undefined as any };
    scrapeJobs.set(SCRAPE_JOB_ID, job);
    const onProgress = (p: any) => { job.progress = { ...p }; };
    (async () => {
      try {
        const { result } = await runBatchJob("scrape-artists", { artistIds: missing.map(a => a.id) }, { onProgress });
        scrapeJobs.set(SCRAPE_JOB_ID, { status: "done", startedAt: job.startedAt, finishedAt: new Date().toISOString(), progress: result });
    } catch (e: any) {
      log.error(`[LIBRARY] 歌手封面/缺失信息刮削失败: ${e?.message || e}`);
      scrapeJobs.set(SCRAPE_JOB_ID, { status: "failed", startedAt: job.startedAt, error: translate("errors.scraper.failed"), progress: job.progress });
    }
    })();
    return c.json({ success: true, total: missing.length, message: "开始刮削" });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.scraper.failed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

app.get("/v1/artists/scrape-status", (c) => {
  const job = scrapeJobs.get(SCRAPE_JOB_ID);
  if (!job) return c.json({ status: "idle", progress: null });
  return c.json({ status: job.status, progress: job.progress || null, error: job.error || null, startedAt: job.startedAt });
});

// Retry scraping ONLY artists marked as missing-info (fallback cover in use).
// If the platform now has the artist, the avatar is replaced with the real one
// and the missing flag is cleared.

app.post("/v1/artists/scrape-missing", async (c) => {
  try {
    if (scrapeJobs.get(SCRAPE_JOB_ID)?.status === "running") {
      return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.scraper.busy"), apiErrorStatus(BusinessErrorCode.CONFLICT));
    }
    const missing = artistsMissingInfo();
    if (missing.length === 0) {
      return c.json({ success: true, total: 0, message: "没有缺失歌手信息的歌手" });
    }
    const job = { status: "running", startedAt: new Date().toISOString(), progress: undefined as any };
    scrapeJobs.set(SCRAPE_JOB_ID, job);
    const onProgress = (p: any) => { job.progress = { ...p }; };
    (async () => {
      try {
        const { result } = await runBatchJob("scrape-artists", { artistIds: missing.map(a => a.id) }, { onProgress });
        scrapeJobs.set(SCRAPE_JOB_ID, { status: "done", startedAt: job.startedAt, finishedAt: new Date().toISOString(), progress: result });
    } catch (e: any) {
      log.error(`[LIBRARY] 歌手封面/缺失信息刮削失败: ${e?.message || e}`);
      scrapeJobs.set(SCRAPE_JOB_ID, { status: "failed", startedAt: job.startedAt, error: translate("errors.scraper.failed"), progress: job.progress });
    }
    })();
    return c.json({ success: true, total: missing.length, message: "开始刮削缺失歌手信息" });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.scraper.failed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// Count of artists marked missing-info (for the frontend badge)

app.get("/v1/artists/missing-info-count", (c) => {
  return c.json({ count: artistsMissingInfo().length });
});

// ==================== Settings ====================
}
