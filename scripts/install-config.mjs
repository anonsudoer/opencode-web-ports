// Prepare and validate configuration before the installer stops or replaces anything.
import { readFile, writeFile } from "node:fs/promises"
import { parseEnv } from "node:util"
import { createServer } from "node:net"
import { resolveUpstream, backendReady } from "../src/server/upstream.mjs"
import { parsePublicUrl } from "../src/server/site.mjs"

const [existing, destination, opencode, legacy] = process.argv.slice(2)
const source = await readFile(existing, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error
})
const config =
  source === undefined
    ? {
        WEBVIEW_PORT: process.env.WEBVIEW_PORT || "4097",
        WEBVIEW_ALLOWED_PORTS: process.env.WEBVIEW_ALLOWED_PORTS ?? "1-65535",
        ...(opencode ? { OPENCODE_BIN: opencode } : {}),
        ...Object.fromEntries(
          ["OPENCODE_UPSTREAM", "WEBVIEW_HTTPS_TARGETS", "WEBVIEW_SETTINGS_FILE", "XDG_STATE_HOME"]
            .filter((key) => process.env[key])
            .map((key) => [key, process.env[key]]),
        ),
      }
    : parseEnv(source)
let port = Number(config.WEBVIEW_PORT ?? 4097)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("WEBVIEW_PORT must be between 1 and 65535.")
if (source === undefined && !process.env.WEBVIEW_PORT) {
  async function available(preferred) {
    const socket = createServer()
    await new Promise((resolve, reject) => {
      socket.once("error", reject)
      socket.listen(preferred, "127.0.0.1", resolve)
    })
    const selected = socket.address().port
    await new Promise((resolve) => socket.close(resolve))
    return selected
  }
  port = await available(4097).catch(() => available(0))
  config.WEBVIEW_PORT = String(port)
}
const env = { ...process.env, OPENCODE_UPSTREAM: "", ...config, WEBVIEW_PORT: String(port) }
const upstream = await resolveUpstream(env)
let migrate = false
if (!(await backendReady(upstream))) {
  // The original installer pinned a backend URL; recover stale legacy installs without changing healthy overrides.
  if (legacy !== "true" || source === undefined || !config.OPENCODE_UPSTREAM || !opencode)
    throw new Error(`OpenCode backend is unavailable at ${upstream}; nothing replaced.`)
  const discovered = await resolveUpstream({ ...env, OPENCODE_UPSTREAM: "", OPENCODE_BIN: opencode })
  if (!(await backendReady(discovered)))
    throw new Error(`OpenCode backend is unavailable at ${discovered}; nothing replaced.`)
  migrate = true
  console.error(
    `Saved backend ${upstream} is unavailable; switching the legacy install to service discovery (${discovered}).`,
  )
}
function quote(value) {
  const delimiter = ['"', "'", "`"].find((char) => !value.includes(char))
  if (!delimiter || /[\r\n\0]/.test(value)) throw new Error("Unsupported quote/control characters in configuration.")
  return delimiter + value + delimiter
}
let text =
  (migrate
    ? `${source}\n# Recover a stale legacy backend through the shared OpenCode service.\nOPENCODE_UPSTREAM=\nOPENCODE_BIN=${quote(opencode)}\n`
    : source) ??
  Object.entries(config)
    .map(([key, value]) => `${key}=${quote(value)}\n`)
    .join("")
// The public URL and its app-host layout are the settings an install command may change on an existing install;
// an empty value removes one. The resulting pair is validated together before anything is replaced.
for (const key of ["WEBVIEW_PUBLIC_URL", "WEBVIEW_APP_HOSTS"]) {
  const value = process.env[key]
  if (value === undefined) continue
  text = text.replace(new RegExp(`^${key}=.*\\n?`, "gm"), "")
  if (value) text += `${text.endsWith("\n") || !text ? "" : "\n"}${key}=${quote(value)}\n`
}
const final = parseEnv(text)
parsePublicUrl(final.WEBVIEW_PUBLIC_URL, final.WEBVIEW_APP_HOSTS)
await writeFile(destination, text, { mode: 0o600 })
process.stdout.write(String(port))
