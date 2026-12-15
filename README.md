# MusicFlow

自托管音乐库播放器，**插件化架构**。后端 Hono + SQLite，前端 Vue 3 + Element Plus。在线音乐源、歌单导入、每日推荐、歌词封面等均以插件形式接入，核心按能力遍历，不耦合具体实现。

> **定位**：Home Assistant 主链路（集成 + 卡片）的音乐服务内核，也支持独立部署运行。

## 快速开始

```bash
mkdir musicflow && cd musicflow
curl -o docker-compose.yml https://raw.githubusercontent.com/ray5378/MusicFlow/main/docker-compose.yml
docker compose up -d
```

访问 `http://<机器IP>:46400`，首次启动自动创建管理员 `admin / admin`（登录后强制改密）。

> 服务发现依赖 SSDP/mDNS 多播，需使用 `network_mode: host`（仅 Linux 支持）；投屏交付由 mf-ma 接管。

完整的 `docker-compose.yml`（可变量根据实际路径替换）：

```yaml
services:
  musicflow:
    image: ray5378/musicflow:latest
    container_name: musicflow
    restart: always
    # 关停宽限:Docker 发 SIGTERM 后最多等 30s 让应用下发设备 TEARDOWN / 停传输,超时才 SIGKILL。
    # 应用自身优雅退出约 5s;此值给 MA 断连等收尾留余量,别设太小以免投屏设备残留会话。
    stop_grace_period: 30s
    # 注意:mDNS/SSDP 服务发现依赖多播,必须使用 host 网络模式。
    # host 网络仅 Linux 支持;Docker Desktop(macOS/Windows)上多播不可用。
    network_mode: host
    environment:
      # 可选:JWT 签名密钥。留空则首次启动自动生成并保存到数据目录 .jwt-secret(重启稳定)。
      - JWT_SECRET=${JWT_SECRET:-}
      - TZ=Asia/Shanghai
      - UV_USE_IO_URING=0
      # 可选:V8 堆上限(MB)。默认不设;内存紧张的机器可设 256 及时压堆。
      # - NODE_OPTIONS=--max-old-space-size=256
      # 可选:覆盖渲染器回拉流地址的基地址。默认从请求 Host 头自动探测;
      # 反代/多网卡导致探测错误时设置此项。
      # - DLNA_BASE_URL=http://192.168.1.100:46400
    volumes:
      # 数据与缓存目录(宿主 ./data 挂到容器 /app/backend/data,与镜像 entrypoint 一致):
      #   musicflow.db      —— SQLite 主库(歌曲/歌单/设置)
      #   covers/           —— 本地刮削封面(扫描内嵌封面、艺术家头像)
      #   online-covers/    —— 平台/在线封面缓存(web 歌曲、歌单导入、按需获取 A/B)
      #   online-lyrics/    —— 插件获取并落库的歌词文件(按需获取 A/B、批量补全 C)
      #   plugins/          —— 外置插件
      #   .jwt-secret       —— 自动生成的 JWT 密钥
      - ./data:/app/backend/data
      # 容器时区:镜像无 tzdata,需挂载宿主机时区文件。
      #   /etc/localtime         —— 系统默认时区(date 等命令/C 库)
      #   /usr/share/zoneinfo    —— 完整时区库,让 TZ=Asia/Shanghai 在系统层可被解析;
      #                             应用层的 toLocaleString 等也依赖它
      # 只挂 TZ 环境变量不挂这两项,原生层时区会回退到 UTC。
      - /etc/localtime:/etc/localtime:ro
      - /usr/share/zoneinfo:/usr/share/zoneinfo:ro
      # 本地音乐目录(默认开启):宿主 ./local/music 挂到容器 /local/music。
      # 把你的音乐文件放到宿主机的 ./local/music 目录,容器内即 /local/music。
      # 在「媒体源管理 → 添加媒体源 → 类型选本地目录」时,
      # 本地路径填 /local/music(容器内路径),必须与本挂载保持一致,否则读取不到。
      - ./local/music:/local/music

      # 下载 / 洗版目录(在线音源下载 + 洗版成品落盘;三个容器内路径均为服务端默认值,
      # 启动时自动注册为媒体源并做可写性预检,配错会在启动日志给出修复指引):
      #   /MUSIC/DOWNLOAD      —— 下载成品目录 → 媒体源「已下载流媒体音质」
      #   /MUSIC/DOWNLOADCACHE —— 下载缓存/半成品(下载中的临时文件、待转码文件);
      #                           容器每次启动会自动清空其内容,请单独放一个可随时重建的目录,
      #                           且必须与 /MUSIC/DOWNLOAD 互不为祖先(否则半成品会被扫描器当成品入库)
      #   /MUSIC/LOSSLESS      —— 洗版成品目录(无损替换后的曲目) → 媒体源「已下载无损音质」
      # 宿主机侧路径按需替换,容器内挂载点必须保持上述默认路径;若在「下载配置」里改过
      # downloadRoot / cacheRoot / losslessRoot,挂载点要跟着一起改。
      - ./download:/MUSIC/DOWNLOAD
      - ./downloadcache:/MUSIC/DOWNLOADCACHE
      - ./lossless:/MUSIC/LOSSLESS

      # 可选:平台/在线封面缓存(online-covers)独立挂到宿主机大磁盘。
      # 默认它在上面的 ./data 卷内,无需配置;想单独存放/单独清缓存时,
      # 取消注释并把宿主机路径换成你的目录(优先级高于 ./data 内的同名子目录):
      # - ./online-covers:/app/backend/data/online-covers
      # 可选:歌词文件(online-lyrics)同理可独立挂载/单独清空:
      # - ./online-lyrics:/app/backend/data/online-lyrics

networks: {}
```

