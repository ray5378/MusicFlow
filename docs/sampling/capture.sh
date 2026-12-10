#!/bin/sh
# 按设备分文件抓音频流（AirPlay=UDP，Sendspin=TCP:8928，DLNA 不适用本方法）。
# 用法: ./capture.sh <时长秒> <设备IP...>
#   例: ./capture.sh 40 192.168.10.30 192.168.10.101 192.168.10.246
# 说明:
#   -tt  时间戳用 epoch 秒，与 sys.log / 日志换算零歧义
#   -s96 只留头部：判包量/包长足够，体积小一个数量级
#   排除 port 22：避免把 ssh 管理流量混进来
set -u
DUR=${1:?usage: capture.sh <seconds> <ip...>}
shift
IF=${IFACE:-eno1-ovs}
OUT=${OUTDIR:-/tmp/cap}
mkdir -p "$OUT"

for h in "$@"; do
  timeout "$DUR" tcpdump -i "$IF" -n -s 96 -tt -w "$OUT/$h.pcap" \
    "(host $h) and not port 22" >/dev/null 2>&1 &
done
wait
echo "captured: $(ls -1 "$OUT"/*.pcap 2>/dev/null | wc -l) files in $OUT"
