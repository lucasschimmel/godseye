#!/usr/bin/env bash
# An inert, checkout-free probe. This job is manual and uses only a designated registry repository.
set -euo pipefail

[[ "$(id -un)" == godseye-delivery-build && "${BUILD_NUMBER:-}" =~ ^[0-9]+$ ]]
export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
registry=${GODSEYE_REGISTRY:-10.20.1.10:5443}
repository="$registry/apps/delivery-link-probe"
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
printf '%s\n' 'G.O.D.S.E.Y.E registry connectivity probe' > "$temporary/marker"

docker buildx build --provenance=false --sbom=false --file - \
  --output "type=image,name=$repository:jenkins-$BUILD_NUMBER,push=true,oci-mediatypes=true" \
  --metadata-file "$temporary/result.json" "$temporary" <<'DOCKER'
FROM scratch
COPY marker /marker
DOCKER
digest=$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$temporary/result.json")
docker pull "$repository@$digest"
printf 'Registry publication and pull verified at %s\n' "$digest"
