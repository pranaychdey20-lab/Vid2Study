#!/bin/zsh -il
# macOS: double-click to get everything ready and start the bridge (the Windows twin is Start-Bridge.cmd).
cd "$(dirname "$0")" || exit 1
if command -v node >/dev/null 2>&1; then
  node setup.mjs "$@"
else
  echo "Node.js is not installed. Get it from https://nodejs.org then run this again."
fi
echo
echo "Press Return to close this window."
read -r _
