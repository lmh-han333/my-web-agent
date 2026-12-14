#!/usr/bin/env bash
# 调试用包装：把 stderr 额外留一份日志，stdout（<hb_result>）原样透传。
#
# 注意：千万不要把 stdout 重定向到日志再 cat 到 stderr —— 那样 <hb_result>
# 就跑到 stderr 去了，stdout 变空，平台会直接判 output_error。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="${AGENT_LOG:-$DIR/.agent-run.log}"

exec bash "$DIR/run.sh" "$@" 2> >(tee -a "$LOG" >&2)