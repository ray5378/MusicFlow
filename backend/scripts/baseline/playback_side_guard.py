#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""播放侧硬判据（CI 模拟播放 / 长跑通用）——从容器日志判「曲中空洞 / 曲末空洞」。

为什么单独一层
--------------
baseline_cap.py 采的是 A 层水位/帧（tick/ring/ssFrame），判的是「缓冲是否健康」；
但 v4.15.11 的血案是**泵提前收工**与**首投 seek 丢帧**——水位指标可以全绿，
听感却是曲末 6.5s 空洞。判据只能回到服务端自己打的播放侧事件：

  * bridge-servo        每 ~2s 一条，间隔 >3s 即泵被冻住（唯一硬判据）。
                        但只有 AirPlay 桥会打这条 —— 纯 sendspin 拓扑结构上没有桥，
                        按 n>=20 判等于「上船数轮子」，故该拓扑显式 SKIP
  * bridge-start-seek   口径是「每个会话 × 每台设备最多 1 次」，reason 必须是
                        new-session-first-delivery。两条回归形状：
                        ①同一会话内重复首投 re-anchor；②会话数超过曲首锚点数
                        （= 上一首提前收工、在曲中途重建会话，即曲末空洞）
  * bridge-flush        每个冷启动会话自带两次合法 FLUSH（建会话一次 + 首投 seek
                        一次，均为每设备一次）；超出即视为切歌自触发清库存
  * 曲末换曲            两种语义各按自己的证据判：
                        continuity：`曲末排空跳过:接续下一首` 的 endUs 必须等于
                        新曲 anchored base（零间隙）；Δ≠0 就是空洞。
                        cut（v4.18.15+，BRIDGE_TRACK_KEEP_QUEUE 缺省 OFF）：
                        `ev=bridge-drain-fill` 之后必须紧跟新曲 `continuity=false`
                        的 anchored 落点；配对数量满足 --min-joins。
  * silenceChunks        >0 = 主动灌静音（covered 排空除外，那是设计内）
  * stall               非致命 stall 只告警；fatal 才允许断流重锚
  * 预取三链             v4.15.11 已整链删除，复活即回归

