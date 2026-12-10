# MF → MA → 渲染器：真实数据采样方法

> 适用：验证「播放是否真的出声、卡不卡、吞不吞音」这类**设备侧事实**。
> 接口 200 只证明服务端接受了请求；日志无 error 只证明没抛异常 —— 都不等于设备在响。
> 本文的方法是：**用字节流（pcap）+ 状态机（MF/MA API）+ 资源（CPU/load）三条独立证据交叉判读**，
> 全部折到同一条 epoch 时间轴上。
>
> 首次成文 2026-12-10（native 渲染链路删除后的真机验证），每一步都是踩过坑之后定下的口径。

---

## 0. 一句话流程

```
探测拓扑 → 确认协议与端口 → 起 pcap（按设备分文件） → 驱动受控动作（记 epoch 戳）
        → 逐秒统计包数/字节 → 与 MF/MA 日志对时 → 三条证据交叉下结论
```

---

## 1. 三条证据，缺一不可

| 证据 | 采集 | 能回答 | 不能回答 |
|---|---|---|---|
| 字节流 pcap | `tcpdump -tt -w` | 设备**真的**在收音频吗？断没断？速率够不够？ | 内容对不对（听感） |
| 状态机 | MF `/peers` `/groups`、MA `players/all`、`player_queues/get` | 服务端认为谁在播、位置多少 | 设备是否真响 |
| 资源 | `/proc/<pid>/stat` 2s 窗 CPU%、loadavg | 卡顿是否伴随 CPU 尖峰 | 卡顿的因果方向 |

---

## 2. 时间轴：三种时间格式，必须统一到 epoch

| 来源 | 原生格式 | 陷阱 |
|---|---|---|
| `tcpdump -r` | 宿主本地时间 CST | 与 UTC 日志比会差 8 小时 |
| `tcpdump -r -tt` | **epoch 秒**（推荐） | 无 |
| `docker logs -t` | **UTC** | - |
| `docker logs --since <ISO>` | **按宿主本地时区解释** | 传 `15:25Z` 以为是 UTC，实际取到 7.9 小时前的日志（2026-12-10 实踩） |
| `sys.log`（自建采样） | epoch 秒（`date +%s`） | 无 |

**铁律**：
- pcap 一律加 `-tt`，时间戳直接是 epoch 秒；
- 日志查询优先用相对时间（`--since 12m`），不用绝对 ISO；
- 动作标记用 `date +%s`（epoch），不要用 `date -u +%H:%M:%S`（本项目踩过：`mark()` 写成
  `date -u +"%H:%M:%S MARK %s" "$1"`，`%s` 与参数冲突，标记全丢，只能靠 pcap 首包反推）。

---

## 3. 拓扑与协议口径（先探测，不要假设）

### 3.1 网络位置

240 上 `musicflow`(MF) 与 `mass`(MA) 都是 **host 网络** ⇒ 在 `eno1-ovs` 上可抓到两者的**全部**设备流量，
不需要 `docker exec` 进容器抓。先确认：

```sh
docker inspect <c> | grep -A3 '"NetworkMode"'   # 期望 "host"
ip -4 addr show | grep 'inet '                  # 音频出口网卡
```

### 3.2 设备发现（不要写死 IP）

```sh
avahi-browse -rt _sendspin._tcp | grep -E '^=|address'   # sendspin 设备
avahi-browse -rt _raop._tcp    | grep -E '^=|address'   # airplay 设备
ip neigh | grep -E '<sendspin-ip>|<airplay-ip>'                     # 确认 REACHABLE
```

ESP32 的 IP 会变，每轮都要重探。

### 3.3 各协议的承载方式（**本轮实测**，与直觉不同）

| 协议 | 承载 | 端点 | 帧特征 | 稳态速率 |
|---|---|---|---|---|
| AirPlay | **UDP (RTP)** | 240:临时端口 → 设备:动态端口 | 697/707/709 B，8ms 一包 | ~126 pk/s ≈ 74–120 KB/s |
| Sendspin | **TCP :8928** | 240:临时端口 → 设备:8928 | 2880 / 7200 B 帧，成批 | 40–55 包/秒 ≈ 110–145 KB/s |
| DLNA | MA 侧 HTTP/SOAP | — | 非持续 UDP 流，不能用包量判出声 | — |

**因此不能用统一 `udp` 过滤**：第一轮只抓 UDP 时 sendspin 设备 0 包，差点误判「esp32 没出声」。

