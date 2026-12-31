# MusicFlow API 参考（API）

> 适用于 **v5.1.x（当前主线，本次校对基线 v5.1.27）**。三套接口面：
> - **原生 API**：`/rest/api/v1/*`（内部 REST 别名，前端与 HA 集成使用；`/api/v1/*` 经 Navidrome 兼容层同样可达）
> - **OpenSubsonic**：`/rest/*`（51 个端点，第三方 Subsonic 客户端）
> - **WebSocket**：`/ws?token=`（或同源 `mf_token` Cookie）
>
> 基址：`http://<host>:46400`（addon 为 HA 地址 46400 端口）。

## 1. 鉴权

`middleware/auth.ts` 统一支持（Cookie 会话 + JWT + OpenSubsonic + token 参数，任选其一；长期 API Key 已于 2027-01-01 移除，旧版 u/t/s 的 valid1 口径 `md5(密码+盐)` 也已移除，仅保留 `md5(md5(密码)+盐)`）：

| 方式 | 头/参数 | 适用 |
|---|---|---|
| Cookie 会话 | `Cookie: mf_token=<JWT>`（登录响应自动 `Set-Cookie`；`HttpOnly; SameSite=Lax`，HTTPS 下带 `Secure`） | Web 前端同源请求 |
| Bearer JWT | `Authorization: Bearer <token>` | 登录后 24h 有效，脚本 / 集成 / Flutter 客户端 |
| X-ND-Authorization | `X-ND-Authorization: Bearer <token>` | 兼容旧客户端与代理 |
| OpenSubsonic u/t/s | `?u=&t=&s=`（`t=md5(md5(密码)+盐)`） | Subsonic 客户端 |
| OpenSubsonic u/p | `?u=&p=enc:<base64>` | Subsonic 客户端 |
| token 参数 | `?token=<jwt>`（会话 token 任意路径；`typ:"media"` 票据仅 `/rest/stream`、`/rest/download`、`/rest/getCoverArt`、`/rest/getAvatar`、`/rest/getLyrics`） | WS / 封面与流媒体 URL |
| 媒体票据 | `POST /rest/api/v1/auth/media-ticket`（需已登录）→ `{ ticket, expiresIn }`（1h） | 封面 / 播放流 URL 的短期票据 |

登录：`POST /rest/api/v1/auth/login`（body `{ username, password }`）→ `{ id, username, isAdmin, permissions, rendererGrants, mustChangePassword, token }`，并同时下发 `Set-Cookie: mf_token=...`（不再返回 `subsonicToken` / `subsonicSalt`）。
- Cookie 会话访问 JSON API（`/rest/api/*`、`/api/*`）时写请求需带 `X-MF-Requested-With: web`；OpenSubsonic 变更类端点不接受 Cookie，只接受 GET/HEAD 读请求。
- 登录失败限流：单账号 5 次失败锁定 15 分钟，单 IP 30 次失败锁定 15 分钟（统计窗口 5 分钟）；被限流返回 401 并带 `Retry-After` 头。
- 密码强度：至少 8 位，禁止重复字符与常见弱口令（建号、改密均校验）；自助改密需在 body 带 `oldPassword`，成功后 `token_version` 递增使旧 JWT 全部失效，并返回新 token（同时刷新 Cookie）。
- `mustChangePassword=1` 的用户仅可访问 `GET /rest/api/v1/users/me`、`PUT /rest/api/v1/users/:id/password`、登录与登出，其余请求返回 403 `{ success:false, code:"MUST_CHANGE_PASSWORD", error:"Password change required" }`。
- 所有响应附带安全头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、`Strict-Transport-Security`。
- 首次启动自动创建 `admin / admin`（登录后强制改密）。

> 管理端点额外要求 `adminMiddleware`（isAdmin）。普通用户端点走 `authMiddleware`。

## 2. 原生 API（`/rest/api/v1/*`）

> 下方路径省略 `/rest/api` 前缀；`/api/v1/*` 同义可达。响应默认 JSON。

### 2.1 用户与登录
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/auth/login` | 登录（见上；实际挂载 `/rest/api/v1/auth/login`） |
| POST | `/auth/logout` | 登出（清除 `mf_token` Cookie） |
| POST | `/auth/media-ticket` | 签发 1h 媒体票据 `{ ticket, expiresIn }`（需已登录） |
| GET | `/users/me` | 当前用户信息（卡片直连用） |
| GET/POST | `/users`、`/users/:id`、`PUT /users/:id/password`、`PUT /users/:id/username` | 用户管理（admin） |

### 2.2 曲库浏览（内容）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/albums`、`/artists`、`/genres`、`/songs` | 曲库浏览（支持分页/搜索参数） |
| GET | `/stats` | 曲库统计 |
| GET | `/artists/missing-info-count`、`/artists/scrape-status` | 歌手信息缺失/抓取状态 |
| POST | `/artists/scrape`、`/artists/scrape-missing` | 触发歌手信息抓取 |
| GET | `/playlists`、`/playlists/:id/tracks` | 歌单列表/曲目 |
| POST | `/playlists/import`、`/playlists/:id/sync`、`/playlists/:id/convert-to-local`、`/playlists/:id/favorite` | 导入/同步/转本地/收藏 |
| GET | `/playlists/:id/export`、`/playlists/export-all` | 歌单导出 |
| GET/POST/DELETE | `/wish` | 心愿单（未匹配在线曲目） |

