#!/usr/bin/env bash
# Install the GitHub Branch Source plugin and its missing dependencies on the private Jenkins of
# godseye-pro, so a multibranch job can discover pull requests and publish commit statuses (ADR-031).
# Run as root, between builds: Jenkins restarts to load the plugins.
#
#   bash p23-install-github-branch-source.sh
#
# The guest has no jenkins-plugin-cli, so each file is downloaded from the Jenkins update site and
# installed only if its SHA-256 matches the pin below (values published by the update center for
# Jenkins 2.580.3 on 2026-12-15). Every other dependency is already on the guest. Nothing is installed
# unless every file is verified.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

PLUGIN_DIR=/var/lib/jenkins/plugins
JENKINS_URL="${GODSEYE_JENKINS_URL:-http://10.20.1.10:8080}"
SITE=https://updates.jenkins.io/download/plugins
# name version base64-sha256
PINS=(
  "okhttp-api 5.5.0-242.v1482d48d3ea_3 2HADfUct1s/ctdi/bnAfCiQdaZHsi1rrje1q5uPmy8w="
  "jjwt-api 0.13.0-141.vd58b_a_9592b_6c iZ0oER32yTuTJhbeXG4s+UpRRNL99rXQzN3zAUo329M="
  "json-path-api 3.0.0-236.v4298487c9d01 OwesvUZNhEl6RAiVMdgfcxqn2Lu5qRNn2whXq3MFwF4="
  "token-macro 477.vd4f0dc3cb_cf1 75jke0Z1ceeWiSWs4cQNEQO67+Iw9dTPRCUHabe2tCs="
  "github-api 1.330-492.v3941a_032db_2a_ H4FTQkEABrv8Za20oCe+kb+01+p0YNWawyePZ4GSYbo="
  "github 1.48.0 1rNE+m7YfRis2x8PbN9htDplDke9x3yOhXwp0Ch/lKE="
  "github-branch-source 1989.v8b_98b_d4859b_7 lyPazZ+At4AgGenD27lhkTFxb9yXyjrGKK+NV7nkX7E="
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
for pin in "${PINS[@]}"; do
  read -r name _ _ <<<"$pin"
  install -o jenkins -g jenkins -m 0644 "${WORK}/${name}.hpi" "${PLUGIN_DIR}/${name}.jpi"
done
systemctl restart jenkins

for _ in $(seq 1 60); do
  case "$(curl -s -o /dev/null -w '%{http_code}' "${JENKINS_URL}/login" || true)" in
    200 | 403) echo "GITHUB_BRANCH_SOURCE_INSTALLED"; exit 0 ;;
  esac
  sleep 3
done
echo "Jenkins is not answering after the restart; check journalctl -u jenkins." >&2
exit 1
