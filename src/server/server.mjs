// The companion HTTP server. It routes each request to one of:
//   1. an app transport, chosen by Host (restricted r*.wv.localhost or trusted p*.wv.localhost),
//   2. the Ports control API under /__remote_webview/ (requires a signed-in OpenCode caller),
//   3. the custom OpenCode frontend in ./frontend,
//   4. the existing OpenCode backend, passed through unchanged.
import http from "node:http"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { resolve, extname, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createPolicy } from "./policy.mjs"
import { createRestricted } from "./restricted.mjs"
import { createTrusted } from "./trusted.mjs"
import { createProxy } from "./transport.mjs"
import { discoverListeners, classifyListeners } from "./listeners.mjs"

const prefix = "/__remote_webview/"
// App links are only issued to callers using these hosts, because the browser must resolve
// *.wv.localhost to the same loopback port (directly or through one SSH forward).
const localHosts = ["127.0.0.1", "localhost", "[::1]", "opencode.wv.localhost"]
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
}
// Served at /sw.js so a stock frontend's cached service worker unregisters itself. No data is deleted.
const retireWorker =
  "self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil((async()=>{await self.clients.claim();await self.registration.unregister()})()));"

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(data))
}

// A missing Origin is allowed (same-origin GET, curl); a present one must match exactly, scheme included.
const sameOrigin = (req) => !req.headers.origin || req.headers.origin === "http://" + req.headers.host

/** Reads a JSON body up to `limit` characters. Returns undefined after answering 415/413 itself. */
async function readJSON(req, res, limit) {
  // A non-simple content type forces a CORS preflight, so other sites cannot post here.
  if (!req.headers["content-type"]?.startsWith("application/json"))
    return void json(res, 415, { error: "JSON required" })
  let text = ""
  for await (const chunk of req) {
    text += chunk
    if (text.length > limit) return void json(res, 413, { error: "Request too large" })
  }
  return JSON.parse(text)
}

/** Asks OpenCode whether the caller is signed in, forwarding only its Host and credentials. */
function openCodeAuth(upstream) {
  return (req) => {
    // OpenCode names its session cookie after the incoming Host's port, so keep that Host.
    // node:http is used because fetch() may replace the Host header.
    const headers = { host: req.headers.host }
    for (const key of ["cookie", "authorization"]) if (req.headers[key]) headers[key] = req.headers[key]
    return new Promise((resolve) => {
      const check = http.get(new URL("/api/info", upstream), { headers, timeout: 4000 }, (response) => {
        response.resume()
        resolve(response.statusCode === 200 && (response.headers["content-type"] ?? "").includes("application/json"))
      })
      check.on("timeout", () => {
        check.destroy()
        resolve(false)
      })
      check.on("error", () => resolve(false))
    })
  }
}

/**
 * Creates the companion server (not yet listening). `ports` and `httpsTargets` are the
 * environment defaults, in the same format as the settings UI. Call `server.shutdown()` to stop it.
 */
