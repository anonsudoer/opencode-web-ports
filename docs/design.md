# Design and development

## What it is

Stock OpenCode Web cannot load external GUI plugins. So this project builds the pinned OpenCode frontend with one extra
builtin, the Ports panel, and serves it from a small Node companion. The companion passes everything else through to
the user's existing OpenCode backend and proxies allowed local apps into their own browser tabs.

Out of scope: an editor, an in-page browser, a new auth system, a general TCP tunnel, or replacing the backend.

## Architecture

```mermaid
flowchart LR
  B[Browser] -->|localhost or one SSH forward| C[Companion :4097]
  C -->|frontend/| F[Pinned OpenCode Web build + Ports panel]
  C -->|everything else, unchanged| O[OpenCode backend - discovered port]
  C -->|sign-in check: GET /api/info| O
  C --> P[Port policy]
  C --> D[ss listener discovery]
  P --> R["Restricted: r&lt;ticket&gt;.wv.localhost"]
  P --> T["Trusted: p&lt;port&gt;-&lt;hash&gt;.wv.localhost"]
  R -->|127.0.0.1 only| A[Allowed local app]
  T -->|127.0.0.1 only| A
```

```mermaid
sequenceDiagram
  actor U as User
  participant UI as Ports panel
  participant C as Companion
  participant O as OpenCode
  participant A as App tab
  U->>UI: Click Open
  UI->>UI: Open a blank tab inside the click, without opener
  UI->>C: POST /__remote_webview/open
  C->>O: Is this caller signed in?
  C->>C: Check the allowlist and reserved ports
  alt Restricted
    C-->>UI: http://r#lt;ticket#gt;.wv.localhost:4097/path
  else Trusted
    C-->>UI: http://p#lt;port#gt;-#lt;hash#gt;.wv.localhost:4097/__wv_connect/#lt;grant#gt;?path=/path
    A->>C: Redeem the one-time grant
    C-->>A: Host-only HttpOnly session cookie, redirect to path
  end
  UI->>A: Navigate the tab
  A->>C: App HTTP and WebSocket requests
  C->>C: Recheck policy and capability, drop OpenCode credentials
  C->>A: Proxy to 127.0.0.1:#lt;port#gt;
```

Every request is routed by `Host` first: an app host goes to its transport; anything else is the control API, the
frontend, or the OpenCode passthrough.

## Code map

| Path                                  | Job                                                                                |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `src/server/main.mjs`                 | CLI entry: environment, settings path, listen on 127.0.0.1                         |
| `src/server/upstream.mjs`             | Validated service-status discovery and bounded, credential-free readiness checks   |
| `src/server/site.mjs`                 | Which hosts are ours and their scheme: loopback plus the optional public URL       |
| `src/server/server.mjs`               | Routing, sign-in check, control API, static frontend, OpenCode passthrough         |
| `src/server/policy.mjs`               | Settings validation and persistence, port ranges, address to destination           |
| `src/server/restricted.mjs`           | Restricted transport: per-ticket hosts, CSP sandbox, credential stripping          |
| `src/server/trusted.mjs`              | Trusted transport: per-target origins, one-time grants, sessions, cookie filtering |
| `src/server/transport.mjs`            | Shared proxy factory, WebSocket lifetimes, HTTPS agents, redirect rewriting        |
| `src/server/listeners.mjs`            | `ss` inventory and HTTP probing for the panel                                      |
| `src/ui/native-panel.tsx`, `.css`     | The Ports and Ports settings panel tabs                                            |
| `scripts/build-frontend.mjs`          | Injects the panel into the pinned upstream checkout, builds, restores it           |
| `scripts/build-sandbox/`              | Runs that build in containers: networked dependency install, offline build         |
| `scripts/pack.sh`                     | Release archive and checksums                                                      |
| `install.sh`, `scripts/install-*.mjs` | Verified install/upgrade, owned systemd user service, startup checks and uninstall |
| `test/*.test.mjs`                     | Unit, transport and Chromium tests against dummy loopback servers                  |
| `test/sandbox/`                       | Offline Docker sandbox for those tests                                             |
| `test/e2e/`                           | Browser check of the built panel against a disposable offline OpenCode backend     |

## Invariants

1. Apps are reached only over HTTP(S) on `127.0.0.1`. Hostnames in addresses set `Host` and TLS SNI, never the
   destination. Certificates are always verified.
