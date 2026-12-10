#!/bin/sh
# 按设备分文件抓音频流（AirPlay=UDP，Sendspin=TCP:8928，DLNA 不适用本方法）。
#
# 用法:
#   export IFACE=eno1-ovs          # 可省略，默认 eno1-ovs
#   export OUTDIR=/tmp/cap         # 可省略，默认 /tmp/cap
#   ./capture.sh <时长秒> <设备IP> [设备IP...]
#
# 说明:
#   -tt   时间戳用 epoch 秒，与负载采样/日志换算零歧义
#   -s96  只留头部：判包量/包长足够，体积小一个数量级
#   not port 22  排除 ssh 管理流量
#   本脚本不含任何内网地址与凭据：设备 IP 必须由调用方传入。
set -u
DUR=${1:?usage: capture.sh <seconds> <ip...>}
shift
[ $# -ge 1 ] || { echo "需要至少一个设备 IP" >&2; exit 2; }
IF=${IFACE:-eno1-ovs}
OUT=${OUTDIR:-/tmp/cap}
mkdir -p "$OUT"

for h in "$@"; do
  timeout "$DUR" tcpdump -i "$IF" -n -s 96 -tt -w "$OUT/$h.pcap" \
    "(host $h) and not port 22" >/dev/null 2>&1 &
done
wait
echo "captured $(ls -1 "$OUT"/*.pcap 2>/dev/null | wc -l) file(s) in $OUT"