### 2.3 播放与队列
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/play` | 通用播放（组/设备） |
| GET | `/peers`、`/peers/:peerId`、`/peers/:peerId/status`、`/peers/:peerId/queue` | 播放器/状态/队列（**peers 返回 `{"peers":[]}` 包裹**） |
| POST | `/peers/:peerId/play`、`/pause`、`/stop`、`/next`、`/prev`、`/seek`、`/volume`、`/mute`、`/play-mode` | 播放控制 |
| POST | `/peers/:peerId/queue/enqueue`、`/queue/play`、`/queue/index`、`/queue/jump`、`/queue/reorder` | 队列操作（jump=保留原队列点播） |
| DELETE | `/peers/:peerId/queue`、`/queue/:index` | 清队列/删条目 |
| POST | `/peers/register`、`/peers/:peerId/announce`、`/peers/:peerId/heartbeat` | 对等实例发现 |
| GET/POST/DELETE | `/player-webhook/tokens` | 播放 webhook 令牌 |

> **产品语义**：`stop`=只停当前曲、队列保留；`关闭`=停止+清空队列。

### 2.4 DLNA 设备
| 方法 | 路径 |
|---|---|
| GET | `/dlna/devices`、`/dlna/devices/:deviceId/status`、`/dlna/devices/:deviceId/queue`、`/dlna/active` |
| POST | `/dlna/scan`、`/dlna/cast`、`/dlna/enqueue`、`/dlna/devices/:deviceId/{play,pause,stop,next,prev,seek,volume,mute,play-mode,deactivate,queue/enqueue,queue/play}` |
| PUT/DELETE | `/dlna/devices/:deviceId`、`/dlna/devices/:deviceId/queue/:index` |

### 2.5 播放组（Groups）
| 方法 | 路径 |
|---|---|
| GET/POST | `/groups`（列表/创建，**返回 `{"groups":[]}` 包裹**） |
| PUT/DELETE | `/groups/:id` |
| GET | `/flows`、`/flows/:id`；POST `/flows`、`/flows/:id/run`；PUT/DELETE `/flows/:id` |

### 2.6 在线源、搜索、推荐与流探针（按插件能力遍历）
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/online/:providerId/search` | 搜索（body `{ q, sources? }`） |
| POST | `/online/:providerId/test` | 连线探测 |
| POST | `/online/:providerId/import` | 搜索结果入库 |
| GET | `/online/:providerId/recommend`、`/online/:providerId/recommend/local` | 推荐歌单（插件能力遍历） |
| POST | `/online/:providerId/recommend/import`、`/online/:providerId/recommend/sync-all` | 推荐导入/全量同步；`GET .../recommend/sync-all/status` 查同步状态 |
| GET | `/online/:providerId/unmatched` | 歌单内未匹配条目 |
| POST | `/online/:providerId/match-playlist`、`/match-playlists`、`/match-track` | 在线匹配；`GET .../match-playlist/status`、`.../match-playlists/status` 查进度 |
| POST | `/online/:providerId/purge-web-songs` | 清理轮换歌单（需 `webRotation` 能力的源插件） |
| GET/POST | `/playlist-search/providers`、`/playlist-search/aggregate/search`、`/playlist-search/:providerId/{search,import}`、`GET /playlist-search/:providerId/items` | 歌单搜索（`playlistSearch` 能力） |
| GET/POST | `/song-search/providers`、`/song-search/aggregate/search`、`/song-search/:providerId/{search,import}`、`GET /song-search/:providerId/items` | 歌曲搜索（`songSearch` 能力） |
| GET/POST | `/album-search/providers`、`/album-search/aggregate/search`、`/album-search/:providerId/{search,import}`、`GET /album-search/:providerId/items` | 专辑搜索（`albumSearch` 能力） |
| GET/POST | `/artist-search/providers`、`/artist-search/aggregate/search`、`/artist-search/:providerId/search`、`GET /artist-search/:providerId/items` | 歌手搜索（`artistSearch` 能力） |
| GET | `/recommend`、`/recommend/home-cards`、`/local-recommend`、`/home/recommend-section` | 首页推荐、推荐固定卡、本地推荐 |
| POST | `/recommend/refresh` | 手动刷新推荐：默认路径异步返回 202 + `taskId`（轮询 `GET /v1/tasks/:id`）；带 `{ pluginId, force?, keywordOnly? }` 走单插件后台任务（轮询 `GET /v1/plugins/:id/job`） |
| GET/POST/PUT | `/daily-recommend`、`/daily-recommend/config`、`/daily-recommend/candidates`、`/daily-recommend/trigger` | 每日推荐（候选/配置/触发） |
| GET/POST/DELETE | `/recommend-pool`、`/recommend-pool/favorites`、`/recommend-pool/playlist/:playlistId` | 推荐池 |
| GET/PUT | `/lyrics/settings`、`/covers/settings` | 歌词/封面 provider 设置（优先级、按需模式等） |
| POST | `/lyrics/backfill`、`/covers/backfill`、`/covers/backfill-batch` | 批量补全（异步任务，`GET .../backfill/status` 或 `GET /covers/backfill-batch/status` 轮询） |
| POST | `/stream/probe`（同时提供 `/rest/api/v1/stream/probe`） | 服务端预探测判定（`core-pre-probe`，单批 `songIds` ≤ 20；见 `PRE_PROBE.md`） |
| GET | `/player-page/modules`、`/player-page/modules/:id/rows`、`/player-page/options/:key`；POST `/player-page/scan` | 播放器页模块聚合（`playerPage` 能力，需 `renderer.use` 权限） |
| GET | `/tasks/:taskId` | 异步任务状态（推荐刷新 / 搜索导入 / 批量补全等；202 后轮询） |
| GET | `/batch-pace` | 批量任务并发状态 |

