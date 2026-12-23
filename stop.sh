#!/bin/sh
# Stops the EDIT2 server that start.sh started, and nothing else.
if ! command -v node >/dev/null 2>&1; then
  echo 'EDIT2 needs Node.js 22 or newer. Install the LTS version from https://nodejs.org and run this again.'
  exit 1
fi
exec node "$(dirname "$0")/scripts/launch.mjs" stop
