import { sqliteTable, uniqueIndex, text, integer, real, primaryKey } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  salt: text("salt").notNull(),
  subsonicSalt: text("subsonic_salt").notNull(),
  passEnc: text("pass_enc"),
  /** scrypt 登录校验哈希(格式见 utils/auth.ts hashPasswordV2);空则回退旧 password MD5。 */
  passwordV2: text("password_v2"),
  isAdmin: integer("is_admin").default(0),
  isActive: integer("is_active").default(1),
  email: text("email").default(""),
  mustChangePassword: integer("must_change_password").default(0),
  /** 会话版本:改密/管理员重置密码时递增,使已签发 JWT 立即失效。 */
  tokenVersion: integer("token_version").default(0),
  /** 最近活跃时间(任意认证请求节流更新;每日任务按 >= now-7d 选活跃用户)。 */
  lastActiveAt: text("last_active_at"),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const artists = sqliteTable("artists", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  coverArt: text("cover_art"),
  bio: text("bio"),
  country: text("country"),
  birthDate: text("birth_date"),
  albumCount: integer("album_count").default(0),
  scrapeMissing: integer("scrape_missing").default(0),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const albums = sqliteTable("albums", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  artistId: text("artist_id"),
  artist: text("artist"),
  year: integer("year").default(0),
  genre: text("genre").default(""),
  coverArt: text("cover_art"),
  songCount: integer("song_count").default(0),
  duration: integer("duration").default(0),
  playCount: integer("play_count").default(0),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const songs = sqliteTable("songs", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  artist: text("artist").default(""),
  artistId: text("artist_id"),
  album: text("album").default(""),
  albumId: text("album_id"),
  duration: integer("duration").default(0),
  bitRate: integer("bit_rate").default(0),
  contentType: text("content_type").default("audio/mpeg"),
  suffix: text("suffix").default("mp3"),
  path: text("path").notNull(),
  coverArt: text("cover_art"),
  playCount: integer("play_count").default(0),
  discNumber: integer("disc_number").default(1),
  track: integer("track").default(0),
  genre: text("genre").default(""),
  size: integer("size").default(0),
  fingerprint: text("fingerprint"),
  type: text("type").default("local"),
  url: text("url"),
  streamHeaders: text("stream_headers"),
  sourceData: text("source_data"),
  pluginEntry: text("plugin_entry"),
  cachePath: text("cache_path"),
  // 在线歌词文件引用(online-lyrics/<id>.lrc);歌词正文一律不落库。
  lyrics: text("lyrics"),
  // 歌词存在性标注:null=未检测 / 0=检测过无 / 1=有(内嵌标签或已落盘的歌词文件)。
  // 批量回填靠它跳过已有歌词的歌;正文需要时按需从源文件头取。
  hasLyrics: integer("has_lyrics"),
  // 扫描时从文件头解析出的常用标签;tags 为全部原始标签的 JSON(冷门标签不丢)。
  year: integer("year").default(0),
  albumArtist: text("album_artist").default(""),
  composer: text("composer").default(""),
  comment: text("comment").default(""),
  tags: text("tags"),
  // 同曲多源归组:规范化标题+歌手+专辑相同且时长差 ≤1s(秒级)的行共享同一
  // group_id;组内优先级 local > smb > webdav > web,播放优选/展示合并基于它。
  // 分组只附加列,不删行。
  groupId: text("group_id"),
  groupKey: text("group_key"),
  /** 分区:'music' | 'study'。与 type(行来自哪种源)正交:
   *  学习源扫入的行一律 kind='study',不进专辑/艺人/推荐/历史等音乐面。 */
  kind: text("kind").notNull().default("music"),
  /** 所属媒体源 id(扫描时写入);kind='study' 的目录浏览与续播按它聚合。 */
  sourceId: text("source_id"),
  /** 相对源根的目录(统一 '/' 分隔,无首尾斜杠,根目录为 '')。 */
  relDir: text("rel_dir").default(""),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const albumArtists = sqliteTable("album_artists", {
  albumId: text("album_id").notNull(),
  artistId: text("artist_id").notNull(),
  role: text("role").default("participant"),
}, (t) => ({
  pk: primaryKey({ columns: [t.albumId, t.artistId] }),
}));

export const playlists = sqliteTable("playlists", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id").notNull(),
  isPublic: integer("is_public").default(0),
  comment: text("comment").default(""),
  coverArt: text("cover_art"),
  songCount: integer("song_count").default(0),
  duration: integer("duration").default(0),
  syncEnabled: integer("sync_enabled").default(0),
  sourceUrl: text("source_url"),
  sourcePlatform: text("source_platform"),
  sourcePlugin: text("source_plugin"), // 插件同步歌单的归属插件 id(如 go-music-dl 私人歌单);导入歌单为空
  /** 插件托管用户级副本的逻辑 id(非空即副本标记;普通歌单/旧共享行为 NULL)。 */
  pluginLogicalId: text("plugin_logical_id"),
  externalId: text("external_id"),
  /** 分区:'music' | 'study'。学习歌单与音乐歌单严格分开,列表互不可见。 */
  kind: text("kind").notNull().default("music"),
  /** 学习歌单所属文件夹名(仅 kind='study' 有意义;空串=根目录)。 */
  folder: text("folder").default(""),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// 学习歌单文件夹:按课程归档学习歌单。文件夹按 owner 隔离,名称即标识;
// 单独建表是为了「空文件夹」也能持久化(仅靠 playlists.folder 无法表示空夹)。
export const studyPlaylistFolders = sqliteTable("study_playlist_folders", {
  ownerId: text("owner_id").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.ownerId, t.name] }),
}));

