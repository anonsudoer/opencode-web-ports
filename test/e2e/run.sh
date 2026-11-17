#!/usr/bin/env bash
# Browser check of the built Ports panel against a disposable, offline OpenCode backend.
# Usage: test/e2e/run.sh /path/to/opencode-checkout   (after scripts/build-sandbox/run.sh on that checkout)
# Screenshots go to $E2E_SHOTS (default /tmp/opencode-web-ports-e2e); they show only dummy apps.
set -euo pipefail
cd "$(dirname "$0")/../.."
source=$(realpath "${1:?Usage: $0 /path/to/opencode-checkout}")
shots=${E2E_SHOTS:-/tmp/opencode-web-ports-e2e}
[[ -f frontend/index.html ]] || { echo "Missing frontend/. Run: scripts/build-sandbox/run.sh $source" >&2; exit 1; }
mkdir -p "$shots" && chmod 777 "$shots"
image=opencode-web-ports-test
docker build --quiet --file test/sandbox/Dockerfile --tag "$image" . >/dev/null
exec docker run --rm --init --network none --read-only \
  --tmpfs /tmp:rw,exec,size=1g --tmpfs /home/pwuser:rw,size=256m,uid=1001,gid=1001 \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 4g --cpus 4 --pids-limit 1024 --shm-size 512m --env HOME=/home/pwuser \
  -v "$source":/src:ro -v "$PWD/frontend":/app/frontend:ro -v "$shots":/shots \
  "$image" timeout 300 bash test/e2e/stack.sh
