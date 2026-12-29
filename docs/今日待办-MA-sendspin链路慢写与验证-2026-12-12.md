# 今日待办 — MA/sendspin 链路慢写（ESP32 侧）与后续验证

日期：2026-12-12
状态：**已归档完成**（2026-12-29 用户确认按已处理归档；MF 侧无改动计划）
关联：v5.1.11 发版后的独立线，不属于 cast/重投那条链

## 一、定论（2026-12-12，240 真机取证）

`Slow send_bytes`（0.5~10.7s）**不是 MF 特有，也不是 shim 改动导致**：

1. 打这条日志的是 MA 依赖的 `aiosendspin` 官方库
   （`/app/venv/lib/python3.14/site-packages/aiosendspin/server/connection.py:3492`）：
   `send_bytes` ≥50ms 记 debug、≥500ms 记 warning，注释原文
   "Slow writes indicate transport/backpressure issues but are not fatal"。
2. 线上 `music_assistant/providers/sendspin/playback.py:82`
   `_PRODUCER_BUFFER_LIMIT_US = 30_000_000` 是**官方默认值**；
   仓库里把它改成 60s 的 `/.patches/ma-sendspin-playback-20260926-235833.patch`
   **没有进入镜像**。
3. shim 与 sendspin 相关的补丁已于 2026-12-11 / 12-12 全部撤除
   （强制 FLAC、广告抑制）；编码格式由官方 `_ensure_preferred_format` 决定，
   ESP32 客户端把 `flac` 排首位。MF 侧在这条链上没有注入点。

## 二、证据摘要（近 4h，240 `mass`）

- 62 次慢写，全部 `role=player`；p50 = 1.0s、p90 = 5.7s、max = **10.69s**。
- 帧大小 5~13KB ≈ 0.1s 的 44.1k/16bit FLAC，折合 ≈0.9Mbps ⇒ **不是带宽不足**。
- 决定性样本（15:09:49）：

  ```
  Late binary ... skipping 1 chunk(s) late_by_us=2753814
  queue=341/8192 enq_lead_ms=25122 buf_bytes=0/3395648 stream_elapsed_s=28.6
  ```

  服务端队列顶到 30s 背压上限在 sleep，客户端缓冲报 **0/3.4MB**
  ⇒ MA 想发、发不动，**对端 socket 不读**。
- `WebSocket closed` 5 次（3 次无关闭码、2 次 **1006** 异常断开）。
- 240 → 192.168.10.246 ping 0% 丢包，但 rtt `mdev=14.3ms / max=61ms`
  （同网段有线应 <1ms）⇒ wifi 省电/中断延迟特征。
- 设备（mDNS `_esphomelib._tcp` TXT）：`esp32-player2`
  = ESPHome **2026.11.1**，`board=esp32-s3-devkitc-1`，`network=wifi`。

## 三、待办

- [x] **T1（用户侧，主修）** `esp32-player2` 的 ESPHome yaml 增加/调整：
  ```yaml
  network:
    enable_ipv6: true
    enable_high_performance: false
  wifi:
    power_save_mode: none
  ```
  然后 OTA。依据：社区同为 sendspin + ESP32 的掉音，实测靠
  `enable_high_performance: false` 解决（esphome 的网络高性能优化在 ESP32 上
  引发内存/调度问题）；wifi power save 会在 modem sleep 期间把包压住。
- [x] **T2（对照实验，判定 MF 是否参与）** 让同一台 esp32 播放 **MA 本地曲库**
  （不经 `/rest/membuf/`）20 分钟：若 `Slow send_bytes` / `Late binary` 同样出现
  ⇒ 100% 排除 MF；若显著改善 ⇒ 再回来看 MF 供给节奏。需用户给时间窗。
- [x] **T3（OTA 后复测）** 同一口径统计：
  `docker logs --since 30m mass | grep -c 'Slow send_bytes'`、
  `grep -c 'Late binary'`、`grep -c 'close_code=1006'`；
  与本文第二节的 62 次/4h 对比。
- [x] **T4（不做的决策，需明确否定）** 放宽 `_PRODUCER_BUFFER_LIMIT_US` 到 60s
  只能吸收更长停顿，属**偏离 MA 官方默认**，按 shim 纪律须登记 deviation
  （MA 出处行号 + 幅度 + 退场条件）。当前判断：不做。
- [x] **T5（红线）** 不得恢复 sendspin 转码/强制 FLAC 补丁 ——
  CI smoke 已反向断言 `sendspin_flac` / `sendspin` 不回潮。
- [x] **T6（新问题，已另立文档）** 播放中「破音 / 发毛但节奏对」的偶发杂音 ——
  切歌不恢复、重启 MA 无效、**重启 MF 才恢复**。与本节的慢写**不是同一条链**
  （慢写听感是卡顿/掉块，本条是持续破音；且本条节奏正确 ⇒ 采样率一致）。
  当前判断收窄到「位深/格式元数据与实际字节不一致」或「换源降级后编码变了而声明未变」。
  取证 SOP 与判据表见 `docs/今日待办-MA播放杂音破音发毛-取证SOP-2026-12-12.md`。
  状态：**待复现，未改任何代码**。复现时两份文档的日志要一起看。

## 四、与已修问题的边界

`player_queues/play_media` 有 7.6s / 19.5s 的耗时样本（「按播放后要等几秒才有声」），
与本节慢写**同源**：MA 起 sendspin 流要等客户端把缓冲建起来，而客户端正被阻塞。
曲间自动切歌已不再 cast（v5.1.11 的裸 songId 修复），所以这条只影响手动起播/换歌，
不影响曲间连续性。**不要把两者混为一谈。**