export function createWebview({
  upstream = "http://127.0.0.1:4096",
  ports,
  httpsTargets,
  settingsFile,
  authCheck,
  tokenTTL = 3600000,
  frontend = fileURLToPath(new URL("../../frontend", import.meta.url)),
} = {}) {
  const backend = new URL(upstream)
  if (
    backend.protocol !== "http:" ||
    backend.username ||
    backend.password ||
    !["127.0.0.1", "localhost", "[::1]"].includes(backend.hostname)
  ) {
    throw new Error("Upstream must be a credential-free loopback HTTP OpenCode server")
  }
  const reservedPorts = () => [Number(backend.port || 80), server.address()?.port]
  const policy = createPolicy({ file: settingsFile, defaults: { ports, httpsTargets }, deniedPorts: reservedPorts })
  const restricted = createRestricted({ policy, tokenTTL })
  const trusted = createTrusted({ policy, tokenTTL })
  const transports = [restricted, trusted]
  const authenticated = authCheck ?? openCodeAuth(backend)
  const passthrough = createProxy({ message: "OpenCode backend unavailable" })

  async function listeners(res) {
    let found
    try {
      found = await discoverListeners()
    } catch {
      return json(res, 503, {
        error: "Could not list listening ports. The ss command must be available on the server.",
      })
    }
    const reserved = reservedPorts()
    const entries = found.map((entry) => ({
      ...entry,
      allowed: policy.allows(entry.port),
      reserved: reserved.includes(entry.port),
    }))
    json(res, 200, { listeners: await classifyListeners(entries, policy.httpsHosts()), mode: policy.get().mode })
  }

  async function saveSettings(req, res) {
    const input = await readJSON(req, res, 16384)
    if (input === undefined) return
    let next
    try {
      next = await policy.set(input)
    } catch (error) {
      return json(res, 400, { error: error.message })
    }
    // Any policy change revokes every app link, session and WebSocket.
    for (const transport of transports) transport.revoke()
    json(res, 200, next)
  }

  async function openApp(req, res) {
    const input = await readJSON(req, res, 1024)
    if (input === undefined) return
    let destination
    try {
      destination = policy.target(input)
    } catch (error) {
      return json(res, 403, { error: error.message })
    }
    const base = new URL("http://" + req.headers.host)
    if (!localHosts.includes(base.hostname))
      return json(res, 409, { error: "App tabs require the localhost or SSH-forwarded OpenCode address." })
    const mode = policy.get().mode
    const url = (mode === "trusted" ? trusted : restricted).open(destination, base)
    json(res, 200, { url, mode })
  }

  async function control(req, res) {
    if (!(await authenticated(req))) return json(res, 401, { error: "Sign into OpenCode first" })
    if (!sameOrigin(req)) return json(res, 403, { error: "Origin denied" })
    const route = `${req.method} ${req.url.slice(prefix.length)}`
    if (route === "GET settings") return json(res, 200, policy.get())
    if (route === "GET listeners") return listeners(res)
    if (route === "POST settings") return saveSettings(req, res)
    if (route === "POST open") return openApp(req, res)
    json(res, 404, { error: "Not found" })
  }

  /** Serves a file from the frontend directory, falling back to index.html for page loads. Returns false if absent. */
  async function serveFrontend(req, res) {
    const root = resolve(frontend)
    let file = resolve(root, "." + decodeURIComponent(new URL(req.url, "http://localhost").pathname))
    if (file !== root && !file.startsWith(root + sep)) {
      json(res, 403, { error: "Invalid path" })
      return true
    }
    let info = await stat(file).catch(() => undefined)
    if (!info?.isFile() && (req.headers.accept ?? "").includes("text/html")) {
      file = resolve(root, "index.html")
      info = await stat(file).catch(() => undefined)
    }
    if (!info?.isFile()) return false
    res.writeHead(200, {
      "content-type": contentTypes[extname(file)] ?? "application/octet-stream",
      "content-length": info.size,
      "cache-control": "no-store",
    })
    if (req.method === "HEAD") {
      res.end()
      return true
    }
    const stream = createReadStream(file)
    stream.on("error", () => res.destroy())
    res.once("close", () => stream.destroy())
    stream.pipe(res)
    return true
  }

  const server = http.createServer(async (req, res) => {
    try {
      const transport = transports.find((value) => value.handles(req))
      if (transport) return transport.handle(req, res)
      // Sandboxed restricted apps have the opaque origin "null": keep them away from OpenCode.
      if (req.headers.origin === "null") return json(res, 403, { error: "App origin denied" })
      if (req.url.startsWith(prefix)) return await control(req, res)
      if (frontend && req.url === "/sw.js") {
        res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" })
        return res.end(retireWorker)
      }
      const isPage = ["GET", "HEAD"].includes(req.method) && !/^\/(api|auth)(\/|$)/.test(req.url)
      if (frontend && isPage && (await serveFrontend(req, res))) return
      if (!sameOrigin(req)) return json(res, 403, { error: "Origin denied" })
      passthrough.web(req, res, { target: upstream })
    } catch {
      if (!res.headersSent) json(res, 400, { error: "Invalid request" })
      else res.destroy()
    }
  })

  server.on("upgrade", (req, socket, head) => {
    try {
      const transport = transports.find((value) => value.handles(req))
      if (transport) return transport.upgrade(req, socket, head)
      if (!sameOrigin(req)) return socket.destroy()
      passthrough.ws(req, socket, head, { target: upstream })
    } catch {
      socket.destroy()
    }
  })

  const connections = new Set()
  server.on("connection", (socket) => {
    connections.add(socket)
    socket.once("close", () => connections.delete(socket))
  })
  server.shutdown = () =>
    new Promise((resolve) => {
      server.close(resolve)
      for (const socket of connections) socket.destroy()
      passthrough.close()
      for (const transport of transports) transport.close()
    })
  return server
}
