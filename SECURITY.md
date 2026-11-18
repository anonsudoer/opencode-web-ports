# Security model

OpenCode Web Ports is for **one trusted operator**, used over loopback, one SSH local forward, or an optional public
HTTPS domain ([public access](docs/public-access.md)). It is not a multi-tenant proxy. Anyone who can sign in to this OpenCode server can change the shared port policy and
turn on Trusted mode, which can expose local admin apps. Share OpenCode access only with people you trust equally.

## Modes

**Restricted** (default). Each app link is a random 128-bit ticket in the hostname (`r<ticket>.wv.localhost`, or under
the public URL), valid for one hour. On a public domain that hostname is visible to DNS resolvers and proxy logs. Responses get a CSP sandbox (`allow-scripts allow-forms`), so the app runs with an opaque origin: no
cookies, no storage, no workers, no frames, and no access to OpenCode. Browser cookies and authorization are stripped
before the request reaches the app, and the app sees `X-Forwarded-For`, so it can tell the request is not local. Treat
app links like passwords: anyone holding one can use the app until it expires or is revoked.

**Trusted.** Each app target gets a stable origin (`p<port>-<hash>.wv.localhost`). Opening it redeems a one-time grant,
valid for 60 seconds, for a host-only HttpOnly session cookie valid for one hour. The app runs unmodified with its own
cookies, storage, workers and WebSockets, and it sees requests as local. This does **not** make a malicious app safe.

In both modes:

- Only allowlisted ports are reached, always on `127.0.0.1`. The OpenCode backend and companion ports are always
  refused. HTTPS certificates are always verified.
- OpenCode's session cookies and the gateway cookie never reach an app, and apps cannot set them.
  `Clear-Site-Data` from apps is dropped; Trusted app cookies are made host-only.
- App capabilities do not end at OpenCode sign-out. They end at expiry, at any settings change, or at a companion
  restart, which also close open app WebSockets. Already delivered data and browser storage remain.

Listener discovery shows only what `ss` shows the current user: addresses, process names and PIDs, never arguments or
environments. It sends at most 16 credential-free `HEAD /` probes per refresh, with a 700 ms deadline each.

Do not allowlist other OpenCode instances, credential stores, internal control planes or apps you do not trust.
New installs default to the explicit range `1-65535` in Restricted mode, except the backend and companion ports.
This broad range permits local HTTP admin interfaces too; narrow it for sensitive hosts. Existing allowlists and explicit
empty overrides are preserved. Empty still means deny all, not unrestricted access.

## Public access

With `WEBVIEW_PUBLIC_URL` set, the companion still listens only on `127.0.0.1` behind your HTTPS reverse proxy, and
answers only for the public host, its app subdomains and loopback names. App hosts there are the same site as the UI,
so the control API also requires `Sec-Fetch-Site: same-origin`. Gateway cookies become `__Host-` and `Secure`; OpenCode's
own session cookie gains `Secure`. Trusted app JavaScript can still set cookies for its parent domain, so use Trusted
mode only for apps you trust. OpenCode's sign-in becomes the internet-facing login: keep its password private, and
never publish OpenCode's own port.

## Installation

The installer trusts this GitHub repository and its releases over HTTPS. `SHA256SUMS` detects corruption but is not an
independent signature; review `install.sh` before piping it to a shell if that matters to you. The installer refuses drafts, checksum mismatches, links, special files and paths
outside `app/`, and runs as a normal user. It replaces only positively identified installations and owned user services,
keeps configuration and saved panel settings, and restores previous app files if startup fails. Uninstall stops the
owned service before removing app files and leaves unrelated files alone. Concurrent install/uninstall is locked.
It never edits or restarts OpenCode or reads its credentials. Discovery uses only `opencode service status`;
readiness sends no credentials and never follows redirects. The installed config is dotenv data, never sourced as shell.

## Reporting

Report suspected vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this repository.
Do not open a public issue for them, and never put credentials, app links or real app data in any report.
