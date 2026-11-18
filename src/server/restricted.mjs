// Restricted mode: each ticket gets its own r<ticket> app host (r<ticket>.wv.localhost, or under the public URL). Responses carry a CSP
// sandbox, so app scripts run in an opaque origin with no cookies, storage, or access to OpenCode.
// The ticket in the hostname is the only credential; nothing from the browser reaches the app.
import { randomBytes } from "node:crypto"
import { createProxy, createSocketTracker, createTargets, rewriteLocation } from "./transport.mjs"

const labelPattern = /^r([a-f0-9]{32})$/
const maxTickets = 100
const sandbox = "sandbox allow-scripts allow-forms; worker-src 'none'; frame-src 'none'; object-src 'none'"
// Browser credentials and caller-supplied proxy headers never reach the app.
const strippedHeaders = ["cookie", "authorization", "proxy-authorization", "forwarded", "origin", "referer"]

function sandboxHeaders(headers, req) {
  const removed = [
    "set-cookie",
    "clear-site-data",
    "access-control-allow-credentials",
    "content-security-policy-report-only",
  ]
  for (const name of removed) delete headers[name]
  // Replaces the app's own CSP.
  headers["content-security-policy"] = sandbox
  headers["referrer-policy"] = "no-referrer"
  headers["cache-control"] = "no-store"
  // Sandboxed pages have the opaque origin "null"; their fetches to their own host are cross-origin.
  headers["access-control-allow-origin"] = "null"
  rewriteLocation(headers, req.webviewTarget.origin, req.webviewOrigin)
}

export function createRestricted({ policy, tokenTTL, site }) {
  const tickets = new Map()
  const targets = createTargets()
  const sockets = createSocketTracker()
  const proxy = createProxy({ message: "Local app unavailable or TLS verification failed.", filter: sandboxHeaders })

  function revokeTicket(id) {
    tickets.delete(id)
    sockets.close(id)
  }

  function find(req) {
    const id = labelPattern.exec(site.appLabel(req) ?? "")?.[1]
    const ticket = tickets.get(id)
    if (ticket && ticket.expires > Date.now()) return policy.allows(ticket.port) ? { ...ticket, id } : undefined
    if (ticket) revokeTicket(id)
  }

  function prepare(req, ticket) {
    req.webviewTarget = ticket
    req.webviewOrigin = site.origin(req)
    for (const key of Object.keys(req.headers))
      if (strippedHeaders.includes(key) || key.startsWith("x-forwarded-")) delete req.headers[key]
    req.headers.host = new URL(ticket.origin).host
    // Loopback apps may grant implicit admin to local callers; mark the request as forwarded.
    req.headers["x-forwarded-for"] = req.socket.remoteAddress ?? "unknown"
    req.headers["x-forwarded-proto"] = ticket.protocol.slice(0, -1)
  }

  return {
    handles: (req) => labelPattern.test(site.appLabel(req) ?? ""),

    /** Issues a ticket and returns its app URL: the caller's UI origin with an r<ticket> label prepended. */
    open(destination, base, parent) {
      for (const [id, ticket] of tickets) if (ticket.expires <= Date.now()) revokeTicket(id)
      if (tickets.size >= maxTickets) revokeTicket(tickets.keys().next().value)
      const id = randomBytes(16).toString("hex")
      tickets.set(id, { ...targets.get(destination), expires: Date.now() + tokenTTL })
      const url = new URL(destination.path, base)
      url.hostname = `r${id}.${parent}`
      return url.href
    },

    handle(req, res) {
      const ticket = find(req)
      if (!ticket) {
        res.writeHead(403, { "content-type": "text/plain" })
        return res.end("This app link expired or was revoked. Open it again from Ports.")
      }
      // Answer CORS preflights from the sandboxed page here, without involving the app.
      if (req.method === "OPTIONS" && req.headers.origin === "null") {
        res.writeHead(204, {
          "access-control-allow-origin": "null",
          "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type",
          "cache-control": "no-store",
        })
        return res.end()
      }
      prepare(req, ticket)
      proxy.web(req, res, ticket.options)
    },

    upgrade(req, socket, head) {
      const ticket = find(req)
      if (!ticket) return socket.destroy()
      prepare(req, ticket)
      sockets.track(socket, ticket.expires, ticket.id)
      proxy.ws(req, socket, head, ticket.options)
    },

    revoke() {
      tickets.clear()
      sockets.closeAll()
    },

    close() {
      proxy.close()
      targets.close()
    },
  }
}
