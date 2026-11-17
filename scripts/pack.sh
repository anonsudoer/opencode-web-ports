#!/usr/bin/env bash
# Build release assets in dist/: opencode-web-ports.tar.gz (committed source, frontend/, runtime
# dependencies) and SHA256SUMS. Needs a clean tree and a frontend/ built from this same commit.
set -euo pipefail
cd "$(dirname "$0")/.."
die() { printf 'Pack failed: %s\n' "$*" >&2; exit 1; }
[[ -z $(git status --porcelain) ]] || die 'Commit or stash changes first; the archive is built from HEAD.'
[[ -f frontend/index.html ]] || die 'Missing frontend/. Run: npm run build:frontend:sandbox -- /path/to/opencode-checkout'
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
git archive --prefix=app/ HEAD | tar -x -C "$stage"
cp -r frontend "$stage/app/frontend"
npm ci --prefix "$stage/app" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
# The installer refuses links and special files; fail here first if npm created any.
[[ -z $(find "$stage/app" ! -type f ! -type d) ]] || die 'Archive would contain links or special files.'
mkdir -p dist
tar --create --gzip --file dist/opencode-web-ports.tar.gz --directory "$stage" \
  --owner=0 --group=0 --numeric-owner --sort=name --mtime="@$(git log -1 --format=%ct)" app
(cd dist && sha256sum opencode-web-ports.tar.gz >SHA256SUMS)
printf 'Packed %s at %s:\n' "$(node -p 'require("./package.json").version')" "$(git rev-parse --short HEAD)"
cat dist/SHA256SUMS
