#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""逐秒统计 pcap 里「服务端 -> 设备」的载荷包数与字节。

用法:
    python3 analyze.py <pcap> <server-ip> [name=ip,name=ip]
例:
    python3 analyze.py /tmp/cap/a.pcap 10.0.0.1 phone=10.0.0.11,speaker=10.0.0.12

口径（见 docs/MF-MA-渲染器-真实数据采样方法.md §5）:
  1. tcpdump 加 -tt：时间戳是 epoch 秒，与负载采样/日志对齐无歧义；
  2. 不加 -q：-q 模式下 TCP 会打印 "tcp 7200" 而非 "length 7200"，
     只认 length 的解析器会把 sendspin(TCP) 整段漏掉（2026-12-10 因此误判过）；
  3. 剔除 length 0（纯 ACK）；
  4. 只统计 server 发出的方向（音频），反向 ACK 不计。

本脚本不含任何内网地址与凭据。
"""
import re
import subprocess
import sys

if len(sys.argv) < 3:
    print(__doc__)
    sys.exit(2)

path = sys.argv[1]
server = sys.argv[2]
names = {}
if len(sys.argv) > 3:
    for pair in sys.argv[3].split(","):
        n, _, ip = pair.partition("=")
        if ip:
            names[ip] = n

LINE = re.compile(r"^(\d+\.\d+) IP (\S+) > (\S+): .*length (\d+)\s*$")


def split_hp(s):
    host, _, port = s.rpartition(".")
    return host, int(port) if port.isdigit() else 0


out = subprocess.run(["tcpdump", "-r", path, "-n", "-tt"],
                     capture_output=True, text=True, errors="replace").stdout
rows = []
for ln in out.splitlines():
    m = LINE.match(ln.strip())
    if not m:
        continue
    ts, src, dst, length = m.groups()
    length = int(length)
    if length <= 0:
        continue
    sip, _ = split_hp(src)
    if sip != server:
        continue
    dip, _ = split_hp(dst)
    rows.append((float(ts), names.get(dip, dip), length))

if not rows:
    print("无服务端发出的载荷包（检查 -tt 是否是抓包时加的、server-ip 是否正确）")
    sys.exit(0)

t0 = rows[0][0]
per = {}
for ts, dev, length in rows:
    b = per.setdefault((int(ts - t0), dev), [0, 0])
    b[0] += 1
    b[1] += length

span = int(rows[-1][0] - t0) + 1
total = sum(r[2] for r in rows)
print(f"跨度={span}s 总字节={total} 平均={total / span / 1024:.1f}KB/s")
for dev in sorted({r[1] for r in rows}):
    cells = []
    for s in range(span):
        p, b = per.get((s, dev), [0, 0])
        cells.append(f"{s}:{p}pk/{b // 1024}KB" if b else f"{s}:·")
    print(f"{dev:<10} " + " ".join(cells))
