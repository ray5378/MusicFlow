#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""5 目标 x 2 首最小回归采样 v3（2026-11-29）

为什么是 2 首（不是 5 首，也不是 3 首）：
  - 本轮插件化改动的播放面风险集中在「注册/解析到正确协议端点」和「首曲能否出声」，
    这两项在**第 1 首起播时**就已暴露；
  - 还需要一次**自然切歌边界**（队列索引 + 会话交接），因此最少 2 首；
  - 第 2 次边界（第 3 首）只验证重复稳定性，不覆盖本次新增/修改的代码路径；
    长稳/内存/漂移属于周期性 soak，不应阻塞插件化变更；
  - 选曲刻意用 **不同时长 + 不同编码**（FLAC -> MP3），让唯一的边界也跨编码。

判定（每目标）：
  1) 起播 PLAYING，且 `status.media.songId` 出现 2 首；
  2) 位置单调不回退；队列前 2 首 30s 校验一次，被外部改写即 FAIL；
  3) AirPlay: 240->设备 RTP `miss=0 zeroSec=0 tsJump<=0.05`；
     esp32: TCP 泵 bytes >= 1MB；
  4) tick: n>=5, minQ>=200, maxLate<=500, lossMiss=0；
     silenceChunks 仅打印（gen 拆除时会出现尾部增量，旧口径误报过），
     是否真的静音以 pcap zeroSec 为准；
  5) 非目标设备最大 RTP 包速 <=20 pkt/s（无连带出声）；
  6) 主动停播后 status 收敛到 STOPPED/IDLE。

