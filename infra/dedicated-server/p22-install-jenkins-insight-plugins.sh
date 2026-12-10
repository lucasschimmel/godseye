#!/usr/bin/env bash
# Install the pipeline REST API plugin on the private Jenkins of godseye-pro so the console can show
# the stages of each platform build. Run as root, between builds: Jenkins restarts to load it.
#
#   bash p22-install-jenkins-insight-plugins.sh
#
# The guest has no jenkins-plugin-cli, so each file is downloaded from the Jenkins update site and
# installed only if its SHA-256 matches the pin below (values published by the update center on
# 2026-12-10). Both need Jenkins >= 2.479.1; every other dependency is already on the guest.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

PLUGIN_DIR=/var/lib/jenkins/plugins
JENKINS_URL="${GODSEYE_JENKINS_URL:-http://10.20.1.10:8080}"
SITE=https://updates.jenkins.io/download/plugins
# name version base64-sha256
PINS=(
  "pipeline-graph-analysis 254.v0f63a_a_447dca_ jIk1HLE/aUucxiBQGnWu2L1KzcC5puaRi13LBUPwjn8="
  "pipeline-rest-api 2.41 bkY6/6Q/QBPEsIZdTARCq9c4RAxUyLsM1w8MEWR0MVk="
)

[ -d "$PLUGIN_DIR" ] || { echo "Missing $PLUGIN_DIR (is this the Jenkins guest?)" >&2; exit 1; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

for pin in "${PINS[@]}"; do
  read -r name version expected <<<"$pin"
  curl -fsSL --proto '=https' -o "${WORK}/${name}.hpi" "${SITE}/${name}/${version}/${name}.hpi"
  actual="$(openssl dgst -sha256 -binary "${WORK}/${name}.hpi" | base64)"
  [ "$actual" = "$expected" ] || { echo "Checksum mismatch for ${name} ${version}; nothing installed." >&2; exit 1; }
done
# Install only once every file is verified, so a failed download never leaves half a set.
for pin in "${PINS[@]}"; do
  read -r name _ _ <<<"$pin"
  install -o jenkins -g jenkins -m 0644 "${WORK}/${name}.hpi" "${PLUGIN_DIR}/${name}.jpi"
done
systemctl restart jenkins

for _ in $(seq 1 40); do
  case "$(curl -s -o /dev/null -w '%{http_code}' "${JENKINS_URL}/login" || true)" in
    200 | 403) echo "PIPELINE_REST_API_INSTALLED"; exit 0 ;;
  esac
  sleep 3
done
echo "Jenkins is not answering after the restart; check journalctl -u jenkins." >&2
exit 1
