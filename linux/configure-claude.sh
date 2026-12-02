#!/usr/bin/env bash
# Stores, replaces (run again) or removes (--remove) the Anthropic API key.
# The key is typed at a hidden prompt and never appears on a command line.
set -euo pipefail
app_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$app_root/scripts/configure-claude.mjs" "$@"
