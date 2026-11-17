import test from "node:test"
import assert from "node:assert/strict"
import { parseListeners, discoverListeners, classifyListeners } from "../src/server/listeners.mjs"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"

test("listener inventory deduplicates IPv4/IPv6 and returns only process names and IDs", () => {
  const listeners = parseListeners(
    [
      'LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=42,fd=9))',
      'LISTEN 0 128 [::1]:8080 [::]:* users:(("node",pid=42,fd=10))',
      "LISTEN 0 4096 *:443 *:*",
      "LISTEN 0 128 192.0.2.1:9000 0.0.0.0:*",
      "LISTEN 0 128 [::1]:9001 [::]:*",
      "not a socket",
    ].join("\n"),
  )
  assert.deepEqual(
    listeners.map((entry) => entry.port),
    [443, 8080, 9000, 9001],
  )
  assert.deepEqual(listeners[1].processes, [{ name: "node", pid: 42 }])
  assert.deepEqual(listeners[1].addresses, ["127.0.0.1", "::1"])
  assert.equal(listeners[0].loopback, true)
  assert.equal(listeners[2].loopback, false)
  assert.equal(listeners[3].loopback, false)
})

test("the real server socket inventory is readable without active probes", async () => {
  const app = http.createServer((_req, res) => res.end())
  app.listen(0, "127.0.0.1")
  await once(app, "listening")
  try {
    const listeners = await discoverListeners()
    assert.ok(listeners.some((entry) => entry.port === app.address().port))
    assert.ok(listeners.every((entry) => entry.port > 0 && entry.port <= 65535))
  } finally {
    await new Promise((resolve) => app.close(resolve))
  }
})

test("OpenCode and demo ports without service evidence are not assumed to be web apps", async () => {
  const listeners = [4096, 18080].map((port) => ({ port, processes: [], loopback: true, reserved: false }))
  const classified = await classifyListeners(listeners)
  assert.deepEqual(
    classified.map((entry) => entry.web),
    ["other", "other"],
  )
})

test("HEAD classification has a total deadline even with trickling response headers", { timeout: 2500 }, async (t) => {
  const sockets = new Set()
  const app = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.write("HTTP/1.1 200 OK\r\nX-Slow: ")
    let ticks = 0
    const timer = setInterval(() => {
      if (++ticks > 40) clearInterval(timer)
      else socket.write(" ")
    }, 100)
    timer.unref()
    socket.once("close", () => {
      clearInterval(timer)
      sockets.delete(socket)
    })
  })
  t.after(
    () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        app.close(resolve)
      }),
  )
  app.listen(0, "127.0.0.1")
  await once(app, "listening")
  const [entry] = await classifyListeners([
    { port: app.address().port, processes: [{ name: "node" }], loopback: true, reserved: false },
  ])
  assert.equal(entry.web, "likely")
})

test("HTTP is verified with HEAD; known non-web and reserved ports stay in the other group", async () => {
  let count = 0
  const app = http.createServer((req, res) => {
    assert.equal(req.method, "HEAD")
    count++
    res.writeHead(204)
    res.end()
  })
  app.listen(0, "127.0.0.1")
  await once(app, "listening")
  try {
    const entry = {
      port: app.address().port,
      processes: [{ name: "node", pid: process.pid }],
      loopback: true,
      reserved: false,
    }
    const classified = await classifyListeners([entry, { ...entry, reserved: true }, { ...entry, port: 22 }])
    assert.equal(classified[0].web, "http")
    assert.equal(classified[1].web, "other")
    assert.equal(classified[2].web, "other")
    assert.equal(classified[2].service, "ssh")
    assert.equal(count, 1)
  } finally {
    await new Promise((resolve) => app.close(resolve))
  }
})
