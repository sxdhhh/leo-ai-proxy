#!/bin/bash
# LocalHub 推送脚本
# 用法: ./lh-push.sh [仓库名]
set -u
REPO="${1:-leo-ai-proxy}"
LH_HOST="${LH_HOST:-https://DEPLOY_DOMAIN}"
TOKEN="${LH_TOKEN:-$(cat /root/.localhub-token 2>/dev/null)}"
USER_NAME="${LH_USER:-sxd}"

cd "$(dirname "$0")" || exit 1

echo "════ LocalHub 推送 ════"
echo "  仓库: $REPO"
echo "  主机: $LH_HOST"

# 用 askpass 避免 token 落进 git config
export GIT_ASKPASS=/root/.lh-askpass.sh
export LH_TOKEN="$TOKEN"
export GIT_TERMINAL_PROMPT=0
export PROOT_TMP_DIR=/tmp
export TMPDIR=/tmp

REMOTE_URL="${LH_HOST}/${USER_NAME}/${REPO}.git"

if git remote | grep -qx origin; then
  git remote set-url origin "$REMOTE_URL"
else
  git remote add origin "$REMOTE_URL"
fi

echo
echo "远程: $REMOTE_URL"
echo

git push -u origin main 2>&1
RC=$?

echo
if [ $RC -eq 0 ]; then
  echo "✓ 推送成功"
  echo "  $LH_HOST/${USER_NAME}/${REPO}"
else
  echo "✗ 推送失败 (exit=$RC)"
fi
exit $RC