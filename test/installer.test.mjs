import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  symlink,
  readlink,
  stat,
  access,
  rm,
  copyFile,
  readdir,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify, parseEnv } from "node:util"

const exec = promisify(execFile)
const project = fileURLToPath(new URL("../", import.meta.url))
const installer = join(project, "install.sh")
const skip = process.getuid?.() === 0
const missing = (path) => assert.rejects(access(path))
async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return server.address().port
}

async function fixture(t, scenario = "ok") {
  const root = await mkdtemp(join(tmpdir(), "web-ports-installer-"))
  const home = join(root, "test home '$%")
  const bin = join(root, "tools")
  const assets = join(root, "assets")
  const app = join(root, "app")
  const installDir = join(home, "data root", "opencode-web-ports")
  const unit = join(home, ".config/systemd/user/opencode-web-ports.service")
  const launcher = join(home, ".local/bin/opencode-web-ports")
  for (const path of [home, bin, assets, join(app, "frontend"), join(app, "src/server"), join(app, "scripts")])
    await mkdir(path, { recursive: true })
  const backend = http.createServer((req, res) => {
    res.writeHead(401, { "content-type": "application/json" })
    res.end('{"error":"sign in"}')
  })
  const upstream = `http://127.0.0.1:${await listen(backend)}/`
  const reserve = http.createServer()
  const port = await listen(reserve)
  await new Promise((resolve) => reserve.close(resolve))
  await writeFile(join(root, "backend-url"), upstream)
  await writeFile(join(app, "frontend/index.html"), "dummy frontend")
  await writeFile(
    join(app, "src/server/main.mjs"),
    `
import http from 'node:http';
import {resolveUpstream} from './upstream.mjs';
await resolveUpstream();
const server=http.createServer((req,res)=>{
  if(req.url==='/' && !req.headers.accept?.includes('text/html')){
    res.writeHead(401,{'content-type':'application/json'});res.end('{}');return;
  }
  res.writeHead(req.url==='/api/info'?401:200,{'content-type':req.url==='/api/info'?'application/json':'text/html'});
  res.end(req.url==='/api/info'?'{}':'dummy frontend');
});
server.listen(Number(process.env.WEBVIEW_PORT),'127.0.0.1');
process.once('SIGTERM',()=>server.close());
`,
  )
  for (const path of [
    "install.sh",
    "src/server/upstream.mjs",
    "src/server/site.mjs",
    "scripts/install-config.mjs",
    "scripts/install-ready.mjs",
  ])
    await copyFile(join(project, path), join(app, path))
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({
      name: "opencode-web-ports",
      type: "module",
      version: scenario === "version" ? "9.9.9" : "0.1.0-alpha.1",
    }),
  )
  if (scenario === "link") await symlink(join(root, "outside"), join(app, "frontend/escape"))
  if (scenario === "outside") await writeFile(join(root, "extra.txt"), "outside app/")
  async function pack() {
    const archive = join(assets, "opencode-web-ports.tar.gz")
    await exec("tar", ["-czf", archive, "-C", root, ...(scenario === "outside" ? ["app", "extra.txt"] : ["app"])])
    const sum =
      scenario === "checksum"
        ? "0".repeat(64)
        : createHash("sha256")
            .update(await readFile(archive))
            .digest("hex")
    await writeFile(join(assets, "SHA256SUMS"), `${sum}  opencode-web-ports.tar.gz\n`)
  }
  await pack()
  // Fake curl: GitHub API and release downloads served from the fixture.
  await writeFile(
    join(bin, "curl"),
    `#!/usr/bin/env bash
set -eu
out=; url=
while [[ $# -gt 0 ]]; do
  case "$1" in -o) out=$2; shift 2 ;; https://*) url=$1; shift ;; *) shift ;; esac
done
[[ $url == https://api.github.com/repos/anonsudoer/* || $url == https://github.com/anonsudoer/* ]] || exit 22
case "$url" in
  */releases/tags/*) [[ "$INSTALL_CASE" == draft ]] && echo '{"draft":true}' || echo '{"draft":false}' ;;
  */releases) [[ "$INSTALL_CASE" == empty ]] && echo '[]' || echo '[{"tag_name":"v0.1.0-alpha.1","draft":false}]' ;;
  */releases/download/*) cp "$INSTALL_FIXTURE/assets/\${url##*/}" "$out" ;;
  *) exit 22 ;;
esac
`,
    { mode: 0o700 },
  )

  await writeFile(
    join(bin, "opencode"),
    `#!/usr/bin/env bash
set -eu
echo "$*" >> "$INSTALL_FIXTURE/opencode-calls"
case "$1 $2" in
  'service status') cat "$INSTALL_FIXTURE/backend-url" ;;
  'pair --url') [[ ! -f "$INSTALL_FIXTURE/fail-pair" ]] || exit 1; echo "$3/pair?code=dummy-fixture" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  await writeFile(join(bin, "loginctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 })
  await writeFile(
    join(bin, "systemctl"),
    `#!${process.execPath}
const fs=require('node:fs'),{spawn}=require('node:child_process');
const root=process.env.INSTALL_FIXTURE,args=process.argv.slice(3),command=args[0];
const pidFile=root+'/pid',unit=process.env.INSTALL_UNIT;
fs.appendFileSync(root+'/systemctl-calls',args.join(' ')+'\\n');
const exists=p=>fs.existsSync(p);
const pid=()=>Number(fs.readFileSync(pidFile,'utf8'));
const active=()=>{try{process.kill(pid(),0);return true}catch{return false}};
const remove=p=>fs.rmSync(p,{force:true});
(async()=>{
switch(command){
 case 'show-environment': process.exit(exists(root+'/no-systemd')?1:0);
 case 'show': console.log(exists(unit)?unit:''); break;
 case 'daemon-reload': break;
 case 'enable': fs.writeFileSync(root+'/enabled',''); break;
 case 'disable': remove(root+'/enabled'); break;
 case 'is-enabled': process.exit(exists(root+'/enabled')?0:1);
 case 'is-active': case 'status': process.exit(active()?0:3);
 case 'stop':
   if(exists(root+'/fail-stop'))process.exit(1);
   if(active()){
     process.kill(pid(),'SIGTERM');
     for(let n=0;n<500&&active();n++)await new Promise(r=>setTimeout(r,20));
     if(active())process.exit(1);
   }
   remove(pidFile); break;
 case 'restart': case 'start':
   if(exists(root+'/fail-start')){remove(root+'/fail-start');process.exit(1)}
   if(!active()){
     const child=spawn(process.env.INSTALL_DIR+'/run',['run'],{env:process.env,detached:true,stdio:'ignore'});
     fs.writeFileSync(pidFile,String(child.pid));child.unref();
   } break;
 default: process.exit(1);
}
})().catch(()=>process.exit(1));
`,
    { mode: 0o700 },
  )
  for (const tool of ["git", "npm"])
    await writeFile(join(bin, tool), `#!/bin/sh\ntouch "$INSTALL_FIXTURE/${tool}-ran"\nexit 1\n`, { mode: 0o700 })
  const env = {
    HOME: home,
    XDG_DATA_HOME: dirname(installDir),
    PATH: `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    INSTALL_FIXTURE: root,
    INSTALL_CASE: scenario,
    INSTALL_DIR: installDir,
    INSTALL_UNIT: unit,
    WEBVIEW_PORT: String(port),
  }
  t.after(async () => {
    await rm(join(root, "fail-stop"), { force: true })
    await exec(join(bin, "systemctl"), ["--user", "stop", "opencode-web-ports.service"], { env }).catch(() => {})
    await new Promise((resolve) => backend.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    home,
    env,
    app,
    installDir,
    unit,
    launcher,
    port,
    upstream,
    pack,
    run: (...args) => exec("bash", [installer, ...args], { env, timeout: 45000 }),
    helper: (...args) => exec(launcher, args, { env, timeout: 10000 }),
  }
}

test("installer refuses missing or draft releases", { skip }, async (t) => {
  for (const scenario of ["empty", "draft"]) {
    const f = await fixture(t, scenario)
    await assert.rejects(f.run(...(scenario === "draft" ? ["v0.1.0-alpha.1"] : [])), /[Dd]raft/)
    await missing(f.installDir)
  }
})

test("installer rejects checksums, links, outside members and wrong versions", { skip }, async (t) => {
  for (const [scenario, message] of Object.entries({
    checksum: /checksum mismatch/,
    link: /links and special files/,
    outside: /outside app\//,
    version: /does not match the release tag/,
  })) {
    const f = await fixture(t, scenario)
    await assert.rejects(f.run("v0.1.0-alpha.1"), message)
    await missing(f.installDir)
  }
})

test(
  "one command discovers, starts, upgrades preserving settings, and uninstalls only its files",
  { skip },
  async (t) => {
    const f = await fixture(t)
    const { stdout } = await f.run()
    assert.match(stdout, /running in the background/)
    assert.match(stdout, /dummy-fixture/)
    assert.match(stdout, /login policy may stop/)
    assert.equal(await readlink(f.launcher), join(f.installDir, "run"))
    await f.helper()
    const config = join(f.installDir, "config.env")
    assert.equal(parseEnv(await readFile(config, "utf8")).WEBVIEW_ALLOWED_PORTS, "1-65535")
    const original = (await readFile(config, "utf8")) + '# custom settings\nWEBVIEW_ALLOWED_PORTS="3000-3010"\n'
    await writeFile(config, original)
    assert.equal((await stat(config)).mode & 0o777, 0o600)
    assert.ok(!original.includes("OPENCODE_UPSTREAM="), "discovery must not pin the backend port")
    await writeFile(join(f.installDir, "unrelated.txt"), "keep me")
    await writeFile(join(f.app, "frontend/index.html"), "updated frontend")
    await f.pack()
    f.env.OPENCODE_UPSTREAM = "http://127.0.0.1:1/"
    f.env.WEBVIEW_PORT = "1"
    await f.run()
    assert.equal(await readFile(config, "utf8"), original)
    assert.equal(await readFile(join(f.installDir, "app/frontend/index.html"), "utf8"), "updated frontend")
    const unit = await readFile(f.unit, "utf8")
    assert.match(unit, /ExecStart=:"[^"]*bash" ".*\$%%\/data root\/opencode-web-ports\/run" run/)
    await mkdir(join(f.root, "runtime"), { mode: 0o700 })
    await exec("systemd-analyze", ["--user", "verify", f.unit], {
      env: { ...f.env, XDG_RUNTIME_DIR: join(f.root, "runtime") },
    })
    assert.ok(!(await readFile(join(f.root, "opencode-calls"), "utf8")).includes("service start"))
    for (const tool of ["git", "npm"]) await missing(join(f.root, `${tool}-ran`))
    await f.helper("uninstall")
    for (const path of [f.launcher, f.unit, join(f.installDir, "app")]) await missing(path)
    assert.equal(await readFile(config, "utf8"), original)
    assert.equal(await readFile(join(f.installDir, "unrelated.txt"), "utf8"), "keep me")
    await f.run("--uninstall")
    delete f.env.OPENCODE_UPSTREAM
    delete f.env.WEBVIEW_PORT
    await f.run()
    await f.helper()
  },
)

test("new installs preserve explicit narrow and empty allowed-port overrides", { skip }, async (t) => {
  for (const ports of ["8790", ""]) {
    const f = await fixture(t)
    f.env.WEBVIEW_ALLOWED_PORTS = ports
    await f.run()
    assert.equal(parseEnv(await readFile(join(f.installDir, "config.env"), "utf8")).WEBVIEW_ALLOWED_PORTS, ports)
    await f.helper()
  }
})

test("installer refuses foreign directories, units and linked config without changing them", { skip }, async (t) => {
  for (const scenario of ["directory", "unit", "config-link"]) {
    const f = await fixture(t)
    let protectedFile
    if (scenario === "directory") {
      await mkdir(f.installDir, { recursive: true })
      protectedFile = join(f.installDir, "keep.txt")
    } else if (scenario === "unit") {
      await mkdir(dirname(f.unit), { recursive: true })
      protectedFile = f.unit
    } else {
      await f.run()
      protectedFile = join(f.root, "outside-config")
      await rm(join(f.installDir, "config.env"))
      await symlink(protectedFile, join(f.installDir, "config.env"))
    }
    await writeFile(protectedFile, "do not change")
    await assert.rejects(f.run(), /not ours|Unsafe installed/)
    await assert.rejects(f.run("--uninstall"), /not ours|Unsafe installed/)
    assert.equal(await readFile(protectedFile, "utf8"), "do not change")
  }
})

test("failed service start rolls back the app, unit, launcher and config", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  const unit = await readFile(f.unit, "utf8")
  const config = await readFile(join(f.installDir, "config.env"), "utf8")
  await writeFile(join(f.app, "frontend/index.html"), "bad upgrade")
  await f.pack()
  await writeFile(join(f.root, "fail-start"), "")
  await assert.rejects(f.run())
  assert.equal(await readFile(join(f.installDir, "app/frontend/index.html"), "utf8"), "dummy frontend")
  assert.equal(await readFile(join(f.installDir, "config.env"), "utf8"), config)
  assert.equal(await readFile(f.unit, "utf8"), unit)
  await f.helper()
})

test("failed stop prevents both replacement and uninstall", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  await writeFile(join(f.root, "fail-stop"), "")
  await assert.rejects(f.run(), /Could not stop/)
  await assert.rejects(f.helper("uninstall"), /Could not stop/)
  await access(join(f.installDir, "app/frontend/index.html"))
  await access(f.unit)
  await access(f.launcher)
})

test("missing systemd or unavailable backend fails before installing", { skip }, async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.root, "no-systemd"), "")
  await assert.rejects(f.run(), /working systemd user session/)
  await missing(f.installDir)
  await rm(join(f.root, "no-systemd"))
  f.env.OPENCODE_UPSTREAM = "http://127.0.0.1:1"
  await assert.rejects(f.run(), /backend is unavailable/)
  await missing(f.installDir)
})

test("credentials and self-proxy ports are rejected without disclosing credentials", { skip }, async (t) => {
  const f = await fixture(t)
  f.env.OPENCODE_UPSTREAM = "http://dummy:private-marker@127.0.0.1:42001"
  await assert.rejects(f.run(), (error) => {
    assert.match(error.stderr, /credential-free loopback/)
    assert.ok(!error.stderr.includes("private-marker"))
    return true
  })
  f.env.OPENCODE_UPSTREAM = `http://127.0.0.1:${f.port}`
  await assert.rejects(f.run(), /different valid companion port/)
  await missing(f.installDir)
})

