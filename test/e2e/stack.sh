#!/usr/bin/env bash
# Runs inside the e2e container: dummy OpenCode backend (4096), companion (4097), demo apps, then the browser test.
set -euo pipefail
export OPENCODE_PASSWORD=dummy-e2e-password
(cd /src/packages/cli && exec bun run src/index.ts serve --hostname 127.0.0.1 --port 4096 >/tmp/opencode.log 2>&1) &
node test/fixtures/demo.mjs 18080 >/tmp/demo.log 2>&1 &
node test/fixtures/demo.mjs 3005 >/tmp/demo-blocked.log 2>&1 &
OPENCODE_UPSTREAM=http://127.0.0.1:4096 WEBVIEW_PORT=4097 WEBVIEW_ALLOWED_PORTS=18080 XDG_STATE_HOME=/tmp/state \
  node src/server/main.mjs >/tmp/companion.log 2>&1 &
for _ in $(seq 60); do
  curl -so /dev/null http://127.0.0.1:4096/api/info && curl -so /dev/null http://127.0.0.1:4097/ && break
  sleep 0.5
done
status=0
E2E_SHOTS=/shots node --test test/e2e/panel.mjs || status=$?
[[ $status -eq 0 ]] || tail -n 20 /tmp/opencode.log /tmp/companion.log
exit $status
