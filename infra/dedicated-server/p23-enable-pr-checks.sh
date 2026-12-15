#!/usr/bin/env bash
# Enable the pull request verification job of ADR-031 on the private Jenkins of godseye-pro.
# Run as root, between builds, after p23-install-github-branch-source.sh and after the owner created the
# GitHub App (docs/operations/ci-pr-checks.md).
#
#   bash p23-enable-pr-checks.sh <github-app-id> <path-to-app-private-key.pem> [path/to/multibranch.yaml]
#
# What it does, with a rollback of the whole Jenkins configuration if Jenkins does not come back with
# its jobs:
#   1. stores the App private key, converted to PKCS#8 as Jenkins requires, in the Jenkins secrets
#      directory (0600, jenkins only) and declares the credential `godseye-ci-github-app`;
#   2. installs the multibranch job definition (infra/jenkins/multibranch.yaml);
#   3. lowers the executors of the build agent `godseye-work` to 1: a build now uses every vCPU of the
#      agent, and two at once would share its 6 GiB.
# The key is never printed. Delete the source .pem copy afterwards.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
[ "$#" -ge 2 ] || { echo "Usage: $0 <github-app-id> <private-key.pem> [multibranch.yaml]" >&2; exit 2; }

APP_ID="$1"
KEY_SRC="$2"
HERE="$(dirname "$0")"
JOB_SRC="${3:-${HERE}/../jenkins/multibranch.yaml}"
CASC_DIR=/var/lib/jenkins/casc_configs
KEY_DST=/var/lib/jenkins/secrets/godseye-ci-github-app.pem
CRED_FILE="${CASC_DIR}/03-ci-github-app.yaml"
JOB_FILE="${CASC_DIR}/04-platform-prs.yaml"
AGENT_FILE="${CASC_DIR}/02-work-agent.yaml"
JENKINS_URL="${GODSEYE_JENKINS_URL:-http://10.20.1.10:8080}"
EXPECTED_JOBS="${GODSEYE_EXPECTED_JOBS:-godseye-platform godseye-platform-candidate godseye-platform-prs}"
BACKUP="/var/lib/godseye/rollback/p23-$(date -u +%Y%m%dT%H%M%SZ)"

case "$APP_ID" in '' | *[!0-9]*) echo "The GitHub App id is a number." >&2; exit 2 ;; esac
[ -f "$KEY_SRC" ] || { echo "Missing $KEY_SRC" >&2; exit 2; }
[ -f "$JOB_SRC" ] || { echo "Missing $JOB_SRC" >&2; exit 2; }
[ -f "$AGENT_FILE" ] || { echo "Missing $AGENT_FILE (is this the Jenkins guest?)" >&2; exit 1; }
[ -d /var/lib/jenkins/plugins/github-branch-source ] || {
  echo "Run p23-install-github-branch-source.sh first." >&2; exit 1; }

wait_ready() {
  local i
  for i in $(seq 1 60); do
    case "$(curl -s -o /dev/null -w '%{http_code}' "${JENKINS_URL}/login" || true)" in
      200 | 403) return 0 ;;
    esac
    sleep 3
  done
  return 1
}

jobs_present() {
  local job
  for job in $EXPECTED_JOBS; do
    [ -d "/var/lib/jenkins/jobs/${job}" ] || { echo "Job missing: ${job}" >&2; return 1; }
  done
}

install -d -m 0700 "$BACKUP"
cp -p "$AGENT_FILE" "$BACKUP/02-work-agent.yaml"
for f in "$CRED_FILE" "$JOB_FILE" "$KEY_DST"; do
  if [ -f "$f" ]; then cp -p "$f" "$BACKUP/$(basename "$f")"; fi
done

rollback() {
  echo "Restoring the previous Jenkins configuration from ${BACKUP}." >&2
  install -o jenkins -g jenkins -m 0640 "$BACKUP/02-work-agent.yaml" "$AGENT_FILE"
  for f in "$CRED_FILE" "$JOB_FILE"; do
    if [ -f "$BACKUP/$(basename "$f")" ]; then
      install -o jenkins -g jenkins -m 0640 "$BACKUP/$(basename "$f")" "$f"
    else
      rm -f "$f"
    fi
  done
  systemctl restart jenkins
  wait_ready || echo "WARNING: Jenkins is not answering after the rollback" >&2
  echo "PR_CHECKS_ROLLED_BACK"
}

# 1. Credential. GitHub hands out PKCS#1 keys; Jenkins reads PKCS#8 only.
openssl pkcs8 -topk8 -nocrypt -in "$KEY_SRC" -out "${KEY_DST}.new" 2>/dev/null \
  || { rm -f "${KEY_DST}.new"; echo "The file is not a usable RSA private key." >&2; exit 2; }
chown jenkins:jenkins "${KEY_DST}.new"
chmod 0600 "${KEY_DST}.new"
mv "${KEY_DST}.new" "$KEY_DST"

cat >"${CRED_FILE}.new" <<EOF
credentials:
  system:
    domainCredentials:
      - credentials:
          - gitHubApp:
              scope: GLOBAL
              id: "godseye-ci-github-app"
              appID: "${APP_ID}"
              description: "godseye-ci GitHub App: reads pull requests and writes commit statuses on the platform repository"
              privateKey: "\${readFile:${KEY_DST}}"
EOF
install -o jenkins -g jenkins -m 0640 "${CRED_FILE}.new" "$CRED_FILE"
rm -f "${CRED_FILE}.new"

# 2. Job definition.
install -o jenkins -g jenkins -m 0640 "$JOB_SRC" "$JOB_FILE"

# 3. One heavy build at a time on the build agent (the node block that names godseye-work).
awk '
  /name: "godseye-work"/ { inwork = 1 }
  inwork && /numExecutors:/ { sub(/numExecutors: *[0-9]+/, "numExecutors: 1"); inwork = 0 }
  { print }
' "$BACKUP/02-work-agent.yaml" >"${AGENT_FILE}.new"
install -o jenkins -g jenkins -m 0640 "${AGENT_FILE}.new" "$AGENT_FILE"
rm -f "${AGENT_FILE}.new"

systemctl restart jenkins
if ! { wait_ready && jobs_present; }; then
  rollback
  exit 1
fi
echo "PR_CHECKS_JOB_CREATED"

# The first scan of the repository runs within a few minutes (the folder rescans every 2 minutes).
LOG=/var/lib/jenkins/jobs/godseye-platform-prs/indexing/indexing.log
for _ in $(seq 1 60); do
  if [ -f "$LOG" ] && grep -q '^Finished:' "$LOG"; then break; fi
  sleep 5
done
if [ -f "$LOG" ] && grep -q '^Finished: SUCCESS' "$LOG"; then
  echo "PR_SCAN_OK"
else
  echo "The first scan did not succeed yet. Last lines of the scan log:" >&2
  { [ -f "$LOG" ] && tail -n 15 "$LOG" | cut -c1-200; } >&2 || echo "(no scan log yet)" >&2
  echo "PR_SCAN_PENDING"
fi
