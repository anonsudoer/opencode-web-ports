# Frontend build toolchain: Node for scripts/build-frontend.mjs, the Bun version from compatibility.json, git.
FROM oven/bun:1.4.4 AS bun
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
