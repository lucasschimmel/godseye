#!/usr/bin/env bash
# Qualification job for the private synthetic fixture. The deploy key is read-only and repo-specific.
set -euo pipefail

[[ "$(id -un)" == godseye-delivery-build ]]
[[ "${REPOSITORY_FULL_NAME:-}" == lucasschimmel/godseye-delivery-preview-fixture ]]
[[ "${SOURCE_COMMIT:-}" =~ ^[a-f0-9]{40}$ && "${RECIPE_KIND:-}" == static && "${RECIPE_CONTEXT:-}" == . ]]
[[ "${IMAGE_NAME:-}" =~ ^p-[a-f0-9-]{36}$ ]]
: "${WORKSPACE:?Jenkins workspace is required}"

export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
export GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o UserKnownHostsFile=/opt/godseye/fixture-github-known-hosts -i /home/godseye-delivery-build/.ssh/id_ed25519_preview_fixture'
export GODSEYE_REGISTRY=10.20.1.10:5443
export GODSEYE_BASE_IMAGE_STATIC="$GODSEYE_REGISTRY/apps/delivery-preview-fixture-base@sha256:0d742ccee2497fcd4cad6ad1badf70cb1076f3318e67d774b3370365749aaf4b"
export GODSEYE_BASE_IMAGE_NODE="$GODSEYE_BASE_IMAGE_STATIC"
export PATH="/opt/godseye/delivery-fixture-bin:$PATH"
export TRIVY_CACHE_DIR=/home/godseye-delivery-build/fixture-trivy-cache
export TRIVY_SKIP_DB_UPDATE=true TRIVY_SKIP_JAVA_DB_UPDATE=true TRIVY_OFFLINE_SCAN=true

git clone --quiet --no-tags --single-branch --branch preview/fixture \
  git@github.com:lucasschimmel/godseye-delivery-preview-fixture.git "$WORKSPACE/source"
[[ "$(git -C "$WORKSPACE/source" rev-parse HEAD)" == "$SOURCE_COMMIT" ]]
exec /opt/godseye/build-app.sh