> CORS 来源白名单与播放历史保留天数已改为在 Web 前端设置页配置，不再通过 compose 环境变量设置（对应配置项 `app.corsOrigins` / `app.playHistoryRetentionDays`）。

## 功能概览

| 能力 | 说明 |
|------|------|
| 音乐库管理 | 本地音乐扫描、在线音乐源（QQ / 网易云等）、多音质切换、流回退、来源徽标、同曲多源归组与本地曲库优先 |
| 歌单 | 创建管理、每日推荐、本地推荐、歌单导入/同步、歌单同步至在线平台 |
| 播放 | 群组播放、歌词与封面展示、播放历史；设备投屏统一由 mf-ma（Music Assistant）接管，支持 AirPlay / DLNA / Sendspin |
| 兼容性 | **OpenSubsonic 兼容**（Subsonic v1.16.1 + 扩展），通用客户端可连接并使用协议内能力（浏览 / 搜索 / 播放 / 歌单 / 收藏等）；流转播放、群组控制等项目独有能力仅官方客户端支持，详见 [API 参考](docs/API.md) |
| 插件 | 12 类插件类型；外置插件跑 QuickJS 沙箱（主线程 VM / longRunning 走 worker 线程 / 批量任务走一次性子进程） |
| 首页展示 | 插件驱动首页卡片，每日推荐、本地推荐、今日漫游等 |

## 客户端

[MusicFlow-client](https://github.com/ray5378/MusicFlow-client) 是本项目**全量官方客户端**，提供 Android 和 Windows 桌面版本。它同时消费三套接口——原生 API（`/rest/api/v1/*`）、OpenSubsonic（`/rest/*`）、WebSocket（`/ws`）——因此能用上全部功能：

| 平台 | 说明 |
|------|------|
| Android | 原生移动客户端，与本项目功能全面对接，支持后台播放、通知栏控制 |
| Windows | 桌面客户端，与本项目功能全面对接，支持托盘运行、全局快捷键 |

> **两类客户端的能力差异**：任何兼容 OpenSubsonic 的第三方客户端都能连接服务端，但只能使用协议内的基础能力（曲库浏览、搜索、播放、歌单、收藏、歌词上报等）。下列能力由本项目原生 API / WebSocket 提供，OpenSubsonic 协议没有对应端点，**仅官方客户端可用**：
>
> - **流转播放**：把当前播放队列在设备间流转（单击播放端卡片切换遥控目标，拖拽把源队列流转给目标端）；
> - **群组控制**：播放组的创建、成员管理、组播放；
> - **多播放端统一控制面**：队列编辑 / 排序、播放模式、倍速、睡眠定时（`local:` / DLNA / AirPlay / 群组）；
> - **实时状态同步**：WebSocket 推送对端进度与状态，无需轮询。

## 关联项目

| 仓库 | 类型 | 作用 |
|------|------|------|
| [mf-ma](https://github.com/ray5378/mf-ma) | Music Assistant sidecar 镜像 | 官方 MA 镜像原样不动，启动前注入一层薄兼容 shim，承担 MF 的设备推流（AirPlay / DLNA / Sendspin） |
| [hass-musicflow](https://github.com/ray5378/hass-musicflow) | HACS 集成 | 将所有 MF 接入的播放器与播放组变为 `media_player` 实体 |
| [hass-musicflow-card](https://github.com/ray5378/hass-musicflow-card) | HACS 前端卡片 | HA 原生风格媒体卡片，全面接入本项目媒体功能，需搭配上面的 HACS 集成使用 |

**mf-ma** 是基于官方 [Music Assistant](https://github.com/music-assistant/server) 镜像构建的 sidecar：MA 升级时只需替换基础镜像 tag 重新构建，MusicFlow 主镜像无需改动。shim 让 MA 通过 MF 的 `/rest/membuf/` 接口取流，同时保留 MA 自身的「解码 → DSP → 编码」输出链路。按 `SPEC.md` 的口径，MA 是 MF 唯一的播放器推流后端，MF 自身不直接向设备推流。

服务端通过 mDNS 广播 `_musicflow._tcp.local.`，HA 侧可自动发现。

## 文档导航

完整的文档路由与清单见 [docs/README.md](docs/README.md)，常用入口如下：

| 文档 | 适合谁 |
|------|--------|
| [插件架构](docs/PLUGIN_ARCHITECTURE.md) | 想了解插件化设计的人 |
| [插件开发](docs/PLUGIN_DEV.md) | 想写插件的开发者 |
| [API 参考](docs/API.md) | 对接集成的开发者 |
| [服务端预探测](docs/PRE_PROBE.md) | 想了解「三条链路共用一套判活/跳源」的人 |
| [播放换源](docs/SOURCE_SWAP.md) | 想了解多源自动替换匹配规则的人 |
| [插件沙箱限制](docs/sandbox-limits-and-plan.md) | 想了解沙箱能力边界与已知限制的人 |
| [开发指南](docs/DEVELOPER.md) | 扩展/修改本项目的开发者 |
| [工程规范](SPEC.md) | 想了解编码、日志与测试铁律的人 |
| [贡献指南](CONTRIBUTING.md) | 想提交代码的开发者 |
| [插件市场仓库](https://github.com/ray5378/MusicFlow-plugins) | 想发布插件的人 |

## 镜像

打 `v*` tag 时 CI 自动构建推送（仅 **linux/amd64**）并创建 GitHub Release：

| Registry | 地址 |
|------|------|
| Docker Hub | `ray5378/musicflow:<版本>`、`ray5378/musicflow:latest` |
| GHCR | `ghcr.io/ray5378/musicflow:<版本>`、`ghcr.io/ray5378/musicflow:latest` |
