#!/usr/bin/env bash
# Creates a one-use pairing code. The companion reads it when it starts.
set -euo pipefail
app_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
systemctl --user stop stash-ai-command-center.service
node "$app_root/scripts/pairing.mjs"
systemctl --user start stash-ai-command-center.service
echo "Paste the code into Stash AI within 15 minutes. Keep this code private."