依赖：/root/mf_transfer_matrix.py（登录/播放）、/root/pcap_stat.py（抓包统计）。
"""
import sys, json, time, subprocess, os, re

sys.path.insert(0, '/root')
import mf_transfer_matrix as M

SONGS = 2
TAIL_AFTER_BOUNDARY = 25      # 第 2 首起播后再收 25s
START_TIMEOUT = 45
HOSTS = {'HiVi': '192.168.10.30', 'iEAST': '192.168.10.102', 'esp32': '192.168.10.246'}
TARGETS = [
    ('solo:HiVi',  'airplay:00226CFFA0C0', ['HiVi'],  'v3hivi'),
    ('solo:iEAST', 'airplay:00226CBB7334', ['iEAST'], 'v3ieast'),
    ('solo:esp32', 'sendspin:uS9Lg_DVnk_Yc3vW46_3_N7uTQJWDqv-e9Q-2j5kiHU', ['esp32'], 'v3esp32'),
    ('group:纯AP', 'group:1da9fa75-f25d-4c28-a304-01fc4c3a8a1c', ['HiVi', 'iEAST'], 'v3pureap'),
    ('group:全屋', 'group:12a04c2c-2128-4553-b092-ee90b650a3cb', ['HiVi', 'iEAST', 'esp32'], 'v3mixed'),
]
STOPS = [
    'group:12a04c2c-2128-4553-b092-ee90b650a3cb',
    'group:1da9fa75-f25d-4c28-a304-01fc4c3a8a1c',
    'airplay:00226CFFA0C0', 'airplay:00226CBB7334',
    'sendspin:uS9Lg_DVnk_Yc3vW46_3_N7uTQJWDqv-e9Q-2j5kiHU',
]


def sh(cmd):
    return subprocess.run(['bash', '-lc', cmd], capture_output=True, text=True, timeout=300).stdout


def getj(path):
    code, js = M.api('GET', path)
    if isinstance(js, str):
        try:
            js = json.loads(js)
        except Exception:
            return {}
    return js if isinstance(js, dict) else {}


def stop_all():
    for p in STOPS:
        try:
            M.do_stop(p)
        except Exception:
            pass
    time.sleep(3)


def pick_pair():
    """最小回归曲目:不同时长 + 不同编码,覆盖唯一的切歌边界。

    注意:不能只按 `/v1/songs.duration` 选最短——库里有元数据漂移(例如
    `86c36373` 标 99s,实际播了约 275s,会把单目标从 4 分钟拖到 7 分钟)。
    首选 pair 来自 §19.8 已实测时长的曲目(134s FLAC + 129s MP3),
    既跨编码又时长可信;缺失时才回退到动态选择。
    """
    preferred = [
        "59ce8891-e516-434c-b5f6-d4da11754f6d",  # 134s FLAC(§19.8 实测)
        "f6c55255-0b8e-44be-bc7e-932601db152d",  # 129s MP3(§19.8 实测)
    ]
    st, js = M.api('GET', '/v1/songs?pageSize=60', timeout=120)
    rows = (js or {}).get('items') or (js or {}).get('songs') or []
    items = M._to_items(rows)
    by_id = {it.get('songId'): it for it in items}
    if all(x in by_id for x in preferred):
        return [by_id[x] for x in preferred]
    cand = []
    for it in items:
        try:
            d = float(it.get('duration') or 0)
        except Exception:
            continue
        if 90 <= d <= 260:
            cand.append((d, it))
    cand.sort(key=lambda x: x[0])
    if not cand:
        items, _ = M.library_items(SONGS)
        return items
    first = cand[0]
    second = next((c for c in cand[1:] if c[0] >= first[0] + 25 and c[1].get('mime') != first[1].get('mime')), None)
    if second is None:
        second = next((c for c in cand[1:] if c[0] >= first[0] + 25), cand[-1])
    return [first[1], second[1]]


def parse_ticks(t0, t1, devs):
    txt = sh('docker logs --since %s --until %s musicflow 2>&1' % (t0, t1))
    st = {d: {'n': 0, 'minQ': None, 'maxLate': 0, 'miss': 0, 'gen': 0, 'silByGen': {}}
          for d in devs}
    for ln in txt.splitlines():
        i = ln.find('{"')
        if i < 0:
            continue
        try:
            d = json.loads(ln[i:ln.rfind('}') + 1])
        except Exception:
            continue
        dev = d.get('dev')
        if dev not in st:
            continue
        ev = d.get('ev')
        x = st[dev]
        if ev == 'tick':
            x['n'] += 1
            iq = d.get('inQueueMs')
            if isinstance(iq, (int, float)):
                x['minQ'] = iq if x['minQ'] is None else min(x['minQ'], iq)
            lt = d.get('late')
            if isinstance(lt, (int, float)):
                x['maxLate'] = max(x['maxLate'], lt)
            sc = d.get('silenceChunks')
            if isinstance(sc, (int, float)):
                g = x['silByGen'].setdefault(str(d.get('gen')), [sc, sc])
                g[1] = sc
            x['miss'] += int(d.get('lossMiss') or 0)
        elif ev == 'gen':
            x['gen'] += 1
    songs_log = set()
    for pat in (r'display-hold\].*?旧曲 .*?song=([0-9a-f-]{36})',
                r'\[pump\]\[play\] song=([0-9a-f-]{36})',
                r'\[pump\] display-reset song=([0-9a-f-]{36})'):
        for m in re.finditer(pat, txt):
            songs_log.add(m.group(1))
    return st, songs_log


def pcap_audio(fp, host):
    out = sh('python3 /root/pcap_stat.py %s' % fp)
    for ln in out.splitlines():
        m = re.search(r'RTP 192\.168\.10\.240:\d+ -> %s:\d+ .*?miss=(\d+).*?zeroSec=(\d+).*?tsJump=([0-9.]+)'
                      % re.escape(host), ln)
        if m:
            return int(m.group(1)), int(m.group(2)), float(m.group(3))
    return None


def pcap_crosstalk(fp, host):
    out = sh('python3 /root/pcap_stat.py %s' % fp)
    best = 0
    for ln in out.splitlines():
        if 'RTP ' not in ln or ('-> %s:' % host) not in ln or 'RTP 192.168.10.240:' in ln:
            continue
        m = re.search(r'pkt/s (\d+)\.\.(\d+)', ln)
        if m:
            best = max(best, int(m.group(2)))
    return best


def pcap_tcp_bytes(fp):
    out = sh('python3 /root/pcap_stat.py %s' % fp)
    best = 0
    for ln in out.splitlines():
        if 'TCP ' in ln:
            m = re.search(r'bytes=(\d+)', ln)
            if m:
                best = max(best, int(m.group(1)))
    return best


def run_one(label, pid, expect, tag):
    print('\n===== %s =====' % label, flush=True)
    stop_all()
    items = pick_pair()
    durs = [float(it.get('duration') or 0) for it in items]
    ids = [it.get('songId') for it in items]
    print('  songs=%d ids=%s dur=%s mime=%s total=%.0fs'
          % (len(items), [x[:8] for x in ids], ','.join('%.0f' % d for d in durs),
             ','.join(str(it.get('mime')) for it in items), sum(durs)), flush=True)
    code, js = M.api('POST', '/v1/peers/%s/queue/play' % pid,
                     {'items': items, 'startIndex': 0, 'position': 0})
    print('  play code=%s body=%s' % (code, str(js)[:140]), flush=True)

    t0 = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 2))
    stj = {}
    started = False
    for _ in range(START_TIMEOUT):
        stj = getj('/v1/peers/%s/status' % pid)
        if stj.get('state') in ('PLAYING', 'BUFFERING'):
            started = True
            break
        time.sleep(1)
    if not started:
        print('  VERDICT3 %s FAIL start state=%s' % (label, stj.get('state')), flush=True)
        return
    print('  started state=%s pos=%s' % (stj.get('state'), stj.get('position')), flush=True)

    caps = []
    for name in HOSTS:
        fp = '/tmp/%s_%s.pcap' % (tag, name)
        try:
            os.unlink(fp)
        except Exception:
            pass
        caps.append((name, fp, subprocess.Popen(
            ['tcpdump', '-i', 'eno1-ovs', '-n', '-s', '0', '-w', fp, 'host', HOSTS[name]],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)))

    seen = []
    boundary_at = None
    pos_first = pos_last = None
    contaminated = False
    last_qcheck = 0.0
    last_change = 0.0
    deadline = time.time() + sum(durs) + 240
    while time.time() < deadline:
        stj = getj('/v1/peers/%s/status' % pid)
        media = stj.get('media') or {}
        sid = media.get('songId')
        pos = stj.get('position')
        now = time.time()
        if isinstance(pos, (int, float)):
            if pos_first is None:
                pos_first = pos
            pos_last = pos
        if now - last_qcheck >= 30:
            last_qcheck = now
            qj = getj('/v1/peers/%s/queue' % pid)
            qids = [(it.get('songId') or it.get('id')) for it in (qj.get('items') or [])[:SONGS]]
            if qids and qids != ids[:len(qids)]:
                contaminated = True
                print('  queue-mutated got=%s' % [x[:8] for x in qids], flush=True)
                break
        if sid and (not seen or sid != seen[-1]) and now - last_change >= 15:
            seen.append(sid)
            last_change = now
            print('  song #%d %s「%s」pos=%s' % (len(seen), sid[:8], media.get('title'), pos), flush=True)
            if len(seen) >= SONGS:
                boundary_at = now
        if boundary_at and now - boundary_at >= TAIL_AFTER_BOUNDARY:
            break
        if stj.get('state') in ('STOPPED', 'IDLE') and not seen:
            break
        time.sleep(2)

    time.sleep(4)
    for _, _, p in caps:
        try:
            p.terminate()
        except Exception:
            pass
    time.sleep(2)
    t1 = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + 1))
    stop_all()
    # stop 是异步命令:给播放器一个收敛窗口,不能 2s 就断言(否则误报 post=PLAYING)。
    post = None
    for _ in range(10):
        post = getj('/v1/peers/%s/status' % pid).get('state')
        if post in ('STOPPED', 'IDLE'):
            break
        time.sleep(1.5)

    devs = [{'HiVi': '00226CFFA0C0', 'iEAST': '00226CBB7334'}.get(n)
            or 'uS9Lg_DVnk_Yc3vW46_3_N7uTQJWDqv-e9Q-2j5kiHU' for n in expect]
    drive = [d for d in devs if not d.startswith('uS9')]
    st, songs_log = parse_ticks(t0, t1, drive)

    ok = True
    reasons = []
    if contaminated:
        ok = False
        reasons.append('queue-mutated')
    if len(seen) < SONGS:
        ok = False
        reasons.append('songs=%d' % len(seen))
    if pos_first is not None and pos_last is not None and pos_last < pos_first:
        ok = False
        reasons.append('pos-regress')
    if post not in ('STOPPED', 'IDLE'):
        ok = False
        reasons.append('post=%s' % post)
    print('  songs: status=%d log=%d => %s | post=%s pos %s->%s'
          % (len(seen), len(songs_log), ','.join(s[:8] for s in seen), post, pos_first, pos_last), flush=True)

    for n in expect:
        dev = {'HiVi': '00226CFFA0C0', 'iEAST': '00226CBB7334'}.get(n)
        fp = '/tmp/%s_%s.pcap' % (tag, n)
        if not dev:
            b = pcap_tcp_bytes(fp) if os.path.exists(fp) else 0
            print('  dev=%s(esp32) tcp_bytes=%d' % (n, b), flush=True)
            if b < 1_000_000:
                ok = False
                reasons.append('tcpbytes-%s' % b)
            continue
        x = st.get(dev)
        if not x or x['n'] < 5:
            ok = False
            reasons.append('no-tick:%s' % n)
            continue
        print('  dev=%s n=%d minQ=%s maxLate=%s miss=%d gen=%d silByGen=%s'
              % (n, x['n'], x['minQ'], x['maxLate'], x['miss'], x['gen'], x['silByGen']), flush=True)
        if x['maxLate'] > 500:
            ok = False
            reasons.append('late-%s=%d' % (n, x['maxLate']))
        if x['minQ'] is not None and x['minQ'] < 200:
            ok = False
            reasons.append('inQ-%s=%d' % (n, x['minQ']))
        if x['miss'] > 0:
            ok = False
            reasons.append('loss-%s=%d' % (n, x['miss']))
        au = pcap_audio(fp, HOSTS[n]) if os.path.exists(fp) else None
        print('  pcap %s audio=%s' % (n, au), flush=True)
        if not au:
            ok = False
            reasons.append('no-audio-%s' % n)
        else:
            miss, zero, tsj = au
            if miss > 0:
                ok = False
                reasons.append('rtp-miss-%s=%d' % (n, miss))
            if zero > 0:
                ok = False
                reasons.append('rtp-zero-%s=%d' % (n, zero))
            if tsj > 0.05:
                ok = False
                reasons.append('rtp-tsjump-%s=%.2f' % (n, tsj))

    for n, host in HOSTS.items():
        if n in expect:
            continue
        fp = '/tmp/%s_%s.pcap' % (tag, n)
        if not os.path.exists(fp):
            continue
        ct = pcap_crosstalk(fp, host)
        print('  crosstalk %s max_pkt_s=%d' % (n, ct), flush=True)
        if ct > 20:
            ok = False
            reasons.append('crosstalk-%s=%d' % (n, ct))

    print('  VERDICT3 %s %s %s' % (label, 'PASS' if ok else 'FAIL', ','.join(reasons) or 'ok'), flush=True)


if __name__ == '__main__':
    M.login()
    only = sys.argv[1] if len(sys.argv) > 1 else None
    t_start = time.time()
    print('matrix_v3 start', time.strftime('%Y-%m-%d %H:%M:%S'), flush=True)
    for label, pid, expect, tag in TARGETS:
        if only and only not in label:
            continue
        try:
            run_one(label, pid, expect, tag)
        except Exception as e:
            print('  VERDICT3 %s FAIL(exception %s)' % (label, e), flush=True)
    stop_all()
    print('ALL_DONE elapsed=%.1fs' % (time.time() - t_start), flush=True)