export const playlistSongs = sqliteTable("playlist_songs", {
  id: integer("id").primaryKey(),
  playlistId: text("playlist_id").notNull(),
  songId: text("song_id"),
  position: integer("position").default(0),
  playable: integer("playable").default(1),
  externalSongId: text("external_song_id"),
  externalTitle: text("external_title"),
  externalArtist: text("external_artist"),
  externalAlbum: text("external_album"),
  externalDuration: integer("external_duration"),
  unavailableReason: text("unavailable_reason"),
  createdAt: text("created_at").default(""),
});

export const userFavoriteSongs = sqliteTable("user_favorite_songs", {
  userId: text("user_id").notNull(),
  songId: text("song_id").notNull(),
  createdAt: text("created_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.songId] }),
}));

// 专辑/艺人收藏与歌曲收藏相互独立:收藏一张专辑/一位艺人,不会把其下歌曲
// 一并标记为歌曲收藏,反之亦然(OpenSubsonic 原生按 id/albumId/artistId 三类)。
export const userFavoriteAlbums = sqliteTable("user_favorite_albums", {
  userId: text("user_id").notNull(),
  albumId: text("album_id").notNull(),
  createdAt: text("created_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.albumId] }),
}));

export const userFavoriteArtists = sqliteTable("user_favorite_artists", {
  userId: text("user_id").notNull(),
  artistId: text("artist_id").notNull(),
  createdAt: text("created_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.artistId] }),
}));

// 歌单收藏按用户隔离:谁收藏归谁(user_id + playlist_id 联合主键)。
export const playlistFavorites = sqliteTable("playlist_favorites", {
  userId: text("user_id").notNull(),
  playlistId: text("playlist_id").notNull(),
  createdAt: text("created_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.playlistId] }),
}));

export const playHistory = sqliteTable("play_history", {
  id: integer("id").primaryKey(),
  userId: text("user_id").notNull(),
  songId: text("song_id").notNull(),
  playedAt: text("played_at").default(""),
});

// 学习进度(按用户 × 学习音频一行):与播放历史完全分开 —— 音乐面不读写它,
// 学习播放也不写 play_history / playCount。position_sec = 上次离开的秒数,
// finished = 是否播完(≥95% 由写侧判定),updated_at 用于「继续学习」排序。
export const studyProgress = sqliteTable("study_progress", {
  userId: text("user_id").notNull(),
  songId: text("song_id").notNull(),
  positionSec: real("position_sec").default(0),
  durationSec: integer("duration_sec").default(0),
  finished: integer("finished").default(0),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.songId] }),
}));

// 学习歌单播放进度(按 用户 × 歌单 一行):记录「上次在哪个歌单、听到哪一首的哪一秒」,
// 用于「继续学习」里的歌单条目 —— 点击后整单续播,而不是只续播单条音频。
// 与 study_progress 分开存:曲目可能同时出现在多个歌单,两种入口互不覆盖。
export const studyPlaylistProgress = sqliteTable("study_playlist_progress", {
  userId: text("user_id").notNull(),
  playlistId: text("playlist_id").notNull(),
  songId: text("song_id").notNull(),
  positionSec: real("position_sec").default(0),
  durationSec: integer("duration_sec").default(0),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.playlistId] }),
}));

// OpenSubsonic 评分(setRating):按用户 × 条目类型(song|album|artist) × 条目 id
// 存储 0–5 星;rating=0 表示删除评分。列表响应里的 userRating 来自这里。
export const userRatings = sqliteTable("user_ratings", {
  userId: text("user_id").notNull(),
  itemType: text("item_type").notNull(), // "song" | "album" | "artist"
  itemId: text("item_id").notNull(),
  rating: integer("rating").notNull().default(0),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.itemType, t.itemId] }),
}));

