#!/bin/sh
# Bun server on port 3000. It reads server/.env itself and reports a missing model server per request.
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../server" || exit 1
[ -x ./node_modules/.bin/bun ] || { echo "lumi.server: server/node_modules/.bin/bun is missing, run bun install in server/" >&2; exit 1; }
exec ./node_modules/.bin/bun start
