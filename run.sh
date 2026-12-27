#!/usr/bin/env bash
# bizos2api 启动脚本
#
# 依赖：
#   - BizOS.app 已安装并已登录（凭证从本地 safeStorage 读取）
#   - 出网走 Clash Party mixed-port（127.0.0.1:7890），因为 TUN 模式下直连 bizos-ai.com 会 521
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

export PORT="${PORT:-8787}"
export HOST="${HOST:-127.0.0.1}"
export HTTPS_PROXY="${HTTPS_PROXY:-http://127.0.0.1:7890}"
export HTTP_PROXY="${HTTP_PROXY:-$HTTPS_PROXY}"

if [[ -z "${BIZOS2API_KEY:-}" ]]; then
  echo "[bizos2api] 警告: 未设置 BIZOS2API_KEY，网关将不鉴权（仅建议本机使用）" >&2
fi

exec node "$DIR/src/server.js"
