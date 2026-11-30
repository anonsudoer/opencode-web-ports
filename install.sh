#!/usr/bin/env bash
# Install/upgrade and start the companion, or remove it with --uninstall. OpenCode is never modified.
set -euo pipefail
repo=anonsudoer/opencode-web-ports
unit_name=opencode-web-ports.service
marker='opencode-web-ports installer v1'
die() { printf 'Install failed: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
exists() { [[ -e $1 || -L $1 ]]; }
ctl() { timeout 30 systemctl --user "$@"; }
# Public GitHub over HTTPS only; no account or token is needed.
fetch() { curl -fsSL --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 15 --max-time 300 "$@" </dev/null; }

paths() {
  data_home=${XDG_DATA_HOME:-"$HOME/.local/share"}
  config_home=${XDG_CONFIG_HOME:-"$HOME/.config"}
  for path in "$HOME" "$data_home" "$config_home"; do
    [[ $path == /* && ! $path =~ [[:cntrl:]] ]] || die 'HOME and XDG paths must be absolute, without control characters.'
  done
  install_dir=$data_home/opencode-web-ports
  launcher=$HOME/.local/bin/opencode-web-ports
  unit=$config_home/systemd/user/$unit_name
}

check_ours() {
  if exists "$install_dir"; then
    [[ -d $install_dir && ! -L $install_dir ]] || die 'Install directory is not ours (nothing changed).'
    for file in config.env run .installed; do
      if exists "$install_dir/$file"; then
        [[ -f $install_dir/$file && ! -L $install_dir/$file ]] || die "Unsafe installed $file (nothing changed)."
      fi
    done
    if [[ -f $install_dir/.installed ]]; then
      [[ $(cat "$install_dir/.installed") == "$marker" ]] || die 'Install marker is not ours (nothing changed).'
    fi
    if exists "$install_dir/app"; then
      [[ -d $install_dir/app && ! -L $install_dir/app && ! -L $install_dir/app/package.json ]] ||
        die 'Installed app is not ours (nothing changed).'
      node -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[1])); if(p.name!=="opencode-web-ports")process.exit(1)' \
        "$install_dir/app/package.json" 2>/dev/null || die 'Installed app is not ours (nothing changed).'
    fi
    # Adopt the previous archive installer only with both its app identity and its exact launcher link.
    if [[ ! -f $install_dir/.installed || $(cat "$install_dir/.installed") != "$marker" ]]; then
      [[ -f $install_dir/app/package.json && -f $install_dir/run && -L $launcher &&
         $(readlink -- "$launcher") == "$install_dir/run" ]] || die 'Install directory is not ours (nothing changed).'
    fi
  fi
  if exists "$launcher"; then
    [[ -L $launcher && $(readlink -- "$launcher") == "$install_dir/run" ]] || die 'Launcher is not ours (nothing changed).'
  fi
  if exists "$unit"; then
    [[ -f $install_dir/.installed && -f $unit && ! -L $unit ]] || die 'Service is not ours (nothing changed).'
    [[ $(head -n 1 "$unit") == "# $marker: $install_dir" ]] || die 'Service is not ours (nothing changed).'
  fi
  fragment=$(ctl show "$unit_name" --property=FragmentPath --value 2>/dev/null) || die 'Cannot inspect companion service.'
  [[ -z $fragment || $fragment == "$unit" ]] || die 'Another service uses the companion name (nothing changed).'
  [[ -z $fragment || -f $unit ]] || die 'Service is not ours (nothing changed).'
}

uninstall() {
  if [[ -f $unit ]]; then
    ctl stop "$unit_name" || die 'Could not stop the companion; nothing removed.'
    ctl disable "$unit_name" || die 'Could not disable the companion; nothing removed.'
    rm -- "$unit"
    ctl daemon-reload
  fi
  rm -f -- "$launcher" "$install_dir/run"
  if [[ -d $install_dir/app ]]; then rm -rf -- "$install_dir/app"; fi
  say 'OpenCode Web Ports is uninstalled. OpenCode itself was not changed.'
  say "Configuration remains in $install_dir/config.env; saved panel settings are also kept."
}

# Keep the previous files until startup succeeds. Never discard recovery files if rollback fails.
cleanup() {
  result=$?
  trap - EXIT
  if [[ ${transaction:-false} == true ]]; then
    say 'Startup failed; restoring the previous installation.' >&2
    if [[ $start_attempted == true ]] && ! ctl stop "$unit_name"; then
      say "Could not stop the new service. Recovery files kept at $stage" >&2
      exit 1
    fi
    if [[ $had_unit == false && $unit_changed == true ]]; then ctl disable "$unit_name" >/dev/null 2>&1 || true; fi
    for file in app run; do
      flag=${file}_changed
      [[ ${!flag} == true ]] || continue
      if exists "$install_dir/$file"; then mv -- "$install_dir/$file" "$stage/failed-$file"; fi
      if exists "$stage/previous-$file"; then
        mv -- "$stage/previous-$file" "$install_dir/$file" || { say "Recovery files kept at $stage" >&2; exit 1; }
      fi
    done
    if [[ $unit_changed == true ]]; then
      if [[ $had_unit == true ]]; then cp -- "$stage/previous-unit" "$unit"; else rm -f -- "$unit"; fi
    fi
    if [[ -n $config_backup ]]; then
      cp -- "$config_backup" "$install_dir/config.env" || { say "Config backup kept at $config_backup; recovery files kept at $stage" >&2; exit 1; }
    fi
    if [[ $had_config == false ]]; then rm -f -- "$install_dir/config.env"; fi
    if [[ $had_launcher == false ]]; then rm -f -- "$launcher"; fi
    if [[ $had_marker == false ]]; then rm -f -- "$install_dir/.installed"; fi
    if [[ $had_install == false ]]; then rmdir -- "$install_dir" 2>/dev/null || true; fi
    ctl daemon-reload || { say "Recovery files kept at $stage" >&2; exit 1; }
    if [[ $was_enabled == false && $had_unit == true ]]; then ctl disable "$unit_name"; fi
    if [[ $was_active == true ]]; then
      ctl start "$unit_name" || { say "Previous files restored; recovery files kept at $stage" >&2; exit 1; }
      checker=$stage/failed-app/scripts/install-ready.mjs
      [[ -f $checker ]] || checker=$stage/app/scripts/install-ready.mjs
      node "$checker" "$port" || { say "Previous files restored but not ready; recovery files kept at $stage" >&2; exit 1; }
    fi
    result=1
  fi
  rm -rf -- "$stage"
  exit "$result"
}

main() {
  if [[ ${1:-} == --help || ${1:-} == -h ]]; then
    say 'Usage: bash install.sh [vVERSION] | --uninstall'
    say 'Requires Linux, Node 24+, systemd user services, curl, GNU tar, ss and a running OpenCode.'
    return
  fi
  [[ $# -le 1 ]] || die 'Expected one release tag or --uninstall.'
  [[ $(uname -s) == Linux ]] || die 'Only Linux is supported.'
  [[ $EUID -ne 0 ]] || die 'Run as your normal OpenCode user, not root or sudo.'
  for command in node systemctl timeout flock readlink; do command -v "$command" >/dev/null || die "Missing prerequisite: $command"; done
  node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || die 'Node.js 24+ is required.'
  ctl show-environment >/dev/null 2>&1 || die 'A working systemd user session is required; nothing installed.'
  paths
  umask 077
  mkdir -p -- "$data_home"
  exec 9>>"$data_home/.opencode-web-ports.lock"
  flock -n 9 || die 'Another install/uninstall is running.'
  check_ours
  if [[ ${1:-} == --uninstall ]]; then uninstall; return; fi
  for command in curl tar sha256sum awk grep mktemp ss; do command -v "$command" >/dev/null || die "Missing prerequisite: $command"; done
  [[ $(tar --version) == *'GNU tar'* ]] || die 'GNU tar is required.'
  api=https://api.github.com/repos/$repo
  version=${1:-}
  if [[ -z $version ]]; then
    # Newest published release, prereleases included.
    version=$(fetch "$api/releases" | node -e '
      let text = ""; process.stdin.on("data", (c) => (text += c)).on("end", () => {
        const release = JSON.parse(text).find((r) => !r.draft); if (release) process.stdout.write(release.tag_name) })') ||
      die "Could not read releases from GitHub ($api)."
  fi
  [[ -n $version ]] || die 'No published release yet. Draft releases cannot be installed.'
  [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]] || die 'Invalid release tag.'
  fetch "$api/releases/tags/$version" | node -e '
    let text = ""; process.stdin.on("data", (c) => (text += c)).on("end", () => process.exit(JSON.parse(text).draft === false ? 0 : 1))' ||
    die "Release $version is not published (missing or still a draft)."

  stage=$(mktemp -d "$data_home/.opencode-web-ports-install.XXXXXXXX")
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir "$stage/assets"
  archive=$stage/assets/opencode-web-ports.tar.gz
  for asset in opencode-web-ports.tar.gz SHA256SUMS; do
    fetch -o "$stage/assets/$asset" "https://github.com/$repo/releases/download/$version/$asset" ||
      die "Could not download $asset for $version."
  done
  expected=$(awk '$2 == "opencode-web-ports.tar.gz" || $2 == "*opencode-web-ports.tar.gz" { print $1 }' "$stage/assets/SHA256SUMS")
  [[ $expected =~ ^[a-fA-F0-9]{64}$ ]] || die 'Expected exactly one SHA256SUMS entry for opencode-web-ports.tar.gz.'
  actual=$(sha256sum "$archive")
  [[ ${actual%% *} == "${expected,,}" ]] || die 'Archive checksum mismatch.'
  tar -tzf "$archive" >"$stage/members"
  while IFS= read -r member; do
    member=${member%/}
    case "$member" in app | app/*) ;; *) die 'Archive member is outside app/.' ;; esac
    case "/$member/" in *'/../'* | *'/./'* | *'//'*) die 'Unsafe archive path.' ;; esac
  done <"$stage/members"
  tar -tvzf "$archive" >"$stage/types"
  if grep -qv '^[-d]' "$stage/types"; then die 'Archive links and special files are not allowed.'; fi
  tar --extract --gzip --file "$archive" --directory "$stage" --no-same-owner --no-same-permissions --keep-old-files
  [[ -f $stage/app/frontend/index.html && -f $stage/app/src/server/main.mjs && -f $stage/app/install.sh &&
     -f $stage/app/scripts/install-config.mjs && -f $stage/app/scripts/install-ready.mjs ]] ||
    die 'Archive is missing the frontend, server or installer.'
  node -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[2])); if(p.name!=="opencode-web-ports" || p.version!==process.argv[1].slice(1))process.exit(1)' \
    "$version" "$stage/app/package.json" || die 'Archive name/version does not match the release tag.'

  opencode=$(command -v opencode || true)
  if [[ -z $opencode ]]; then
    for candidate in "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode"; do
      if [[ -x $candidate ]]; then opencode=$candidate; break; fi
    done
  fi
  legacy=false
  [[ -f $install_dir/.installed || ! -f $install_dir/app/package.json ]] || legacy=true
  port=$(node "$stage/app/scripts/install-config.mjs" "$install_dir/config.env" "$stage/config.env" "$opencode" "$legacy")
  node_bin=$(command -v node)
  {
    say '#!/usr/bin/env bash'
    say 'set -euo pipefail'
    say 'root=$(dirname "$(readlink -f -- "$0")")'
    printf 'node_bin=%q\n' "$node_bin"
    printf 'export XDG_DATA_HOME=%q XDG_CONFIG_HOME=%q\n' "$data_home" "$config_home"
    cat <<'LAUNCHER'
case ${1:-status} in
  run)
    unset OPENCODE_UPSTREAM OPENCODE_BIN WEBVIEW_PORT WEBVIEW_ALLOWED_PORTS WEBVIEW_HTTPS_TARGETS WEBVIEW_SETTINGS_FILE WEBVIEW_PUBLIC_URL WEBVIEW_APP_HOSTS
    exec "$node_bin" --env-file="$root/config.env" "$root/app/src/server/main.mjs" ;;
  status | restart | stop | start) exec systemctl --user "${1:-status}" opencode-web-ports.service ;;
  logs) exec journalctl --user -u opencode-web-ports.service -n "${2:-100}" --no-pager ;;
  uninstall) exec bash "$root/app/install.sh" --uninstall ;;
  *) echo 'Usage: opencode-web-ports [status|logs|restart|stop|start|run|uninstall]' >&2; exit 2 ;;
esac
LAUNCHER
  } >"$stage/run"
  chmod 700 "$stage/run"
  exec_start=$(node -e 'const quote=p=>`"${p.replace(/\\/g,"\\\\").replace(/"/g,"\\\"").replace(/%/g,"%%")}"`; process.stdout.write(`${quote(process.argv[1])} ${quote(process.argv[2])} run`)' "$BASH" "$install_dir/run")
  {
    say "# $marker: $install_dir"
    say '[Unit]'
    say 'Description=OpenCode Web Ports companion'
    say '[Service]'
    # Disable dollar expansion: the executable path and arguments are literal, not environment substitutions.
    say "ExecStart=:$exec_start"
    say 'Restart=on-failure'
    say 'RestartSec=2'
    say '[Install]'
    say 'WantedBy=default.target'
  } >"$stage/unit"

  had_unit=false; had_config=false; had_launcher=false; had_marker=false; had_install=false
  app_changed=false; run_changed=false; unit_changed=false; start_attempted=false
  config_backup=
  was_active=false; was_enabled=false
  [[ ! -f $unit ]] || had_unit=true
  [[ ! -f $install_dir/config.env ]] || had_config=true
  [[ ! -L $launcher ]] || had_launcher=true
  [[ ! -f $install_dir/.installed ]] || had_marker=true
  [[ ! -d $install_dir ]] || had_install=true
  transaction=true
  if [[ $had_unit == true ]]; then
    ctl is-active --quiet "$unit_name" && was_active=true
    ctl is-enabled --quiet "$unit_name" && was_enabled=true
    cp -- "$unit" "$stage/previous-unit"
    ctl stop "$unit_name" || die 'Could not stop the companion; nothing replaced.'
  fi
  [[ -z $(ss -Hltn "sport = :$port") ]] || die "Companion port $port is already in use; nothing replaced."
  mkdir -p -- "$install_dir" "$(dirname -- "$launcher")" "$(dirname -- "$unit")"
  for file in app run; do
    if exists "$install_dir/$file"; then mv -- "$install_dir/$file" "$stage/previous-$file"; fi
    printf -v "${file}_changed" true
    mv -- "$stage/$file" "$install_dir/$file"
  done
  if [[ $had_config == false ]]; then
    mv -- "$stage/config.env" "$install_dir/config.env"
  elif ! cmp -s -- "$stage/config.env" "$install_dir/config.env"; then
    backup=$(mktemp "$install_dir/config.env.before-discovery.XXXXXXXX")
    cp -- "$install_dir/config.env" "$backup"
    config_backup=$backup
    mv -- "$stage/config.env" "$install_dir/config.env"
    say "Previous configuration backed up to $config_backup."
  fi
  printf '%s\n' "$marker" >"$install_dir/.installed"
  mv -- "$stage/unit" "$unit"
  unit_changed=true
  if [[ $had_launcher == false ]]; then ln -s -- "$install_dir/run" "$launcher"; fi
  ctl daemon-reload
  ctl enable "$unit_name"
  start_attempted=true
  ctl start "$unit_name"
  ctl is-active --quiet "$unit_name" || die 'The companion did not start.'
  node "$install_dir/app/scripts/install-ready.mjs" "$port" || die 'The companion is not ready. See: opencode-web-ports logs'
  transaction=false

  say "Installed OpenCode Web Ports $version; running in the background at http://localhost:$port."
  username=$(id -un)
  if ! timeout 10 loginctl --no-ask-password enable-linger "$username" </dev/null >/dev/null 2>&1; then
    say 'Note: login policy may stop user services after logout; boot/logout persistence requires user lingering.'
  fi
  { read -r public_url; read -r app_hosts; } < <(node -e '
    const c = require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1], "utf8"))
    process.stdout.write(`${c.WEBVIEW_PUBLIC_URL ?? ""}\n${c.WEBVIEW_APP_HOSTS ?? ""}\n`)' "$install_dir/config.env")
  say ''
  if [[ -n $public_url ]]; then
    url=$public_url
    host=${public_url#https://}
    host=${host%%[:/]*}
    if [[ $app_hosts == sibling ]]; then
      parent=${host#*.}
      say "Public access: $public_url (apps open on *-$host)"
      say 'One-time setup outside this installer (see docs/public-access.md):'
      say "  1. DNS: point *.$parent at this server (DNS only, not proxied); once for all users."
      say "  2. Caddy with a wildcard certificate for *.$parent, routing $host and *-$host to 127.0.0.1:$port."
      say '     With the Debian/Ubuntu caddy package and Cloudflare DNS, a helper does all of step 2:'
      say "       sudo bash $install_dir/app/scripts/setup-caddy.sh --sibling $public_url $port"
    else
      say "Public access: $public_url (apps open on *.$host)"
      say 'One-time setup outside this installer (see docs/public-access.md):'
      say "  1. DNS: point $host and *.$host at this server (DNS only, not proxied)."
      say '  2. Reverse proxy with a wildcard certificate, for example in /etc/caddy/Caddyfile (needs root):'
      say "       $host, *.$host {"
      say '         tls { dns cloudflare {env.CF_API_TOKEN} }'
      say "         reverse_proxy 127.0.0.1:$port"
      say '       }'
      say '     With the Debian/Ubuntu caddy package and Cloudflare DNS, a helper does all of step 2:'
      say "       sudo bash $install_dir/app/scripts/setup-caddy.sh $public_url $port"
    fi
    say "Then open the sign-in link below on your phone, or scan its QR code. New link: opencode pair --url $url"
  else
    url=http://localhost:$port
    say 'Next steps:'
    say "  1. On your computer, forward the port:  ssh -N -L $port:127.0.0.1:$port $username@$(hostname)"
    say "  2. Open a one-time sign-in link in a Chromium-based browser. Make a new one any time with:"
    say "       opencode pair --url $url"
    say '     (plain "opencode pair" links to OpenCode itself, which has no Ports panel.)'
    say '  3. Open a session, open its side panel and choose Ports.'
  fi
  if [[ -n $opencode ]]; then
    say ''
    if ! timeout 20 "$opencode" pair --url "$url" </dev/null; then
      say "Pairing was not completed; retry: opencode pair --url $url"
    fi
  fi
}
main "$@"