test("pairing failure is nonfatal and does not hide that sign-in is still needed", { skip }, async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.root, "fail-pair"), "")
  assert.match((await f.run()).stdout, /Pairing was not completed/)
  await f.helper()
})

test("a failed fresh start leaves no broken install and can be retried", { skip }, async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.root, "fail-start"), "")
  await assert.rejects(f.run())
  for (const path of [f.installDir, f.launcher, f.unit]) await missing(path)
  await f.run()
  await f.helper()
})

test("HTTP readiness failure restores the previous running app", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  const entry = join(f.app, "src/server/main.mjs")
  await writeFile(entry, (await readFile(entry, "utf8")).replace("?401:200", "?503:200"))
  await f.pack()
  await assert.rejects(f.run(), /companion is not ready/)
  await f.helper()
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/api/info`)).status, 401)
})

test("an explicit occupied port is refused without stopping the unrelated listener", { skip }, async (t) => {
  const f = await fixture(t)
  const occupied = http.createServer((req, res) => res.end("unrelated"))
  await new Promise((resolve) => occupied.listen(f.port, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => occupied.close(resolve)))
  await assert.rejects(f.run(), /already in use/)
  await missing(f.installDir)
  assert.equal(await (await fetch(`http://127.0.0.1:${f.port}`)).text(), "unrelated")
})

