# Agent notes

Read `README.md`, `docs/design.md` and `SECURITY.md` first. The code map and commands are in `docs/design.md`.

## Rules

- This is a Web companion, not an OpenCode GUI plugin. Keep Node ESM and the small modules; no framework, plugin
  wrapper, backend migration or general TCP tunnel.
- Keep the invariants in `docs/design.md`: an explicit allowlist with reserved ports always denied, `127.0.0.1`
  destinations, credential isolation, TLS verification, the CSP sandbox, revocation and keyboard access.
- Never touch a real OpenCode install or its config. Use dummy loopback fixtures, never real credentials, services or
  admin endpoints.
- Run anything that executes project or upstream code in the Docker sandboxes (`npm run check`, `build:frontend:sandbox`,
  `test:e2e`).
- A UI change means editing `src/ui/native-panel.tsx`/`.css`, rebuilding `frontend/` and running `test:e2e`. Never
  present an old `frontend/` as a new build.
- Never commit `.env`, settings, credentials, `frontend/`, `dist/`, `node_modules/`, screenshots or upstream sources.
- Keep docs short. When behavior changes, update `docs/design.md` and `RELEASE_NOTES.md`.

## Traps

- Node cannot resolve `*.wv.localhost` in the offline sandbox (`EAI_AGAIN`): connect to `127.0.0.1` with a `Host`
  header, or let Chromium navigate; Chromium resolves `.localhost` itself.
- A WebSocket test that waits for `close` on a hijacked `http.Server` socket hangs: those sockets are half-open after an
  upgrade, so the fixture must `destroy()` on `end`.
- http-proxy does not emit `proxyRes` for WebSocket replies. Header filtering for both lives in `createProxy`; keep it
  there, and keep closing both the pending app upgrade and the browser socket on revocation.
- `scripts/build-frontend.mjs` deletes and recreates `frontend/`, so it fails with `EROFS` on a mounted `frontend/`;
  `scripts/build-sandbox/run.sh` builds in `/tmp` and copies out.
- The panel lives in the session side region, which exists only for a real session: the e2e sends one prompt, and the
  offline "Can't reach opencode.ai" error that follows is expected.
- `DeprecationWarning: util._extend` at startup comes from http-proxy 1.18.1 and is harmless.
- `bun install` in the upstream checkout reports about 86 failed packages: they are other platforms' optional
  binaries.