// OpenSubsonic 播放队列持久化(getPlayQueue/savePlayQueue):每个用户一份,
// 存第三方客户端(如 Symfonik/DSub)的排队现场,换设备/重开客户端可恢复。
// 注意:user_play_queues 不纳入 shuffle 持久化(无 shuffle_order_json/pos 列),
// 恢复时按 entry 原顺序播放;客户端首次切到 shuffle 时由队列侧重新计算序列。
export const userPlayQueues = sqliteTable("user_play_queues", {
  userId: text("user_id").primaryKey(),
  entryIdsJson: text("entry_ids_json").notNull().default("[]"), // songId[] serialized
  currentId: text("current_id"),
  position: integer("position").notNull().default(0),
  changedAt: text("changed_at").default(""),
  changedBy: text("changed_by").default(""),
});

export const mediaSources = sqliteTable("media_sources", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** 源类型：local | webdav | smb（config 结构按类型不同，无 DDL 约束）。 */
  type: text("type").notNull().default("local"),
  enabled: integer("enabled").default(1),
  config: text("config").default("{}"),
  /** 该源已入库曲目数（l:/s:/w: 三段并集）。扫描结束后重算写回，非逐条增减；
   *  NULL = 尚未统计（老库升级/新建源），列表接口会惰性算一次并回填。 */
  songCount: integer("song_count"),
  /** 源分区:'music' | 'study'。一个源整体属于一个分区,扫入的歌曲继承该值。 */
  kind: text("kind").notNull().default("music"),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// MusicFetch(网络音源下载入库)任务登记(drizzle 镜像,DDL 原文见 db/index.ts)。
// items/imports 为 JSON 列(注释里标注内容形态,与 userPlayQueues.entryIdsJson 同风格);
// 读写封装见 services/fetch/jobStore.ts。
export const fetchJobs = sqliteTable("fetch_jobs", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull().default("manual"),
  status: text("status").notNull().default("pending"),
  sourceId: text("source_id"),
  targetsJson: text("targets_json").notNull().default("{}"), // FetchTarget[] serialized
  itemsJson: text("items_json").notNull().default("[]"),     // FetchJobItem[] serialized
  importsJson: text("imports_json").notNull().default("[]"), // FetchJobImport[] serialized
  configJson: text("config_json").notNull().default("{}"),   // 生效配置快照（审计）
  countsJson: text("counts_json").notNull().default("{}"),   // 聚合计数（列表页免解析 items）
  error: text("error"),
  createdAt: text("created_at").default(""),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  updatedAt: text("updated_at").default(""),
});

// 标签修复完成标记(2026-10-16):凡「由内置标签来源插件(builtinTagSource)」在下载期
// 打上标签的成品文件,落盘后在此登记一行。标签修复扫描命中标记且文件未变
// (fs_path 相同 + size/mtime_ms 一致)→ 不探针、不联网,直接跳过。
// 用 fsPath 做主键(下载落盘时即知,无需等扫描建 songs 行);文件被移动 → 新路径不命中。
export const tagRepairDone = sqliteTable("tag_repair_done", {
  fsPath: text("fs_path").primaryKey(),
  size: integer("size").notNull().default(0),
  mtimeMs: integer("mtime_ms").notNull().default(0),
  /** 打上标签的来源 provider id(如内置 tag-provider);审计用。 */
  src: text("src").notNull().default(""),
  /** 标签来源平台("qq" / "netease");旧行为 NULL → 管理端归入「历史(未记录来源)」。 */
  platform: text("platform"),
  /** 修复结果:'fixed'(已达标) / 'unobtainable'(终态不可得,带 30 天 TTL);旧行迁移回填 'fixed'。 */
  outcome: text("outcome"),
  at: text("at").notNull().default(""),
});

export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  version: text("version").default(""),
  description: text("description").default(""),
  manifest: text("manifest").default("{}"),
  enabled: integer("enabled").default(0),
  config: text("config").default("{}"),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const pluginRegistries = sqliteTable("plugin_registries", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  enabled: integer("enabled").default(1),
  createdAt: text("created_at").default(""),
});

export const wishes = sqliteTable("wishes", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  songTitle: text("song_title").notNull(),
  artist: text("artist").default(""),
  album: text("album").default(""),
  status: text("status").default("pending"),
  playlistSongId: integer("playlist_song_id"),
  notes: text("notes").default(""),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").default(""),
});

