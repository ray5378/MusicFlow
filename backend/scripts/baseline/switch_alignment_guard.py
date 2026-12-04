#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""逐曲对齐判据（混合群组「随机若干秒快速切歌」专用）。

与 invariant_guard.py 的分工
----------------------------
invariant_guard 判的是**整段窗口**的绝对不变量（deltaUs 带宽、inQueueMs、
进度速率、切歌次数/耗时）。它不会告诉你「第 17 次切歌之后，2 号 AirPlay 成员
有没有回到对齐状态」——因为切歌段被整体折叠进 switchWindow。

本判据按 switch_log.jsonl 的每一次切歌切成小窗口，逐窗口、逐成员判：

  * 每台 AirPlay 成员在窗口内必须持续产出 state=live 的桥 tick；
  * 这些 tick 的 deltaUs 中位数必须回到 [1.2s, 4.0s]（与真机/模拟端同一口径）；
  * deltaUs<0 的占比 <= 1%（负值 = 该出声的位置没声，是真正的时间塌陷）；
  * 混合组里的 sendspin 成员：窗口内必须持续收到音频帧，帧间隔 <= 500ms。

窗口取「切歌确认后 settleMs」到「下一次切歌发起」；最后一次切歌取
settleMs 之后的 assessMs 尾巴。窗口长度不足时只判活性，不硬造样本。

