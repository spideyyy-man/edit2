#!/bin/sh
# Starts EDIT2 on macOS and Linux: sets up what is missing, starts the server and opens the browser.
if ! command -v node >/dev/null 2>&1; then
  echo 'EDIT2 needs Node.js 22 or newer. Install the LTS version from https://nodejs.org and run this again.'
  exit 1
fi
exec node "$(dirname "$0")/scripts/launch.mjs" start