// User-curated recommend pool: when a user clicks "加入每日推荐池" on a playlist
// (or on "我喜欢的音乐"), that source is recorded here. Each daily-recommend
// generation picks 50 random playable songs from each pool member and merges
// them into the day's combined playlist.
// sourceType: "playlist" (a real playlists row) | "favorites" (user's starred songs)
// sourceId:   playlist id for "playlist"; user id for "favorites"
export const recommendPool = sqliteTable("recommend_pool", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceType: text("source_type").notNull(), // "playlist" | "favorites"
  sourceId: text("source_id").notNull(),     // playlist id OR user id
  sourceName: text("source_name").default(""), // denormalized for display
  userId: text("user_id").notNull(),         // who added it
  enabled: integer("enabled").default(1),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  uq: uniqueIndex("uq_recommend_pool_user_source").on(t.userId, t.sourceType, t.sourceId),
}));

// 持久化的 DLNA 设备记录。发现/下线都会 upsert;离线设备保留显示(用户可在
// 「播放器」页手动重命名或删除)。alias 为用户自定义显示名,播放控件/HA 卡片
// 显示的设备名 = alias || name。
export const dlnaDevices = sqliteTable("dlna_devices", {
  id: text("id").primaryKey(),                  // UDN (uuid)
  name: text("name").notNull().default(""),     // SSDP friendlyName(原始名)
  alias: text("alias").notNull().default(""),   // 用户自定义显示名,空则用 name
  manufacturer: text("manufacturer").notNull().default(""),
  model: text("model").notNull().default(""),
  firstSeen: text("first_seen").notNull().default(""),
  lastSeen: text("last_seen").notNull().default(""),
  available: integer("available").notNull().default(0),
  updatedAt: text("updated_at").notNull().default(""),
});

// Per-DLNA-device persisted playback queue. Survives backend restarts and
// Web-client disconnects so the device keeps playing (auto-advance runs in
// the backend, not the frontend). HA and Web share the same queue.
export const deviceQueues = sqliteTable("device_queues", {
  deviceId: text("device_id").primaryKey(),
  itemsJson: text("items_json").notNull().default("[]"), // QueueItem[] serialized
  currentIndex: integer("current_index").notNull().default(-1),
  playMode: text("play_mode").notNull().default("order"), // order|one|all|shuffle
  isActive: integer("is_active").notNull().default(0),     // 1 = currently casting
  /** 队列归属用户(整队替换/新建队列 = 发起人;增量/流转/续播沿用;清空清归属)。 */
  ownerUserId: text("owner_user_id"),
  /** 来源歌单(保留调用方逻辑 id)。 */
  sourcePlaylistId: text("source_playlist_id"),
  /** 智能随机序列:队列条目 entryKey 列表(不存 songId,支持重复曲目)。 */
  shuffleOrderJson: text("shuffle_order_json"),
  shufflePos: integer("shuffle_pos").notNull().default(0),
  shuffleLen: integer("shuffle_len").notNull().default(0),
  /** 队列版本号:任何队列变更递增(晚到自动匹配补齐校验用)。 */
  queueRev: integer("queue_rev").notNull().default(0),
  updatedAt: text("updated_at").default(""),
});

// Per-Web-client persisted playback queue (one local peer per user —
// peerId = "local:<userId>"). Lets the user close the tab and reopen it to
// find their queue again, and lets HA browse the same queue. The actual
// audio playback runs on the Web client (Howl); the backend only stores the
// queue metadata. lastActiveAt is updated by heartbeats; 无心跳约 10 分钟标记
// peer 离线,队列回收需同时满足「6 小时无变动」且「对应播放端离线 6 小时」
// (见 peer.ts sweepStaleQueues),避免暂停/单曲循环误清。
export const localQueues = sqliteTable("local_queues", {
  peerId: text("peer_id").primaryKey(),
  userId: text("user_id").notNull(),
  itemsJson: text("items_json").notNull().default("[]"),
  currentIndex: integer("current_index").notNull().default(-1),
  playMode: text("play_mode").notNull().default("order"),
  isActive: integer("is_active").notNull().default(0),
  lastActiveAt: text("last_active_at").notNull(),
  /** 归属/actor 复用已有 user_id(不新增 owner_user_id);以下为队列来源与洗牌持久化。 */
  sourcePlaylistId: text("source_playlist_id"),
  shuffleOrderJson: text("shuffle_order_json"),
  shufflePos: integer("shuffle_pos").notNull().default(0),
  shuffleLen: integer("shuffle_len").notNull().default(0),
  queueRev: integer("queue_rev").notNull().default(0),
  updatedAt: text("updated_at").default(""),
});

