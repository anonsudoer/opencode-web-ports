#!/usr/bin/env bash
# Build frontend/ from a disposable upstream checkout inside containers.
# Usage: scripts/build-sandbox/run.sh /path/to/opencode-checkout
# Step 1 (network): install upstream's locked dependencies without install scripts.
# Step 2 (offline): run scripts/build-frontend.mjs against that checkout; only frontend/ is written here.
set -euo pipefail
cd "$(dirname "$0")/../.."
source=$(realpath "${1:?Usage: $0 /path/to/opencode-checkout}")
image=opencode-web-ports-build
# Bun's whole-workspace cache exceeds 2 GiB even when only the frontend is built.
limits=(--rm --user "$(id -u):$(id -g)" -e HOME=/tmp --tmpfs /tmp:rw,exec,size=4g
  --memory 8g --cpus 4 --pids-limit 1024 --cap-drop ALL --security-opt no-new-privileges)
docker build --quiet --tag "$image" scripts/build-sandbox >/dev/null
docker run "${limits[@]}" -v "$source":/src -w /src "$image" timeout 1200 bun install --frozen-lockfile --ignore-scripts
mkdir -p frontend
docker run "${limits[@]}" --network none -v "$source":/src -v "$PWD":/repo:ro -v "$PWD/frontend":/out "$image" \
  bash -c 'mkdir /tmp/app && cp -r /repo/{scripts,src,compatibility.json} /tmp/app/ &&
    timeout 1200 node /tmp/app/scripts/build-frontend.mjs /src &&
    find /out -mindepth 1 -delete && cp -r /tmp/app/frontend/. /out/'
