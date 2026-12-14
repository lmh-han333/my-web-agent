#!/usr/bin/env bash
# Harness Bench 启动脚本。
# 用法: bash run.sh --baseurl <url> --key <key> prompt "<题目>"
#
# 做三件事：
#   1. 用脚本自身位置定位项目（不写死绝对路径，换机器也能跑）
#   2. 加载项目里的 .env —— bench 的工作目录是临时的，dotenv 在那里找不到配置
#   3. 找一个可用的 node，然后 exec 无头入口（exec 让信号能直达进程）
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -f "$DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$DIR/.env"
  set +a
fi

NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [ -x /root/autodl-tmp/nodejs/bin/node ]; then
    NODE_BIN=/root/autodl-tmp/nodejs/bin/node
  else
    echo "未找到 node，请安装 Node.js 20+ 或设置 NODE_BIN 环境变量" >&2
    exit 1
  fi
fi

if [ ! -f "$DIR/dist/my-agent.cjs" ]; then
  echo "缺少 $DIR/dist/my-agent.cjs，请先在项目目录执行 npm run build" >&2
  exit 1
fi

exec "$NODE_BIN" "$DIR/dist/my-agent.cjs" "$@"