// 播放器群组:一个组聚合多台 AirPlay / Sendspin 成员(2026-10-24 起 DLNA 禁入 —— 自拉流无共享时间线)。
// 成员用命名空间 id(airplay:<deviceId> / sendspin:<clientId>);裸 id 仅历史数据可读;一台设备可属多组。
// 组持有自己的持久化队列(group_queues),播放时并发向成员 cast 同一首歌。
// 群组按用户划分:ownerUserId 记录创建者,普通用户仅见/管自己的组,管理员见全部。
export const playerGroups = sqliteTable("player_groups", {
  id: text("id").primaryKey(),
  ownerUserId: text("owner_user_id").notNull().default(""), // 创建者;空=历史数据(按迁移归属首个管理员)
  name: text("name").notNull(),
  memberIds: text("member_ids").notNull().default("[]"), // 命名空间 id[]（airplay:<deviceId> / sendspin:<clientId>；裸 id 仅历史数据）
  // 组级音量:独立于成员设备音量,空组/全离线也持久。新建未改过=20(用户定稿)。
  volume: integer("volume").notNull().default(20),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// 组级持久化队列,镜像 device_queues。后端重启后组可恢复续播。
export const groupQueues = sqliteTable("group_queues", {
  groupId: text("group_id").primaryKey(),
  itemsJson: text("items_json").notNull().default("[]"), // QueueItem[] serialized
  currentIndex: integer("current_index").notNull().default(-1),
  playMode: text("play_mode").notNull().default("order"), // order|one|all|shuffle
  isActive: integer("is_active").notNull().default(0),     // 1 = 组当前在播
  ownerUserId: text("owner_user_id"),
  sourcePlaylistId: text("source_playlist_id"),
  shuffleOrderJson: text("shuffle_order_json"),
  shufflePos: integer("shuffle_pos").notNull().default(0),
  shuffleLen: integer("shuffle_len").notNull().default(0),
  queueRev: integer("queue_rev").notNull().default(0),
  updatedAt: text("updated_at").default(""),
});

// 风格(Genre):给每个风格名分配唯一 ID(供外部 API/webhook 引用)。
// 歌曲/专辑仍保留自由文本 genre 字段,查询时按 name 关联,避免大规模迁移。
export const genres = sqliteTable("genres", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  songCount: integer("song_count").default(0),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// 关键词漫游:关键词定义 + 计数缓存 + 当日封面。共享命中歌单预计算到
// keyword_playlists(按歌单签名惰性重建),动态漫游歌单以 source_plugin='keyword-roam' 落 playlists。
export const keywords = sqliteTable("keywords", {
  id: text("id").primaryKey(), // kw- + sha1(keyword_raw) 前 10 位(稳定,删除再加回 id 不漂移)
  keywordRaw: text("keyword_raw").notNull().unique(), // 原始配置行,如 流行|POP
  keywordDisplay: text("keyword_display").notNull(), // 首词显示名,如 流行
  sortOrder: integer("sort_order").notNull().default(0),
  playlistCount: integer("playlist_count").notNull().default(0), // 缓存:共享集合命中歌单数
  songCount: integer("song_count").notNull().default(0), // 缓存:共享集合去重歌曲数
  coverPlaylistId: text("cover_playlist_id"), // 当日封面来源歌单 id
  coverRef: text("cover_ref"), // 当日封面 ref(pl-<id> / 歌曲封面 ref / null)
  coverDate: text("cover_date"), // YYYY-MM-DD
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// 关键词 ↔ 共享命中歌单预计算关系(只存共享集合;当前用户私有命中歌单仍实时少量合并)。
// 由 refreshAllKeywordCounts 按歌单签名重建,详情分页直接 JOIN playlists 读取,不再逐次 LIKE。
export const keywordPlaylists = sqliteTable(
  "keyword_playlists",
  {
    keywordId: text("keyword_id").notNull(),
    playlistId: text("playlist_id").notNull(),
    position: integer("position").notNull().default(0),
    updatedAt: text("updated_at").default(""),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.keywordId, t.playlistId] }),
  }),
);

// 音流(MusicFlow):一条可复用的自动播放流程(等设备上线→音量→播放模式→播歌单)。
// 每个流程持有一个唯一 token,对外暴露免登录的 webhook 链接。
// 按用户划分:ownerUserId 记录创建者,普通用户仅见/管自己的音流,管理员见全部。
export const flows = sqliteTable("flows", {
  id: text("id").primaryKey(),
  token: text("token").notNull().unique(),
  // 对外链接所绑定的「通用播放器控制」渠道 token id(见 player_webhook_tokens);
  // 空 = 未绑定,链接不可用。旧版 flow 自带的 token 随迁移废弃。
  tokenId: text("token_id").default(""),
  ownerUserId: text("owner_user_id").default(""),
  name: text("name").notNull(),
  definitionJson: text("definition_json").notNull().default("{}"), // FlowDefinition
  enabled: integer("enabled").notNull().default(1), // 1 = 可被 webhook/UI 触发
  lastRunAt: text("last_run_at").default(""),
  lastRunStatus: text("last_run_status").default(""), // waiting|playing|success|error|timeout
  lastRunError: text("last_run_error").default(""),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// 通用播放器控制渠道 Token:支持多条独立 token,各自启用/停用。
// 「我喜欢」收藏归属各自的 owner_user_id;enable 由用户自行管理。
export const playerWebhookTokens = sqliteTable("player_webhook_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull().default(""),
  token: text("token").notNull().unique(),
  enabled: integer("enabled").notNull().default(1), // 1 = 可被 webhook 执行
  ownerUserId: text("owner_user_id").default(""),
  createdAt: text("created_at").default(""),
  updatedAt: text("updated_at").default(""),
});

// ==================== 细粒度权限(管理员在前端为用户逐项勾选) ====================
// user_permissions:功能权限显式覆盖。granted=1 授权 / 0 撤销;无行时走
// PERMISSION_CATALOG 的 defaultGranted(大部分库功能默认放行,renderer:use 默认收紧)。
export const userPermissions = sqliteTable("user_permissions", {
  userId: text("user_id").notNull(),
  permKey: text("perm_key").notNull(),
  granted: integer("granted").notNull().default(1),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.permKey] }),
}));

