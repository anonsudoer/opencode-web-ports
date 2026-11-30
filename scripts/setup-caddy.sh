#!/usr/bin/env bash
# One-time root setup for public access: Caddy (Debian/Ubuntu `caddy` package) with a wildcard certificate from a
# Cloudflare-hosted domain. Safe to re-run: it replaces only what belongs to the given host.
#   sudo bash setup-caddy.sh https://opencode.example.com [companion port, default 4097]
#     One user: opencode.example.com and *.opencode.example.com, in a block of their own.
#   sudo bash setup-caddy.sh --sibling https://k1.opencode.example.com [port]
#     Several users under one *.opencode.example.com record and certificate (WEBVIEW_APP_HOSTS=sibling): one shared
#     block routes each alias (k1) and its apps (*-k1) to that user's companion port. Use a random alias, not the
#     Linux user name. This replaces a one-user block for opencode.example.com itself.
# Steps: install Caddy's Cloudflare DNS build (Caddy's documented dpkg-divert method), store the API token root-only,
# add one site block, validate it, restart Caddy, and roll the Caddyfile back if Caddy does not come up.
set -euo pipefail
die() { printf 'Setup failed: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

[[ $EUID -eq 0 ]] || die 'Run with sudo.'
sibling=
if [[ ${1:-} == --sibling ]]; then sibling=1; shift; fi
[[ $# -ge 1 && $# -le 2 ]] || die 'Usage: sudo bash setup-caddy.sh [--sibling] https://opencode.example.com [port]'
[[ $1 =~ ^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+)/?$ ]] ||
  die 'Give the public URL as https://host.example.com, without a port or path.'
host=${BASH_REMATCH[1]}
port=${2:-4097}
[[ $port =~ ^[0-9]{1,5}$ && $port -ge 1 && $port -le 65535 ]] || die 'Invalid companion port.'
if [[ $sibling ]]; then
  alias=${host%%.*}
  parent=${host#*.}
  # Same rule as Web Ports: no hyphen, so one alias's app host never matches another alias.
  [[ $alias =~ ^[a-z0-9]{1,20}$ && $parent == *.* ]] ||
    die 'With --sibling, give https://<alias>.opencode.example.com: an alias of 1-20 letters or digits, no hyphen.'
fi
caddyfile=/etc/caddy/Caddyfile
env_file=/etc/caddy/cloudflare.env
[[ -f $caddyfile && -e /usr/bin/caddy ]] || die "Expected the caddy package: /usr/bin/caddy and $caddyfile."
for command in curl systemctl dpkg-divert update-alternatives; do
  command -v "$command" >/dev/null || die "Missing $command."
done

say "1/4 Caddy with the Cloudflare DNS plugin"
if caddy list-modules | grep -x dns.providers.cloudflare >/dev/null; then
  say '    already installed'
else
  case $(dpkg --print-architecture) in amd64) arch=amd64 ;; arm64) arch=arm64 ;; *) die 'Only amd64 and arm64 are supported.' ;; esac
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsSL --proto '=https' --max-time 300 -o "$tmp/caddy" \
    "https://caddyserver.com/api/download?os=linux&arch=$arch&p=github.com%2Fcaddy-dns%2Fcloudflare"
  chmod 755 "$tmp/caddy"
  "$tmp/caddy" list-modules | grep -x dns.providers.cloudflare >/dev/null || die 'The downloaded Caddy has no Cloudflare module.'
  dpkg-divert --list /usr/bin/caddy | grep caddy.default >/dev/null ||
    dpkg-divert --divert /usr/bin/caddy.default --rename /usr/bin/caddy
  install -m 755 "$tmp/caddy" /usr/bin/caddy.custom
  update-alternatives --install /usr/bin/caddy caddy /usr/bin/caddy.default 10
  update-alternatives --install /usr/bin/caddy caddy /usr/bin/caddy.custom 50
  say "    installed $(caddy version | cut -d' ' -f1)"
fi

say "2/4 Cloudflare API token (Zone:Read and DNS:Edit for the domain)"
if [[ -s $env_file ]]; then
  say "    keeping $env_file"
else
  read -rsp '    Paste the token (input hidden): ' token </dev/tty
  say ''
  # Same check as Caddy's Cloudflare module, so a cut-off paste fails here instead of after it is stored.
  [[ $token =~ ^[A-Za-z0-9_-]{35,50}$ ]] ||
    die "Cloudflare API tokens are about 40 letters, digits, _ or -; got ${#token} characters. Nothing stored."
  install -m 600 /dev/null "$env_file"
  printf 'CF_API_TOKEN=%s\n' "$token" >"$env_file"
fi
mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=%s\n' "$env_file" >/etc/systemd/system/caddy.service.d/opencode-web-ports.conf
systemctl daemon-reload

