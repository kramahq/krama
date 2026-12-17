#!/bin/sh
# OpenCode's wrapper talks to a local OpenCode server, so that runs next to Krama. Loopback only.
opencode serve --hostname 127.0.0.1 --port 4096 >/tmp/opencode.log 2>&1 &
exec node /opt/krama/server/dist/main.js "$@"
