import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { WebSocket, WebSocketServer } from "ws"
import { createWebview } from "../src/server/server.mjs"

const appCookies = [
  "app_session=dummy; Domain =wv.localhost; Path=/",
  "__wv_access=bad; Path=/",
  "opencode_session_4097=bad; Path=/",
]

async function fixture(t, tokenTTL = 10000) {
  const appPeers = []
  const appConnections = new Set()
  const app = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "set-cookie": appCookies, "clear-site-data": '"storage"' })
    res.end("dummy app")
  })
  const wss = new WebSocketServer({ noServer: true })
  app.on("connection", (socket) => {
    appConnections.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => appConnections.delete(socket))
  })
  wss.on("headers", (headers) => {
    headers.push(...appCookies.map((cookie) => "Set-Cookie: " + cookie), 'Clear-Site-Data: "storage"')
  })
  wss.on("connection", (socket) => {
    appPeers.push(socket)
    socket.on("message", (value) => socket.send(value))
  })
  app.on("upgrade", (req, socket, head) => {
    if (req.url === "/reject") {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nSet-Cookie: __wv_access=bad; Path=/\r\nClear-Site-Data: "storage"\r\nContent-Length: 0\r\n\r\n',
      )
      return
    }
    const upgrade = () => wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client, req))
    if (req.url === "/delay") {
      const timer = setTimeout(() => {
        app.emit("delayed-upgrade")
        if (!socket.destroyed) upgrade()
      }, 2000)
      timer.unref()
      // http.Server sockets are half-open after an upgrade; close on the gateway's FIN like a real app.
      socket.once("end", () => socket.destroy())
      socket.once("close", () => clearTimeout(timer))
      app.emit("pending-upgrade", socket)
    } else upgrade()
  })
  app.listen(0, "127.0.0.1")
  await once(app, "listening")
  const port = app.address().port
  const gateway = createWebview({
    upstream: "http://127.0.0.1:1",
    ports: String(port),
    frontend: false,
    tokenTTL,
    authCheck: (req) => req.headers.authorization === "Bearer dummy-operator",
  })
  gateway.listen(0, "127.0.0.1")
  await once(gateway, "listening")
  const base = `http://127.0.0.1:${gateway.address().port}`
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    for (const socket of appConnections) socket.destroy()
    wss.close()
    await gateway.shutdown()
    await new Promise((resolve) => {
      app.close(resolve)
      app.closeAllConnections()
    })
  })
  function request(path, { method = "GET", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(base + path, { method, headers }, (res) => {
        let text = ""
        res.on("data", (chunk) => {
          text += chunk
        })
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }))
        res.on("error", reject)
      })
      req.on("error", reject)
      req.end(body)
    })
  }
  const control = (path, data, extra = {}) =>
    request("/__remote_webview/" + path, {
      method: data ? "POST" : "GET",
      headers: { authorization: "Bearer dummy-operator", "content-type": "application/json", ...extra },
      body: data ? JSON.stringify(data) : undefined,
    })
  async function access(mode) {
    assert.equal((await control("settings", { mode, ports: String(port), httpsTargets: "" })).status, 200)
    const opened = await control("open", { port })
    assert.equal(opened.status, 200)
    const url = new URL(JSON.parse(opened.text).url, base)
    if (mode === "restricted") return { path: "/", headers: { host: url.host } }
    const connected = await request(url.pathname + url.search, { headers: { host: url.host } })
    assert.equal(connected.status, 303)
    return {
      path: "/",
      headers: { host: url.host, origin: url.origin, cookie: connected.headers["set-cookie"][0].split(";")[0] },
    }
  }
  async function connect(access, path = "") {
    const socket = new WebSocket(base.replace("http:", "ws:") + access.path + path, {
      headers: access.headers,
      handshakeTimeout: 1000,
    })
    t.after(() => socket.terminate())
    let response
    socket.on("upgrade", (value) => {
      response = value
    })
    await once(socket, "open")
    socket.on("error", () => {})
    return { socket, response, upstream: appPeers.at(-1) }
  }
  return { base, port, request, control, access, connect, app }
}

test("upstream URLs cannot supply credentials for anonymous callers", () => {
  assert.throws(() => createWebview({ upstream: "http://dummy:secret@127.0.0.1:4096" }), /credential-free/)
})

test(
  "malformed upgrades do not escape the request boundary; Origin compares scheme too",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    const socket = net.createConnection({ host: "127.0.0.1", port: new URL(f.base).port })
    t.after(() => socket.destroy())
    const closed = once(socket, "close")
    socket.on("data", () => {})
    socket.end("GET / HTTP/1.1\r\nHost: %\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
    await closed
    assert.equal((await f.control("settings")).status, 200)
    assert.equal(
      (
        await f.control(
          "settings",
          { mode: "restricted", ports: "", httpsTargets: "" },
          { origin: f.base.replace("http:", "https:") },
        )
      ).status,
      403,
    )
  },
)