backup=$caddyfile.bak-web-ports-$(date +%Y%m%d-%H%M%S)
cp -p -- "$caddyfile" "$backup"
if [[ $sibling ]]; then
  owner="*.$parent"
  drop=$parent
  say "3/4 Shared block for $owner: $host and *-$host -> 127.0.0.1:$port"
  # The shared block records its routes on one line; keep the other aliases, replace or add this one.
  routes=$(awk -v begin="# BEGIN opencode-web-ports $owner" '
    $0 == begin { inblock = 1; next }
    inblock && /^\t# routes / { sub(/^\t# routes /, ""); print; exit }' "$backup")
  routes=$({ tr ' ' '\n' <<<"$routes" | grep -E '^[a-z0-9]{1,20}=[0-9]{1,5}$' | grep -v "^$alias=" || true; echo "$alias=$port"; } | sort | tr '\n' ' ')
  routes=${routes% }
  if awk -v d="$drop" '
    /^# BEGIN opencode-web-ports( |$)/ { inblock = 1; o = $4; next }
    inblock && o == "" && /\{$/ { split($1, name, ","); o = name[1] }
    inblock && /^# END opencode-web-ports( |$)/ { inblock = 0; if (o == d) found = 1 }
    END { exit !found }' "$backup"; then
    say "    replacing the one-user block for $parent"
  fi
else
  owner=$host
  drop=$host
  say "3/4 Site block for $host and *.$host -> 127.0.0.1:$port"
fi
block() {
  if [[ $sibling ]]; then
    printf '# BEGIN opencode-web-ports %s\n%s {\n\t# routes %s\n\ttls {\n\t\tdns cloudflare {env.CF_API_TOKEN}\n\t}\n' \
      "$owner" "$owner" "$routes"
    for route in $routes; do
      printf '\t@wv_%s vars_regexp {http.request.host} `^([a-z0-9-]+-)?%s\\.%s$`\n\thandle @wv_%s {\n\t\treverse_proxy 127.0.0.1:%s\n\t}\n' \
        "${route%=*}" "${route%=*}" "${parent//./\\.}" "${route%=*}" "${route#*=}"
    done
    printf '\thandle {\n\t\tabort\n\t}\n}\n# END opencode-web-ports %s\n' "$owner"
  else
    printf '# BEGIN opencode-web-ports %s\n%s, *.%s {\n\ttls {\n\t\tdns cloudflare {env.CF_API_TOKEN}\n\t}\n\treverse_proxy 127.0.0.1:%s\n}\n# END opencode-web-ports %s\n' \
      "$host" "$host" "$host" "$port" "$host"
  fi
}
candidate=$(mktemp /etc/caddy/.Caddyfile.web-ports.XXXXXX)
{
  # Drop only our own blocks for this owner. Blocks are marked per owner; an older unnamed block belongs to its site's
  # first name. In sibling mode the one-user block for the parent host is dropped too: the shared block replaces it.
  awk -v owner="$owner" -v drop="$drop" '
    /^# BEGIN opencode-web-ports( |$)/ { inblock = 1; buf = $0 "\n"; blockowner = $4; next }
    inblock {
      buf = buf $0 "\n"
      if (blockowner == "" && /\{$/) { split($1, name, ","); blockowner = name[1] }
      if (/^# END opencode-web-ports( |$)/) { inblock = 0; if (blockowner != owner && blockowner != drop) printf "%s", buf }
      next
    }
    { print }
    END { if (inblock) printf "%s", buf }' "$backup"
  block
} >"$candidate"
if ! (set -a && . "$env_file" && caddy validate --adapter caddyfile --config "$candidate") >"$candidate.log" 2>&1; then
  stored=$(sed -n 's/^CF_API_TOKEN=//p' "$env_file")
  tail -n 5 "$candidate.log" | sed "s/${stored:-^$}/<token>/g" >&2
  if grep dns.providers.cloudflare "$candidate.log" >/dev/null; then
    rm -f -- "$env_file"
    say "    Removed $env_file; the next run asks for the token again." >&2
  fi
  rm -f -- "$candidate" "$candidate.log" "$backup"
  die "Caddy rejected the new config; $caddyfile is unchanged."
fi
cat -- "$candidate" >"$caddyfile"
rm -f -- "$candidate" "$candidate.log"
say "    backup: $backup"

say "4/4 Restarting Caddy"
if ! systemctl restart caddy || ! systemctl is-active --quiet caddy; then
  cat -- "$backup" >"$caddyfile"
  systemctl restart caddy || true
  die "Caddy did not start; restored $backup. See: journalctl -u caddy -n 50"
fi
if [[ $sibling ]]; then
  say "Done. Caddy now serves https://$host and its apps on https://*-$host (the certificate may take a minute)."
else
  say "Done. Caddy now serves https://$host and https://*.$host (the certificate may take a minute)."
fi
say "Next, as your normal user: opencode pair --url https://$host"
