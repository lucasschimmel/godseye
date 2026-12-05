#!/usr/bin/env bash
# Install the preview-only runtime on the pro VM after an operator has enrolled the exact preview.
set -euo pipefail

BUNDLE=${1:?Path to the built delivery-preview-helper.mjs}
UNITS=${2:?Path to the unit templates}
ROUTES=/etc/godseye/caddy/apps.d
CONFIG=/etc/godseye/delivery-preview-helper.json
[[ $(id -u) == 0 && -s "$BUNDLE" && -d "$ROUTES" && $(stat -c '%u:%a' "$CONFIG") == 0:600 ]]
if [[ $(stat -c '%u' "$ROUTES") != 0 ]]; then
  if [[ -n $(find "$ROUTES" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
    echo 'Legacy delivery routes still exist; migrate their writer before installing the helper.' >&2
    exit 1
  fi
  chown root:godseye "$ROUTES"
  chmod 0750 "$ROUTES"
fi

install -d -o root -g root -m 0755 /usr/local/lib/godseye
install -o root -g root -m 0644 "$BUNDLE" /usr/local/lib/godseye/delivery-preview-helper.mjs
for unit in godseye-delivery-preview.service godseye-delivery-preview.socket; do
  install -o root -g root -m 0644 "$UNITS/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable --now godseye-delivery-preview.socket
systemctl is-active --quiet godseye-delivery-preview.socket
