#!/usr/bin/env bash
# Installs the Stash AI companion and Stash plugin for the current Linux user.
# Like the Windows installer, it refuses to overwrite an existing installation.
set -euo pipefail
source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
app_root="${XDG_DATA_HOME:-$HOME/.local/share}/stash-ai-command-center/app"
plugin_root="${STASH_PLUGINS_DIR:-$HOME/.stash/plugins}/stash-ai-command-center"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$unit_dir/stash-ai-command-center.service"
stash_url="${STASH_GRAPHQL_URL:-http://localhost:9999/graphql}"

# Every destination is checked before anything is created. -L also catches a
# symbolic link, including a dangling one, so a link is never followed.
for target in "$app_root" "$plugin_root" "$unit"; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    echo "Existing target requires an explicit backed-up update: $target" >&2
    exit 1
  fi
done
node_bin="$(command -v node)" || { echo "Node.js 22 or newer is required." >&2; exit 1; }
"$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "Node.js 22 or newer is required." >&2; exit 1; }
[ -d "$source_root/node_modules/ws" ] || { echo "Run 'npm ci' in $source_root first." >&2; exit 1; }
"$node_bin" "$source_root/scripts/check.mjs"

mkdir -p "$app_root" "$plugin_root" "$unit_dir"
for name in service scripts linux compatibility package.json package-lock.json node_modules; do
  cp -a "$source_root/$name" "$app_root/"
done
cp -a "$source_root/plugin/." "$plugin_root/"
for file in "$source_root"/plugin/*.* "$source_root"/plugin/assets/*; do
  relative="${file#"$source_root/plugin/"}"
  cmp -s "$file" "$plugin_root/$relative" || { echo "Plugin copy mismatch: $relative" >&2; exit 1; }
done

# Exclusive create: with noclobber the redirection fails if anything, even a
# link, appeared at this path after the check above. Nothing is replaced.
set -o noclobber
cat > "$unit" <<UNIT
[Unit]
Description=Stash AI Command Center companion (loopback only)
After=network-online.target

[Service]
Type=simple
ExecStart=$node_bin $app_root/service/main.mjs
WorkingDirectory=$app_root
Restart=on-failure
RestartSec=10
NoNewPrivileges=true

[Install]
WantedBy=default.target
UNIT
set +o noclobber
systemctl --user daemon-reload
systemctl --user enable --now stash-ai-command-center.service

if curl -fsS -X POST -H 'Content-Type: application/json' \
  -d '{"query":"mutation{reloadPlugins}"}' "$stash_url" | grep -q '"errors"'; then
  echo "Plugin files installed, but Stash reload needs manual attention." >&2
else
  echo "Installed Stash AI. Reload the Stash page, then open /plugins/stash-ai."
fi
echo "Pair this browser:   $app_root/linux/pair.sh"
echo "Use Claude:          $app_root/linux/configure-claude.sh"
