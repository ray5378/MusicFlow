#!/bin/bash
# ==================== 240 监控结果本地收集器 ====================
#
# 从 240 拉回容器新鲜日志里的两类探针证据,存本地 logs/monitor-240/(gitignored,不进提交):
#   1) 死链/慢探测:judge 判死/跳过、整队无源、PreProbe deadRun>0、resolve 慢探测,
#      按次 append,附拉取时间(这些指纹在 backend/src 均有 live 生产者)。
#   2) TTFB 探针:容器新鲜日志里的 [STREAM-PROBE] 行(失败/超线/恢复/汇总;
#      健康时默认 0 行,探针默认关闭,开了才可能有输出)。
#
# [MA-Only 清理] native sendspin 子进程监控(sendspin-monitor-240.sh /
#   sendspin-hires-240.sh / STALL_MONITORING.md)已随 native 退役删除:
#   它们的产物 monitor.csv / events.log 不再产生,PUSHBREAK/ENCSTALL/WINEOF/
#   CURSORLAG/LOOPLAG/LOOPDEATH/dialed 等子进程指纹生产者全为 0。本脚本只保留
#   仍 live 的日志指纹(QueueController judge / preProbeScheduler / streamProbe /
#   resolveAudio),不拉已删产物。
#
# 用法:
#   ./scripts/pull-240-monitor.sh --once     # 拉一次(默认拉最近30分钟证据)
#   INTERVAL=120 ./scripts/pull-240-monitor.sh  # 每120s循环拉(常驻请 nohup)
set -u

SSH="ssh -i /root/mykey -p 35320 -o StrictHostKeyChecking=no -o ConnectTimeout=20 root@192.168.10.240"
LOCAL_DIR="logs/monitor-240"
INTERVAL="${INTERVAL:-120}"
STATE="$LOCAL_DIR/.cursor"
DEADLOG="$LOCAL_DIR/deadlink.log"
PROBELOG="$LOCAL_DIR/probe.log"

mkdir -p "$LOCAL_DIR"
touch "$DEADLOG" "$PROBELOG"
[ -f "$STATE" ] || echo "0" > "$STATE"
# 探针游标独立于 deadlink:两者拉同一份容器日志但推进互不依赖(调用顺序无关)
PSTATE="$LOCAL_DIR/.cursor.probe"
[ -f "$PSTATE" ] || echo "0" > "$PSTATE"

remote() { $SSH "$@" 2>/dev/null; }

pull_deadlink() {
  # 死链证据:自上次拉取以来的容器日志指纹(生产者见脚本头 [MA-Only 清理])。
  local since now
  since=$(cat "$STATE")
  if [ "$since" = "0" ]; then
    since=$(($(date +%s) - 1800))
  fi
  now=$(date +%s)
  local ev
  ev=$(remote "docker logs --since $since musicflow 2>&1 | grep -aE 'judge.*(确定无源|无可播行|跳过)|整队无源|PreProbe.*deadRun=[1-9]|resolve\] .* ms=' | grep -aE 'judge|deadRun=[1-9]|ms=(1[0-9]{4}|[2-9][0-9]{4})' | tail -40")
  {
    echo "===== pull $(date '+%F %T') (since epoch $since) ====="
    if [ -z "$ev" ]; then
      echo "(本轮无死链/慢探测指纹)"
    else
      echo "$ev"
      # 小结:判死 / 跳过 各几条(生产者见脚本头 [MA-Only 清理])
      local dead skip
      dead=$(echo "$ev" | grep -ac "确定无源\|无可播行" || true)
      skip=$(echo "$ev" | grep -ac "跳过\|整队无源" || true)
      echo "--- 小结: 判死=$dead 跳过=$skip"
    fi
  } >> "$DEADLOG"
  echo "$now" > "$STATE"
}

pull_probe() {
  # TTFB 探针证据:自上次拉取以来的容器日志里的 [STREAM-PROBE] 行。
  # 探针默认关闭;开启后健康时只有 debug 行(默认日志级别下不输出),
  # 所以这里非空基本就等于「有事发生」:失败/超告警线/恢复/周期性汇总。
  local since now ev
  since=$(cat "$PSTATE")
  if [ "$since" = "0" ]; then
    since=$(($(date +%s) - 1800))
  fi
  now=$(date +%s)
  ev=$(remote "docker logs --since $since musicflow 2>&1 | grep -a '\[STREAM-PROBE\]' | tail -40")
  {
    echo "===== pull $(date '+%F %T') (since epoch $since) ====="
    if [ -z "$ev" ]; then
      echo "(本轮无探针事件:未开启或一切健康)"
    else
      echo "$ev"
      local fail slow rec
      fail=$(echo "$ev" | grep -ac "探测失败\|仍 failing" || true)
      slow=$(echo "$ev" | grep -ac "超告警线" || true)
      rec=$(echo "$ev" | grep -ac "恢复健康\|汇总" || true)
      echo "--- 小结: 失败=$fail 超告警线=$slow 恢复/汇总=$rec"
    fi
  } >> "$PROBELOG"
  echo "$now" > "$PSTATE"
}

do_pull() {
  pull_probe
  pull_deadlink
  echo "[$(date '+%F %T')] 拉取完成: probe=$(wc -l < "$PROBELOG")行 deadlink=$(wc -l < "$DEADLOG")行"
}

if [ "${1:-}" = "--once" ]; then
  do_pull
  exit 0
fi
echo "循环拉取中 interval=${INTERVAL}s,目录=$LOCAL_DIR (Ctrl-C 停)"
while true; do
  do_pull || true
  sleep "$INTERVAL"
done