test("an occupied default port automatically selects a free one", { skip }, async (t) => {
  const f = await fixture(t)
  const occupied = http.createServer((req, res) => res.end("unrelated"))
  await new Promise((resolve, reject) => {
    occupied.once("error", reject)
    occupied.listen(4097, "127.0.0.1", resolve)
  })
  t.after(() => new Promise((resolve) => occupied.close(resolve)))
  delete f.env.WEBVIEW_PORT
  await f.run()
  const config = await readFile(join(f.installDir, "config.env"), "utf8")
  assert.ok(!config.includes('WEBVIEW_PORT="4097"'))
  assert.equal(await (await fetch("http://127.0.0.1:4097")).text(), "unrelated")
  await f.helper()
})

test(
  "a positively identified legacy install is adopted without rewriting fixed upstream settings",
  { skip },
  async (t) => {
    const f = await fixture(t)
    f.env.OPENCODE_UPSTREAM = f.upstream
    await f.run()
    await f.helper("stop")
    await rm(f.unit)
    await rm(join(f.installDir, ".installed"))
    const config = await readFile(join(f.installDir, "config.env"), "utf8")
    await f.run()
    assert.equal(await readFile(join(f.installDir, "config.env"), "utf8"), config)
    await f.helper()
  },
)

test("an unreachable legacy backend is migrated to discovery with an exact config backup", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  await f.helper("stop")
  await rm(f.unit)
  await rm(join(f.installDir, ".installed"))
  const config = join(f.installDir, "config.env")
  const original = `# legacy settings\nOPENCODE_UPSTREAM=http://127.0.0.1:1/\nWEBVIEW_PORT=${f.port}\nWEBVIEW_ALLOWED_PORTS="3000-3010"\nCUSTOM_VALUE="line one\nline two"\n`
  await writeFile(config, original)
  assert.match((await f.run()).stderr, /switching the legacy install to service discovery/)
  const migrated = await readFile(config, "utf8")
  assert.ok(migrated.startsWith(original), "keep every original setting and comment")
  assert.equal(parseEnv(migrated).OPENCODE_UPSTREAM, "")
  assert.equal(parseEnv(migrated).WEBVIEW_ALLOWED_PORTS, "3000-3010")
  assert.equal(parseEnv(migrated).CUSTOM_VALUE, "line one\nline two")
  assert.equal(
    (await exec(process.execPath, ["--env-file=" + config, "-p", "process.env.OPENCODE_UPSTREAM"], { env: f.env }))
      .stdout,
    "\n",
  )
  const backups = (await readdir(f.installDir)).filter((name) => name.startsWith("config.env.before-discovery."))
  assert.equal(backups.length, 1)
  const backup = join(f.installDir, backups[0])
  assert.equal(await readFile(backup, "utf8"), original)
  assert.equal((await stat(backup)).mode & 0o777, 0o600)
  await f.helper()
  await f.run()
  assert.equal(await readFile(config, "utf8"), migrated, "migration is not repeated")
  await f.helper("uninstall")
  assert.equal(await readFile(backup, "utf8"), original)
})

