import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, writeFile, cp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout } from "node:timers/promises"
import { validateUpstream, resolveUpstream, backendReady } from "../src/server/upstream.mjs"

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${server.address().port}`
}

test("backend discovery accepts only credential-free loopback roots, never self-proxy URLs", async () => {
  assert.equal(validateUpstream("http://127.0.0.1:49374", 4097), "http://127.0.0.1:49374/")
  for (const url of [
    "not a URL",
    "http://dummy:secret@localhost",
    "https://localhost",
    "http://example.com",
    "http://localhost/path",
    "http://localhost/?q=1",
    "http://localhost/#hash",
    "http://127.0.0.1:4097",
  ]) {
    assert.throws(() => validateUpstream(url, 4097), /credential-free loopback/)
  }
  assert.equal(await resolveUpstream({ OPENCODE_UPSTREAM: "http://127.0.0.1:49374" }), "http://127.0.0.1:49374/")
  await assert.rejects(resolveUpstream({ OPENCODE_BIN: "/nonexistent/dummy-opencode" }), /Cannot discover/)
})

test("readiness accepts JSON 200/401, rejects errors, redirects and stalled replies", async (t) => {
  let status = 401,
    type = "application/json",
    stall = false
  const backend = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    if (stall) return
    res.writeHead(status, { "content-type": type, location: "http://127.0.0.1:1" })
    res.end("{}")
  })
  const url = await listen(backend)
  t.after(() => {
    backend.closeAllConnections()
    backend.close()
  })
  assert.equal(await backendReady(url), true)
  status = 200
  assert.equal(await backendReady(url), true)
  status = 500
  assert.equal(await backendReady(url), false)
  status = 302
  assert.equal(await backendReady(url), false)
  status = 200
  type = "text/html"
  assert.equal(await backendReady(url), false)
  stall = true
  const start = Date.now()
  assert.equal(await backendReady(url), false)
  assert.ok(Date.now() - start < 2500)
})

test("CLI follows service port changes, revokes old app links and recovers from missing discovery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ports-discovery-"))
  await mkdir(join(root, "frontend"))
  await writeFile(join(root, "frontend/index.html"), "dummy frontend")
  await cp(new URL("../src", import.meta.url), join(root, "src"), { recursive: true })
  // Resolve the one runtime dependency without copying any host services or credentials.
  const { symlink } = await import("node:fs/promises")
  await symlink(new URL("../node_modules", import.meta.url), join(root, "node_modules"))
  const command = join(root, "opencode")
  const statusFile = join(root, "service-url")
  await writeFile(command, `#!/bin/sh\n[ "$1 $2" = 'service status' ] || exit 1\ncat '${statusFile}'\n`, {
    mode: 0o700,
  })
  const backends = [1, 2].map((id) =>
    http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id }))
    }),
  )
  const urls = await Promise.all(backends.map(listen))
  const app = http.createServer((req, res) => res.end("app"))
  const appURL = await listen(app)
  const reserve = http.createServer()
  const base = await listen(reserve)
  await new Promise((resolve) => reserve.close(resolve))
  await writeFile(statusFile, urls[0])
  const child = spawn(process.execPath, [join(root, "src/server/main.mjs")], {
    env: {
      ...process.env,
      OPENCODE_UPSTREAM: "",
      OPENCODE_BIN: command,
      WEBVIEW_PORT: new URL(base).port,
      WEBVIEW_SETTINGS_FILE: join(root, "settings.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      output += data
    })
  t.after(async () => {
    child.kill("SIGTERM")
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
    for (const server of [...backends, app]) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    await rm(root, { recursive: true, force: true })
  })
  async function eventually(check) {
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      try {
        if (await check()) return
      } catch {}
      await setTimeout(100)
    }
    assert.fail(`Discovery did not converge: ${output}`)
  }
  await eventually(async () => (await (await fetch(base + "/api/info")).json()).id === 1)
  const settings = { mode: "restricted", ports: "1-65535", httpsTargets: "" }
  const saved = await fetch(base + "/__remote_webview/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(settings),
  })
  assert.equal(saved.status, 200)
  const opened = await fetch(base + "/__remote_webview/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: appURL }),
  })
  assert.equal(opened.status, 200)
  const ticket = new URL((await opened.json()).url)
  await writeFile(statusFile, urls[1])
  await eventually(async () => (await (await fetch(base + "/api/info")).json()).id === 2)
  const denied = await fetch(base + "/__remote_webview/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: urls[1] }),
  })
  assert.equal(denied.status, 403)
  const revokedStatus = await new Promise((resolve, reject) => {
    http
      .get(base + ticket.pathname, { headers: { host: ticket.host } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      .on("error", reject)
  })
  assert.equal(revokedStatus, 403)
  await writeFile(statusFile, "")
  await eventually(async () => {
    try {
      await fetch(base, { signal: AbortSignal.timeout(500) })
      return false
    } catch {
      return true
    }
  })
  await writeFile(statusFile, urls[0])
  await eventually(async () => (await (await fetch(base + "/api/info")).json()).id === 1)
})
