#!/usr/bin/env sh
set -eu

DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js（需要 >= 20.0.0）。" >&2
  echo "macOS 可运行：brew install node" >&2
  echo "Linux 可使用 nvm 或访问 https://nodejs.org/ 安装。" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "错误：当前 Node.js 版本过低（v$(node -p 'process.versions.node')），需要 >= 20.0.0。" >&2
  exit 1
fi

exec node "$DIR/scripts/setup.mjs" "$@"
