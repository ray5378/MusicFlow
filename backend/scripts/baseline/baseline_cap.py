#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""播放链路基准采集器 (baseline capture)

设计原则（2026-11-26 用户明确要求）：
  /status 出口本身存在明显缺陷 —— position 整秒量化、group 与成员口径差 2s、
  换曲窗口两组描述不同曲目、updatedAt 每次 poll 刷成 now（时间戳无信息量）。
  故 **基准只锚在内部真值上**：
    A 层（硬基准 / 可判死）：tick（桥投递 + 设备实收）+ ring（设备水位）+ prog（内部播放位置）
    B 层（出口偏差 / 只记录不判死）：media（/status 出口值）相对 A 层的偏差、uaAge、回退次数
  以后凡「改坏了」的判定只看 A 层；B 层用于追踪「用户看见的」与「实际发生的」差多少。

用法：
  python3 baseline_cap.py --window 60 --out baseline/base_v4.15.8.json
  python3 baseline_cap.py --window 0            # 0 = 全文件
  MF_WATCH_DIR 可覆盖部署根目录（默认 /root/mf_watch，即 240 现网布局）
"""
import argparse
import datetime
import hashlib
import json
import os
import subprocess
import sys
from collections import defaultdict

# 部署根目录可覆盖（默认即 240 现网布局 /root/mf_watch）。入仓版本与原脚本行为等价：
# 不设 MF_WATCH_DIR 时所有路径与硬编码时期完全一致。
ROOT = os.environ.get("MF_WATCH_DIR", "/root/mf_watch")
JSONL = os.path.join(ROOT, "base.jsonl")
# CI 多拓扑补充证据（切歌确认 + sendspin 帧级真值）。真机常驻采样不产这两份文件，
# 缺失时对应段留空，老基准 / 老守卫行为完全不变。
SWITCH_LOG = os.environ.get("MF_SWITCH_LOG", os.path.join(ROOT, "switch_log.jsonl"))
SS_FRAME_LOG = os.environ.get("MF_SS_FRAME_LOG", os.path.join(ROOT, "sendspin_frames.jsonl"))
DEFAULT_OUT_DIR = os.path.join(ROOT, "baseline")
CONTAINER = os.environ.get("MF_CONTAINER", "musicflow")      # 容器名（指纹用）
IMAGE = os.environ.get("MF_IMAGE", "ray5378/musicflow:latest")  # 镜像名（指纹用）
# 设备名义容量（AirPlay 接收端缓冲上限, ms）。手册 C-6b / 实测 inQMs 溢出判据用此值。
DEV_CAP_MS = 4163
# 切歌后「暂态」窗口 ms：混合组锚点 lead 5s + 预填充 ~10s 的覆盖。
# 窗口内的水位/阶跃不算稳态病态，但仍必须有 tick / 音频帧证明链路活着。
SWITCH_WINDOW_MS = int(os.environ.get("MF_SWITCH_WINDOW_MS", "15000"))
# 切歌后「还有声音」的观察窗：API settle 只有几十毫秒，40fps 下窗内天然
# 不足 20 帧；必须往后看几秒才谈得上「切完有声」。与 60s 切歌间隔不重叠。
SWITCH_FRAME_TAIL_MS = int(os.environ.get("MF_SWITCH_FRAME_TAIL_MS", "5000"))

tick_by_dev = defaultdict(list)      # dev -> [(sec, data)]（仅桥 tick）
tick_sources = defaultdict(int)      # src -> 原始 tick 行数（含不进 A_tick 的写入者）
ring_by_dev = defaultdict(list)      # dev -> [(sec, data)]
prog = []                            # [(sec, state, pos, dur)]
media = []                           # [{sec, group, devs, ss}]


def secs(t):
    """'HH:MM:SS' -> 当日秒（float）。"""
    try:
        h, m, s = t.split(":")
        return int(h) * 3600 + int(m) * 60 + float(s)
    except Exception:
        return None


def pct(vals, q):
    if not vals:
        return None
    a = sorted(vals)
    if len(a) == 1:
        return a[0]
    k = (len(a) - 1) * q
    f = int(k)
    c = min(f + 1, len(a) - 1)
    return a[f] + (a[c] - a[f]) * (k - f)


def r(v, nd=1):
    return None if v is None else round(v, nd)


def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=30).stdout.strip()
    except Exception:
        return ""


def code_fingerprint():
    """代码指纹：热补丁不改 APP_VERSION（/ping 会骗人），故用 dist 关键文件的 sha256。
    以后看基准 JSON 就能确认它是哪一份代码跑出来的。"""
    fp = {}
    for f in ("services/sendspin/streamEngine.js", "services/sendspin/playerCore.js",
              "services/player/QueueController.js", "services/airplay/protocolPlayer.js"):
        out = sh("docker exec %s sha256sum /app/backend/dist/%s 2>/dev/null" % (CONTAINER, f))
        if out:
            fp[f.split("/")[-1]] = out.split()[0][:16]
    img = sh("docker image inspect %s --format '{{index .RepoDigests 0}}' 2>/dev/null" % IMAGE)
    return {"dist_sha256_16": fp, "image": img or None}


def _tail_lines(path, max_bytes):
    """从文件尾部读取（最多 max_bytes）。base.jsonl 会长到 GB 级，
    全量扫描会让每 5 分钟一次的 guard 越来越慢并吃满 IO。
    max_bytes<=0 表示全文件。"""
    size = os.path.getsize(path)
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        if max_bytes and max_bytes > 0 and size > max_bytes:
            f.seek(size - max_bytes)
            f.readline()          # 丢弃 seek 落点处的半行
        for line in f:
            yield line


def load(window_min, end_at=None, max_bytes=60 * 1024 * 1024):
    last_sec = None
    rows = 0
    if window_min <= 0 or end_at:
        max_bytes = 0        # 人工回看历史区间时读全文件（频率低，不走 guard 路径）
    for line in _tail_lines(JSONL, max_bytes):
        if '"type": "media"' in line or '"type": "tick"' in line:
            try:
                d = json.loads(line)
            except Exception:
                continue
            t = d.get("t") if d.get("type") == "media" else (d.get("data") or {}).get("_t")
            s = secs(t) if t else None
            if s is not None:
                last_sec = s
    if last_sec is None:
        sys.exit("no usable timestamp in %s" % JSONL)
    if end_at:
        e = secs(end_at)
        if e is None:
            sys.exit("bad --end, want HH:MM:SS")
        last_sec = e

    win = 86400.0 if window_min <= 0 else window_min * 60.0

    def keep(t):
        s = secs(t) if t else None
        if s is None:
            return None
        age = (last_sec - s) % 86400.0
        return s if age <= win else None

    for line in _tail_lines(JSONL, max_bytes):
            if '"type": "tick"' in line:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                dd = d.get("data") or {}
                s = keep(dd.get("_t"))
                if s is None:
                    continue
                # 同一 dev 可能有多种写入者：AirPlay 桥 tick（无 src / airplay-bridge）
                # 与 sendspin 泵/直连 tick（src=sendspin-pump / sendspin-direct）。
                # A 层只认桥 tick：
                #   - 泵 tick 的 gen 是另一套计数器，按 dev 合并会让 gen 两股交错，
                #     假报 A_tick.stream.interleaved（v4.15.19 tag 实测 53 次翻转）；
                #   - 泵/直连 tick 没有 deltaUs，合并会把 deltaUs.p50 拖成 0，
                #     纯 sendspin 拓扑因此假红。
                # 其余来源只计数留痕（meta.tickSources），不参与健康判据。
                src = str(dd.get("src") or "airplay-bridge")
                tick_sources[src] += 1
                rows += 1
                if src != "airplay-bridge":
                    continue
                tick_by_dev[dd.get("dev") or "?"].append((s, dd))
            elif '"type": "ring"' in line:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                dd = d.get("data") or {}
                s = keep(d.get("t"))
                if s is None:
                    continue
                ring_by_dev[dd.get("dev") or "?"].append((s, dd))
                rows += 1
            elif '"type": "prog"' in line:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                s = keep(d.get("t"))
                if s is None:
                    continue
                prog.append((s, d.get("state"), d.get("pos"), d.get("dur")))
                rows += 1
            elif '"type": "media"' in line:
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                s = keep(d.get("t"))
                if s is None:
                    continue
                d["_sec"] = s
                media.append(d)
                rows += 1
    return rows, last_sec


def delta_of(series, field):
    """累计量增量（跨重启会回落，故只累加非负差）。

    ★ 换代（gen 变化）时必须断开累计 —— 换 gen 就是换了计数器主体。
    240 实测（2026-11-26 04:28~09:14）：base.jsonl 里同一台设备出现两条
    tick 流按秒交错写入（gen=2000006/realigned=18 与 gen=0/realigned=69）。
    只按「v>=prev 就累加」会把 18→69→18→69 的来回跳记成每对 +51，
    10 分钟窗口算出 realigned 244.8/min，正常播放被判「对齐器空转」——
    这是采样数据脏，不是播放回归。断开后交替值不产生任何增量。
    """
    tot = 0
    prev = None
    prev_gen = None
    for _, d in series:
        v = d.get(field)
        if not isinstance(v, (int, float)):
            continue
        g = d.get("gen")
        if prev is not None and g == prev_gen and v >= prev:
            tot += v - prev
        prev, prev_gen = v, g
    return tot


def _stream_health(series):
    """tick 流完整性：同一设备同一窗口里是否出现多股交错写入。

    单写入者：gen 只随换曲单调前进 ⇒ genFlips == gens-1。
    交错/回放（多进程写同一文件、重启后回放旧行）：A,B,A,B… ⇒
    genFlips 远大于 gens-1。判据侧据此 WARN —— 采样脏要报采样，
    不能让它伪装成播放回归，也不能静默当成 0。
    """
    gens = [d.get("gen") for _, d in series]
    distinct = len(set(gens))
    flips = sum(1 for a, b in zip(gens, gens[1:]) if a != b)
    span_min = max(1e-6, (series[-1][0] - series[0][0]) / 60.0)
    return {
        "gens": distinct,
        "genFlips": flips,
        "genFlipsPerMin": r(flips / span_min, 1),
        "interleaved": bool(distinct > 1 and flips > 2 * (distinct - 1)),
    }


def _tick_metrics(series):
    """一段 tick 的原始统计（稳态段 / 切歌段共用同一套口径）。"""
    if len(series) < 10:
        return None
    series = sorted(series, key=lambda x: x[0])
    span_min = max(1e-6, (series[-1][0] - series[0][0]) / 60.0)

    def col(k):
        return [d.get(k) for _, d in series if isinstance(d.get(k), (int, float))]

    dU = col("deltaUs")
    inQ = col("inQueueMs")
    qMs = col("queueMs")
    drift = col("driftUs")
    tAge = col("timingAgeMs")
    states = defaultdict(int)
    for _, d in series:
        states[d.get("state") or "?"] += 1
    n = float(len(series))

    out = {
        "samples": len(series),
        "spanMin": r(span_min),
        "tickPerMin": r(len(series) / span_min),
        "state": {k: r(v / n * 100, 2) for k, v in states.items()},
        # 采样完整性：流交错时下面的 perMin/totals 增量已按 gen 断开，
        # 但必须让判据知道「这份样本是脏的」，否则脏数据静默变 0 更危险。
        "stream": _stream_health(series),
        # deltaUs: 设备出音前沿相对锚点的提前量。负值 = 该出声的位置没声（真缺口）
        "deltaUs": {"p5": r(pct(dU, .05), 0), "p50": r(pct(dU, .5), 0),
                    "p95": r(pct(dU, .95), 0), "min": r(min(dU), 0) if dU else None,
                    "negPct": r(sum(1 for v in dU if v < 0) / len(dU) * 100, 2) if dU else None},
        "inQueueMs": {"p5": r(pct(inQ, .05), 0), "p50": r(pct(inQ, .5), 0),
                      "p95": r(pct(inQ, .95), 0), "max": r(max(inQ), 0) if inQ else None,
                      "overCapPct": r(sum(1 for v in inQ if v > DEV_CAP_MS) / len(inQ) * 100, 2) if inQ else None},
        "queueMs": {"p50": r(pct(qMs, .5), 0), "p95": r(pct(qMs, .95), 0)},
        "driftUs": {"p50": r(pct(drift, .5), 0), "p95Abs": r(pct([abs(v) for v in drift], .95), 0) if drift else None},
        "timingAgeMs": {"p50": r(pct(tAge, .5), 0), "p95": r(pct(tAge, .95), 0)},
        # 每项都是「累计计数器的增量 / 分钟」——稳态应接近 0
        "perMin": {
            "realigned": r(delta_of(series, "realigned") / span_min, 3),
            "late": r(delta_of(series, "late") / span_min, 3),
            "lossReq": r(delta_of(series, "lossReq") / span_min, 3),
            "lossResent": r(delta_of(series, "lossResent") / span_min, 3),
            "lossMiss": r(delta_of(series, "lossMiss") / span_min, 3),
            "lossStale": r(delta_of(series, "lossStale") / span_min, 3),
            "lossFuture": r(delta_of(series, "lossFuture") / span_min, 3),
            "ap2LateSkips": r(delta_of(series, "ap2LateSkips") / span_min, 3),
        },
        # 静音块 / 丢帧 / 插入帧：可听缺口的直接证据
        "totals": {
            "silenceChunks": r(delta_of(series, "silenceChunks"), 0),
            "newgenSkipFrames": r(delta_of(series, "newgenSkipFrames"), 0),
            "skippedFrames": r(delta_of(series, "skippedFrames"), 0),
            "droppedFrames": r(delta_of(series, "droppedFrames"), 0),
            "insertedFrames": r(delta_of(series, "insertedFrames"), 0),
        },
    }
    # 用户最关心的「有没有可听缺口」一票否决项。
    # ★ insertedFrames 必须计入：v4.15.9 的真实形态是 silenceChunks=0 +
    #   insertedFrames=2108/设备（补帧型缺口）。只判 silence 会让这类缺口
    #   被报成「无可听缺口证据」，等于把最有力的铁证丢掉。
    out["audibleGapEvidence"] = bool(out["totals"]["silenceChunks"]) or bool(
        out["totals"]["insertedFrames"]) or bool(
        out["deltaUs"]["negPct"] and out["deltaUs"]["negPct"] > 1.0)
    return out


def analyze_tick(dev, series, switch_rows=None):
    """稳态判据 + 切歌暂态分段证据。

    ★ 为什么必须分段：v4.15.8 正常态在**切歌窗口**同样会出现
    inQueueMs 拉高、deltaUs 下降、realigned 阶跃（混合组锚点 lead 5s +
    预填充 ~10s）。把 5 次切歌的暂态混进全局 p95，正常版本也会被判红 ——
    这不是「放宽阈值」，而是把两种物理状态分开：稳态用原绝对阈值判死，
    切歌窗口只要求桥仍在出 tick（能恢复），不拿稳态水位要求它。
    """
    series = sorted(series, key=lambda x: x[0])
    if len(series) < 10:
        return None
    starts = [int(sw["t0"]) for sw in (switch_rows or [])
              if isinstance(sw.get("t0"), (int, float))]
    has_wall = any(isinstance((item[1] or {}).get("_wall"), (int, float))
                   for item in series if isinstance(item[1], dict))
    steady, trans = series, []
    if starts and has_wall:
        # ★ 稳态判据段 = 第一次切歌之前（再留 5s 边界）。
        # 不要用「每次切歌后固定 15s」：混合组锚点 lead 5s + 预填充 ~10s，
        # 加上桥重建/重锚，恢复拖尾可跨到下一首；把未恢复期算进稳态
        # 会让 v4.15.8 正常版在切歌测试里自己报红。切歌之后整段只判活性。
        steady_end = min(starts) - 5000

        def is_steady(item):
            w = (item[1] or {}).get("_wall") if isinstance(item[1], dict) else None
            return isinstance(w, (int, float)) and w <= steady_end

        steady = [x for x in series if is_steady(x)]
        trans = [x for x in series if not is_steady(x)]
    out = _tick_metrics(steady)
    if out is None:
        return None
    out["samplesTotal"] = len(series)
    out["samplesSteady"] = len(steady)
    if trans:
        tm = _tick_metrics(trans)
        if tm:
            out["switchWindow"] = tm
    return out


def analyze_ring(dev, series):
    if len(series) < 5:
        return None
    series = sorted(series, key=lambda x: x[0])
    span_min = max(1e-6, (series[-1][0] - series[0][0]) / 60.0)
    inQ = [d.get("inQMs") for _, d in series if isinstance(d.get("inQMs"), (int, float))]
    bud = [d.get("budgetMs") for _, d in series if isinstance(d.get("budgetMs"), (int, float))]
    buffered = [d.get("buffered") for _, d in series if isinstance(d.get("buffered"), (int, float))]
    return {
        "samples": len(series),
        "inQMs": {"p5": r(pct(inQ, .05), 0), "p50": r(pct(inQ, .5), 0),
                  "min": r(min(inQ), 0) if inQ else None},
        "budgetMs": {"p50": r(pct(bud, .5), 0), "p95": r(pct(bud, .95), 0)},
        "bufferedZeroPct": r(sum(1 for v in buffered if v == 0) / len(buffered) * 100, 2) if buffered else None,
        "perMin": {"dropOld": r(delta_of(series, "dropOld") / span_min, 3)},
    }


def analyze_prog():
    """内部播放位置真值：曲中推进速率 / 回退事件。"""
    if len(prog) < 10:
        return None
    ps = sorted(prog, key=lambda x: x[0])
    sp = 0.0
    sd = 0.0
    backwards = []
    states = defaultdict(int)
    for s, st, p, du in ps:
        states[st or "?"] += 1
    for i in range(1, len(ps)):
        s0, st0, p0, d0 = ps[i - 1]
        s1, st1, p1, d1 = ps[i]
        if None in (p0, p1, d0, d1):
            continue
        dt = s1 - s0
        if dt <= 0 or dt > 15:
            continue
        same = abs(d1 - d0) < 0.5 and d1 > 1
        dp = p1 - p0
        if same and st0 == "PLAYING" and st1 == "PLAYING":
            if -0.3 <= dp <= dt * 4 + 1:      # 排除 seek / 换曲
                sp += dp
                sd += dt
            if dp < -0.5:
                backwards.append({"t": ps[i][0], "dpos": r(dp, 2),
                                  "pos": r(p1, 2), "dur": r(d1, 1)})
    return {
        "samples": len(ps),
        "state": {k: r(v / len(ps) * 100, 2) for k, v in states.items()},
        "advanceRate": r(sp / sd, 4) if sd > 0 else None,
        "curvedSamples": r(sd, 0),
        "backwardsCount": len(backwards),
        "backwardsSamples": backwards[-10:],
    }


def _load_aux(path):
    """读补充证据 jsonl。缺文件 / 坏行一律跳过：老采样目录没有这些文件。"""
    rows = []
    if not path or not os.path.exists(path):
        return rows
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except Exception:
                continue
    return rows


def analyze_switch(rows, window_min):
    """切歌证据：CI 每次 POST next 后轮询 /status 确认 songId 真的换了才落一行。

    只数 API 调用次数没有意义 —— 队列空 / 切歌没生效时调用照样返回 200。
    这里同时记 settleMs（从按 next 到 songId 变化），超长说明切歌卡住。
    """
    if not rows:
        return None
    rows = sorted(rows, key=lambda x: x.get("at", 0))
    if window_min > 0 and rows:
        end = max(r.get("at", 0) for r in rows)
        cut = end - window_min * 60 * 1000
        rows = [r for r in rows if r.get("at", 0) >= cut]
    if not rows:
        return None
    settles = [r.get("settleMs") for r in rows
               if isinstance(r.get("settleMs"), (int, float))]
    per_sw = [r.get("framesAfter", 0) - r.get("framesBefore", 0) for r in rows
              if isinstance(r.get("framesAfter"), (int, float))
              and isinstance(r.get("framesBefore"), (int, float))]
    return {
        "count": len(rows),
        "changed": sum(1 for r in rows if r.get("changed") is True),
        "failed": sum(1 for r in rows if r.get("changed") is not True),
        "maxSettleMs": r(max(settles), 0) if settles else None,
        "minFramesPerSwitch": min(per_sw) if per_sw else None,
        "switches": rows[-12:],
    }


def analyze_ss_frames(rows, switch_rows):
    """sendspin 音频帧真值。纯 sendspin 组没有桥 tick，这一层替代 A_tick。

    和 tick 一样按切歌窗口分段：切歌等待期的帧间隔不参与 maxGapMs 判据，
    但仍要求每个切歌窗口确实收到帧（perSwitch），否则就是「切完没声」。
    """
    if not rows:
        return None
    rows = sorted(rows, key=lambda x: x.get("t", 0))
    ts = [int(r["t"]) for r in rows if isinstance(r.get("t"), (int, float))]
    starts = [int(sw["t0"]) for sw in (switch_rows or [])
              if isinstance(sw.get("t0"), (int, float))]
    # 与 tick 同口径：首曲切歌之前才算稳态，切歌后全程只记活性。
    steady_end = (min(starts) - 5000) if starts else None

    def in_window(t):
        return steady_end is not None and t > steady_end

    if len(ts) < 2:
        return {"chunks": len(rows), "maxGapMs": None, "minPerSwitch": None}
    # 只比较同一相位内的相邻帧：跨切歌边界的大间隔是设计好的等待，不是静音缺口。
    # 首帧是探针连上后的第一包，此前没有稳定流；它与第二帧的间隔是
    # Noise 握手 / playback activation 预热（run9 mixed 实测 4042ms），
    # 不是播放缺口。单独记录为 warmupGapMs 供审计，但不参与稳态判据。
    warmup_gap = (int(ts[1] - ts[0]) if len(ts) >= 2 else None)
    gaps = [b - a for a, b in zip(ts[1:], ts[2:])
            if b >= a and not in_window(a) and not in_window(b)]
    per_sw = []
    for sw in switch_rows or []:
        # 判据是「切完后还有声音」：用 [min(t0,t1), max(t0,t1)+5s] 观察窗，
        # 而不是只有几十毫秒的 API settle 窗 —— run9 实测 settle=80ms，
        # 40fps 下窗内天然不足 20 帧；墙钟还会被 NTP 回拨造成 t0>t1。
        # framesBefore/After 因探针文件缓冲短窗内可能不增长，仅做缺字段兜底。
        a, b = sw.get("t0"), sw.get("t1")
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            lo, hi = min(a, b), max(a, b) + SWITCH_FRAME_TAIL_MS
            per_sw.append(sum(1 for t in ts if lo <= t <= hi))
        else:
            fb, fa = sw.get("framesBefore"), sw.get("framesAfter")
            if isinstance(fb, (int, float)) and isinstance(fa, (int, float)) and fa >= fb:
                per_sw.append(int(fa - fb))
    span_min = max(1e-6, (ts[-1] - ts[0]) / 60000.0)
    return {
        "chunks": len(rows),
        "steadyChunks": sum(1 for t in ts if not in_window(t)),
        "switchWindowChunks": sum(1 for t in ts if in_window(t)),
        "bytes": sum(int(r.get("bytes") or 0) for r in rows),
        "spanMin": r(span_min, 2),
        "chunksPerMin": r(len(rows) / span_min, 1),
        "maxGapMs": max(gaps) if gaps else None,
        "warmupGapMs": warmup_gap,
        "gapOver500Count": sum(1 for g in gaps if g > 500),
        "minPerSwitch": min(per_sw) if per_sw else None,
        "perSwitch": per_sw,
        "perSwitchWindowMs": SWITCH_FRAME_TAIL_MS,
    }


def analyze_media():
    """B 层：出口偏差。只记录，不参与健康判定。"""
    if len(media) < 10:
        return None
    ua_age = []
    diffs_g_ap = []
    diffs_g_ss = []
    buf_pct = 0
    media_null = 0
    back = 0
    prev = {}
    for m in sorted(media, key=lambda x: x["_sec"]):
        g = m.get("group") or {}
        if g.get("uaAge") is not None:
            ua_age.append(g["uaAge"])
        if g.get("bu"):
            buf_pct += 1
        if g and g.get("media") is None:
            media_null += 1
        devs = m.get("devs") or {}
        if g.get("position") is not None and devs:
            for k, v in devs.items():
                if v.get("position") is not None:
                    diffs_g_ap.append(g["position"] - v["position"])
                    # 曲中回退（同曲、位置下降）
                    pk = "ap:" + k
                    pv = prev.get(pk)
                    if pv is not None and pv[1] == v.get("duration") and v["position"] < pv[0]:
                        back += 1
                    prev[pk] = (v["position"], v.get("duration"))
        ss = m.get("ss") or {}
        if g.get("position") is not None and ss.get("position") is not None:
            diffs_g_ss.append(g["position"] - ss["position"])
    n = float(len(media))
    return {
        "samples": len(media),
        "note": "本段全部是 /status 出口缺陷的量化，不是健康判据",
        "uaAgeMs": {"p50": r(pct(ua_age, .5), 1), "p95": r(pct(ua_age, .95), 1),
                    "min": r(min(ua_age), 1) if ua_age else None,
                    "max": r(max(ua_age), 1) if ua_age else None,
                    "gt1000Pct": r(sum(1 for v in ua_age if v > 1000) / len(ua_age) * 100, 2) if ua_age else None},
        "groupMinusAirplaySec": {"p5": r(pct(diffs_g_ap, .05), 2), "p50": r(pct(diffs_g_ap, .5), 2),
                                 "p95": r(pct(diffs_g_ap, .95), 2),
                                 "zeroPct": r(sum(1 for v in diffs_g_ap if abs(v) < 0.5) / len(diffs_g_ap) * 100, 2) if diffs_g_ap else None},
        "groupMinusSendspinSec": {"p50": r(pct(diffs_g_ss, .5), 2)} if diffs_g_ss else None,
        "bufferingPct": r(buf_pct / n * 100, 2),
        "groupMediaNullPct": r(media_null / n * 100, 2),
        "positionBackwards": back,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--window", type=float, default=60, help="回看分钟数；0=全文件")
    ap.add_argument("--end", default=None, help="窗口末尾时刻 HH:MM:SS（默认取文件最后一条）；用于回看历史区间做对照样本")
    ap.add_argument("--out", default=None)
    ap.add_argument("--label", default="", help="基准标签，如 v4.15.8 / v4.15.9-cand")
    a = ap.parse_args()

    rows, last_sec = load(a.window, a.end)
    switch_rows = _load_aux(SWITCH_LOG)
    frame_rows = _load_aux(SS_FRAME_LOG)
    now = datetime.datetime.now()
    doc = {
        "meta": {
            "label": a.label or "unnamed",
            "capturedAt": now.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "windowMin": a.window,
            "windowEnd": a.end or "file-tail",
            "rowsParsed": rows,
            "tickSources": dict(sorted(tick_sources.items())),
            "source": JSONL,
            "sampler": "base_sampler v3",
            "codeFingerprint": code_fingerprint(),
            "devCapMsAssumed": DEV_CAP_MS,
            "principle": "A层(tick/ring/prog)=判定; B层(status/media)=仅记录出口偏差",
        },
        "A_tick": {}, "A_ring": {}, "A_prog": None,
        "A_switch": None, "A_ssFrame": None, "B_status": None,
    }
    for dev, series in sorted(tick_by_dev.items()):
        res = analyze_tick(dev, series, switch_rows)
        if res:
            doc["A_tick"][dev] = res
    for dev, series in sorted(ring_by_dev.items()):
        res = analyze_ring(dev, series)
        if res:
            doc["A_ring"][dev] = res
    doc["A_prog"] = analyze_prog()
    doc["A_switch"] = analyze_switch(switch_rows, a.window)
    doc["A_ssFrame"] = analyze_ss_frames(frame_rows, switch_rows)
    doc["B_status"] = analyze_media()

    out = a.out or os.path.join(DEFAULT_OUT_DIR, "base_%s.json" % now.strftime("%Y%m%d_%H%M"))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)

    # 终端摘要
    print("== A层 tick（判定口径）==")
    for dev, t in doc["A_tick"].items():
        print("  %s n=%d span=%smin live=%s%%" % (dev, t["samples"], t["spanMin"],
                                                  t["state"].get("live")))
        print("    deltaUs  p5=%s p50=%s min=%s  neg=%s%%" %
              (t["deltaUs"]["p5"], t["deltaUs"]["p50"], t["deltaUs"]["min"], t["deltaUs"]["negPct"]))
        print("    inQueueMs p50=%s p95=%s max=%s overCap=%s%%" %
              (t["inQueueMs"]["p50"], t["inQueueMs"]["p95"], t["inQueueMs"]["max"],
               t["inQueueMs"]["overCapPct"]))
        print("    /min realign=%s late=%s lossMiss=%s lossStale=%s | silenceChunks=%s" %
              (t["perMin"]["realigned"], t["perMin"]["late"], t["perMin"]["lossMiss"],
               t["perMin"]["lossStale"], t["totals"]["silenceChunks"]))
        print("    可听缺口证据: %s" % ("YES" if t["audibleGapEvidence"] else "no"))
    print("== A层 prog ==")
    pp = doc["A_prog"]
    if pp:
        print("  推进速率=%s 曲中样本=%s 回退=%d" %
              (pp["advanceRate"], pp["curvedSamples"], pp["backwardsCount"]))
    sw = doc["A_switch"]
    if sw:
        print("== A层 切歌 ==")
        print("  次数=%d 成功=%d 失败=%d 最长确认=%sms" %
              (sw["count"], sw["changed"], sw["failed"], sw["maxSettleMs"]))
    fr = doc["A_ssFrame"]
    if fr:
        print("== A层 sendspin 音频帧 ==")
        print("  帧数=%s 最大间隔=%sms 超500ms次数=%s 每次切歌最少帧=%s" %
              (fr["chunks"], fr["maxGapMs"], fr["gapOver500Count"], fr["minPerSwitch"]))
    print("== B层 status（仅供参考）==")
    bs = doc["B_status"]
    if bs:
        print("  uaAge p50=%s p95=%s | group-airplay p50=%s zero=%s%% | buffering=%s%% | mediaNull=%s%%" %
              (bs["uaAgeMs"]["p50"], bs["uaAgeMs"]["p95"], bs["groupMinusAirplaySec"]["p50"],
               bs["groupMinusAirplaySec"]["zeroPct"], bs["bufferingPct"], bs["groupMediaNullPct"]))
    print("\n写入: %s" % out)


if __name__ == "__main__":
    main()