// user_renderer_grants:播放器授权。device_key = "dlna:<id>" | "airplay:<id>" | "group:<id>",
// 决定普通用户能控制哪些 DLNA/AirPlay 设备与播放器群组(管理员恒可控制全部)。
export const userRendererGrants = sqliteTable("user_renderer_grants", {
  userId: text("user_id").notNull(),
  deviceKey: text("device_key").notNull(),
  createdAt: text("created_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.deviceKey] }),
}));

// player_prefs:播放器「按用户级隐藏」偏好。hidden=1 表示该用户在自己的
// 播放器切换弹窗里不显示这台 DLNA/AirPlay 设备/群组(peerId = "dlna:<id>"
// | "airplay:<id>" | "group:<id>")。仅影响本人列表,不禁用设备(他人仍可用),
// 管理员同样受自己的隐藏影响,独立于权限(user_renderer_grants)。
export const playerPrefs = sqliteTable("player_prefs", {
  ownerUserId: text("owner_user_id").notNull(),
  peerId: text("peer_id").notNull(),
  hidden: integer("hidden").notNull().default(1),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.ownerUserId, t.peerId] }),
}));

// player_page_layouts:播放器页「按用户级手动排序」。一个用户一行,存整页顺序:
//   modules: ["group","local",...]                 —— 五个分区(模块)的先后
//   rows:    { "local":["local:abc",...], ... }    —— 每个分区内的设备行顺序
// 只影响本人页面,设备离线/删掉只是暂时不在列表里,顺序仍保留;新增设备自动接末尾。
// 与 player_prefs(隐藏)/player_name_overrides(改名)一样是纯用户偏好,独立于权限。
export const playerPageLayouts = sqliteTable("player_page_layouts", {
  ownerUserId: text("owner_user_id").primaryKey(),
  layoutJson: text("layout_json").notNull().default("{}"),
  updatedAt: text("updated_at").default(""),
});

// player_name_overrides:播放器「按用户级」显示名覆盖。每个用户可给自己视角下的
// 某台 DLNA/AirPlay 设备/群组(peerId)起显示名,仅影响本人界面/切换器;他人仍显示
// 各自的改名,设备原始名(alias/name)不受影响。设置与播放器授权/隐藏互相独立。
export const playerNameOverrides = sqliteTable("player_name_overrides", {
  ownerUserId: text("owner_user_id").notNull(),
  peerId: text("peer_id").notNull(),
  displayName: text("display_name").notNull().default(""),
  updatedAt: text("updated_at").default(""),
}, (t) => ({
  pk: primaryKey({ columns: [t.ownerUserId, t.peerId] }),
}));

// player_dsp_configs:每个播放器(peerId)一条 DSP 配置(③ 段,plan §3.3 / D6 四项:
// Gain / 三段 ToneControl / 参量 EQ / Balance)。**按设备全局**,与 sendspin_device_state
// 同理 —— 音色是设备属性(书架箱/耳机各自的补偿曲线),不跟账号走。
// config 存 JSON(services/audio/dsp.ts 的 DspConfig);读时一律过 normalizeDspConfig:
// 坏值绝不能变成 NaN 混进 ffmpeg 命令(那会让整条流失败,而用户只看到"这首歌放不出来")。
// 归一化后"没活可干"(全 0 / 空段)的行不留,写入即删行。
export const playerDspConfigs = sqliteTable("player_dsp_configs", {
  peerId: text("peer_id").primaryKey(),
  config: text("config").notNull().default(""),
  updatedAt: text("updated_at").default(""),
});

