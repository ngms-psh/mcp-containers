#!/usr/bin/env bash
# Lists every base image in the Dockerfiles that has a newer build than the one we pin.
# Prints "<Dockerfile> <image>:<newest tag>@<digest>" per outdated image, and nothing if all are current.
# Our own images are left out. A registry that does not answer makes the script fail.
set -euo pipefail
cd "$(dirname "$0")"

registry() { # <host> <repository> <path in the API> [more options for curl]
  local auth=()
  case "$1" in
    registry-1.docker.io) auth=(-H "Authorization: Bearer $(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$2:pull" | jq -er .token)") ;;
    ghcr.io) auth=(-H "Authorization: Bearer $(curl -fsS "https://ghcr.io/token?scope=repository:$2:pull" | jq -er .token)") ;;
  esac
  curl -fsS "${auth[@]}" -H "Accept: application/vnd.oci.image.index.v1+json" \
    -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json" "${@:4}" "https://$1/v2/$2/$3"
}

pins="$(grep -hoE '^FROM [^ ]+@sha256:[0-9a-f]+' ./*/Dockerfile | cut -d ' ' -f 2 | grep -v '/mcp-containers/' | sort -u)"
test -n "$pins"
while read -r pin; do
  image="${pin%%@*}"
  tag="${image##*:}"
  name="${image%:*}"
  case "$name" in
    mcr.microsoft.com/* | ghcr.io/*) host="${name%%/*}" path="${name#*/}" ;;
    */*) host=registry-1.docker.io path="$name" ;;
    *) host=registry-1.docker.io path="library/$name" ;;
  esac
  # An exact version such as v0.0.88 or 1.27.5 never changes, so look for the newest version.
  newest="$tag"
  if [[ "$tag" =~ ^(v?)[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    newest="$(registry "$host" "$path" "tags/list?n=100000" | jq -r '.tags[]' \
      | grep -E "^${BASH_REMATCH[1]}[0-9]+\.[0-9]+\.[0-9]+$" | sort -V | tail -n 1)"
  fi
  digest="$(registry "$host" "$path" "manifests/$newest" -o /dev/null -D - | tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" { print $2 }')"
  test -n "$digest"
  if [ "$name:$newest@$digest" != "$pin" ]; then
    echo "$(grep -lF "$pin" ./*/Dockerfile | paste -sd , -) $name:$newest@$digest"
  fi
done <<< "$pins"
