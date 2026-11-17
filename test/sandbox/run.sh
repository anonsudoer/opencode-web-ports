#!/usr/bin/env bash
# Run a command (default: npm test) in the offline, read-only, resource-limited test sandbox.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=opencode-web-ports-test
[[ $# -gt 0 ]] || set -- npm test
docker build --quiet --file test/sandbox/Dockerfile --tag "$image" . >/dev/null
exec docker run --rm --init --network none --read-only \
  --tmpfs /tmp:rw,exec,size=512m --tmpfs /home/pwuser:rw,size=64m,uid=1001,gid=1001 \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 2g --cpus 2 --pids-limit 512 --shm-size 512m \
  --env HOME=/home/pwuser \
  "$image" timeout 600 "$@"