// player_output_configs:每台播放器(peerId)一条「输出格式」配置(batch48 采样率 +
// batch49 位深)。**按设备全局**——采样率/位深是设备硬件能力,不跟账号走(与
// player_dsp_configs / sendspin_device_state 同理)。
// 采样率三来源优先级 手动 > 探测 > 缺省 48000:
//   manual_rate:设置面板选的档位(白名单,见 services/playerRate.ts 的 RATE_OPTIONS);
//   probed_rate:sendspin 设备 client/hello 里 player@v1_support.supported_formats
//               逐条上报的 sample_rate 取最大值(DLNA 协议不报,恒为 0);
//   0 = 未设置。设备每次重连都会 hello,值不变时**不写**(避免写放大)。
// 位深只有手动一档(0 = 自动 = **跟随源位深**,没有设备上报来源:DLNA 协议不报,
// sendspin 那个 bit_depth 说的是它编码给上位机的位深,与出流位深无关);
//   manual_bits:16 / 24。
// 表名 batch49 由 player_rate_configs 改名而来(见 db/index.ts 的 migrateLegacyRateConfigs)。
export const playerOutputConfigs = sqliteTable("player_output_configs", {
  peerId: text("peer_id").primaryKey(),
  manualRate: integer("manual_rate").notNull().default(0),
  probedRate: integer("probed_rate").notNull().default(0),
  manualBits: integer("manual_bits").notNull().default(0),
  updatedAt: text("updated_at").default(""),
});

// sendspin_device_state:Sendspin 播放器「按设备全局」音量/静音持久化(clientId 裸 id)。
// 与 player_prefs(按用户)不同,音量是设备属性,跟人不跟账号:任何用户调完都落同一行,
// 重连/重启后自动恢复。只在"删除播放器"(解绑 unpair / 忘记拨号目标)时清行;
// 断开/重启/服务停都不碰。子进程直写(WAL 多进程安全,同 readSendspinPluginConfig 模式)。
export const sendspinDeviceState = sqliteTable("sendspin_device_state", {
  clientId: text("client_id").primaryKey(),
  volume: integer("volume").notNull().default(100),
  muted: integer("muted").notNull().default(0),
  updatedAt: text("updated_at").default(""),
});

// audio_analysis:每个「源行」一条响度/节奏/频谱测量值,字段对齐 MA
// models/audio_analysis.py::AudioAnalysisData(taskands 2026-09-19 dev 76c2fcb)。
// 键是 songs.id,不是曲目、也不是 group_id:songs 表一行 = 一个源(type 分 local/webdav/web),
// 同曲多源各有各的测量值,按分组合并会让②段的静态增益失去意义(见 plan §4)。
// 序列类字段(beats/downbeats/rms_energy/spectral_centroid)与 MA 一样是普通数组,这里存 JSON 文本。
// 回填纪律见 D8:仅 local/webdav 行回写,网络源一律不写、永远走实时 loudnorm。
// 删除 songs 行时由业务侧同事务清理(本项目外键不带 CASCADE,见 P0-6)。
export const audioAnalysis = sqliteTable("audio_analysis", {
  rowId: text("row_id").primaryKey(),
  // 响度 —— EBU R128 / ITU-R BS.1770-4
  loudnessIntegrated: real("loudness_integrated"),
  loudnessAlbum: real("loudness_album"),
  loudnessRange: real("loudness_range"),
  truePeak: real("true_peak"),
  // 节奏
  bpm: real("bpm"),
  beats: text("beats"),
  downbeats: text("downbeats"),
  beatsPerBar: integer("beats_per_bar"),
  // 调性
  key: text("key"),
  mode: text("mode"),
  // 频谱与能量
  rmsEnergy: text("rms_energy"),
  spectralCentroid: text("spectral_centroid"),
  energy: real("energy"),
  // 高层描述子(MA AudioAnalysisData 全对齐,0.0-1.0 归一化;供远期 L1/L2,现阶段只存不用)
  danceability: real("danceability"),
  valence: real("valence"),
  arousal: real("arousal"),
  speechiness: real("speechiness"),
  instrumentalness: real("instrumentalness"),
  acousticness: real("acousticness"),
  brightness: real("brightness"),
  harmonicComplexity: real("harmonic_complexity"),
  roughness: real("roughness"),
  rhythmicRegularity: real("rhythmic_regularity"),
  // 提供方私有扩展(JSON 文本,MA extra_data 同构)
  extraData: text("extra_data"),
  measuredAt: text("measured_at").default(""),
});

/** 艺人别名 / 成员关系（MusicBrainz CC0，后端自动同步；drizzle 侧镜像）。 */
export const artistAlias = sqliteTable(
  "artist_alias",
  {
    alias: text("alias").notNull(),
    aliasNorm: text("alias_norm").notNull(),
    canonical: text("canonical").notNull(),
    canonicalNorm: text("canonical_norm").notNull(),
    kind: text("kind").notNull().default("alias"),
    source: text("source").notNull().default("musicbrainz"),
    updatedAt: text("updated_at").notNull().default(""),
  },
  (t) => ({
    uq: uniqueIndex("uq_artist_alias").on(t.aliasNorm, t.canonicalNorm),
  }),
);