test("failed legacy migration startup restores the original config and keeps its backup", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  await f.helper("stop")
  await rm(f.unit)
  await rm(join(f.installDir, ".installed"))
  const config = join(f.installDir, "config.env")
  const original = `OPENCODE_UPSTREAM=http://127.0.0.1:1/\nWEBVIEW_PORT=${f.port}\n`
  await writeFile(config, original)
  await writeFile(join(f.root, "fail-start"), "")
  await assert.rejects(f.run())
  assert.equal(await readFile(config, "utf8"), original)
  const backups = (await readdir(f.installDir)).filter((name) => name.startsWith("config.env.before-discovery."))
  assert.equal(backups.length, 1)
  assert.equal(await readFile(join(f.installDir, backups[0]), "utf8"), original)
  await access(join(f.installDir, "app/frontend/index.html"))
  await missing(f.unit)
})

test("unavailable discovery never rewrites a stale legacy config or stops anything", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  await f.helper("stop")
  await rm(f.unit)
  await rm(join(f.installDir, ".installed"))
  const config = join(f.installDir, "config.env")
  const original = `OPENCODE_UPSTREAM=http://127.0.0.1:1/\nWEBVIEW_PORT=${f.port}\n`
  await writeFile(config, original)
  await writeFile(join(f.root, "backend-url"), "http://127.0.0.1:1/")
  const calls = await readFile(join(f.root, "systemctl-calls"), "utf8")
  await assert.rejects(f.run(), /backend is unavailable/)
  assert.equal(await readFile(config, "utf8"), original)
  assert.deepEqual(
    (await readdir(f.installDir)).filter((name) => name.startsWith("config.env.before-discovery.")),
    [],
  )
  const newCalls = (await readFile(join(f.root, "systemctl-calls"), "utf8")).slice(calls.length)
  assert.ok(!newCalls.includes("stop "))
})