输入是 `docker logs -t` 过滤后的关键行（首列 ISO-8601 UTC 时间戳），
输出 [(level, metric, detail), ...]，退出码 0=PASS / 1=FAIL / 2=样本问题。
与 docs/曲中静音与曲末空洞-判定全流程-20261126.md §6 同源，改动需同步文档+selftest。
"""
import argparse
import datetime
import json
import os
import re
import sys

# 真机实测口径（2026-11-26 23:06:36 CST 重启后 12 分钟）：
# servo median=2.00s / max=2.25s，故 3s 是留出抖动的硬线。
# 泵 servo 每 2s 打一条。实测真机 8h（14 次）与 CI 模拟都出现「跳过一个节拍」=4.0~4.25s，
# 前后 deliveredMs/backlogMs 稳定、bridge tick 正常 —— 是日志节拍缺失而非断流。
# 阈值放到 5s：容忍一个节拍，6s 以上的真冻结仍判红（selftest 有反样本）。
SERVO_GAP_MAX_MS = 5000
# 首投 seek 的粒度是「每个会话 × 每台设备 1 次」，不是「每次运行 1 次」。
# 真机自然曲末会复用桥会话（2h11m 只有 1 次），而 CI 模拟环境用 POST /next 切歌，
# 每切一次就重建会话（epoch+1）—— 按总量判会把健康的 6 次切歌判成 6 次回归，
# 这正是 v4.15.9 起 4 个含桥拓扑恒红的原因。缺 epoch 字段的旧日志退回总量口径。
COLD_START_SEEK_MAX = 1
COLD_START_REASON = "new-session-first-delivery"

# ==================== 模拟端口径（--profile sim，2026-12-02） ====================
# **为什么必须分口径**：CI 用的是 shairport-sync **pipe 接收端**，ACK 与时钟行为
# 与真机不同。冷启动首投偶发 deadlock 时会走一次 recovery re-anchor
# （reason=bridge-start-seek-deadlock），桥随后补 2 个 silence chunk 顶上；这在真机
# 口径是必须为 0 的回归形状，在模拟端是已知的接收端时序产物（与 8s 投递上沿同源）。
# 模拟端只放行这一条已知 reason（≤1 次）及其伴随的会话内静音峰值（见下）；
# 其余 reason / drainFill / 预取复活 / 曲末非零间隙 / fatal stall 全部照判。
SIM_ALLOWED_SEEK_REASONS = ("bridge-start-seek-deadlock",)
SIM_ALLOWED_SEEK_MAX = 1
# 模拟端每个新会话实测自带 1 个 priming 静音块（pipe 接收端），真机为 0
# （2026-12-02 240 真机 5h 日志：bridge tick 非 0 条数 = 0）。会话内因 newgen
# 边界最多再多 2 个（实测峰值 1~3），故 sim 上限 4（留 1 块余量）。
# 按会话判峰值，不跨会话累加（每次切歌/自然曲末都会重建会话，累加会把
# 「每会话 1 个」误算成洪水）。真机口径仍要求任一 bridge 会话为 0。
SIM_SILENCE_CHUNKS_MAX = 4
# 模拟端每个会话实测 3 次合法 FLUSH（建会话 2 次 + pipe 首包边界 1 次），真机 2 次。
SIM_FLUSH_PER_SESSION = 3
# 混合拓扑（AirPlay 桥 + aiosendspin）在模拟端自然曲末接续实测 +0.76~1.0s；
# 真机同组 31 次接续实测 0~6.3ms（2026-12-02 240 采样），故这是模拟端接收链
# 时序产物，不是曲末空洞回归（D5 血案量级是 6.5s）。真机口径仍要求 Δ=0。
SIM_TRACK_JOIN_MAX_US = 2_000_000
# bridge-start-seek 行带 epoch=（会话号）与 dev=（接收端），用于按会话判重。
EPOCH_RE = re.compile(r"epoch=(\d+)")
DEV_RE = re.compile(r"dev=([0-9A-Fa-f]+)")
# 短跑（8min/5 次切歌）与长跑（180min/60 次切歌）的样本量下限不同。
MODE_MIN_SERVO = {"short": 20, "long": 100}
# 允许出现的预取日志特征（v4.15.11 删除后应恒 0）
PREFETCH_MARKERS = ("next-prefetch", "bridge-prefetch", "bridge-track-keep")
# 非 covered 的灌静音才算缺口；covered 排空是设计内。
DRAIN_FILL_MARKER = "bridge-drain-fill-skip"
# v4.15.10 的「曲末排空跳过：赌预取接住曲末」捷径，v4.15.11 整链删除后必须恒 0。
# 旧版日志用 startTsUs=、新版用 endUs=；无论哪种格式，出现即回归。
SKIP_DRAIN_MARKER = "曲末排空跳过:下一首预取已就绪"
# v4.18.15 起（3c3fa7a7 把 BRIDGE_TRACK_KEEP_QUEUE 缺省改为 OFF）自然曲末不再走
# 「接续下一首」：先把桥缓冲续静音排空（ev=bridge-drain-fill，注意别把
# ev=bridge-drain-fill-skip 算进来），再以 continuity=false 给新曲重新落锚。
# cut 口径的证据 = 这两行按顺序各出现一次（配对）。
# `(?:\s|$)` 必须保留：-skip 的 skip 紧跟在 fill 后，用这个边界区分「真补了」。
CUT_DRAIN_RE = re.compile(r"ev=bridge-drain-fill(?:\s|$)")
CUT_ANCHOR_MARK = "continuity=false"


def to_epoch(s):
    s = s.rstrip("Z")
    if "." in s:
        base, frac = s.split(".")
        frac = (frac + "000000000")[:9]
    else:
        base, frac = s, "000000000"
    dt = datetime.datetime.strptime(base, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
    return dt.timestamp() + int(frac) / 1e9


def cst(ep):
    return (datetime.datetime.fromtimestamp(ep, datetime.timezone(datetime.timedelta(hours=8)))
            .strftime("%H:%M:%S"))


def judge(lines, mode="short", max_gap_ms=SERVO_GAP_MAX_MS,
          cold_seek_max=COLD_START_SEEK_MAX, topo="auto", min_joins=0,
          profile="real", join_mode="auto"):
    """lines: 带时间戳的日志行。返回 [(level, metric, detail), ...]。

    profile="real"：真机口径（默认），首投 reason 只允许 new-session-first-delivery，
                    silenceChunks 必须为 0。
    profile="sim"：CI 模拟端（shairport-sync pipe 接收端）口径，只额外放行
                   SIM_ALLOWED_SEEK_REASONS（≤1 次）及会话内静音峰值
                   （≤ SIM_SILENCE_CHUNKS_MAX，跨会话不累加）。
    join_mode="auto"：有「曲末排空跳过:接续下一首」就按 continuity 口径，否则按
                    cut（drain-fill → continuity=false 落锚）口径取自然曲末证据。
    """
    sim = profile == "sim"
    out = []
    servos = []
    seeks = []
    seek_keys = []      # (epoch, dev)：按「会话×设备」判重
    anchors = []        # timeline anchored：每首曲起播一条，用作会话数上界
    flushes = []
    warm_cold = 0
    bad_fill = []
    silence = []
    silence_peaks = {}      # (dev, gen) → 该会话内的累计峰值（字段是会话累计值）
    tick_sessions = set()   # (dev, gen)：桥会话数，用于 sim 的 FLUSH 预算
    fatal_stalls = []
    prefetch = []
    skip_drains = []
    pending_end = None
    joins = []
    pending_cut = None      # 已见到 ev=bridge-drain-fill，等待新曲 continuity=false 落锚
    cuts = []               # (排空时刻, 落锚时刻)：cut 语义下的自然曲末证据
    bad_reason = []

    for line in lines:
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        raw_ts, body = parts
        try:
            ep = to_epoch(raw_ts)
        except Exception:
            continue

        if "bridge-servo" in body:
            servos.append(ep)
        if "bridge-start-seek" in body:
            seeks.append((ep, body))
            m_ep, m_dev = EPOCH_RE.search(body), DEV_RE.search(body)
            seek_keys.append((int(m_ep.group(1)) if m_ep else None,
                              m_dev.group(1) if m_dev else "-"))
            if COLD_START_REASON not in body:
                bad_reason.append((ep, body))
        if "timeline anchored: base=" in body:
            anchors.append(ep)
        if "bridge-flush" in body or "RAOP FLUSH" in body:
            flushes.append((ep, body))
        if "warm=false" in body:
            warm_cold += 1
        if DRAIN_FILL_MARKER in body and "covered" not in body:
            # 纯 sendspin 组没有桥（bridges=0），「桥续静音跳过」结构上不适用：
            # 它记录的是「无可续静音的桥」，不是「桥被灌了静音」。与 servo 一样豁免。
            if topo == "sendspin" and "no-bridge" in body:
                continue
            bad_fill.append((ep, body))
        # tick JSON 里是 "silenceChunks":3（带引号），日志文本里是 silenceChunks=3。
        # 只认桥 tick / 显式事件：sendspin-pump/direct 的 silenceChunks 是**另一套
        # 累计计数器**（起播预卷就从 24 起），不是桥灌静音。混进来会让所有含
        # AirPlay 的拓扑在 v4.15.20 假报 audibleGap（实测 295~586）。
        if not re.search(r'"src"\s*:\s*"sendspin-(?:pump|direct)"', body):
            m_sil = re.search(r'silenceChunks"?\s*[:=]\s*([1-9]\d*)', body)
            if m_sil:
                silence.append((ep, body))
                # 字段是**会话内累计值**（bridgeSession.stats.silenceChunks++），
                # 同一 gen 内 1→2 只是同一个洞在补，跨 gen 才重新计数。
                # 按 (dev, gen) 取峰值再求和，才等于本次运行真正补了几个静音块。
                m_gen = re.search(r'"gen"\s*:\s*(\d+)', body)
                m_dev = DEV_RE.search(body) or re.search(r'"dev"\s*:\s*"([^"]+)"', body)
                key = ((m_dev.group(1) if m_dev else "-"),
                       (m_gen.group(1) if m_gen else "-"))
                n = int(m_sil.group(1))
                if n > silence_peaks.get(key, 0):
                    silence_peaks[key] = n
        # 桥 tick 会话（(dev, gen)）：sim 的合法 FLUSH 预算按真实会话数算，
        # 不按 coldSeek 条数算 —— 自然短曲会话不发 start-seek，会把预算算小。
        if ('"ev":"tick"' in body
                and not re.search(r'"src"\s*:\s*"sendspin-(?:pump|direct)"', body)):
            m_gen2 = re.search(r'"gen"\s*:\s*(\d+)', body)
            m_dev2 = DEV_RE.search(body) or re.search(r'"dev"\s*:\s*"([^"]+)"', body)
            if m_gen2 and m_dev2:
                tick_sessions.add((m_dev2.group(1), m_gen2.group(1)))

        # 两级 stall：非致命已降级为告警，只有 fatal / 断流重锚算回归。
        if re.search(r"stall.*fatal|fatal.*stall|断流重锚|link stall", body, re.I):
            fatal_stalls.append((ep, body))
        if any(m in body for m in PREFETCH_MARKERS):
            prefetch.append((ep, body))
        if SKIP_DRAIN_MARKER in body:
            skip_drains.append((ep, body))

        if CUT_DRAIN_RE.search(body):
            pending_cut = ep
        m = re.search(r"曲末排空跳过:接续下一首.*next=([0-9a-f-]{8}).*endUs=(\d+)", body)
        if m:
            pending_end = (ep, m.group(1), int(m.group(2)))
            continue
        m2 = re.search(r"timeline anchored: base=(\d+)", body)
        if m2:
            if pending_end:
                base = int(m2.group(1))
                delta = base - pending_end[2]
                joins.append((pending_end[0], pending_end[1], delta))
                pending_end = None
            # cut 语义：排空之后同一首新曲用 continuity=false 落锚，即完成一次
            # 「自然曲末 → 新曲起播」的换曲。序号错乱（落锚在排空前）不会配对。
            if pending_cut is not None and CUT_ANCHOR_MARK in body:
                cuts.append((pending_cut, ep))
                pending_cut = None

    # 每个会话的累计值取峰值；跨会话不累加（模拟端每个新会话自带 priming 块）。
    silence_peak = max(silence_peaks.values(), default=0)

    # 1. 泵活性。bridge-servo 只有 AirPlay 桥打；纯 sendspin 组结构上没有桥，
    #    这类拓扑的等价真值是 A_ssFrame 帧间隔（invariant_guard 负责），此处 SKIP。
    if topo == "sendspin":
        out.append(("SKIP", "servo.count",
                    "纯 sendspin 拓扑无 AirPlay 桥 → 无 bridge-servo 事件（由 A_ssFrame 帧间隔覆盖）"))
        out.append(("SKIP", "servo.maxGapMs", "同上（纯 sendspin 无桥）"))
    else:
        minimum = MODE_MIN_SERVO.get(mode, MODE_MIN_SERVO["short"])
        out.append(("PASS" if len(servos) >= minimum else "FAIL", "servo.count",
                    "n=%d min=%d" % (len(servos), minimum)))
        gaps = [(servos[i] - servos[i - 1]) * 1000.0 for i in range(1, len(servos))]
        max_gap = max(gaps) if gaps else float("inf")
        out.append(("PASS" if max_gap <= max_gap_ms else "FAIL", "servo.maxGapMs",
                    "max=%.0fms limit=%.0fms" % (max_gap, max_gap_ms)))

    # 2. 首投 seek：按「会话 × 设备」判重，而不是按总量。
    #    有 epoch 字段时：同一 (epoch,dev) 出现 2 次 = 同会话重复 re-anchor；
    #    会话数 > 曲首锚点数 = 有会话不是由「曲首起播」建立的（上一首提前收工）。
    #    两者都无才 PASS；缺 epoch 的旧日志退回总量口径。
    epoch_keys = [k for k in seek_keys if k[0] is not None]
    if epoch_keys:
        counts = {}
        for k in epoch_keys:
            counts[k] = counts.get(k, 0) + 1
        dup = sum(c - 1 for c in counts.values())
        sessions = len({k[0] for k in epoch_keys})
        over = (sessions - len(anchors)) if anchors else 0
        ok = dup == 0 and over <= 0
        out.append(("PASS" if ok else "FAIL", "startSeek.count",
                    "n=%d session=%d anchors=%d dup=%d over=%d max=1/会话" %
                    (len(seeks), sessions, len(anchors), dup, max(over, 0))))
    else:
        out.append(("PASS" if len(seeks) <= cold_seek_max else "FAIL", "startSeek.count",
                    "n=%d max=%d (无 epoch 字段，退回总量口径)" % (len(seeks), cold_seek_max)))
    if sim:
        allowed = [x for x in bad_reason
                   if any(r in x[1] for r in SIM_ALLOWED_SEEK_REASONS)]
        disallowed = [x for x in bad_reason if x not in allowed]
        ok = not disallowed and len(allowed) <= SIM_ALLOWED_SEEK_MAX
        reason_detail = ("bad=%d sim允许恢复=%d/%d 非法=%d (real 只允许 %s)" %
                         (len(bad_reason), len(allowed), SIM_ALLOWED_SEEK_MAX,
                          len(disallowed), COLD_START_REASON))
    else:
        ok = not bad_reason
        reason_detail = "bad=%d (只允许 %s)" % (len(bad_reason), COLD_START_REASON)
    out.append(("PASS" if ok else "FAIL", "startSeek.reason", reason_detail))

    # 3. FLUSH：冷启动「起播一次 + 首投 seek 一次」各带一次合法 FLUSH，
    #    用户操作在本 CI 里不存在。上界 = warm=false 次数 + 2 × 冷启动 seek 数。
    #    旧式 warm_cold + cold_seeks 只在「1 冷启动 = 1 seek」的真机单会话下碰巧成立；
    #    CI 模拟环境的容器不打 warm=false（0 + 12），而每次建会话合法地清 2 次（24）⇒ 恒红。
    cold_seeks = sum(1 for _, body in seeks if COLD_START_REASON in body)
    if sim:
        # 模拟端按真实桥会话数算：每会话合法 3 次 FLUSH（含 pipe 首包边界）。
        # 自然短曲会话不发 start-seek，按 coldSeek 算会把预算算小。
        sim_sessions = max(len(tick_sessions), len({k[0] for k in epoch_keys}))
        # +2：短到没产出 tick/seek 的会话看不见，但它的 FLUSH 仍会被计入。
        flush_budget = warm_cold + SIM_FLUSH_PER_SESSION * sim_sessions + 2
        flush_detail = ("n=%d budget=%d (sim: coldStart=%d+%d×sessions=%d+2)" %
                        (len(flushes), flush_budget, warm_cold,
                         SIM_FLUSH_PER_SESSION, sim_sessions))
    else:
        flush_budget = warm_cold + 2 * cold_seeks
        flush_detail = ("n=%d budget=%d (coldStart=%d+coldSeek=%d)" %
                        (len(flushes), flush_budget, warm_cold, cold_seeks))
    out.append(("PASS" if len(flushes) <= flush_budget else "FAIL",
                "bridgeFlush.count", flush_detail))

    # 4. 曲末换曲证据：两种语义各按自己的证据判。
    #    continuity（老口径）：`曲末排空跳过:接续下一首` 的 endUs 必须等于新曲 base。
    #    cut（v4.18.15+）：drain-fill 排空 → 新曲 continuity=false 落锚的配对数量。
    if join_mode == "continuity":
        eff_mode, evidence = "continuity", joins
    elif join_mode == "cut":
        eff_mode, evidence = "cut", cuts
    else:
        # auto：有接续跳过行就按老口径（兼容旧日志），否则按当前缺省的 cut 口径。
        eff_mode, evidence = ("continuity", joins) if joins else ("cut", cuts)
    join_max = SIM_TRACK_JOIN_MAX_US if sim else 0
    nonzero = [j for j in joins if abs(j[2]) > join_max]
    detail = "mode=%s joins=%d cuts=%d nonzero=%d max=±%dus%s" % (
        eff_mode, len(joins), len(cuts), len(nonzero), join_max,
        " (sim)" if sim else "")
    if nonzero:
        detail += " first=%s Δ=%dus" % (nonzero[0][1], nonzero[0][2])
    out.append(("PASS" if not nonzero else "FAIL", "trackJoin.zeroGap", detail))
    # cut 模式是「KEEP_QUEUE 缺省 OFF」的确定性语义：出现接续跳过行说明运行环境
    # 又把这个开关打开了（行为漂移），直接判红，避免两套语义混跑时判据自欺。
    if join_mode == "cut" and joins:
        out.append(("FAIL", "trackJoin.mode",
                    "cut 模式下出现 %d 条接续跳过（BRIDGE_TRACK_KEEP_QUEUE 应缺省 OFF）"
                    % len(joins)))
    if min_joins > 0 and len(evidence) < min_joins:
        # CI 里专门补了「短曲从头自然播完」阶段，必须真的产生换曲证据；
        # 缺证据就判失败，否则判据会静默退化成一纸空文。
        out.append(("FAIL", "trackJoin.coverage",
                    "mode=%s evidence=%d < %d（要求至少 %d 次自然曲末换曲证据）" %
                    (eff_mode, len(evidence), min_joins, min_joins)))
    elif not evidence:
        # 单次运行不一定走到曲末自然结束（例如手动 POST /next 切歌）。
        # 此时不能把「没有反例」写成「判据生效了」，显式留一条覆盖缺口。
        out.append(("WARN", "trackJoin.coverage",
                    "无 %s 换曲证据（未跑到自然曲末）；本次判据未生效" % eff_mode))

    # 5~7. 灌静音 / fatal stall / 预取复活
    # 真机任一会话 silenceChunks 必须为 0；模拟端每个新会话自带 1 个 priming 块，
    # 放行会话内累计峰值 ≤2（冷启动恢复再补 1 个）。跨会话不累加。
    silence_max = SIM_SILENCE_CHUNKS_MAX if sim else 0
    out.append(("PASS" if not bad_fill and silence_peak <= silence_max else "FAIL",
                "audibleGap.count",
                "drainFill=%d silencePeak=%d max=%d%s" %
                (len(bad_fill), silence_peak, silence_max,
                 " (sim)" if sim else "")))
    out.append(("PASS" if not fatal_stalls else "FAIL", "stall.fatal",
                "n=%d (非致命告警不计)" % len(fatal_stalls)))
    out.append(("PASS" if not prefetch else "FAIL", "prefetch.removed",
                "n=%d markers=%s" % (len(prefetch), ",".join(PREFETCH_MARKERS))))
    # 跳过排空捷径：D5 曲末空洞直接根因，旧版可见、新版必须恒 0
    out.append(("PASS" if not skip_drains else "FAIL", "drainSkip.removed",
                "n=%d (曲末赌预取捷径复活)" % len(skip_drains)))

    # 明细：失败项附首条上下文，便于 CI summary 直接定位
    evid = {
        "startSeek.count": seeks[:3], "startSeek.reason": bad_reason[:3],
        "bridgeFlush.count": flushes[:3], "audibleGap.count": (bad_fill + silence)[:3],
        "stall.fatal": fatal_stalls[:3], "prefetch.removed": prefetch[:3],
        "drainSkip.removed": skip_drains[:3],
    }
    for level, metric, detail in out:
        if level == "FAIL" and metric in evid:
            for ep, body in evid[metric]:
                out.append(("INFO", "  " + metric + "@" + cst(ep), body[:200]))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", required=True, help="docker logs -t 过滤后的关键行文件")
    ap.add_argument("--mode", choices=("short", "long"), default="short")
    ap.add_argument("--max-servo-gap-ms", type=int, default=SERVO_GAP_MAX_MS)
    ap.add_argument("--cold-seek-max", type=int, default=COLD_START_SEEK_MAX)
    ap.add_argument("--topo", choices=("auto", "mixed", "airplay", "sendspin"),
                    default="auto",
                    help="拓扑：sendspin=纯 sendspin 无桥，servo 判据 SKIP")
    ap.add_argument("--min-joins", type=int, default=0,
                    help="要求的自然曲末换曲证据条数（0=缺证据只告警不判红）")
    ap.add_argument("--join-mode", choices=("auto", "continuity", "cut"), default="auto",
                    help="换曲证据口径：auto=有接续跳过行按 continuity，否则按 cut；"
                         "cut=只认 drain-fill→continuity=false 配对（KEEP_QUEUE 缺省 OFF）")
    ap.add_argument("--profile", choices=("real", "sim"), default="real",
                    help="real=真机口径（默认）；sim=CI 模拟端口径（见 SIM_* 常量）")
    ap.add_argument("--out", help="可选：判读 JSON 输出路径")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args(argv)

    if not os.path.exists(a.input):
        print("SAMPLE_MISSING %s" % a.input)
        return 2
    try:
        with open(a.input, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except Exception as e:
        print("SAMPLE_INVALID %s: %s" % (a.input, e))
        return 2

    res = judge(lines, mode=a.mode, max_gap_ms=a.max_servo_gap_ms,
                cold_seek_max=a.cold_seek_max, topo=a.topo, min_joins=a.min_joins,
                profile=a.profile, join_mode=a.join_mode)
    fails = [r for r in res if r[0] == "FAIL"]
    verdict = "FAIL" if fails else "PASS"
    if not a.quiet:
        print("== 播放侧硬判据（%s/%s） ==" % (a.mode, a.profile))
        for level, metric, detail in res:
            print("  %-4s %-24s %s" % (level, metric, detail))
    print("PLAYBACK_SIDE %s FAIL=%d/%d" % (verdict, len(fails), len(res)))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump({"verdict": verdict, "mode": a.mode, "topo": a.topo,
                       "profile": a.profile, "minJoins": a.min_joins,
                       "joinMode": a.join_mode,
                       "checks": [{"level": r[0], "metric": r[1], "detail": r[2]} for r in res]},
                      f, ensure_ascii=False, indent=2)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
