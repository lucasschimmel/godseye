#!/usr/bin/env bash
# Server-owned build script for delivered applications. Runs ONLY on the isolated build agent.
# It ignores any Dockerfile/script in the repository: the Dockerfile is generated from the recipe kind.
# Inputs are Jenkins job parameters exported as environment variables (validated below).
set -euo pipefail

re() { [[ "$2" =~ $1 ]] || { echo "invalid parameter: $3" >&2; exit 64; }; }
re '^[a-f0-9]{40}$' "${SOURCE_COMMIT:-}" SOURCE_COMMIT
re '^[a-z0-9]+([._-][a-z0-9]+)*$' "${IMAGE_NAME:-}" IMAGE_NAME
re '^(static|node)$' "${RECIPE_KIND:-}" RECIPE_KIND
re '^(\.|[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*)$' "${RECIPE_CONTEXT:-}" RECIPE_CONTEXT
re '^[a-f0-9-]{36}$' "${RUN_ID:-}" RUN_ID
re '^[0-9]{1,4}$' "${MAX_ARTIFACT_MIB:-}" MAX_ARTIFACT_MIB
: "${GODSEYE_REGISTRY:?}" "${GODSEYE_BASE_IMAGE_STATIC:?}" "${GODSEYE_BASE_IMAGE_NODE:?}"
re '^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$' "${GODSEYE_BASE_IMAGE_STATIC}" GODSEYE_BASE_IMAGE_STATIC
re '^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$' "${GODSEYE_BASE_IMAGE_NODE}" GODSEYE_BASE_IMAGE_NODE
CACHE="${TRIVY_CACHE_DIR:-/var/cache/godseye-trivy}"
OUT="${WORKSPACE:-$PWD}"
SOURCE_DIR="${OUT}/source"
ACTUAL_COMMIT="$(git -C "${SOURCE_DIR}" rev-parse --verify HEAD)"
if [[ "${ACTUAL_COMMIT}" != "${SOURCE_COMMIT}" ]]; then
  echo 'checkout does not match the admitted commit' >&2
  exit 65
fi

BUILD_DIR="$(mktemp -d)"
trap 'rm -rf -- "${BUILD_DIR}"' EXIT
TREE="${BUILD_DIR}/context"
mkdir -- "${TREE}"
git -C "${SOURCE_DIR}" archive --format=tar "${ACTUAL_COMMIT}" | tar -xf - -C "${TREE}"
CONTEXT_DIR="$(realpath -e -- "${TREE}/${RECIPE_CONTEXT}")"
if [[ ! -d "${CONTEXT_DIR}" || ( "${CONTEXT_DIR}" != "${TREE}" && "${CONTEXT_DIR}" != "${TREE}/"* ) ]]; then
  echo 'build context is outside the archived source tree' >&2
  exit 65
fi

DOCKERFILE="${BUILD_DIR}/Dockerfile"
if [ "${RECIPE_KIND}" = static ]; then
  printf 'FROM %s\nCOPY . /usr/share/nginx/html\nEXPOSE 8080\n' "${GODSEYE_BASE_IMAGE_STATIC}" >"${DOCKERFILE}"
else
  printf 'FROM %s\nWORKDIR /app\nCOPY . .\nRUN npm ci --omit=dev --ignore-scripts\nUSER 65532:65532\nEXPOSE 8080\nCMD ["npm","start"]\n' \
    "${GODSEYE_BASE_IMAGE_NODE}" >"${DOCKERFILE}"
fi

REPO="${GODSEYE_REGISTRY}/apps/${IMAGE_NAME}"
TAG="build-${RUN_ID}"   # a tag keeps the digest alive under registry GC, which is what enables rollback
docker buildx build --no-cache --provenance=false --sbom=false --file - \
  --output "type=image,name=${REPO}:${TAG},push=true,oci-mediatypes=true" \
  --metadata-file "${BUILD_DIR}/image.json" "${CONTEXT_DIR}" <"${DOCKERFILE}"
DIGEST="$(jq -er '."containerimage.digest"' "${BUILD_DIR}/image.json")"
re '^sha256:[a-f0-9]{64}$' "${DIGEST}" DIGEST

docker pull "${REPO}@${DIGEST}"
trivy --cache-dir "${CACHE}" image --image-src docker --scanners vuln --format json --output "${OUT}/trivy.json" \
  --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL "${REPO}@${DIGEST}"
DB_DIGEST="sha256:$(sha256sum "${CACHE}/db/trivy.db" | cut -d' ' -f1)"
TRIVY_VERSION="$(trivy --version | head -n1 | sed 's/^Version: //')"

# Full package list of the same image as a CycloneDX SBOM (inventory source for the knowledge plane).
# It reuses the database the scan above used (--skip-db-update), so both describe the same DB digest.
# evidence.json is strictly validated by the controller (JenkinsEvidenceDocument), so the SBOM is a
# separate artifact; sbom.json binds its digest to the image digest for later verification.
trivy --cache-dir "${CACHE}" image --image-src docker --skip-db-update --scanners vuln \
  --format cyclonedx --output "${OUT}/sbom.cdx.json" "${REPO}@${DIGEST}"
SBOM_DIGEST="sha256:$(sha256sum "${OUT}/sbom.cdx.json" | cut -d' ' -f1)"
jq -n --arg format cyclonedx --arg sd "${SBOM_DIGEST}" --arg digest "${DIGEST}" --arg dbd "${DB_DIGEST}" \
  '{ version: 1, format: $format, file: "sbom.cdx.json", digest: $sd, imageDigest: $digest,
     databaseDigest: $dbd }' >"${OUT}/sbom.json"

# The controller re-verifies digest and size against the registry; this document is only a claim.
# Only checks that actually ran are listed: a policy requiring any other check name fails closed.
jq -n --arg digest "${DIGEST}" --arg commit "${ACTUAL_COMMIT}" --arg dbd "${DB_DIGEST}" --arg tv "${TRIVY_VERSION}" \
  --slurpfile report "${OUT}/trivy.json" '
  def count(s): [$report[0].Results[]?.Vulnerabilities[]? | select(.Severity == s)] | length;
  { version: 1,
    sourceCommit: $commit,
    imageDigest: $digest,
    checks: [{name: "build", passed: true}, {name: "image-scan", passed: true}],
    scanner: { scannerId: "trivy", version: $tv, databaseDigest: $dbd, artifactDigest: $digest,
      findings: { critical: count("CRITICAL"), high: count("HIGH"), medium: count("MEDIUM"),
                  low: count("LOW"), unknown: count("UNKNOWN") } },
    migration: { class: "none", hash: ("0" * 64) },
    builderId: "jenkins:godseye-app-build" }' >"${OUT}/evidence.json"
echo "evidence written for ${DIGEST}"
