# OpenCode Web Ports

A Ports panel for **OpenCode Web 2.2.7**. It lists the web apps listening on your server and opens them in normal
browser tabs, through the same single port you already use for OpenCode, locally or over one SSH forward.

It is a small companion server plus a custom build of the OpenCode frontend, not a plugin that stock OpenCode Web can
load. Your OpenCode backend and its configuration stay unchanged.

**Status:** alpha. Linux servers, Chromium-based browsers.

## Install

On the server, as the user that runs OpenCode:

```sh
curl -fsSL https://raw.githubusercontent.com/anonsudoer/opencode-web-ports/main/install.sh | bash
```

It finds your running OpenCode backend, installs and starts a systemd user service, and prints a sign-in link. No
backend port edits or tmux. Run the same command to upgrade; existing settings are preserved.

## After installing

The installer prints the companion port; it is `4097` unless that port was taken.

1. On your computer, forward that port to the server:

   ```sh
   ssh -N -L 4097:127.0.0.1:4097 user@server
   ```

2. On the server, create a one-time sign-in link for the **companion** address:

   ```sh
   opencode pair --url http://localhost:4097
   ```

   Plain `opencode pair` links to OpenCode's own port, which serves stock OpenCode without the Ports panel. Links work
   once and expire after a few minutes.

3. Open the link in a Chromium-based browser on your computer, open a session, open its side panel and choose
   **Ports**. Click **Open** next to a web app.

To use it from a phone anywhere, give it your domain (`WEBVIEW_PUBLIC_URL=https://opencode.example.com`) and put
it behind an HTTPS reverse proxy: see [public access](docs/public-access.md).

Manage it with `~/.local/bin/opencode-web-ports status|logs|restart`. Uninstall:

```sh
~/.local/bin/opencode-web-ports uninstall
```

Requirements, configuration and troubleshooting: [docs/install.md](docs/install.md).

## Features

- Native OpenCode panel with light and dark themes, keyboard access and selectable text.
- Listening ports with process names: web apps first, other TCP services collapsed; search and copy.
- New installs allow ports `1-65535`; narrow the range in Ports settings if needed. The backend and companion stay blocked.
- **Restricted** mode (default): the app runs sandboxed, with no cookies, storage or access to OpenCode.
- **Trusted** mode: the app gets its own origin, so logins, workers and WebSockets work. Read
  [SECURITY.md](SECURITY.md) before enabling it.

## Compatibility

| Item     | Supported                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------ |
| OpenCode | 2.2.7, the exact source commit in [compatibility.json](compatibility.json)                             |
| Server   | Linux with `ss` (iproute2) and Node.js 24+                                                             |
| Browser  | Chromium-based; Firefox and Safari are untested                                                        |
| Access   | localhost, one SSH local forward, or your domain behind HTTPS ([public access](docs/public-access.md)) |
| Apps     | HTTP(S) and WebSocket on `127.0.0.1`; HTTPS needs a valid certificate                                  |

## Documentation

- [Install, configure and troubleshoot](docs/install.md)
- [Public access from a phone](docs/public-access.md)
- [Design and development](docs/design.md)
- [Security model](SECURITY.md)
- [Notes for coding agents](AGENTS.md)

Contributions are welcome: see [Develop and release](docs/design.md#develop-and-release) for the checks to run.

MIT licensed; see [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
