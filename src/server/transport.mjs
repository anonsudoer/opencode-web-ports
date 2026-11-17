// Shared plumbing for the restricted and trusted app transports: one proxy factory that filters
// HTTP and WebSocket responses identically, capability-bound socket lifetimes, and HTTPS agents.
import https from "node:https"
import httpProxy from "http-proxy"

/**
 * Creates an http-proxy server. `filter(headers, req)` edits every app response header set:
 * normal HTTP responses, successful WebSocket upgrades, and refused upgrades.
 */
export function createProxy({ message, filter }) {
  const proxy = httpProxy.createProxyServer({ ws: true })
  proxy.on("proxyRes", (response, req, res) => {
    // Stop reading from the app as soon as the browser goes away.
    res.once("close", () => response.destroy())
    filter?.(response.headers, req)
  })
  // http-proxy does not emit proxyRes for WebSocket replies, so filter them on the outgoing request.
  proxy.on("proxyReqWs", (request, req, socket) => {
    bindWebSocketLifetime(request, socket)
    if (!filter) return
    request.prependListener("upgrade", (response) => filter(response.headers, req))
    request.prependListener("response", (response) => filter(response.headers, req))
  })
  proxy.on("error", (_error, _req, res) => {
    // `res` is a ServerResponse for HTTP and a raw socket for WebSockets.
    if (res?.writeHead && !res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" })
      res.end(message)
    } else res?.destroy()
  })
  return proxy
}

/**
 * Ties the app side of a WebSocket to the browser side: when the browser socket closes, the pending
 * upgrade request and any established app socket are destroyed too. http-proxy does not do this.
 */
export function bindWebSocketLifetime(request, downstream) {
  let remote
  function attach(value) {
    remote = value
    if (downstream.destroyed) value.destroy()
  }
  const cancel = () => {
    request.destroy()
    remote?.destroy()
  }
  downstream.once("close", cancel)
  request.prependListener("response", attach)
  request.prependListener("upgrade", (_response, socket) => attach(socket))
  if (downstream.destroyed) cancel()
}

/** Tracks browser WebSockets so they close when their capability expires or is revoked. */
export function createSocketTracker() {
  const sockets = new Map()
  return {
    track(socket, expires, owner) {
      sockets.set(socket, owner)
      const timer = setTimeout(() => socket.destroy(), Math.max(0, expires - Date.now()))
      timer.unref()
      socket.once("close", () => {
        clearTimeout(timer)
        sockets.delete(socket)
      })
    },
    close(owner) {
      for (const [socket, value] of sockets) if (value === owner) socket.destroy()
    },
    closeAll() {
      for (const socket of sockets.keys()) socket.destroy()
    },
  }
}

/**
 * Turns a policy destination into a proxy target. Connections always go to 127.0.0.1; the
 * hostname only selects Host and TLS SNI. HTTPS certificates are always verified.
 */
export function createTargets() {
  const agents = new Map()
  return {
    get(destination) {
      const origin = new URL(`${destination.protocol}//${destination.hostname}:${destination.port}`).origin
      if (destination.protocol === "https:" && !agents.has(origin))
        agents.set(origin, new https.Agent({ servername: destination.hostname, rejectUnauthorized: true }))
      const target = `${destination.protocol}//127.0.0.1:${destination.port}`
      return { ...destination, origin, options: { target, agent: agents.get(origin), secure: true } }
    },
    close() {
      for (const agent of agents.values()) agent.destroy()
    },
  }
}

/** Points redirects to the app's own origin at the external app origin the browser uses. */
export function rewriteLocation(headers, targetOrigin, externalOrigin) {
  if (!headers.location) return
  const location = URL.parse(headers.location, targetOrigin)
  if (location?.origin === targetOrigin)
    headers.location = externalOrigin + location.pathname + location.search + location.hash
}

/** Lowercase hostname from the Host header. Throws on a malformed Host. */
export const hostname = (req) => new URL("http://" + req.headers.host).hostname
