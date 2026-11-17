import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)

export function validateUpstream(value, port) {
  try {
    const url = new URL(value)
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      Number(url.port || 80) === Number(port)
    )
      throw new Error()
    return url.href
  } catch {
    throw new Error("Use a credential-free loopback backend URL and a different valid companion port.")
  }
}

export async function resolveUpstream(env = process.env) {
  if (env.OPENCODE_UPSTREAM) return validateUpstream(env.OPENCODE_UPSTREAM, env.WEBVIEW_PORT ?? 4097)
  let result
  try {
    result = await exec(env.OPENCODE_BIN || "opencode", ["service", "status"], {
      timeout: 4000,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
      env,
      windowsHide: true,
    })
  } catch {
    throw new Error("Cannot discover the running OpenCode service. OpenCode must already be running.")
  }
  return validateUpstream(result.stdout.trim(), env.WEBVIEW_PORT ?? 4097)
}

// A signed-out OpenCode API is reachable too; never send credentials or follow redirects.
export async function backendReady(upstream) {
  try {
    const response = await fetch(new URL("/api/info", upstream), {
      redirect: "error",
      signal: AbortSignal.timeout(1200),
    })
    const ready =
      [200, 401].includes(response.status) && (response.headers.get("content-type") ?? "").includes("application/json")
    await response.body?.cancel()
    return ready
  } catch {
    return false
  }
}