推荐过滤器：

```sh
tcpdump -i eno1-ovs -n -s 96 -tt -w /tmp/cap/x.pcap \
  "(host A or host B or host C) and not port 22"
```

---

## 4. 工具三件套

### 4.1 pcap 抓流

```sh
# 短程（受控动作）：动作前 2s 开抓，动作后继续抓足
timeout 60 tcpdump -i eno1-ovs -n -s 96 -tt -w /tmp/cap/s1.pcap "..."

# 长跑：环形，单文件 10MB × 24 个
tcpdump -i eno1-ovs -n -s 96 -tt -C 10 -W 24 -w /tmp/cap/dev.pcap "..."
```

- `-s 96` 只留头部：判包量与包长够用，文件小 10 倍；
- 排除 `port 22`：否则会把 ssh 管理流量混进来；
- 按**阶段**分文件，文件名即阶段名，分析时不用猜。

### 4.2 负载采样（2s 窗口）

`/proc/<pid>/stat` 的 `utime+stime` 差分 ÷ `CLK_TCK × Δt`，时间戳用 `date +%s`：

```sh
OUT=/tmp/mfv/sys.log; HZ=$(getconf CLK_TCK)
while true; do
  t=$(date +%s); ma=$(awk '{print $14+$15}' /proc/$(pgrep -f music_assistant|head -1)/stat)
  mf=$(awk '{print $14+$15}' /proc/$(ss -lntp|grep ':46400'|sed -n 's/.*pid=\([0-9]*\).*/\1/p')/stat)
  [ "$pt" != "" ] && echo "$t ma=$(( (ma-pma)*100/(HZ*(t-pt)) ))% mf=$(( (mf-pmf)*100/(HZ*(t-pt)) ))% la=$(cut -d' ' -f1 /proc/loadavg)" >> "$OUT"
  pma=$ma; pmf=$mf; pt=$t; sleep 2
done
```

**注意整数除法的分辨率**：`0%` 只代表 <1%，不是零负载。判「有无尖峰」够用，
判绝对占用要看 `top`/`pidstat`。

### 4.3 状态快照

```sh
# 凭据只走环境变量，不落文件
B=http://$MF_HOST:$MF_PORT/rest/api/v1
T=$(curl -s -X POST $B/auth/login -H 'Content-Type: application/json' \
     -d "{\"username\":\"$MF_USER\",\"password\":\"$MF_PASSWORD\"}" \
     | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')

curl -s -H "Authorization: Bearer $T" $B/groups   # 组成员、available、volume
curl -s -H "Authorization: Bearer $T" $B/peers    # 各端 state/pos/dur
docker logs mass --since 10m | grep -aE 'PLAYING|paused|stalled|Slow send'
```

---

## 5. 解析口径（从 pcap 到结论）

### 5.1 解析器的两个坑（都踩过）

1. **`tcpdump -q` 下 TCP 打印 `tcp 7200`，不是 `length 7200`**。
   只认 `length` 的正则会**整段漏掉 sendspin**，把「120KB/s 稳定在流」读成「设备没出声」。
   ⇒ 用 `-tt` + 非 `-q`，正则只认行尾 `length (\d+)`；或对 TCP/UDP 两种结尾都做分支。
2. `length 0` 是纯 ACK，必须剔除，否则包数虚高、字节数为 0。

### 5.2 判据（本项目基线）

| 判据 | 阈值 | 说明 |
|---|---|---|
| 真在出声 | 每秒 ≥ 40 包且 ≥ 50KB | airplay 稳态 ~126pk/74–120KB；sendspin ~40–55pk/110–145KB |
| 断流 | 连续 ≥ 2 秒 0 字节 | 1 秒的空洞可能只是帧边界，不算 |
| 切歌吞音 | next 前后出现 ≥ 1.5s 空窗 | 实测正常为 0 空窗 |
| 静音 vs 断链 | 音量调低后**仍有包** = 链路正常、只是音量小 | 只看"有没有声音"会误判 |
| 卡顿 | 伴随 CPU 尖峰 / loadavg 抬升 | 若无尖峰，卡顿在别处（等待/锁/网络） |

### 5.3 逐秒表是最好的证据形态

不要只看总量（总量相同，可能是「连续 60s」也可能是「断 30s + 补 30s」）。输出形如：

```
esp32  0:42pk/132KB 1:36pk/120KB ... 20:40pk/121KB
ggmm   0:127pk/106KB 1:126pk/115KB ...
```