2. Listing ports, changing settings and opening apps require a signed-in OpenCode caller. The policy is shared by all
   users of that OpenCode server. The panel sends OpenCode Web's own password or token, if it has one, only when the
   session's server is this page's origin; otherwise the session cookie signs the request in.
3. The backend and companion ports are never allowed, even inside an allowed range.
4. OpenCode cookies and authorization never reach an app. Restricted apps receive no browser credentials at all.
5. Restricted apps run in a CSP sandbox with an opaque origin and cannot reach OpenCode. Trusted apps keep their own
   cookies, storage and workers on their own origin.
6. A settings change revokes every ticket, grant and session and closes app WebSockets. Expiry and ticket eviction close
   their WebSockets too. Data already delivered and browser storage are not revoked.
7. HTTP responses and WebSocket handshakes, including refused ones, pass the same header filter (`createProxy`).
8. Apps open in real browser tabs, never iframes; the panel uses OpenCode's own components and theme tokens.
9. OpenCode is served only on a UI host. An app-suffix host no transport claims, and in public mode any host other
   than a UI host, gets `421`.

## Decisions

- One Node service and one runtime dependency (`http-proxy`); the standard library covers the rest.
- New installations persist an explicit `1-65535` allowlist in `config.env`, still in Restricted mode. Empty overrides
  deny all; existing config and saved settings win over this default. Backend/companion exclusions remain unconditional.
- Restricted and trusted are separate modules because their guarantees differ; only plumbing is shared.
- Apps get their own hosts, so their code runs unmodified; there is no HTML or JavaScript rewriting.
- App hosts are `<label>` plus a suffix: `.<UI host>` by default, or `-<UI host>` with `WEBVIEW_APP_HOSTS=sibling`, so
  several users share one wildcard record and certificate. Aliases have no hyphen, so no alias's app host can be read
  as another alias's UI host, by Web Ports or by the proxy. Aliases hide identity only; access control is the sign-in.
- The panel imports upstream's internal `TextInput`, so it only builds against the pinned commit. This is not a
  supported OpenCode plugin and must not be advertised as one.
- Releases ship one archive with dependencies included, so installing needs neither git nor npm.
- Installation needs only `curl` and public GitHub, requires systemd user services and never manages the OpenCode
  backend. It keeps configuration across upgrades and uninstall, checks ownership before replacing or removing anything,
  and restores the previous app on startup failure.
- Without a fixed upstream, the CLI reads `opencode service status` on startup and every five seconds. An address change
  recreates the gateway, closing sockets and revoking grants; a discovery failure closes it until discovery recovers.
  Readiness accepts JSON API responses with 200 or 401, rejects redirects/errors, and has a deadline.

## Develop and release

| Command                                        | What it does                                                     | Time           |
| ---------------------------------------------- | ---------------------------------------------------------------- | -------------- |
| `npm run check`                                | Prettier check plus the test suite in the offline sandbox        | about 1 minute |
| `npm run test:sandbox`                         | Test suite only (`node --test test/*.test.mjs` in Docker)        | about 45 s     |
| `npm run build:frontend:sandbox -- <checkout>` | Build `frontend/` from an upstream checkout at the pinned commit | about 30 s     |
| `npm run test:e2e -- <checkout>`               | Drive the built panel in Chromium against a dummy backend        | about 70 s     |
| `npm run pack`                                 | Write `dist/opencode-web-ports.tar.gz` and `dist/SHA256SUMS`     | seconds        |

Prepare the upstream checkout once:
`git clone https://github.com/anomalyco/opencode.git` and check out the `sourceCommit` from `compatibility.json`. The
build refuses any other commit, a dirty checkout or another Bun version.

To release: bump `version` in `package.json`, update `RELEASE_NOTES.md`, commit, then run `check`,
`build:frontend:sandbox`, `test:e2e` and `pack` on that commit. Tag `v<version>` and attach both `dist/` files to the
GitHub release; `install.sh` installs the newest published release. In the release notes, name the commit the checks
passed on. CI (`.github/workflows/check.yml`) runs the formatting check and the test suite on every push and pull
request; the frontend build and e2e need the upstream checkout and stay local.

Upgrading OpenCode means a new `sourceCommit` and `bunVersion`, a rebuild and the e2e check; the build fails closed if
the two upstream anchors it patches have changed.