### 2.7 插件管理（admin）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/plugins` | 已安装插件全列表（含 manifest/health/enabled/builtin/首页位次） |
| POST | `/plugins` | 注册插件行（body：name/version/manifest/config/enabled） |
| PUT | `/plugins/:id` | 保存配置/启停（内置行强制 `enabled=1`；首页卡位次冲突返回 400；`batchParallel` 切换联动批处理 worker；MA 配置重连失败回滚） |
| PUT | `/plugins/:id/reset-config` | 重置为 `configSchema` 默认值 |
| PUT | `/plugins/:id/toggle` | 启停切换（`core` 跳过位次冲突检查；内置渲染器与 playerPage 强制启用） |
| DELETE | `/plugins/:id` | 删除外置插件（释放沙箱、反注册、清 notices、删目录与行；内置不可删） |
| GET | `/plugins/health` | 全部插件健康状态（含 `pingAllHealth` 主动探测结果，60s 缓存） |
| GET | `/plugins/renderers`、`/plugins/renderers/devices` | 渲染器插件列表 / 已发现设备（`discoverRenderers`） |
| GET | `/plugins/scrobblers` | 上报插件列表 |
| GET | `/plugins/registry` | 插件市场（`registries` + `plugins` 列表 + 市场缓存状态） |
| POST | `/plugins/registry` | 添加注册表源（`{ url }`） |
| DELETE | `/plugins/registry/:id` | 删除注册表源 |
| POST | `/plugins/registry/install` | 安装/更新市场插件（`{ downloadUrl }`；50MB 上限、tar 校验、原子替换、热加载） |
| GET | `/plugins/:id/job` | 单插件后台任务状态（`{ running, last }`） |
| POST | `/plugins/:id/action` | 插件动作白名单（扫码登录：`qrLogin` 能力的 `startBind/pollBind/cancelBind`，返回归一化 `imageDataUrl`） |
| GET | `/plugins/:id/subscription` | 订阅解析回显（需 `stream` 能力且实现 `subscription`，按 usable 降序返回） |

> 插件 manifest / 能力 / `host.*` 契约见 `PLUGIN_DEV.md`；架构与资源治理见 `PLUGIN_ARCHITECTURE.md`。插件相关 API 的失败响应统一为 `{ success:false, error, sandboxCode?, hint? }`（沙箱限制类错误附稳定错误码与修复提示）。

