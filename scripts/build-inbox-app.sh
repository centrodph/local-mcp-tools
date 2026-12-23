#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SWIFT_SRC="${REPO_ROOT}/macos/AgentInbox/main.swift"
APP_DIR="${REPO_ROOT}/dist/AgentInbox.app"
MACOS_DIR="${APP_DIR}/Contents/MacOS"
BIN_PATH="${MACOS_DIR}/AgentInbox"
PLIST_PATH="${APP_DIR}/Contents/Info.plist"
NODE_BIN="$(command -v node || true)"
DAEMON_SCRIPT="${REPO_ROOT}/src/inboxDaemon.js"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: AgentInbox.app can only be built on macOS." >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found. Install Xcode Command Line Tools (xcode-select --install)." >&2
  exit 1
fi

mkdir -p "${MACOS_DIR}"

echo "[inbox:build-app] Compiling ${SWIFT_SRC}..."
swiftc \
  -O \
  -swift-version 5 \
  -framework Cocoa \
  -framework SwiftUI \
  "${SWIFT_SRC}" \
  -o "${BIN_PATH}"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>es</string>
  <key>CFBundleExecutable</key>
  <string>AgentInbox</string>
  <key>CFBundleIdentifier</key>
  <string>com.localmcptools.agentinbox</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Agent Inbox</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>AgentInboxNodePath</key>
  <string>${NODE_BIN}</string>
  <key>AgentInboxDaemonScript</key>
  <string>${DAEMON_SCRIPT}</string>
</dict>
</plist>
EOF

echo "[inbox:build-app] Built native macOS Menu Bar app at: ${APP_DIR}"
ls -lh "${BIN_PATH}"
