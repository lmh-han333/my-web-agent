#!/bin/bash
/root/autodl-tmp/nodejs/bin/node /root/autodl-tmp/my-web-agent/dist/my-agent.cjs "$@" > /tmp/my-agent.log 2>&1
cat /tmp/my-agent.log >&2
