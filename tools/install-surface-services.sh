#!/bin/bash
# Install the three public Paydlux surfaces as launchd services.
#
# Why: after a Mac restart, cloudflared came back (its own service) but the
# apps behind it did not, so demo/desk/donate/check answered 502 for hours.
# The donation door and the check API hold real money; they must not depend on
# a human remembering to start them.
#
# One service each, KeepAlive + RunAtLoad, so a crash OR a reboot brings them
# back. They never spawn or kill the tunnel (tunnelRunning() reuses the
# launchd-owned tunnel). The demo opens no browser tabs (--no-open).
#
# NOTE: `demo` and `check` share the mainnet vault file; `sell` binds loopback
# ports 4021-4023, check binds 4026, donate binds 4024 — no overlap.
set -euo pipefail

REPO="${PAYDLUX_REPO:-/users/project1}"
NODE_BIN="$(command -v npx || echo /opt/homebrew/bin/npx)"
[ -x "$NODE_BIN" ] || { echo "npx not found — install node first"; exit 1; }
[ -d "$REPO/stellar" ] || { echo "repo not found at $REPO"; exit 1; }

install_one() {
  local label="$1"; shift
  local log="$HOME/Library/Logs/$label.log"
  local plist="$HOME/Library/LaunchAgents/$label.plist"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$REPO/tools/surface-runner.sh</string>
$(printf '    <string>%s</string>\n' "$@")
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl load -w "$plist"
  echo "installed $label -> $log"
}

# Start order: tunnel must already be up (com.paydlux.tunnel) before these;
# launchd starts them immediately, the apps retry the public URL themselves.
install_one com.paydlux.demo   stellar/cli.ts demo   --file paydlux-mainnet.json --no-open
install_one com.paydlux.donate stellar/cli.ts donate --file paydlux-mainnet.json --tls --price 1
install_one com.paydlux.check  stellar/cli.ts check  --file paydlux-mainnet.json --tls --price 0.08

echo
echo "Now stop any hand-started copies so only launchd owns the ports, e.g.:"
echo "  pkill -f 'stellar/cli.ts (demo|donate|check)' || true"
echo "launchd restarts the services within seconds; verify:"
echo "  for h in demo desk donate check; do curl -s -o /dev/null -w \"\$h %{http_code}\\n\" https://\$h.paydlux.com/; done"
