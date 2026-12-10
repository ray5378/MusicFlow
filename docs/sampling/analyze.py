#!/bin/sh
# 逐秒统计 pcap 里「服务端 -> 设备」的载荷包数与字节。
# 用法: python3 analyze.py <pcap> [server_ip] [name=ip,...]
# 口径见 docs/MF-MA-渲染器-真实数据采样方法.md §5
import re
import subprocess
import sys

path = sys.argv[1]
server = sys.argv[2] if len(sys.argv) > 2 else "192.168.10.240"
names = {}
if len(sys.argv) > 3:
    for pair in sys.argv[3].split(","):
        n, _, ip = pair.partition("=")
        names[ip] = n

# 关键：-tt 输出 epoch 秒；非 -q 让 TCP/UDP 都以 "length N" 结尾。
# 用 -q 时 TCP 会打印 "tcp 7200"，只认 length 的正则会整段漏掉 sendspin。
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
    if length <= 0:          # 纯 ACK：不算载荷
        continue
    sip, _ = split_hp(src)
    if sip != server:        # 只看出口方向（音频）
        continue
    dip, _ = split_hp(dst)
    rows.append((float(ts), names.get(dip, dip), length))

if not rows:
    print("无服务端发出的载荷包")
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
    print(f"{dev:<8} " + " ".join(cells))
