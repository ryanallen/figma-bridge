#!/bin/bash
#
# Keep the Figma Bridge daemon running: start it at login and restart it if it
# exits, so the Figma plugin always has something to connect to.
#
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
NODE="$(command -v node)"
LABEL="com.figma-bridge.daemon"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/.figma-bridge/daemon.log"

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.figma-bridge"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$REPO/src/core/daemon.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

# Stop a daemon started by hand so launchd owns the port
node "$REPO/src/core/index.js" daemon stop >/dev/null 2>&1 || true

launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
printf '  ✅ daemon runs at login and restarts itself (%s)\n' "$PLIST"