### 2.8 设置/统计/媒体源
| 方法 | 路径 |
|---|---|
| GET | `/settings`、`/stats` |
| GET/POST/PUT/DELETE | `/sources`、`/sources/:id`、`/sources/:id/scan`、`/scan-stop`、`/scan-status`、`/test` | 音乐库目录管理 |
| GET/POST/DELETE | `/recommend-pool`、`/recommend-pool/favorites`、`/recommend-pool/playlist/:playlistId` | 推荐池 |
| GET/PUT | `/player-prefs/dsp`、`/player-prefs/dsp/:peerId` | 每台播放器的音色（③ 段 DSP：Gain / 三段音色 / 参量 EQ / Balance）。GET 全量或单台；PUT 单台（body 即配置，服务端归一化后回显；传 `{}` 即清除该台配置）。需 `renderer.use`，**下一次起播生效** |
| GET/PUT | `/pipeline/switches` | 音频管道开关（P5-1）。GET 一次给全：全局总开关 `pipeline.enabled` + 插件声明的通道 `channelList`（`[{key,labelKey,order}]`，内置为 http/dlna/sendspin/airplay）+ 交叉淡入配置（`flow.enabled` / `mode` / `durationSec`）+ 各插件的单设备回退表（行含 `protocol`）；PUT 部分更新（`{switches:{enabled,channels:{...}}, flow:{enabled,mode,durationSec}}`，未传字段保持不动、未声明通道与非法值忽略）。**关闭 = 滤镜链为空、仍走管道**，不是恢复直出。需 **admin** |
| PUT | `/pipeline/fallback/:protocol/:deviceId` | 某台设备的单独回退（P5-2，D5 配套兜底；协议由路径参数给出，不再写死 DLNA）。Body `{fallback: boolean}`；只改这台设备，其它设备与该设备其它行为不受影响。需 **admin** |
| GET/PUT/POST | `/pipeline/measure`（GET 状态 / PUT 开关）、`/pipeline/measure/run`（POST 触发一批） | 离线预测量（P5-3，**可选优化层，默认关**）：对 **local** 行预跑一遍响度分析并落 `audio_analysis`，之后起播改走静态增益（`volume=XdB`）而不必实时 loudnorm。网络源永不预测量（D8）。POST 为异步触发（立即返回 `{started}`，前端轮询 GET 看 `running`/`progress`），body 可带 `{limit}`（1–500，缺省 50）。需 **admin** |

## 3. OpenSubsonic（`/rest/*`）

兼容 Subsonic **v1.16.1** + OpenSubsonic 扩展，51 个端点（浏览/搜索/播放/歌单/收藏/评分/歌词/上报/播放队列/头像）。
第三方客户端（Symfonik / DSub / MA / libopensonic）直接连接本服务即可。

要点：
- 失败响应：`{ "subsonic-response": { status:"failed", error:{ code, message } } }`（40=鉴权、50=权限、70=资源、10=参数）；
- 全部端点支持 `.view` 后缀与 POST 表单变体；
- 端点清单与字段符合官方规范，另支持 `getOpenSubsonicExtensions` 声明扩展（transcodeOffset / formPost / songLyrics / indexBasedQueue / playbackReport / topSongsByArtistId）；
- 常见：`/rest/ping`、`/rest/search2?query=`、`/rest/getMusicFolders`、`/rest/stream?id=`、`/rest/getCoverArt`、`/rest/getPlaylists`、`/rest/scrobble`。

> 完整端点枚举见源码 `routes/rest/index.ts` 与 OpenSubsonic 规范。测试：`backend/tests/rest/opensubsonic.test.ts`。

## 4. WebSocket（`/ws?token=` 或 Cookie）

- 连接：`ws://<host>:46400/ws?token=<jwt>`；浏览器同源可自动携带 `mf_token` Cookie（优先 query token）；
- 服务端推送播放状态事件（播放中曲目、进度、队列、设备/组变化），前端与 HA 集成订阅；
- 仅接受 `typ:"session"` 的会话 JWT，校验账号启用状态与 `token_version`；媒体票据（`typ:"media"`）不可用于 WS。

## 5. 其他端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/ping` | 存活（`{ status:"ok", version }`；不再暴露 commit） |
| GET | `/rest/ping` | OpenSubsonic 存活 |
| POST | `/webhooks/flows/:token` | 场景流 webhook |
| POST | `/webhook/player` | 播放 webhook |

## 6. 调用示例

```bash
# 登录
TOKEN=$(curl -s -X POST http://host:46400/rest/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin"}' | python -c "import json,sys;print(json.load(sys.stdin)['token'])")

# 曲库浏览
curl -s http://host:46400/rest/api/v1/albums -H "Authorization: Bearer $TOKEN"

# 播放器状态(注意 {peers:[]} 包裹)
curl -s http://host:46400/rest/api/v1/peers -H "Authorization: Bearer $TOKEN"

# 媒体票据(封面/播放流 URL 用)
TICKET=$(curl -s -X POST http://host:46400/rest/api/v1/auth/media-ticket -H "Authorization: Bearer $TOKEN" | python -c "import json,sys;print(json.load(sys.stdin)['ticket'])")
curl -s "http://host:46400/rest/getCoverArt?id=<coverId>&token=$TICKET"

# OpenSubsonic 搜索(u/t/s：t = md5(md5(密码) + salt))
T=$(python -c "import hashlib;print(hashlib.md5(hashlib.md5(b'admin').hexdigest().encode() + b'mysalt').hexdigest())")
curl -s "http://host:46400/rest/search2?u=admin&t=$T&s=mysalt&query=周杰伦"
```
