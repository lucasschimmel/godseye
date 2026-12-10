#!/usr/bin/env bash
# Give the control API a start-only Jenkins identity so the owner can launch the two platform jobs
# from the console. Run as root on godseye-pro, between builds (applying the Jenkins configuration
# restarts the controller). Run p14-platform-jenkins-reader.sh first: the console needs the reader.
#
#   bash p22-platform-jenkins-trigger.sh [path/to/jenkins.yaml]
#
# The identity holds Overall/Read plus Job/Read and Job/Build on godseye-platform and
# godseye-platform-candidate only (granted on the jobs in jenkins.yaml). Its password is generated
# here, stored only in root-only files and never printed:
#   /etc/jenkins/casc.env                          JENKINS_TRIGGER_ID / JENKINS_TRIGGER_PASSWORD
#   /etc/godseye/platform-jenkins-trigger.token    the same password, readable by the godseye user only
#   /etc/godseye/platform-jenkins-trigger.json     { baseUrl, user, tokenPath } binding for the control API
#   /etc/godseye/control-api.env                   GODSEYE_PLATFORM_JENKINS_TRIGGER_BINDING=<binding path>
# Restart the control API afterwards so it reads the new binding.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

HERE="$(dirname "$0")"
CASC_ENV=/etc/jenkins/casc.env
CONF_DIR=/etc/godseye
TOKEN_FILE="${CONF_DIR}/platform-jenkins-trigger.token"
BINDING_FILE="${CONF_DIR}/platform-jenkins-trigger.json"
API_ENV="${CONF_DIR}/control-api.env"
TRIGGER_ID="${GODSEYE_JENKINS_TRIGGER_ID:-godseye-platform-trigger}"
JENKINS_URL="${GODSEYE_JENKINS_URL:-http://10.20.1.10:8080}"

[ -f "$CASC_ENV" ] || { echo "Missing $CASC_ENV (is this the Jenkins guest?)" >&2; exit 1; }
[ -f "$API_ENV" ] || { echo "Missing $API_ENV (run p14-platform-jenkins-reader.sh first)" >&2; exit 1; }

if ! grep -q '^JENKINS_TRIGGER_PASSWORD=' "$CASC_ENV"; then
  PASSWORD="$(head -c 32 /dev/urandom | base64 | tr -d '/+=\n' | head -c 40)"
  {
    echo "JENKINS_TRIGGER_ID=${TRIGGER_ID}"
    echo "JENKINS_TRIGGER_PASSWORD=${PASSWORD}"
  } >>"$CASC_ENV"
else
  PASSWORD="$(grep -m1 '^JENKINS_TRIGGER_PASSWORD=' "$CASC_ENV" | cut -d= -f2-)"
  TRIGGER_ID="$(grep -m1 '^JENKINS_TRIGGER_ID=' "$CASC_ENV" | cut -d= -f2-)"
fi

install -d -m 0750 -o root -g godseye "$CONF_DIR"
umask 077
printf '%s' "$PASSWORD" >"${TOKEN_FILE}.new"
chown godseye:godseye "${TOKEN_FILE}.new"
chmod 0600 "${TOKEN_FILE}.new"
mv "${TOKEN_FILE}.new" "$TOKEN_FILE"

printf '{"baseUrl":"%s","user":"%s","tokenPath":"%s"}\n' "$JENKINS_URL" "$TRIGGER_ID" "$TOKEN_FILE" >"${BINDING_FILE}.new"
chown godseye:godseye "${BINDING_FILE}.new"
chmod 0600 "${BINDING_FILE}.new"
mv "${BINDING_FILE}.new" "$BINDING_FILE"

if ! grep -q '^GODSEYE_PLATFORM_JENKINS_TRIGGER_BINDING=' "$API_ENV"; then
  echo "GODSEYE_PLATFORM_JENKINS_TRIGGER_BINDING=${BINDING_FILE}" >>"$API_ENV"
fi

bash "${HERE}/p07-update-jenkins-jobs.sh" "${1:-${HERE}/../jenkins/jenkins.yaml}"

# Prove the scope without starting a build and without printing the password: the identity reads
# the platform job, cannot see the application build job and cannot administer Jenkins.
code() { curl -s -o /dev/null -w '%{http_code}' -u "${TRIGGER_ID}:${PASSWORD}" "${JENKINS_URL}$1"; }
echo "trigger platform-read=$(code /job/godseye-platform/api/json) app-build-read=$(code /job/godseye-app-build/api/json) manage=$(code /manage/)(expected 200, 404 and 403)"
