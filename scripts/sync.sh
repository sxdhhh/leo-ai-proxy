#!/bin/bash
# 多机双向同步（aws-1 ↔ 阿里云）
#
# 由 systemd timer 每 60 秒跑一次。流程：
#   1) 拉对端快照   GET  /api/sync/pull
#   2) 推给本机     POST /api/sync/push
#   3) 拉本机快照   GET  /api/sync/pull
#   4) 推给对端     POST /api/sync/push
#
# 双向都做，任一端新增的账号/密钥/用户都会在 60 秒内同步到另一端。
# 服务端按 updatedAt 后写覆盖，重复执行是幂等的。
#
# JSON 用 python3 解析而不是 sed：快照里含中文和转义引号，
# 正则切 JSON 很容易切坏。

set -u

PEER="${PEER_URL:-http://$DEPLOY_HOST:8808}"
SELF="${SELF_URL:-http://127.0.0.1:8790}"
TOKEN="${SYNC_TOKEN:-}"
LOG="/opt/leo-ai-proxy/logs/sync.log"

ts() { date '+%Y-%m-%d %H:%M:%S'; }
mkdir -p "$(dirname "$LOG")"

if [ -z "$TOKEN" ]; then
  echo "[$(ts)] SYNC_TOKEN 未设置，退出" >> "$LOG"
  exit 1
fi

pull() {
  curl -s -m 20 -H "X-Sync-Token: $TOKEN" "$1/api/sync/pull" 2>/dev/null
}

push() {
  curl -s -m 20 -X POST "$1/api/sync/push" \
    -H "Content-Type: application/json" \
    -H "X-Sync-Token: $TOKEN" \
    -d "$2" 2>/dev/null
}

# 把 {"ok":true,"snapshot":{...}} 转成 {"snapshot":{...}}
unwrap() {
  python3 -c '
import json,sys
try:
    d = json.load(sys.stdin)
    print(json.dumps({"snapshot": d["snapshot"]}, ensure_ascii=False))
except Exception:
    sys.exit(1)
' 2>/dev/null
}

# ── 拉对端 → 推给本机 ──
PEER_SNAP=$(pull "$PEER")
if ! echo "$PEER_SNAP" | grep -q '"ok": *true'; then
  echo "[$(ts)] 拉取对端失败: $(echo "$PEER_SNAP" | head -c 120)" >> "$LOG"
  exit 1
fi

PEER_BODY=$(echo "$PEER_SNAP" | unwrap)
if [ -z "$PEER_BODY" ]; then
  echo "[$(ts)] 解析对端快照失败" >> "$LOG"
  exit 1
fi
R1=$(push "$SELF" "$PEER_BODY")

# ── 拉本机 → 推给对端 ──
SELF_BODY=$(pull "$SELF" | unwrap)
if [ -n "$SELF_BODY" ]; then
  R2=$(push "$PEER" "$SELF_BODY")
else
  R2='{"ok":false,"error":"self snapshot parse failed"}'
fi

# 只在有实际变更时记日志，避免每分钟刷屏
if echo "$R1$R2" | grep -qE '"added": *[1-9]|"updated": *[1-9]'; then
  echo "[$(ts)] 本机: $R1" >> "$LOG"
  echo "[$(ts)] 对端: $R2" >> "$LOG"
fi

exit 0