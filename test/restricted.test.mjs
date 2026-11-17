import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { chromium } from "playwright"
import { WebSocketServer } from "ws"
import { createWebview } from "../src/server/server.mjs"

async function listen(server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return server.address().port
}
const close = (server) =>
  new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  })

// Node cannot resolve *.wv.localhost offline, so connect to 127.0.0.1 and send the URL's Host.
function request(url, { method = "GET", headers = {}, body } = {}) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const options = { host: "127.0.0.1", port: target.port, path: target.pathname + target.search, method }
    http
      .request({ ...options, headers: { host: target.host, ...headers } }, (res) => {
        let text = ""
        res.on("data", (chunk) => (text += chunk))
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
      })
      .on("error", reject)
      .end(body)
  })
}
const get = (url, headers) => request(url, { headers })

test("restricted mode: sandboxed per-ticket host, credential isolation and a real browser", async (t) => {
  const seen = []
  let gatewayPort
  const app = http.createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, headers: req.headers })
    if (req.url === "/data") {
      res.setHeader("content-type", "application/json")
      return res.end('{"message":"Remote API works"}')
    }
    if (req.url === "/style.css") {
      res.setHeader("content-type", "text/css")
      return res.end("h1{color:rgb(12, 34, 56)}")
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/nested/" })
      return res.end()
    }
    if (req.url === "/absolute-redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${app.address().port}/abs?x=1` })
      return res.end()
    }
    if (req.url === "/app.js") {
      res.setHeader("content-type", "text/javascript")
      return res.end(`
        const show = (id, text) => { document.getElementById(id).textContent = text }
        show("origin", self.origin)
        fetch("/data").then(r => r.json()).then(d => show("data", d.message))
        fetch(new URL("data", location)).then(r => r.json()).then(d => show("absolute", d.message))
        fetch("/data", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
          .then(r => show("post", "POST " + r.status))
        try { localStorage.length; show("storage", "UNSAFE") } catch { show("storage", "storage blocked") }
        fetch("http://127.0.0.1:${gatewayPort}/api/info").then(r => show("opencode", "UNSAFE " + r.status), () => show("opencode", "OpenCode blocked"))
        const ws = new WebSocket("ws://" + location.host + "/echo")
        ws.onopen = () => ws.send("socket works")
        ws.onmessage = e => { show("socket", e.data); ws.close() }
      `)
    }
    res.setHeader("content-type", "text/html")
    res.setHeader("set-cookie", "must-not-escape=1; Path=/")
    res.setHeader("content-security-policy", "default-src 'none'")
    res.end(`<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body>
      <h1>Remote app</h1><p id="origin"></p><p id="data"></p><p id="absolute"></p><p id="post"></p>
      <p id="storage"></p><p id="opencode"></p><p id="socket"></p>
      <button onclick="document.querySelector('h1').textContent='Interactive app works'">Click demo</button>
      <script type="module" src="/app.js"></script></body></html>`)
  })
  const wss = new WebSocketServer({ server: app })
  wss.on("connection", (socket) => socket.on("message", (data) => socket.send(data.toString())))
  const appPort = await listen(app)

  const upstreamSeen = []
  const upstream = http.createServer((req, res) => {
    upstreamSeen.push(req.headers)
    // Permissive CORS, so only the gateway's own denial can block the sandboxed app below.
    res.setHeader("access-control-allow-origin", "*")
    if (req.url === "/api/info") {
      res.setHeader("content-type", "application/json")
      res.statusCode = req.headers.cookie === "session=valid" ? 200 : 401
      return res.end("{}")
    }
    res.setHeader("content-type", "text/html")
    res.end("<!doctype html><html><head><title>OpenCode fixture</title></head><body><h1>OpenCode</h1></body></html>")
  })
  const upstreamPort = await listen(upstream)
  const gateway = createWebview({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    ports: String(appPort),
    frontend: false,
  })
  gatewayPort = await listen(gateway)
  t.after(async () => {
    wss.close()
    await gateway.shutdown()
    await Promise.all([close(upstream), close(app)])
  })
  const base = `http://localhost:${gatewayPort}`
  const control = (path, body, headers = {}) =>
    request(`${base}/__remote_webview/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie: "session=valid", "content-type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    })
  const open = async (address) => JSON.parse((await control("open", { address })).body).url

  await t.test("control API requires OpenCode sign-in, allowed ports and same origin", async () => {
    assert.throws(() => createWebview({ httpsTargets: "443:https://not-a-host/" }), /port:hostname/)
    assert.equal((await get(`${base}/__remote_webview/listeners`)).status, 401)
    assert.equal((await get(`${base}/__remote_webview/settings`)).status, 401)
    const inventory = JSON.parse((await control("listeners")).body)
    const listening = inventory.listeners.find((entry) => entry.port === appPort)
    assert.equal(listening.allowed, true)
    assert.equal(listening.loopback, true)
    assert.equal(listening.nonWeb, false)
    assert.equal((await control("open", { port: 22 })).status, 403)
    assert.equal((await control("open", { port: appPort }, { origin: "https://evil.example" })).status, 403)
    assert.equal((await control("open", { port: appPort }, { host: `myhost.example:${gatewayPort}` })).status, 409)
    const unknown = await get(`http://r${"0".repeat(32)}.wv.localhost:${gatewayPort}/`)
    assert.equal(unknown.status, 403)
    assert.equal((await get(`${base}/api/info`, { origin: "null", cookie: "session=valid" })).status, 403)
  })

  await t.test(
    "the app gets no browser credentials; responses are sandboxed; redirects stay on the app host",
    async () => {
      const url = await open(String(appPort))
      assert.match(new URL(url).hostname, /^r[a-f0-9]{32}\.wv\.localhost$/)
      const page = await get(url, {
        cookie: "session=valid",
        authorization: "Basic secret",
        "x-forwarded-for": "spoofed",
      })
      assert.equal(page.status, 200)
      assert.equal(page.headers["set-cookie"], undefined)
      assert.match(page.headers["content-security-policy"], /^sandbox allow-scripts allow-forms;/)
      assert.equal(page.headers["access-control-allow-origin"], "null")
      assert.ok(page.body.includes('src="/app.js"'), "HTML is not rewritten")
      const sent = seen.at(-1).headers
      assert.equal(sent.cookie, undefined)
      assert.equal(sent.authorization, undefined)
      assert.equal(sent.host, `127.0.0.1:${appPort}`)
      assert.notEqual(sent["x-forwarded-for"], "spoofed")
      const origin = new URL(url).origin
      assert.equal((await get(origin + "/redirect")).headers.location, origin + "/nested/")
      assert.equal((await get(origin + "/absolute-redirect")).headers.location, origin + "/abs?x=1")
      await get(origin + "/admin?tab=users")
      assert.equal(seen.at(-1).path, "/admin?tab=users")
    },
  )

  await t.test(
    "Chromium: modules, fetch, preflight and WebSocket work; storage and OpenCode stay out of reach",
    async () => {
      const browser = await chromium.launch()
      try {
        const context = await browser.newContext()
        await context.addCookies([{ name: "session", value: "valid", url: base }])
        const page = await context.newPage()
        const url = await open(`${appPort}/`)
        upstreamSeen.length = 0
        await page.goto(url)
        const expected = {
          origin: "null",
          data: "Remote API works",
          absolute: "Remote API works",
          post: "POST 200",
          storage: "storage blocked",
          opencode: "OpenCode blocked",
          socket: "socket works",
        }
        for (const [id, text] of Object.entries(expected))
          await page.locator(`#${id}`).filter({ hasText: text }).waitFor({ timeout: 5000 })
        assert.equal(await page.locator("h1").evaluate((el) => getComputedStyle(el).color), "rgb(12, 34, 56)")
        await page.getByRole("button", { name: "Click demo" }).click()
        await page.getByText("Interactive app works").waitFor()
        assert.ok(seen.some((entry) => entry.method === "POST" && entry.path === "/data"))
        assert.ok(seen.every((entry) => entry.headers.cookie === undefined))
        assert.deepEqual(upstreamSeen, [], "the sandboxed app must not reach the OpenCode backend")
        await context.close()
      } finally {
        await browser.close()
      }
    },
  )
})
