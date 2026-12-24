#!/usr/bin/env bash
# 启动 pi 浏览器桥。参数透传给 server.mjs，例如：
#   ./bridge/start.sh --port 8787 --cwd ~/my-project
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/server.mjs" "$@"
