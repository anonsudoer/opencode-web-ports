// CLI entry point: reads configuration from the environment and starts the companion on loopback.
// Kept separate from server.mjs so importing the server (tests, process managers) has no side effects.
import { mkdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { createWebview } from "./server.mjs"
import { resolveUpstream } from "./upstream.mjs"

const env = process.env
const stateHome = env.XDG_STATE_HOME ?? resolve(homedir(), ".local/state")
const settingsFile = resolve(env.WEBVIEW_SETTINGS_FILE ?? resolve(stateHome, "opencode-web-ports/settings.json"))
const port = Number(env.WEBVIEW_PORT ?? 4097)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("WEBVIEW_PORT must be between 1 and 65535.")
await stat(new URL("../../frontend/index.html", import.meta.url)).catch(() => {
  throw new Error("Missing frontend/. Install a release, or run npm run build:frontend -- /path/to/opencode-source.")
})
await mkdir(resolve(settingsFile, ".."), { recursive: true, mode: 0o700 })

let server,
  upstream,
  refreshing,
  timer,
  stopping = false
async function refresh() {
  let next
  try {
    next = await resolveUpstream(env)
  } catch (error) {
    // Close the old gateway while discovery is unavailable: old app grants must not outlive a backend change.
    await server?.shutdown()
    server = upstream = undefined
    throw error
  }
  if (stopping || next === upstream) return
  await server?.shutdown()
  if (stopping) return
  upstream = undefined
  server = createWebview({
    upstream: next,
    ports: env.WEBVIEW_ALLOWED_PORTS,
    httpsTargets: env.WEBVIEW_HTTPS_TARGETS,
    settingsFile,
    publicUrl: env.WEBVIEW_PUBLIC_URL,
    appHosts: env.WEBVIEW_APP_HOSTS,
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  upstream = next
  const where = env.WEBVIEW_PUBLIC_URL ? `public: ${env.WEBVIEW_PUBLIC_URL}` : "loopback only"
  console.log(`OpenCode Web Ports: http://127.0.0.1:${port} (OpenCode: ${upstream}, ${where})`)
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    stopping = true
    clearInterval(timer)
    await refreshing?.catch(() => {})
    await server?.shutdown()
  })
await refresh()
if (!stopping && !env.OPENCODE_UPSTREAM)
  timer = setInterval(() => {
    if (refreshing) return
    refreshing = refresh()
      .catch((error) => console.error(error.message))
      .finally(() => {
        refreshing = undefined
      })
  }, 5000)
