#!/bin/sh
set -e
cd /obot
bun app/server/index.ts &
SERVER=$!
bun app/studio/serve.ts &
STUDIO=$!
bun site/serve.ts &
SITE=$!
trap 'kill $SERVER $STUDIO $SITE 2>/dev/null' INT TERM
wait
