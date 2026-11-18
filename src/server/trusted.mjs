// Trusted mode: each app target gets its own p<port>-<hash> app host and runs unmodified,
// with its own cookies, storage, workers and WebSockets. Access is a one-time grant redeemed for a
// host-only HttpOnly session cookie. OpenCode credentials and the gateway cookie never reach the app.
import { createHash, randomBytes } from "node:crypto"
import { createProxy, createSocketTracker, createTargets, hostname, rewriteLocation } from "./transport.mjs"

const labelPattern = /^p\d+-[a-f0-9]{12}$/
const grantTTL = 60000

// The gateway session and OpenCode's port-scoped session cookies must never cross to or from an app.
const isProtectedCookie = (name) => /^(?:__Host-)?wv_access$|^__wv_access$|^opencode_session(?:_\d+)?$/i.test(name)

function protectCookies(headers, req) {
  delete headers["clear-site-data"]
  if (headers["set-cookie"])
    headers["set-cookie"] = headers["set-cookie"]
      .filter((cookie) => !isProtectedCookie(cookie.split("=", 1)[0].trim()))
      // Host-only cookies cannot leak to sibling app hosts.
      .map((cookie) => cookie.replace(/;\s*Domain\s*=[^;]*/gi, ""))
  rewriteLocation(headers, req.webviewTarget.origin, req.webviewOrigin)
}

export function createTrusted({ policy, tokenTTL, site }) {
  const externalOrigin = (req) => new URL(site.origin(req)).origin
  // Over https the gateway cookie gets the __Host- prefix: Secure, host-only, and not settable by sibling hosts.
  const accessCookie = (req) => (site.of(req)?.scheme === "https:" ? "__Host-wv_access" : "__wv_access")
  const origins = new Map()
  const grants = new Map()
  const sessions = new Map()
  const targets = createTargets()
  const sockets = createSocketTracker()
  const proxy = createProxy({ message: "Local app unavailable or TLS verification failed.", filter: protectCookies })

  function prepare(req, target) {
    req.webviewTarget = target
    req.webviewOrigin = externalOrigin(req)
    // The app is trusted with local access, so it sees a direct local request.
    for (const key of Object.keys(req.headers))
      if (key === "forwarded" || key === "x-real-ip" || key.startsWith("x-forwarded-")) delete req.headers[key]
    req.headers.cookie = (req.headers.cookie ?? "")
      .split(";")
      .filter((cookie) => !isProtectedCookie(cookie.trim().split("=")[0]))
      .join(";")
    req.headers.host = new URL(target.origin).host
    if (req.headers.origin === req.webviewOrigin) req.headers.origin = target.origin
    if (req.headers.referer?.startsWith(req.webviewOrigin + "/"))
      req.headers.referer = target.origin + req.headers.referer.slice(req.webviewOrigin.length)
  }

  /** Returns the target for a request carrying a live session for this host, or undefined. */
  function find(req) {
    const host = hostname(req)
    const target = origins.get(host)
    if (!target || policy.get().mode !== "trusted" || !policy.allows(target.port)) return
    const name = accessCookie(req)
    const token = (req.headers.cookie ?? "")
      .split(";")
      .map((value) => value.trim())
      .find((value) => value.startsWith(name + "="))
      ?.slice(name.length + 1)
    const session = sessions.get(token)
    if (session?.host === host && session.expires > Date.now()) return { ...target, expires: session.expires }
    sessions.delete(token)
  }

  /** Exchanges a one-time grant for a session cookie, then redirects to the requested path. */
  function redeem(req, res, code) {
    const host = hostname(req)
    const grant = grants.get(code)
    grants.delete(code)
    if (!grant || grant.host !== host || grant.expires <= Date.now() || policy.get().mode !== "trusted") {
      res.writeHead(403, { "content-type": "text/plain" })
      return res.end("This app link expired. Open it again from Ports.")
    }
    for (const [key, session] of sessions) if (session.expires < Date.now()) sessions.delete(key)
    const token = randomBytes(32).toString("hex")
    sessions.set(token, { host, expires: Date.now() + tokenTTL })
    const path = new URL(req.url, "http://localhost").searchParams.get("path") ?? "/"
    const safe = path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") ? path : "/"
    res.writeHead(303, {
      location: safe,
      "set-cookie": `${accessCookie(req)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(tokenTTL / 1000)}${
        accessCookie(req).startsWith("__Host-") ? "; Secure" : ""
      }`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    })
    res.end()
  }

  return {
    handles: (req) => labelPattern.test(site.appLabel(req) ?? ""),

    /** Issues a one-time grant for a policy destination and returns its connect URL on the caller's port. */
    open(destination, base, parent) {
      // Stable per target, so the app keeps its browser storage across grants.
      const key = `${destination.protocol}//${destination.hostname}:${destination.port}`
      const label = `p${destination.port}-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`
      const host = `${label}.${parent}`
      if (!origins.has(host)) origins.set(host, targets.get(destination))
      for (const [code, grant] of grants) if (grant.expires < Date.now()) grants.delete(code)
      const code = randomBytes(32).toString("hex")
      grants.set(code, { host, expires: Date.now() + grantTTL })
      const url = new URL(`/__wv_connect/${code}`, base)
      url.hostname = host
      url.searchParams.set("path", destination.path)
      return url.href
    },

    handle(req, res) {
      const code = /^\/__wv_connect\/([a-f0-9]{64})$/.exec(new URL(req.url, "http://localhost").pathname)?.[1]
      if (code) return redeem(req, res, code)
      const target = find(req)
      if (!target) {
        res.writeHead(401, { "content-type": "text/plain" })
        return res.end("Open this app from the OpenCode Ports panel.")
      }
      // The session cookie is SameSite=Lax; also refuse cross-site writes that carry it.
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin !== externalOrigin(req)) {
        res.writeHead(403, { "content-type": "text/plain" })
        return res.end("Cross-origin app request denied.")
      }
      prepare(req, target)
      proxy.web(req, res, target.options)
    },

    upgrade(req, socket, head) {
      const target = find(req)
      if (!target || req.headers.origin !== externalOrigin(req)) return socket.destroy()
      prepare(req, target)
      sockets.track(socket, target.expires)
      proxy.ws(req, socket, head, target.options)
    },

    revoke() {
      grants.clear()
      sessions.clear()
      sockets.closeAll()
    },

    close() {
      proxy.close()
      targets.close()
    },
  }
}
