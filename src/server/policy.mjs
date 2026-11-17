// Port policy: which local ports may be opened, in which mode, and how a user's address input
// becomes a destination. Settings come from the environment defaults or the persisted settings file.
import { readFileSync } from "node:fs"
import { writeFile, rename } from "node:fs/promises"
import { randomBytes } from "node:crypto"

const dnsName = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i

/** Parses "443,3000-3010" into a Set of ports. Throws a user-facing message on bad input. */
export function parsePorts(text) {
  if (typeof text !== "string" || text.length > 4096) throw new Error("Enter ports or ranges, such as 443,3000-9000.")
  const ports = new Set()
  for (const part of text.split(",").map((value) => value.trim())) {
    if (!part) continue
    const match = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!match) throw new Error("Invalid port range: " + part)
    const first = Number(match[1])
    const last = Number(match[2] ?? match[1])
    if (first < 1 || last > 65535 || first > last) throw new Error("Ports must be between 1 and 65535.")
    for (let port = first; port <= last; port++) ports.add(port)
  }
  return ports
}

/** Parses "443:app.example,8443:dev.example" into { port: hostname }. Throws on bad input. */
export function parseHttpsTargets(text) {
  if (typeof text !== "string" || text.length > 4096) throw new Error("Invalid HTTPS targets.")
  const hosts = {}
  for (const entry of text.split(",").filter(Boolean)) {
    const [, port, host] = /^(\d+):(.*)$/.exec(entry) ?? []
    if (!port || !dnsName.test(host)) throw new Error("HTTPS targets use port:hostname.")
    hosts[port] = host
  }
  return hosts
}

/** Returns a clean settings object or throws a user-facing message. */
export function validateSettings(input) {
  if (!input || !["restricted", "trusted"].includes(input.mode)) throw new Error("Select restricted or trusted mode.")
  const settings = { mode: input.mode, ports: input.ports, httpsTargets: input.httpsTargets ?? "" }
  parsePorts(settings.ports)
  parseHttpsTargets(settings.httpsTargets)
  return settings
}

/**
 * `defaults` are environment strings, used until the settings file exists.
 * `deniedPorts()` lists ports that are never allowed (the OpenCode backend and this companion).
 */
export function createPolicy({ file, defaults, deniedPorts }) {
  let settings = validateSettings({
    mode: "restricted",
    ports: defaults.ports ?? "",
    httpsTargets: defaults.httpsTargets,
  })
  if (file) {
    try {
      settings = validateSettings(JSON.parse(readFileSync(file, "utf8")))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  let ports = parsePorts(settings.ports)
  let httpsHosts = parseHttpsTargets(settings.httpsTargets)

  return {
    get: () => ({ ...settings }),
    httpsHosts: () => httpsHosts,
    allows: (port) => Number.isInteger(port) && ports.has(port) && !deniedPorts().includes(port),

    /**
     * Turns `{ address }` ("8080", "8080/admin", "https://app.example/admin") or `{ port }` into
     * `{ port, protocol, hostname, path }`. The hostname never selects where we connect, only Host/SNI.
     */
    target(input) {
      const address = input.address == null ? String(input.port) : String(input.address).trim()
      const url = /^https?:\/\//i.test(address) ? new URL(address) : undefined
      const short = /^:?(\d+)(\/.*)?$/.exec(address)
      if (url && (url.username || url.password)) throw new Error("Credentials in target URLs are not supported.")
      const port = url ? Number(url.port || (url.protocol === "https:" ? 443 : 80)) : Number(short?.[1] ?? address)
      if (!this.allows(port)) throw new Error("Port is not allowed. Change Ports settings to enable it.")
      const protocol = url?.protocol ?? (httpsHosts[port] || port === 443 ? "https:" : "http:")
      const hostname = url?.hostname ?? httpsHosts[port] ?? "127.0.0.1"
      if (!dnsName.test(hostname)) throw new Error("Enter a DNS hostname or IPv4 address.")
      if (protocol === "https:" && hostname === "127.0.0.1")
        throw new Error("Enter the full HTTPS URL so the TLS hostname is known.")
      const path = url ? url.pathname + url.search + url.hash : (short?.[2] ?? "/")
      if (path.startsWith("//") || path.includes("\\")) throw new Error("Use a local path beginning with a single /.")
      const normalized = new URL(path, "http://app.invalid")
      return { port, protocol, hostname, path: normalized.pathname + normalized.search + normalized.hash }
    },

    /** Validates, atomically persists, then applies new settings. Callers revoke existing access. */
    async set(input) {
      const next = validateSettings(input)
      if (file) {
        const temporary = `${file}.${randomBytes(8).toString("hex")}`
        await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 })
        await rename(temporary, file)
      }
      settings = next
      ports = parsePorts(next.ports)
      httpsHosts = parseHttpsTargets(next.httpsTargets)
      return this.get()
    },
  }
}
