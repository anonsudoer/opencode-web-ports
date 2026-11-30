# Public access: use OpenCode and its Ports panel from a phone

By default Web Ports listens only on `127.0.0.1` and is used over an SSH forward. With a domain you can open it from
anywhere, including a phone: the UI on `https://opencode.example.com` and each app on its own subdomain such as
`https://p3000-<id>.opencode.example.com`.

You need:

- A domain whose DNS you control. A server with only a public IP cannot get trusted HTTPS per app.
- A reverse proxy that terminates HTTPS. This guide uses Caddy with a wildcard certificate.
- Root access once, for DNS and Caddy. Web Ports itself still runs as your user and listens only on loopback.

Anyone who can sign in to OpenCode can run commands on the server. Read [SECURITY.md](../SECURITY.md) first, keep
OpenCode itself on `127.0.0.1` (the default), and never publish its own port.

## 1. Tell Web Ports its public URL

Run the install command again with the URL. It keeps your other settings:

```sh
curl -fsSL https://raw.githubusercontent.com/anonsudoer/opencode-web-ports/main/install.sh | WEBVIEW_PUBLIC_URL=https://opencode.example.com bash
```

Use an empty value to turn public access off again. Local and SSH-forward access keep working either way.

## 2. DNS

Create two records pointing at the server, for example as `A` records with its IPv4 address:

| Name                     | Points to  |
| ------------------------ | ---------- |
| `opencode.example.com`   | the server |
| `*.opencode.example.com` | the server |

On Cloudflare, set both to **DNS only** (grey cloud). Cloudflare's free edge certificates do not cover a second level
of subdomains, so a proxied wildcard would fail.

## 3. A wildcard certificate in Caddy

A wildcard certificate needs the ACME DNS challenge, so Caddy needs a plugin for your DNS provider.

**Shortcut for Debian/Ubuntu with the `caddy` package and Cloudflare DNS:** after creating the token (step 1 below),
run the bundled helper. It does steps 2–5, asks for the token, touches only its own marked block in the Caddyfile,
validates before writing, and restores the previous Caddyfile if Caddy does not restart. Re-running it updates the
block.

```sh
sudo bash ~/.local/share/opencode-web-ports/app/scripts/setup-caddy.sh https://opencode.example.com 4097
```

By hand, for Cloudflare:

1. Create an API token with **Zone → Zone → Read** and **Zone → DNS → Edit** for your domain.
2. Install a Caddy build with the plugin. On Debian or Ubuntu with the `caddy` package, Caddy's documented way keeps
   the package's service files and survives upgrades:

   ```sh
   curl -fsSLo caddy 'https://caddyserver.com/api/download?os=linux&arch=amd64&p=github.com%2Fcaddy-dns%2Fcloudflare'
   chmod +x caddy
   sudo dpkg-divert --divert /usr/bin/caddy.default --rename /usr/bin/caddy
   sudo mv ./caddy /usr/bin/caddy.custom
   sudo update-alternatives --install /usr/bin/caddy caddy /usr/bin/caddy.default 10
   sudo update-alternatives --install /usr/bin/caddy caddy /usr/bin/caddy.custom 50
   ```

3. Give Caddy the token, readable only by root:

   ```sh
   sudo install -m 600 /dev/null /etc/caddy/cloudflare.env
   echo 'CF_API_TOKEN=<your token>' | sudo tee /etc/caddy/cloudflare.env >/dev/null
   sudo systemctl edit caddy   # add the two lines below, then save
   ```

   ```ini
   [Service]
   EnvironmentFile=/etc/caddy/cloudflare.env
   ```

4. Add one site block to `/etc/caddy/Caddyfile`. Use the companion port the installer printed (usually `4097`):

   ```
   opencode.example.com, *.opencode.example.com {
   	tls {
   		dns cloudflare {env.CF_API_TOKEN}
   	}
   	reverse_proxy 127.0.0.1:4097
   }
   ```

   Caddy forwards the original `Host`, which Web Ports and OpenCode both need. Opening new app ports never requires
   another Caddy change.

5. Check and apply: `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl restart caddy`.

Other DNS providers work the same way with their own `caddy-dns` plugin. Other reverse proxies work too if they serve
both names, pass the original `Host`, and support WebSockets.

## 4. Sign in from the phone

On the server, run:

```sh
opencode pair --url https://opencode.example.com
```

Scan the printed QR code or open the link on the phone. Then open a session, open its side panel (under **More…** on
a phone) and choose **Ports**. Sign in before adding the page to the home screen: an installed web app keeps its own
cookies.

## Several users on one server

Give each Linux user their own OpenCode (`opencode service start` as that user) and their own Web Ports on a distinct
`WEBVIEW_PORT`, and enable lingering (`loginctl enable-linger <user>`). Then pick one of two layouts.

**One DNS record for everyone (recommended).** Each user gets an alias under one shared name, and apps open next to it:
`k1.opencode.example.com` with apps on `*-k1.opencode.example.com`. The single `*.opencode.example.com` record and
certificate cover every user, so adding one needs no DNS change.

```sh
# as each user, with their own alias and port
curl -fsSL https://raw.githubusercontent.com/anonsudoer/opencode-web-ports/main/install.sh |
  WEBVIEW_PUBLIC_URL=https://k1.opencode.example.com WEBVIEW_APP_HOSTS=sibling WEBVIEW_PORT=4098 bash
# then once per user, as root
sudo bash /home/<user>/.local/share/opencode-web-ports/app/scripts/setup-caddy.sh --sibling https://k1.opencode.example.com 4098
```

Aliases are 1-20 letters or digits without a hyphen. Make them random (`openssl rand -hex 3`), not the Linux user
name or a hash of it: hostnames are visible to networks and in browser history, and this repository is public, so
anything derived from a name can be recomputed. An alias hides who is behind a host; it is not access control. The
script keeps one shared Caddy block that routes each alias and its apps to that user's port and drops every other
name; it replaces an existing one-user block for `opencode.example.com`.

**One host per user.** `alice.example.com` and `bob.example.com`, each with its own two DNS records, installed without
`WEBVIEW_APP_HOSTS` and set up with `setup-caddy.sh` (no `--sibling`) once per host.

Either way, users share the loopback network: anything one user runs can connect to another's `127.0.0.1` ports. Each
OpenCode is protected by its own sign-in, and the port allowlist (`WEBVIEW_ALLOWED_PORTS`) is not a boundary between
users. Use separate machines or VMs for people you do not trust.

## What changes in public mode

- The companion answers only for the public host, live app subdomains and loopback names; anything else, including a
  made-up subdomain, gets `421`. OpenCode itself is served only on the public host.
- App links use `https`. Trusted app sessions use a `__Host-` cookie that is `Secure` and bound to its exact host, and
  OpenCode's own session cookie gains `Secure`.
- The control API also rejects requests whose `Sec-Fetch-Site` is not `same-origin`, because sibling app subdomains
  count as the same site.
- Port `2019` (Caddy's admin API) is never opened through the panel.

## Troubleshooting

- **`421 Unknown host`:** the browser used a name other than the public URL or its subdomains. Check
  `WEBVIEW_PUBLIC_URL` in `~/.local/share/opencode-web-ports/config.env`.
- **Certificate errors on app tabs:** the wildcard record or certificate is missing; `sudo journalctl -u caddy` shows
  the DNS challenge.
- **401 after signing in on the server:** sign in through the public URL; sessions are per host.
- **Restricted app links** carry their capability in the host name, which DNS resolvers and proxy logs can see. They
  expire after one hour and on every settings change.