退出码：0=PASS / 1=逐曲判据失败 / 2=样本或参数问题。
"""
import argparse
import json
import os
import statistics
import sys
import tempfile

# 与 invariant_guard.py / 基准文档 §4 同源；改动需同步 selftest。
DELTA_P50_MIN_US = 1_200_000
DELTA_P50_MAX_US = 4_000_000
DELTA_NEG_PCT_MAX = 1.0
SS_FRAME_GAP_MAX_MS = 500
SS_FRAME_MIN_PER_SWITCH = 5


def _load_jsonl(path):
    if not path or not os.path.exists(path):
        return []
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except Exception:
                continue
    return rows


def _num(v):
    return v if isinstance(v, (int, float)) else None


def _pct(vals, q):
    if not vals:
        return None
    s = sorted(vals)
    if len(s) == 1:
        return float(s[0])
    pos = (len(s) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    return float(s[lo] + (s[hi] - s[lo]) * (pos - lo))


def _fmt_ms(us):
    return "%.0fms" % (us / 1000.0) if isinstance(us, (int, float)) else "-"


def collect_ticks(base_rows):
    """按设备收集桥 tick：(wall_ms, deltaUs, state)。只认 airplay-bridge 写入者。"""
    by_dev = {}
    for row in base_rows:
        if row.get("type") != "tick":
            continue
        d = row.get("data") or {}
        src = str(d.get("src") or "airplay-bridge")
        if src != "airplay-bridge":
            continue
        wall = _num(d.get("_wall"))
        if wall is None:
            continue
        dev = str(d.get("dev") or "?")
        by_dev.setdefault(dev, []).append(
            (int(wall), _num(d.get("deltaUs")), str(d.get("state") or "")))
    for dev in by_dev:
        by_dev[dev].sort(key=lambda x: x[0])
    return by_dev


def collect_frames(frame_rows):
    pts = []
    for row in frame_rows:
        t = _num(row.get("t"))
        if t is not None:
            pts.append(int(t))
    pts.sort()
    return pts


def build_windows(switch_rows, settle_ms, assess_ms):
    """返回 [(index, start_ms, end_ms)]。切歌窗口只看确认换曲之后的稳定段。"""
    sws = [s for s in switch_rows
           if s.get("changed") is True and _num(s.get("t1")) is not None]
    sws.sort(key=lambda s: _num(s.get("t0")) or 0)
    out = []
    for i, s in enumerate(sws):
        start = int(_num(s.get("t1"))) + settle_ms
        if i + 1 < len(sws):
            end = int(_num(sws[i + 1].get("t0")) or start + assess_ms)
        else:
            end = start + assess_ms
        if end <= start:
            end = start + max(1500, assess_ms)
        out.append((int(s.get("index") or (i + 1)), start, end))
    return out


def judge(base_rows, switch_rows, frame_rows, topo, expect_airplay,
          settle_ms, assess_ms, min_ticks, ss_min_frames):
    res = []
    windows = build_windows(switch_rows, settle_ms, assess_ms)
    if not windows:
        return [("FAIL", "-", "windows", "no successful switch evidence")]

    ticks = collect_ticks(base_rows)
    if topo in ("airplay", "mixed"):
        if len(ticks) < expect_airplay:
            res.append(("FAIL", "-", "airplay.devices",
                        "devices=%d expect>=%d" % (len(ticks), expect_airplay)))
    devs = sorted(ticks.keys())

    frames = collect_frames(frame_rows) if topo in ("mixed", "sendspin") else []

    for idx, start, end in windows:
        win = "switch#%d [%dms]" % (idx, end - start)
        if topo in ("airplay", "mixed"):
            for dev in devs[:max(expect_airplay, len(devs))]:
                samples = [(w, du, st) for (w, du, st) in ticks.get(dev, [])
                           if start <= w <= end]
                live = [(w, du) for (w, du, st) in samples if st == "live" and du is not None]
                if len(samples) < min_ticks:
                    res.append(("FAIL", dev, "tick.count", "%s samples=%d min=%d" %
                                (win, len(samples), min_ticks)))
                    continue
                if not live:
                    res.append(("FAIL", dev, "tick.live", "%s no live tick (states=%s)" %
                                (win, ",".join(sorted({st for _, _, st in samples})) or "-")))
                    continue
                vals = [du for _, du in live]
                neg = 100.0 * sum(1 for v in vals if v < 0) / len(vals)
                p50 = statistics.median(vals)
                ok_band = DELTA_P50_MIN_US <= p50 <= DELTA_P50_MAX_US
                ok_neg = neg <= DELTA_NEG_PCT_MAX
                res.append(("PASS" if ok_band and ok_neg else "FAIL", dev, "deltaUs",
                            "%s p50=%s band=[%s,%s] neg=%.1f%% n=%d" %
                            (win, _fmt_ms(p50), _fmt_ms(DELTA_P50_MIN_US),
                             _fmt_ms(DELTA_P50_MAX_US), neg, len(vals))))

        if topo in ("mixed", "sendspin"):
            if not frames:
                res.append(("FAIL", "-", "sendspin.frames", "%s no audio frames" % win))
                continue
            fwin = [t for t in frames if start <= t <= end]
            gaps = [b - a for a, b in zip(fwin, fwin[1:]) if b >= a]
            max_gap = max(gaps) if gaps else 0
            ok = len(fwin) >= ss_min_frames and max_gap <= SS_FRAME_GAP_MAX_MS
            res.append(("PASS" if ok else "FAIL", "sendspin", "frames",
                        "%s frames=%d min=%d maxGap=%dms max=%dms" %
                        (win, len(fwin), ss_min_frames, max_gap, SS_FRAME_GAP_MAX_MS)))
    return res


def _selftest():
    """合成样本回归：正常全 PASS / 少一台 / 负 delta / 帧断流 都必须判 FAIL。"""
    ok = True
    switches = [{"index": i + 1, "t0": 10_000 + i * 10_000,
                 "t1": 10_500 + i * 10_000, "changed": True} for i in range(3)]

    def ticks_for(devs, delta=2_000_000, neg_at=None):
        rows = []
        for i in range(3):
            for k in range(4):
                wall = 10_000 + i * 10_000 + 4_000 + k * 1_500
                du = delta
                if neg_at and neg_at == (i, k):
                    du = -50_000
                rows.append({"type": "tick", "data": {
                    "dev": devs[k % len(devs)] if devs else "A",
                    "state": "live", "_wall": wall, "deltaUs": du}})
        return rows

    frames = [{"t": 10_000 + i * 10_000 + 4_000 + k * 25}
              for i in range(3) for k in range(0, 160)]

    def run(rows, fr, exp=2):
        return judge(rows, switches, fr, "mixed", exp, 3000, 5000, 1, 5)

    def fails(rs):
        return [r for r in rs if r[0] == "FAIL"]

    good = run(ticks_for(["A", "B"]), frames)
    ok &= not fails(good)
    bad_dev = run(ticks_for(["A"]), frames)
    ok &= bool(fails(bad_dev))
    bad_neg = run(ticks_for(["A", "B"], neg_at=(1, 0)), frames)
    ok &= bool(fails(bad_neg))
    bad_frames = run(ticks_for(["A", "B"]), [])
    ok &= bool(fails(bad_frames))
    print("SELFTEST %s (good_fail=%d bad_dev=%d bad_neg=%d bad_frames=%d)" %
          ("PASS" if ok else "FAIL", len(fails(good)), len(fails(bad_dev)),
           len(fails(bad_neg)), len(fails(bad_frames))))
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base", help="baseline_sampler 产出的 base.jsonl")
    ap.add_argument("--switch-log", help="ci_sim_playback.sh 产出的 switch_log.jsonl")
    ap.add_argument("--sendspin-frames", default="", help="sendspin_frames.jsonl")
    ap.add_argument("--topo", choices=("airplay", "mixed", "sendspin"), default="mixed")
    ap.add_argument("--expect-airplay", type=int, default=2,
                    help="组内应看到的 AirPlay tick 设备数")
    ap.add_argument("--settle-ms", type=int, default=3000,
                    help="切歌确认后跳过多少毫秒再判定对齐")
    ap.add_argument("--assess-ms", type=int, default=5000,
                    help="最后一次切歌后的判定尾巴")
    ap.add_argument("--min-ticks", type=int, default=1,
                    help="每个窗口每台设备至少多少条 tick")
    ap.add_argument("--ss-min-frames", type=int, default=SS_FRAME_MIN_PER_SWITCH)
    ap.add_argument("--selftest", action="store_true", help="跑内置合成样本回归")
    a = ap.parse_args(argv)

    if a.selftest:
        return _selftest()

    if not a.base or not os.path.exists(a.base):
        print("SAMPLE_MISSING base=%s" % a.base)
        return 2
    if not a.switch_log or not os.path.exists(a.switch_log):
        print("SAMPLE_MISSING switch_log=%s" % a.switch_log)
        return 2

    base_rows = _load_jsonl(a.base)
    switch_rows = _load_jsonl(a.switch_log)
    frame_rows = _load_jsonl(a.sendspin_frames)
    res = judge(base_rows, switch_rows, frame_rows, a.topo, a.expect_airplay,
                a.settle_ms, a.assess_ms, a.min_ticks, a.ss_min_frames)

    fails = [r for r in res if r[0] == "FAIL"]
    print("== 快速切歌逐曲对齐判据 ==")
    for level, dev, metric, detail in res:
        print("  %s  %-12s %-12s %s" % (level, dev[-12:], metric, detail))
    print("VERDICT %s  FAIL=%d/%d" % ("FAIL" if fails else "PASS", len(fails), len(res)))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
