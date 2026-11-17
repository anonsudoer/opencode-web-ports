// Listener discovery for the Ports panel: list TCP listeners with `ss`, then guess which are web apps.
// Classification is a UI hint only; it never grants access (see policy.mjs).
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import http from "node:http"
import https from "node:https"

const exec = promisify(execFile)

/**
 * Parses `ss -H -ltnp` output into one entry per port: `{ port, addresses, processes, loopback }`.
 * `loopback` means the listener is reachable on 127.0.0.1, which is the only address we proxy to.
 */
export function parseListeners(text) {
  const ports = new Map()
  for (const line of text.split("\n")) {
    const match = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+(.*))?$/.exec(line.trim())
    const endpoint = match && /^(.*):(\d+)$/.exec(match[1])
    if (!endpoint) continue
    const port = Number(endpoint[2])
    if (port < 1 || port > 65535) continue
    const address = endpoint[1].replace(/^\[|\]$/g, "")
    const entry = ports.get(port) ?? { port, addresses: [], processes: [] }
    if (!entry.addresses.includes(address)) entry.addresses.push(address)
    for (const process of (match[2] ?? "").matchAll(/"([^"]+)",pid=(\d+)/g)) {
      const pid = Number(process[2])
      if (!entry.processes.some((value) => value.pid === pid)) entry.processes.push({ name: process[1], pid })
    }
    ports.set(port, entry)
  }
  return [...ports.values()]
    .sort((a, b) => a.port - b.port)
    .map((entry) => ({
      ...entry,
      loopback: entry.addresses.some((address) =>
        ["127.0.0.1", "0.0.0.0", "*", "::", "::ffff:127.0.0.1"].includes(address),
      ),
    }))
}

export async function discoverListeners() {
  // Listening sockets only: no active probing, process arguments, environment, or privilege escalation.
  const result = await exec("ss", ["-H", "-ltnp"], { timeout: 4000, maxBuffer: 1024 * 1024 })
  return parseListeners(result.stdout)
}

// Conventional service defaults guide probing, not port authorization or protocol proof.
const nonWebPorts = new Map([
  [22, "ssh"],
  [53, "dns"],
  [5037, "adb"],
  [5432, "postgres"],
  [6379, "redis"],
  [27017, "mongo"],
])
const webPorts = new Set([
  80, 443, 2019, 3000, 3001, 4000, 4173, 4200, 5000, 5001, 5173, 7000, 8000, 8001, 8080, 8081, 8443, 8888, 9000, 9001,
  9090,
])

// One credential-free HEAD request with a 700ms total deadline. Any response proves HTTP(S).
function probe(entry, hostname, secure) {
  return new Promise((resolve) => {
    const protocol = secure ? https : http
    const request = protocol.request(
      {
        hostname: "127.0.0.1",
        port: entry.port,
        path: "/",
        method: "HEAD",
        agent: false,
        signal: AbortSignal.timeout(700),
        ...(secure ? { ...(hostname !== "127.0.0.1" ? { servername: hostname } : {}), rejectUnauthorized: true } : {}),
        headers: { host: hostname + (entry.port === 443 ? "" : ":" + entry.port) },
      },
      (response) => {
        response.resume()
        resolve(secure ? "https" : "http")
        request.destroy()
      },
    )
    request.on("error", () => resolve("likely"))
    request.end()
  })
}

/**
 * Adds `web` ("http", "https", "likely" or "other"), `service` and `nonWeb` to each listener.
 * `hosts` maps ports to configured HTTPS hostnames, used as TLS SNI for probes.
 */
export async function classifyListeners(listeners, hosts = {}) {
  const result = listeners.map((entry) => {
    const names = entry.processes.map((process) => process.name).join(" ")
    const service = nonWebPorts.get(entry.port) ?? (/opencode/i.test(names) ? "opencode" : "tcp")
    const candidate =
      !entry.reserved &&
      entry.loopback &&
      !nonWebPorts.has(entry.port) &&
      (webPorts.has(entry.port) || /^(?:node|bun|deno|caddy|nginx|httpd|apache|python|uvicorn|gunicorn)/i.test(names))
    return { ...entry, web: candidate ? "likely" : "other", service, nonWeb: nonWebPorts.has(entry.port) }
  })
  // Only likely HTTP servers are probed, with a read-only HEAD, short timeout,
  // no credentials, bounded concurrency and a maximum of 16 probes per refresh.
  // Known SSH/database/DNS ports and reserved OpenCode listeners are never probed.
  const queue = result.filter((entry) => entry.web === "likely").slice(0, 16)
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const entry = queue.shift()
        const secure = !!hosts[entry.port] || entry.port === 443 || entry.port === 8443
        entry.web = await probe(entry, hosts[entry.port] ?? "127.0.0.1", secure)
      }
    }),
  )
  return result
}