/** 别名同步台账。 */
export const artistAliasSync = sqliteTable("artist_alias_sync", {
  artist: text("artist").primaryKey(),
  norm: text("norm").notNull(),
  mbid: text("mbid"),
  status: text("status").notNull().default("done"),
  updatedAt: text("updated_at").notNull().default(""),
});

// ==================== 智能随机 / 用户级插件歌单 ====================

/** 类合歌单每用户生成状态:幂等键 (keyword, user, date);跨进程原子占位。 */
export const keywordRoamUserState = sqliteTable(
  "keyword_roam_user_state",
  {
    keywordId: text("keyword_id").notNull(),
    userId: text("user_id").notNull(),
    dateStr: text("date_str").notNull(),
    playlistId: text("playlist_id").notNull().default(""),
    generatedAt: text("generated_at").default(""),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.keywordId, t.userId, t.dateStr] }),
  }),
);

/** 插件每用户状态:random-songs 刷新间隔、固定推荐/漫游懒生成幂等与生成状态(跨进程)。 */
export const pluginPlaylistUserState = sqliteTable(
  "plugin_playlist_user_state",
  {
    logicalId: text("logical_id").notNull(),
    userId: text("user_id").notNull(),
    /** idle | generating | ready | partial | failed */
    status: text("status").notNull().default("idle"),
    startedAt: text("started_at").default(""),
    completedAt: text("completed_at").default(""),
    lastGeneratedAt: text("last_generated_at").default(""),
    targetCount: integer("target_count").notNull().default(0),
    partial: integer("partial").notNull().default(0),
    updatedAt: text("updated_at").default(""),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.logicalId, t.userId] }),
  }),
);

/** 副本自动匹配待处理表:batch 子进程写标记,主进程 worker 限额消费。 */
export const pluginAutoMatchJobs = sqliteTable("plugin_auto_match_jobs", {
  playlistId: text("playlist_id").primaryKey(),
  requestedAt: text("requested_at").notNull().default(""),
  attempts: integer("attempts").notNull().default(0),
  /** pending | running | done | failed */
  status: text("status").notNull().default("pending"),
  lastError: text("last_error").default(""),
  priority: integer("priority").notNull().default(0),
  skipAutoMatch: integer("skip_auto_match").notNull().default(0),
  matchProvider: text("match_provider").default(""),
  updatedAt: text("updated_at").default(""),
});

/** HAOS 旧全局仪表板(单行 id=1):保留不删供回退,新代码改按用户隔离。 */
export const haosDashboard = sqliteTable("haos_dashboard", {
  id: integer("id").primaryKey(),
  layout: text("layout").notNull(),
  version: integer("version").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by"),
});

/** HAOS 每用户自己的 HA 连接配置(令牌 AES-256-GCM 加密落库,绝不返回前端)。 */
export const haosUserConfig = sqliteTable("haos_user_config", {
  userId: text("user_id").primaryKey(),
  haUrl: text("ha_url").notNull().default(""),
  haTokenEnc: text("ha_token_enc").notNull().default(""),
  allowSelfSigned: integer("allow_self_signed").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/** HAOS 每用户自己的仪表板:layout 为仪表板 JSON,version 用于并发保存保护。 */
export const haosUserDashboard = sqliteTable("haos_user_dashboard", {
  userId: text("user_id").primaryKey(),
  layout: text("layout").notNull(),
  version: integer("version").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by"),
});

/** 每用户自定义左侧导航顺序(可插拔导航,2026-12-30):order_json 为条目 id 数组。 */
export const userNavOrder = sqliteTable("user_nav_order", {
  userId: text("user_id").primaryKey(),
  orderJson: text("order_json").notNull().default("[]"),
  updatedAt: integer("updated_at").notNull(),
});

/** 插件歌单内部快照:按逻辑 id 保存最新生成期状态(不按天删有效逻辑 id)。 */
export const pluginPlaylistSnapshots = sqliteTable("plugin_playlist_snapshots", {
  logicalId: text("logical_id").primaryKey(),
  name: text("name").notNull().default(""),
  comment: text("comment").default(""),
  coverArt: text("cover_art"),
  itemsJson: text("items_json").notNull().default("[]"),
  songCount: integer("song_count").notNull().default(0),
  duration: integer("duration").notNull().default(0),
  snapshotDate: text("snapshot_date").default(""),
  updatedAt: text("updated_at").default(""),
});