for (const mode of ["restricted", "trusted"]) {
  test(
    `${mode}: HTTP and successful/failed WS responses share cookie/header isolation`,
    { timeout: 5000 },
    async (t) => {
      const f = await fixture(t)
      const access = await f.access(mode)
      const response = await f.request(access.path, { headers: access.headers })
      const expected = mode === "restricted" ? undefined : ["app_session=dummy; Path=/"]
      assert.deepEqual(response.headers["set-cookie"], expected)
      assert.equal(response.headers["clear-site-data"], undefined)
      const connected = await f.connect(access)
      assert.deepEqual(connected.response.headers["set-cookie"], expected)
      assert.equal(connected.response.headers["clear-site-data"], undefined)
      const reply = once(connected.socket, "message")
      connected.socket.send("dummy echo")
      assert.equal((await reply)[0].toString(), "dummy echo")
      const rejected = new WebSocket(f.base.replace("http:", "ws:") + access.path + "reject", {
        headers: access.headers,
        handshakeTimeout: 1000,
      })
      t.after(() => rejected.terminate())
      rejected.on("error", () => {})
      const failed = await new Promise((resolve, reject) => {
        rejected.once("error", reject)
        rejected.once("unexpected-response", (_req, res) => {
          res.resume()
          resolve(res)
          rejected.terminate()
        })
      })
      assert.equal(failed.statusCode, 403)
      assert.equal(failed.headers["set-cookie"], undefined)
      assert.equal(failed.headers["clear-site-data"], undefined)
      const closed = once(connected.socket, "close")
      const upstreamClosed = once(connected.upstream, "close")
      assert.equal((await f.control("settings", { mode, ports: "", httpsTargets: "" })).status, 200)
      await Promise.all([closed, upstreamClosed])
      assert.equal(
        (await f.request(access.path, { headers: access.headers })).status,
        mode === "restricted" ? 403 : 401,
      )
    },
  )

  test(`${mode}: established WebSockets close when their capability expires`, { timeout: 5000 }, async (t) => {
    const f = await fixture(t, 1000)
    const { socket, upstream } = await f.connect(await f.access(mode))
    const closed = once(socket, "close")
    const upstreamClosed = once(upstream, "close")
    const echo = once(socket, "message")
    socket.send("usable before expiry")
    assert.equal((await echo)[0].toString(), "usable before expiry")
    await Promise.all([closed, upstreamClosed])
    assert.equal(socket.readyState, WebSocket.CLOSED)
  })

  test(`${mode}: revocation cancels a pending app upgrade before its response`, { timeout: 5000 }, async (t) => {
    const f = await fixture(t)
    const access = await f.access(mode)
    const pending = once(f.app, "pending-upgrade")
    const client = new WebSocket(f.base.replace("http:", "ws:") + access.path + "delay", {
      headers: access.headers,
      handshakeTimeout: 3000,
    })
    client.on("error", () => {})
    t.after(() => client.terminate())
    // An error is expected when revocation destroys a handshake; observe closure, not error rejection.
    const clientClosed = new Promise((resolve) => client.once("close", resolve))
    const [remote] = await pending
    let delayedResponse = false
    f.app.once("delayed-upgrade", () => {
      delayedResponse = true
    })
    const remoteClosed = new Promise((resolve) => remote.once("close", resolve))
    assert.equal((await f.control("settings", { mode, ports: "", httpsTargets: "" })).status, 200)
    await Promise.all([clientClosed, remoteClosed])
    assert.equal(remote.destroyed, true)
    assert.equal(delayedResponse, false, "upstream must close before its delayed response, not during fixture cleanup")
  })
}

test("restricted ticket eviction closes its established WebSocket", { timeout: 10000 }, async (t) => {
  const f = await fixture(t, 60000)
  const { socket, upstream } = await f.connect(await f.access("restricted"))
  const closed = once(socket, "close")
  const upstreamClosed = once(upstream, "close")
  for (let i = 0; i < 100; i++) assert.equal((await f.control("open", { port: f.port })).status, 200)
  await Promise.all([closed, upstreamClosed])
})

test("static frontend serves files and the SPA fallback but never paths outside frontend/", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "webview-frontend-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "frontend"))
  await writeFile(join(root, "frontend/index.html"), "dummy index")
  await writeFile(join(root, "frontend/app.js"), "dummy js")
  await writeFile(join(root, "secret.txt"), "outside-marker")
  const gateway = createWebview({ upstream: "http://127.0.0.1:1", frontend: join(root, "frontend") })
  gateway.listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(() => gateway.shutdown())
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: gateway.address().port, path, headers }, (res) => {
          let text = ""
          res.on("data", (chunk) => (text += chunk))
          res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], text }))
        })
        .on("error", reject)
    })
  assert.deepEqual(await get("/app.js"), { status: 200, type: "text/javascript", text: "dummy js" })
  assert.equal((await get("/some/route", { accept: "text/html" })).text, "dummy index")
  for (const path of ["/..%2fsecret.txt", "/%2e%2e%2fsecret.txt", "/..%5csecret.txt"]) {
    const response = await get(path, { accept: "text/html" })
    assert.ok(!response.text.includes("outside-marker"), path)
  }
  assert.equal((await get("/..%2fsecret.txt")).status, 403)
})

test("OpenCode WebSockets pass through with Origin checks", { timeout: 5000 }, async (t) => {
  const backend = http.createServer()
  const wss = new WebSocketServer({ server: backend })
  wss.on("connection", (socket) => socket.on("message", (value) => socket.send("backend:" + value)))
  backend.listen(0, "127.0.0.1")
  await once(backend, "listening")
  const gateway = createWebview({ upstream: `http://127.0.0.1:${backend.address().port}`, frontend: false })
  gateway.listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    wss.close()
    await gateway.shutdown()
    await new Promise((resolve) => {
      backend.close(resolve)
      backend.closeAllConnections()
    })
  })
  const url = `ws://127.0.0.1:${gateway.address().port}/pty`
  const socket = new WebSocket(url, { origin: `http://127.0.0.1:${gateway.address().port}` })
  t.after(() => socket.terminate())
  await once(socket, "open")
  const reply = once(socket, "message")
  socket.send("ping")
  assert.equal((await reply)[0].toString(), "backend:ping")
  const foreign = new WebSocket(url, { origin: "http://evil.example" })
  t.after(() => foreign.terminate())
  const [error] = await once(foreign, "error")
  assert.match(error.message, /socket hang up|closed before/i)
})