test("an unavailable deliberately fixed backend on a managed install is not silently changed", { skip }, async (t) => {
  const f = await fixture(t)
  await f.run()
  const config = join(f.installDir, "config.env")
  const original = (await readFile(config, "utf8")) + "OPENCODE_UPSTREAM=http://127.0.0.1:1/\n"
  await writeFile(config, original)
  await assert.rejects(f.run(), /backend is unavailable/)
  assert.equal(await readFile(config, "utf8"), original)
  assert.deepEqual(
    (await readdir(f.installDir)).filter((name) => name.startsWith("config.env.before-discovery.")),
    [],
  )
  await f.helper()
})

test(
  "a public URL is validated, saved, printed with its proxy setup, and can be changed or removed",
  { skip },
  async (t) => {
    const f = await fixture(t)
    const config = join(f.installDir, "config.env")
    f.env.WEBVIEW_PUBLIC_URL = "http://opencode.example.test"
    await assert.rejects(f.run(), /WEBVIEW_PUBLIC_URL must look like/)
    await missing(f.installDir)

    f.env.WEBVIEW_PUBLIC_URL = "https://opencode.example.test"
    const { stdout } = await f.run()
    assert.equal(parseEnv(await readFile(config, "utf8")).WEBVIEW_PUBLIC_URL, "https://opencode.example.test")
    assert.match(
      stdout,
      /Public access: https:\/\/opencode\.example\.test \(apps open on \*\.opencode\.example\.test\)/,
    )
    assert.match(stdout, /opencode\.example\.test, \*\.opencode\.example\.test \{/)
    assert.match(stdout, /https:\/\/opencode\.example\.test\/pair\?code=dummy-fixture/)
    assert.doesNotMatch(stdout, /ssh -N -L/)

    f.env.WEBVIEW_PUBLIC_URL = "https://ports.example.test"
    await f.run()
    const changed = await readFile(config, "utf8")
    assert.equal(parseEnv(changed).WEBVIEW_PUBLIC_URL, "https://ports.example.test")
    assert.equal(changed.match(/^WEBVIEW_PUBLIC_URL=/gm).length, 1)

    // Sibling app hosts: an alias host is required, and the pair is checked together before anything changes.
    f.env.WEBVIEW_APP_HOSTS = "sibling"
    f.env.WEBVIEW_PUBLIC_URL = "https://my-k1.ports.example.test"
    await assert.rejects(f.run(), /WEBVIEW_APP_HOSTS=sibling/)
    assert.equal(parseEnv(await readFile(config, "utf8")).WEBVIEW_APP_HOSTS, undefined)
    f.env.WEBVIEW_PUBLIC_URL = "https://k1.ports.example.test"
    const sibling = await f.run()
    const saved = parseEnv(await readFile(config, "utf8"))
    assert.equal(saved.WEBVIEW_APP_HOSTS, "sibling")
    assert.equal(saved.WEBVIEW_PUBLIC_URL, "https://k1.ports.example.test")
    assert.match(sibling.stdout, /apps open on \*-k1\.ports\.example\.test/)
    assert.match(sibling.stdout, /setup-caddy\.sh --sibling https:\/\/k1\.ports\.example\.test \d+/)
    f.env.WEBVIEW_APP_HOSTS = ""

    f.env.WEBVIEW_PUBLIC_URL = ""
    assert.match((await f.run()).stdout, /ssh -N -L/)
    const removed = parseEnv(await readFile(config, "utf8"))
    assert.equal(removed.WEBVIEW_PUBLIC_URL, undefined)
    assert.equal(removed.WEBVIEW_APP_HOSTS, undefined)
  },
)
