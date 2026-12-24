# Unreleased

- Fix "Sign into OpenCode first" in the panel while OpenCode itself works: the panel now sends the password or pairing
  token that OpenCode Web uses when it has no session cookie, which is always the case with an OpenCode 2.6.7 backend.

# 0.1.0-alpha.7

- Subdomains that are not a live app link now get `421` instead of OpenCode, on both public and loopback hosts.
- Several users on one server under one DNS record: `WEBVIEW_APP_HOSTS=sibling` with an alias host such as
  `https://k1.opencode.example.com` opens apps on `*-k1.opencode.example.com`; `setup-caddy.sh --sibling` routes each alias.
- `setup-caddy.sh` keeps one Caddyfile block per host, so several users on one server can each have a public host.
- `setup-caddy.sh` refuses a cut-off token at the prompt, forgets a token Caddy rejects, and keeps it out of errors.

# 0.1.0-alpha.6

- Optional public access from a phone: set `WEBVIEW_PUBLIC_URL=https://opencode.example.com` and put it behind an HTTPS
  reverse proxy with a wildcard certificate. App links, cookies and origin checks follow the public URL.
- `scripts/setup-caddy.sh`: one `sudo` step that sets up Caddy with a Cloudflare wildcard certificate, with rollback.
- Installer output and README explain what to do after installing, including `opencode pair --url` for the companion port.

# 0.1.0-alpha.5

- First public release: install with one `curl … | bash` command; no GitHub account or `gh` is needed.
- The installer downloads releases from the public repository over HTTPS and keeps the same checksum and archive checks.
- Docs and security reporting updated for a public project; CI runs formatting and the full test suite.

# 0.1.0-alpha.4

- New installs explicitly default to allowed range `1-65535`, with Restricted mode unchanged.
- Existing configuration, saved allowlists and explicit empty/narrow overrides are preserved; reserved ports stay blocked.
- Document the broad default's access to local HTTP admin interfaces and how to narrow it.

# 0.1.0-alpha.3

- Recover unreachable backend URLs from the original installer through verified service discovery, without manual port edits.
- Preserve original configuration lines and other settings, keep a private backup, and restore the old config if startup fails.
- Keep healthy fixed upstreams and managed-install overrides unchanged; unavailable discovery fails before stopping anything.

# 0.1.0-alpha.2

- One-command install/upgrade starts a systemd user service, discovers the running backend without assuming a port,
  follows backend port changes, and prints pairing instructions. Default companion-port conflicts select a free port;
  no tmux is needed. Old connections and app links are revoked when the backend address changes.
- Upgrades preserve configuration and restore the previous app on startup failure. One-command uninstall checks
  ownership, stops only the companion, and keeps settings. Missing systemd fails before installation.
- Readiness and pairing have deadlines; OpenCode itself and its credentials are never modified.

# 0.1.0-alpha.1

- First release: a Ports panel for OpenCode Web 2.2.7 with an explicit port allowlist, Restricted and Trusted modes,
  and apps in their own browser tabs over one forwarded port.
- Restricted apps run unmodified on per-link sandboxed hosts, so root-absolute modules and same-host requests work.
- One checksummed archive includes the server, frontend and dependencies; no git, npm or frontend build is needed to install.