一眼能看出「谁在流、哪秒断了」。

---

## 6. 受控驱动剧本

一次跑完 8 阶段（基线 → 暂停 → 恢复 → seek → 切歌 → 音量 → 设备级暂停 → 恢复 → 稳态）：

| 阶段 | 动作 | 期望 |
|---|---|---|
| S1 | 组 `pause` | 2s 内三路归零 |
| S2 | 组 `play` | 3s 内恢复（airplay 先于 sendspin） |
| S3 | 组 `seek {seconds:N}` | **无空窗**（MA 内部 seek，不重建流） |
| S4 | 组 `next` | **无空窗**（起始点编进 cast，不先 0 秒再 seek） |
| S5 | 设备级 `volume` | 流不断（音量不改码流） |
| S6 | 设备级 `pause` | 见 §7 语义说明 |
| S7 | 设备级 `play` | 恢复 |
| S8 | 稳态 | 逐秒稳定 |

实现要点：
- 动作前 2s 开抓，动作后按阶段抓足（暂停类 8–10s，切歌 20–40s）；
- 每个动作打印 `http_code` 与 `time_total`（**HTTP 耗时本身就是一条证据**）；
- 阶段标记写 epoch（见 §2 铁律）。

### 6.1 安全铁律（会改状态的操作）

- **`POST /peers/:id/queue/play` 对在线组成员会真的把它从组里删掉**
  （内部走 `detachFromActiveGroups` → `gm.applyMemberDelta({remove})`）。
  ⇒ 单机起播验证**只能在组外设备或临时组**上做；否则会毁掉用户的组配置。
- `pause / play / seek / next / volume` 不改配置，可放心用。
- `seek` 有 1 秒粒度守卫（`alignSeekSeconds`），别指望毫秒精度。
- 验证前先存一份 `GET /groups` 快照，验证后比对成员是否变化。

---

## 7. 本轮实测结论（2026-12-10，三设备「全屋」组）

设备：hivi=<airplay-ip>(AirPlay)、ggmm=<airplay-ip2>(AirPlay)、esp32=<sendspin-ip>(Sendspin/TCP)。

| 验证点 | 数据 | 结论 |
|---|---|---|
| 多设备同时出声 | 三路全程有流：airplay 126pk/74–120KB per s，esp32 40–55pk/110–145KB per s | ✅ 三台都在响 |
| 组暂停 | 0–1s 仍在流，2s 起三路归零 | ✅ 2s 内切断 |
| 组恢复 | 3s 起 airplay 稳定；esp32 有 1–2s 抖动后稳定 | ✅ 3s 内恢复 |
| seek | 12s 内**零空秒**，esp32 出现 285–797KB/s 突发补数据 | ✅ 不吞音 |
| 切歌 next | 39s 内 airplay **零空秒**；esp32 最低 6pk/7KB（非零） | ✅ 不吞音 |
| 设备级音量 | 三路稳定无空秒 | ✅ 不影响流 |
| 设备级暂停 | **整组停下**（两台 airplay + esp32 同时归零，5s 后恢复） | ⚠️ MA syncgroup 语义：成员不能独立暂停 |
| 稳态 | airplay 稳定；esp32 偶发 1s 空洞 | ⚠️ esp32 通路需继续观察 |

### 7.1 一个必须记住的排查案例：卡顿 ≠ 抓包

现象：`POST /peers/:id/play` 耗时 **20.5s**、`next` **16.0s**，观感是「按播放没反应」。

排查顺序与结论：
1. **先排除采样干扰**：`pgrep -f tcpdump` = 0 时复测，仍然 20.5s ⇒ 与抓包无关。
2. **再看资源**：`sys.log` 全程 `ma=0% mf=0%`，loadavg 1.0–1.7 ⇒ 不是 CPU。
3. **读慢请求日志**：`[HTTP] 慢请求 ... ms=17921` +
   `[MA-Player] [preload-warm] song=... hit=N waited=15022ms` +
   `[REST-STREAM] [membuf] 稳定地址回源失败 reason=all-failed` +
   `[QueueController][cast] 完成 20558ms`。
4. **定位**：`ensurePrefetchedForMa()` 在 cast 关键路径上等待预取落地（预算 15s），
   而它把**已判死（unplayable，负缓存 TTL 2h）**的歌也算进等待队列 —— 这类歌
   `prefetchSong` 会被直接 skip、`prefetchHit` 永远 false，于是空转到 deadline。
   8 小时窗口统计：preload-warm 178 次，**90 次等满 15s（50%）**。
