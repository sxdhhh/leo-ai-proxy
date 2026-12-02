#!/bin/bash
# 小猿 AI 号池反代 启停脚本
#   ./run.sh start [端口]     启动（默认 8790）
#   ./run.sh stop             停止
#   ./run.sh restart [端口]   重启
#   ./run.sh status           状态
set -u
cd "$(dirname "$0")" || exit 1

PID_FILE=.run.pid
LOG_FILE=logs/proxy.log
mkdir -p logs data

get_pid() {
  [ -f "$PID_FILE" ] || return 1
  local p
  p=$(cat "$PID_FILE" 2>/dev/null)
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "$p"
}

do_start() {
  local port="${1:-8790}"
  local pid
  if pid=$(get_pid); then
    echo "已在运行 (pid=$pid)"
    return 0
  fi
  PORT="$port" setsid node src/proxy.js >> "$LOG_FILE" 2>&1 < /dev/null &
  echo $! > "$PID_FILE"
  sleep 3
  if pid=$(get_pid); then
    echo "已启动 pid=$pid 端口=$port"
    echo "  面板: http://127.0.0.1:$port/panel"
    echo "  API : http://127.0.0.1:$port/v1"
    tail -n 8 "$LOG_FILE"
  else
    echo "启动失败，看日志: $LOG_FILE"
    tail -n 20 "$LOG_FILE"
    return 1
  fi
}

do_stop() {
  local pid
  if pid=$(get_pid); then
    kill "$pid" 2>/dev/null
    sleep 1
    kill -9 "$pid" 2>/dev/null
    rm -f "$PID_FILE"
    echo "已停止 pid=$pid"
  else
    rm -f "$PID_FILE"
    echo "未在运行"
  fi
}

do_status() {
  local pid
  if pid=$(get_pid); then
    echo "运行中 pid=$pid"
    curl -s -m 5 "http://127.0.0.1:${PORT:-8790}/health" 2>/dev/null | head -c 300
    echo
  else
    echo "未运行"
  fi
}

cmd="${1:-start}"
case "$cmd" in
  start)   do_start "${2:-8790}" ;;
  stop)    do_stop ;;
  restart) do_stop; sleep 1; do_start "${2:-8790}" ;;
  status)  do_status ;;
  *) echo "用法: $0 {start|stop|restart|status} [端口]" ;;
esac