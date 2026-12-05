#!/usr/bin/env bash
# 小猿 AI 号池反代 一键启动（Linux / macOS / Termux）
#   ./start.sh          启动（默认 8790）
#   ./start.sh 9000     指定端口
#   ./start.sh stop     停止
#   ./start.sh status   状态
set -u

cd "$(dirname "$0")" || exit 1

PORT_DEFAULT=8790
PID_FILE=.run.pid
LOG_FILE=logs/proxy.log

c_reset='\033[0m'; c_ok='\033[32m'; c_err='\033[31m'; c_warn='\033[33m'; c_dim='\033[2m'
if [ ! -t 1 ]; then c_reset=''; c_ok=''; c_err=''; c_warn=''; c_dim=''; fi

say()  { printf '%b\n' "$*"; }
ok()   { printf "${c_ok}[OK]${c_reset} %s\n" "$*"; }
err()  { printf "${c_err}[错误]${c_reset} %s\n" "$*"; }
warn() { printf "${c_warn}[提示]${c_reset} %s\n" "$*"; }

mkdir -p data logs

# ─────────── 找 node ───────────
find_node() {
  # 发行版内置运行时优先 —— 用户不需要自己装 Node
  for cand in     "$PWD/runtime/node"     "$(cd "$(dirname "$0")" && pwd)/runtime/node" ; do
    [ -x "$cand" ] && { echo "$cand"; return 0; }
  done
  if command -v node >/dev/null 2>&1; then echo node; return 0; fi
  for p in \
    "$HOME/.nvm/versions/node"/*/bin/node \
    /usr/local/bin/node /opt/homebrew/bin/node \
    /data/data/com.termux/files/usr/bin/node \
    "$PREFIX/bin/node" ; do
    [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

get_pid() {
  [ -f "$PID_FILE" ] || return 1
  local p; p=$(cat "$PID_FILE" 2>/dev/null)
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && { echo "$p"; return 0; }
  return 1
}

do_stop() {
  local pid
  if pid=$(get_pid); then
    kill "$pid" 2>/dev/null
    for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 0.4; done
    kill -9 "$pid" 2>/dev/null
    rm -f "$PID_FILE"
    ok "已停止 (pid=$pid)"
  else
    rm -f "$PID_FILE"
    warn "未在运行"
  fi
}

port_in_use() {
  local p="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && return 0
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -lnt 2>/dev/null | grep -q ":$p " && return 0
  fi
  if command -v netstat >/dev/null 2>&1; then
    netstat -lnt 2>/dev/null | grep -q ":$p " && return 0
  fi
  # 兜底：能连上就算占用
  (exec 3<>/dev/tcp/127.0.0.1/"$p") >/dev/null 2>&1 && { exec 3>&- 2>/dev/null; return 0; }
  return 1
}

probe() {
  local port="$1" i
  for i in $(seq 1 20); do
    if command -v curl >/dev/null 2>&1; then
      curl -sf -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return 0
    else
      (exec 3<>/dev/tcp/127.0.0.1/"$port") >/dev/null 2>&1 && { exec 3>&- 2>/dev/null; return 0; }
    fi
    sleep 0.5
  done
  return 1
}

do_status() {
  local pid port="${1:-$PORT_DEFAULT}"
  if pid=$(get_pid); then
    ok "运行中 (pid=$pid)"
    if command -v curl >/dev/null 2>&1; then
      curl -s -m 3 "http://127.0.0.1:$port/health" 2>/dev/null | head -c 400
      echo
    fi
  else
    warn "未运行"
  fi
}

do_start() {
  local port="${1:-$PORT_DEFAULT}"

  say "════════════════════════════════════════════"
  say "  小猿 AI 号池反代"
  say "════════════════════════════════════════════"

  local NODE
  if ! NODE=$(find_node); then
    err "没找到 Node.js"
    echo
    echo "请先安装 Node.js 18 或更高版本："
    echo "  macOS   : brew install node"
    echo "  Ubuntu  : sudo apt install nodejs"
    echo "  Termux  : pkg install nodejs"
    echo "  通用    : https://nodejs.org/zh-cn/download"
    return 1
  fi
  ok "Node.js $("$NODE" -v) ($NODE)"
  ok "端口 $port"

  local pid
  if pid=$(get_pid); then
    warn "已在运行 (pid=$pid)"
    say "  面板: ${c_dim}http://127.0.0.1:$port/panel${c_reset}"
    return 0
  fi

  if port_in_use "$port"; then
    warn "端口 $port 已被占用"
    echo
    if command -v lsof >/dev/null 2>&1; then
      lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -5
    fi
    printf '要强杀占用进程并重启吗？[y/N] '
    read -r ans
    case "$ans" in
      y|Y)
        if command -v fuser >/dev/null 2>&1; then
          fuser -k "$port"/tcp 2>/dev/null
        elif command -v lsof >/dev/null 2>&1; then
          lsof -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | xargs -r kill -9
        fi
        sleep 1
        ;;
      *) warn "已取消"; return 1 ;;
    esac
  fi

  echo
  echo "正在启动..."
  # 内置 cloudflared：隧道功能直接用它，无需用户在 PATH 里装
  if [ -x "$PWD/runtime/cloudflared" ] && [ -z "${CLOUDFLARED_PATH:-}" ]; then
    export CLOUDFLARED_PATH="$PWD/runtime/cloudflared"
  fi
  PORT="$port" setsid "$NODE" src/proxy.js >> "$LOG_FILE" 2>&1 < /dev/null &
  echo $! > "$PID_FILE"

  if probe "$port"; then
    echo
    say "════════════════════════════════════════════"
    say "  ${c_ok}启动成功${c_reset}"
    say "════════════════════════════════════════════"
    say "  面板: http://127.0.0.1:$port/panel"
    say "  API : http://127.0.0.1:$port/v1"
    say ""
    say "  ${c_dim}日志: $LOG_FILE${c_reset}"
    say "  ${c_dim}停止: ./start.sh stop${c_reset}"
    say "════════════════════════════════════════════"
    # 有图形界面就顺手打开
    if [ -n "${DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
      xdg-open "http://127.0.0.1:$port/panel" >/dev/null 2>&1 &
    fi
  else
    echo
    err "服务可能没起来，看日志："
    echo "  $LOG_FILE"
    echo
    echo "---- 日志最后 20 行 ----"
    tail -n 20 "$LOG_FILE" 2>/dev/null
    return 1
  fi
}

cmd="${1:-start}"
case "$cmd" in
  stop)    do_stop ;;
  status)  do_status "${2:-}" ;;
  restart) do_stop; sleep 1; do_start "${2:-}" ;;
  start)   do_start "${2:-}" ;;
  ''|*)    do_start "${1:-}" ;;
esac