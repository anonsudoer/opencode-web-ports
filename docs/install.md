# Install, configure and troubleshoot

## Install

Requirements: a non-root Linux user with Bash, Node.js 24+, a working systemd user session, `curl`, GNU tar,
coreutils, `flock` and `ss` (iproute2). OpenCode 2.2.7 must already be running. No GitHub account is needed.

```sh
curl -fsSL https://raw.githubusercontent.com/anonsudoer/opencode-web-ports/main/install.sh | bash
```

From a checkout you can run `bash install.sh [vVERSION]` instead. Without a version, the newest published release is
used, prereleases included; drafts are always refused.

The installer downloads one release archive, checks it against the release's `SHA256SUMS`, and refuses links, special
files and paths outside `app/`. It then writes:

| Path                                                | Contents                                         |
| --------------------------------------------------- | ------------------------------------------------ |
| `~/.local/share/opencode-web-ports/app/`            | Server, frontend and runtime dependencies        |
| `~/.local/share/opencode-web-ports/config.env`      | Backend discovery and companion port (mode 0600) |
| `~/.local/bin/opencode-web-ports`                   | Launcher                                         |
| `~/.config/systemd/user/opencode-web-ports.service` | Background service                               |

`XDG_DATA_HOME` moves the first two; `XDG_CONFIG_HOME` moves the service. The installer starts only the companion;
it never edits or restarts OpenCode, changes shell/Git configuration, or installs a privileged service.
It refuses unrelated files and services. No working systemd user session means an error before installation,
not a silently unstarted app.

The backend address comes from `opencode service status`, never an assumed port. Discovery repeats every five seconds;
a changed or missing address closes old connections and revokes app links. OpenCode itself is left alone.
New installs prefer companion port 4097 and choose a free port if it is occupied. The printed address is authoritative.
An explicit `WEBVIEW_PORT` fixes the port; `OPENCODE_UPSTREAM` opts out of discovery for a separately managed backend.

## Use and manage

```sh
~/.local/bin/opencode-web-ports status
~/.local/bin/opencode-web-ports logs
~/.local/bin/opencode-web-ports restart
```

Open the printed sign-in link through the companion address. To make a new one, run
`opencode pair --url http://localhost:<port>` with the companion port; plain `opencode pair` signs you in to OpenCode's
own port, which has no Ports panel. OpenCode session cookies are per port, so a session from
the backend's own address does not carry over. In a session, open the side panel and choose **Ports**; on narrow screens
it is under **More…**. New installs start with allowed range `1-65535` in Restricted mode; the backend and companion
ports remain blocked. Narrow the range in **Ports settings** to limit access to local HTTP apps and admin interfaces.

No foreground process or tmux is needed. The service restarts on failure. Installation tries to enable user lingering
without a password prompt so it survives logout and starts at boot; if the host denies this, it prints a warning.
Lingering is kept at uninstall because other user services may depend on it. Pairing failure does not undo a working
installation; the output explains how to retry. Browser confirmation/sign-in is still required.

### Remote server

Forward only the printed companion port (4097 in this example):

```sh
ssh -N -L 4097:127.0.0.1:4097 user@server
```

Apps open on subdomains of `wv.localhost` on that same port, such as `http://p3000-<id>.wv.localhost:4097`. Chromium
resolves `*.localhost` to your own machine, so the one forward carries them.

## Configure

Environment defaults live in `config.env`:

| Variable                | Default                                            | Meaning                                                       |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------- |
| `OPENCODE_UPSTREAM`     | discovered                                         | Optional fixed loopback HTTP backend, disables discovery      |
| `OPENCODE_BIN`          | installer-detected executable                      | OpenCode CLI used only for service status                     |
| `WEBVIEW_PORT`          | free port, preferring `4097`                       | Companion port, on 127.0.0.1                                  |
| `WEBVIEW_ALLOWED_PORTS` | `1-65535` on new installs                          | Initial allowed ports; an explicit empty value denies all     |
| `WEBVIEW_HTTPS_TARGETS` | empty                                              | Initial HTTPS hostnames, e.g. `443:app.example`               |
| `WEBVIEW_SETTINGS_FILE` | `$XDG_STATE_HOME/opencode-web-ports/settings.json` | Where the panel saves settings                                |
| `WEBVIEW_PUBLIC_URL`    | empty                                              | Optional `https://` URL for [public access](public-access.md) |

Once you save settings in the panel, the saved file replaces `WEBVIEW_ALLOWED_PORTS` and `WEBVIEW_HTTPS_TARGETS`.
Upgrades keep existing configuration and saved allowlists, including deliberately empty or narrow ones.
Saving also revokes every open app link and closes app WebSockets; reopen app tabs afterwards.
After editing `config.env`, restart the companion (`opencode-web-ports restart`).

In the address field, enter a port, a port with a path, or a full URL: `8080`, `8080/admin`,
`https://app.example/admin`. The companion always connects to `127.0.0.1`; a hostname only sets the `Host` header and the
TLS server name. Certificates are always verified.

## Upgrade and uninstall

Upgrade with the same install command. Existing `config.env` and saved panel settings are preserved, including custom
ports and fixed upstreams. Release files are checked before stopping anything; startup failure restores the previous
app and config. A first-alpha install whose saved backend no longer answers is switched to service discovery,
with a private `config.env.before-discovery.<id>` backup.
An old foreground installation must release its port first: the installer will not kill an unidentified process.
Uninstall with one command:

```sh
~/.local/bin/opencode-web-ports uninstall
```

This stops and disables the companion and removes its app, launcher and service. Configuration and saved settings
(`~/.local/state/opencode-web-ports/` by default) remain for reinstall; unrelated files are never removed. Alternatively,
run `bash install.sh --uninstall` from a checkout. OpenCode is not affected.

## Troubleshooting

- **No Ports entry:** you opened the backend's address (for example a link from plain `opencode pair`) instead of
  the companion's, or a stock OpenCode service worker is still cached; reload once.
- **401 "Sign into OpenCode first":** sign in through the companion address, not the backend's. If chat works
  there and only the panel says this, upgrade Web Ports: older panels sent only the session cookie, which newer OpenCode
  backends no longer set.
- **"Port is not allowed":** allow it in Ports settings. The OpenCode backend and companion ports are always blocked.
- **App link opens nothing:** `*.wv.localhost` must resolve to your machine (Chromium does this), and you must use the
  companion port. App links require `localhost`, `127.0.0.1` or `[::1]` as the OpenCode address.
- **App works only partly in Restricted mode:** sandboxed apps have no cookies or storage, so logins usually fail. Use
  Trusted mode only for apps you trust.
- **TLS error:** use the full HTTPS URL with the certificate's hostname. Self-signed certificates are refused.
- **HTTP badge but a broken app:** the badge only means the port answered HTTP.
- **Backend unavailable:** check that OpenCode is running. Automatic discovery follows its service address; fixed
  upstreams deliberately do not. `opencode-web-ports logs` shows discovery failures.
