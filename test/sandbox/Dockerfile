# Offline test sandbox. Network is used only while building this image.
# Keep the Playwright tag equal to the playwright version in package-lock.json.
FROM oven/bun:1.4.4 AS bun
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe
RUN apt-get update && apt-get install -y --no-install-recommends iproute2 && rm -rf /var/lib/apt/lists/*
# Bun runs a disposable OpenCode backend from source in the e2e check (test/e2e).
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
USER pwuser