5. **修复**：pending 过滤加 `getCachedPlayability(id) !== "unplayable"`。
   复测：`play` 20.58s → **1.32s**；`next` 仍 16s（第二来源：可播的本地大文件预取
   本身慢于 15s，属另一议题）。

教训：**慢请求日志里的 `ms=` 是黄金证据**；`preload-warm` 这类"预热/等待"逻辑一旦
放在 HTTP 链路上，就会把内部等待放大成用户可见的卡顿。

---

## 8. 快速上手（复制即用）

```sh
# 1) 拓扑
docker inspect musicflow | grep -A3 '"NetworkMode"'
avahi-browse -rt _sendspin._tcp | grep -E '^=|address'
avahi-browse -rt _raop._tcp    | grep -E '^=|address'
ip neigh | grep REACHABLE

# 2) 抓流（-tt！按设备分文件）
mkdir -p /tmp/cap
for h in <ip1> <ip2> <ip3>; do
  timeout 60 tcpdump -i eno1-ovs -n -s 96 -tt -w /tmp/cap/$h.pcap \
    "(host $h) and not port 22" &
done

# 3) 驱动动作（记 http_code + time_total + epoch 戳）
B=http://$MF_HOST:$MF_PORT/rest/api/v1
T=$(curl -s -X POST $B/auth/login -H 'Content-Type: application/json' \
     -d "{\"username\":\"$MF_USER\",\"password\":\"$MF_PASSWORD\"}" \
     | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
curl -s -o /dev/null -w '%{http_code} %{time_total}\n' -X POST -H "Authorization: Bearer $T" $B/peers/group:<gid>/next
date +%s >> /tmp/cap/marks.txt

# 4) 逐秒统计（脚本见 docs 同目录 v4_analyze.py 口径）
tcpdump -r /tmp/cap/<ip>.pcap -n -tt | ...   # 只认行尾 length N，剔除 length 0

# 5) 对时看日志
docker logs musicflow --since 15m | grep -aE '慢请求|preload-warm|\[cast\]|stalled'
docker logs mass      --since 15m | grep -aE 'Slow send|Late binary|stall'
```

### 交付判读时的固定格式

1. **每条结论后面跟一个数字**（包/秒、KB/s、秒数），不给"正常/异常"这种无依据判断；
2. 采样窗口与动作时间点必须写出来（epoch 或 CST+UTC 双标）；
3. 工具自身的缺陷要说明（例：`-q` 漏 TCP），否则会把工具问题当成设备问题；
4. 区分「服务端认为」和「设备实际」：前者来自 API，后者来自 pcap，打架时以 pcap 为准。

---

## 9. 文件位置与凭据规范

| 内容 | 仓库内位置 |
|---|---|
| 方法文档（本文） | `docs/MF-MA-渲染器-真实数据采样方法.md` |
| 抓流脚本 | `docs/sampling/capture.sh` |
| 逐秒统计 | `docs/sampling/analyze.py` |

约定：

1. **采样脚本不内置任何内网地址**：设备 IP 必须由调用方传入
   （`./capture.sh 40 <ip1> <ip2>`），服务端 IP 传给 `analyze.py` 第二个位置参数。
2. **凭据只走环境变量**，脚本不读也不写密钥文件，更不允许出现在提交/日志/文档里：

   ```sh
   export MF_HOST=<mf-host>   MF_PORT=46400   MF_USER=...   MF_PASSWORD=...
   ```

3. 本文命令模板里的 `<mf-host>` / `<airplay-ip>` / `<airplay-ip2>` / `<sendspin-ip>`
   都是**占位符**。实测时用本轮 `avahi-browse` + `ip neigh` 的结果替换：
   ESP32 的 IP 会变，每轮都要重探，不要复用上一轮的地址。
4. 产出的 pcap 与统计结果属于**临时数据**，放 `/tmp/cap/`，验证完即清；
   文档只沉淀「口径与判据」，不放原始抓包。

### 交付清单

一次完整的真机验证，最终应留下：

- [ ] 三条时间轴对齐记录（pcap epoch / 日志 / 负载采样）
- [ ] 每设备的逐秒包数-字节表（本文 §7 的形态）
- [ ] 每个受控动作的 `http_code` 与 `time_total`
- [ ] 结论表：每行一个「判据 + 数字 + 结论」
