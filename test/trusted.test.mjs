import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { chromium } from "playwright"
import { WebSocketServer } from "ws"
import { createWebview } from "../src/server/server.mjs"

test("trusted origins: cookies, bearer auth, CSRF, modules, workers, websocket and isolation", async () => {
  const app = http.createServer((req, res) => {
    if (req.url === "/api/check") {
      res.setHeader("content-type", "application/json")
      return res.end(
        JSON.stringify({
          cookie: req.headers.cookie,
          authorization: req.headers.authorization,
          origin: req.headers.origin,
          forwarded: req.headers["x-forwarded-for"] ?? null,
        }),
      )
    }
    if (req.url === "/app.js") {
      res.setHeader("content-type", "text/javascript")
      return res.end("document.querySelector('h1').textContent='Trusted app module loaded'")
    }
    if (req.url === "/sw.js") {
      res.setHeader("content-type", "text/javascript")
      return res.end(
        "self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(new URL(e.request.url).pathname==='/worker-check')e.respondWith(new Response('Worker works'))})",
      )
    }
    res.setHeader("content-type", "text/html")
    res.setHeader("set-cookie", [
      "target_session=target-value; Path=/; HttpOnly; SameSite=Strict",
      "target_secure=secure-value; Path=/; HttpOnly; Secure; SameSite=Strict",
    ])
    res.end(
      '<!doctype html><html><head><title>Trusted fixture</title></head><body><h1>Loading</h1><script type="module" src="/app.js"></script></body></html>',
    )
  })
  const websocket = new WebSocketServer({ server: app })
  websocket.on("connection", (socket) => socket.on("message", (message) => socket.send(message.toString())))
  app.listen(0, "127.0.0.1")
  await once(app, "listening")
  const port = app.address().port
  const upstream = http.createServer((req, res) => {
    if (req.url === "/api/info") {
      res.setHeader("content-type", "application/json")
      res.statusCode = req.headers.cookie === "session=valid" ? 200 : 401
      return res.end("{}")
    }
    res.setHeader("content-type", "text/html")
    res.end("<!doctype html><html><body><h1>OpenCode fixture</h1></body></html>")
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  const gateway = createWebview({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    ports: String(port),
    frontend: false,
  })
  gateway.listen(0, "127.0.0.1")
  await once(gateway, "listening")
  const base = `http://opencode.wv.localhost:${gateway.address().port}`
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext()
    await context.addCookies([{ name: "session", value: "valid", url: base }])
    const page = await context.newPage()
    await page.goto(base)
    const saved = await page.evaluate(async (port) => {
      const response = await fetch("/__remote_webview/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "trusted", ports: `${port},3000-3002`, httpsTargets: "" }),
      })
      return { status: response.status, body: await response.json() }
    }, port)
    assert.equal(saved.status, 200)
    assert.equal(saved.body.mode, "trusted")
    const result = await page.evaluate(async (port) => {
      const response = await fetch("/__remote_webview/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ port }),
      })
      return { status: response.status, body: await response.json() }
    }, port)
    assert.equal(result.status, 200)
    assert.equal(result.body.mode, "trusted")
    await page.evaluate((url) => {
      const frame = document.createElement("iframe")
      frame.src = url
      frame.title = "Trusted preview"
      frame.style = "width:100%;height:600px"
      document.body.append(frame)
    }, result.body.url)
    const frame = page.frameLocator("iframe")
    await frame.getByRole("heading", { name: "Trusted app module loaded" }).waitFor()
    const observed = await frame.locator("body").evaluate(async () => {
      const response = await fetch("/api/check", { method: "POST", headers: { authorization: "Bearer target-only" } })
      let isolated = false
      try {
        parent.document.body
      } catch {
        isolated = true
      }
      return { status: response.status, data: await response.json(), isolated }
    })
    assert.equal(observed.status, 200)
    assert.ok(observed.data.cookie.includes("target_session=target-value"))
    assert.ok(observed.data.cookie.includes("target_secure=secure-value"))
    assert.ok(!observed.data.cookie.includes("__wv_access"))
    assert.ok(!observed.data.cookie.includes("session=valid"))
    assert.equal(observed.data.authorization, "Bearer target-only")
    assert.equal(observed.data.origin, `http://127.0.0.1:${port}`)
    assert.equal(observed.data.forwarded, null)
    assert.equal(observed.isolated, true)
    const worker = await frame.locator("body").evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js")
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller)
        await new Promise((resolve) =>
          navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }),
        )
      return await (await fetch("/worker-check")).text()
    })
    assert.equal(worker, "Worker works")
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null)
    const echoed = await frame.locator("body").evaluate(
      () =>
        new Promise((resolve, reject) => {
          const socket = new WebSocket(`ws://${location.host}/socket`)
          socket.onopen = () => socket.send("socket works")
          socket.onmessage = (event) => {
            resolve(event.data)
            socket.close()
          }
          socket.onerror = reject
        }),
    )
    assert.equal(echoed, "socket works")
    const unauthorized = await browser.newContext()
    // Navigate with Chromium: it resolves *.localhost itself, unlike Node's resolver in an offline sandbox.
    const blocked = await (await unauthorized.newPage()).goto(new URL("/", result.body.url).href)
    assert.equal(blocked.status(), 401)
    await unauthorized.close()
    const hidden = await page.evaluate(
      async (port) =>
        (
          await fetch("/__remote_webview/open", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ port }),
          })
        ).status,
      upstream.address().port,
    )
    assert.equal(hidden, 403)
    await context.close()
  } finally {
    await browser.close()
    websocket.close()
    await gateway.shutdown()
    await Promise.all(
      [app, upstream].map(
        (server) =>
          new Promise((resolve) => {
            server.close(resolve)
            server.closeAllConnections()
          }),
      ),
    )
  }
})
