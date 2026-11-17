// Builds frontend/: upstream OpenCode Web at the pinned commit plus the Ports panel as one more builtin.
// Usage: node scripts/build-frontend.mjs /path/to/opencode-checkout (clean, exact commit, deps installed).
// Upstream sources are patched only for the duration of the build and restored in `finally`.
import { readFile, writeFile, copyFile, cp, rm, access, readdir } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
const compatibility = JSON.parse(await readFile(new URL("../compatibility.json", import.meta.url)))
if (!process.argv[2]) throw new Error("Usage: node scripts/build-frontend.mjs /path/to/opencode-source")
const root = resolve(process.argv[2])
const git = async (...args) => (await exec("git", args, { cwd: root })).stdout.trim()
if ((await git("rev-parse", "HEAD")) !== compatibility.sourceCommit)
  throw new Error("Unsupported OpenCode source commit; see compatibility.json.")
if (await git("status", "--porcelain")) throw new Error("Build requires a clean OpenCode checkout.")
const bun = process.env.BUN ?? "bun"
if ((await exec(bun, ["--version"])).stdout.trim() !== compatibility.bunVersion)
  throw new Error(`Use Bun ${compatibility.bunVersion}.`)
const directory = resolve(root, "packages/app/src/runtime/plugin")
const builtins = resolve(directory, "builtins.ts")
const entry = resolve(root, "packages/app/src/entry.tsx")
const originals = await Promise.all([builtins, entry].map((path) => readFile(path, "utf8")))
const injected = [resolve(directory, "remote-webview.tsx"), resolve(directory, "native-panel.css")]
for (const path of injected) {
  try {
    await access(path)
  } catch (error) {
    if (error.code === "ENOENT") continue
    throw error
  }
  throw new Error(`Refusing to overwrite ${path}`)
}
const exportMarker = "export { builtins }"
const swMarker = 'if (import.meta.env.PROD && "serviceWorker" in navigator)'
if (!originals[0].includes(exportMarker) || !originals[1].includes(swMarker))
  throw new Error("OpenCode integration anchors changed.")
try {
  await copyFile(new URL("../src/ui/native-panel.tsx", import.meta.url), injected[0])
  await copyFile(new URL("../src/ui/native-panel.css", import.meta.url), injected[1])
  await writeFile(
    builtins,
    originals[0].replace(exportMarker, "export { entries as builtins }") +
      `
import remoteWebview from "./remote-webview"
const entries: readonly Entry[] = [...builtins, {
  id: "remote-webview",
  i18n: remoteWebview.i18n,
  windowEntry: () => Promise.resolve({ default: remoteWebview.setup! }),
}]
`,
  )
  await writeFile(
    entry,
    originals[1].replace(swMarker, 'if (false && import.meta.env.PROD && "serviceWorker" in navigator)'),
  )
  await exec(bun, ["check", "src/runtime/plugin/remote-webview.tsx", "--all"], {
    cwd: resolve(root, "packages/app"),
    maxBuffer: 16 * 1024 * 1024,
  })
  await exec(bun, ["run", "build"], {
    cwd: resolve(root, "packages/app"),
    env: { ...process.env, OPENCODE_CHANNEL: "prod" },
    maxBuffer: 16 * 1024 * 1024,
  })
  // Only generated output owned by this project is replaced; never merge stale bundles.
  const output = new URL("../frontend/", import.meta.url)
  await rm(output, { recursive: true, force: true })
  await cp(resolve(root, "packages/app/dist"), output, { recursive: true })
  await writeFile(
    new URL("THIRD_PARTY_LICENSES.txt", output),
    await bundledLicenses(resolve(root, "packages/app/dist")),
  )
  console.log("Built frontend/ for OpenCode " + compatibility.opencodeVersion)
} finally {
  await Promise.all([builtins, entry].map((path, index) => writeFile(path, originals[index])))
  await Promise.all(injected.map((path) => rm(path, { force: true })))
}

/**
 * Collects the license text of every node_modules package that the sourcemaps show inside the bundle.
 * Upstream's own workspace packages are covered by its MIT license, reproduced in LICENSE.
 */
async function bundledLicenses(dist) {
  const packages = new Map()
  for (const file of await readdir(resolve(dist, "_assets"))) {
    if (!file.endsWith(".map")) continue
    const map = JSON.parse(await readFile(resolve(dist, "_assets", file), "utf8"))
    for (const source of map.sources) {
      const path = resolve(dist, "_assets", dirname(file), source)
      const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)
      if (match) packages.set(match[1], undefined)
    }
  }
  const sections = []
  for (const directory of [...packages.keys()].sort()) {
    const meta = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"))
    const files = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^(licen[cs]e|copying|notice)/i.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    const texts = await Promise.all(files.map((name) => readFile(resolve(directory, name), "utf8")))
    const body = texts.join("\n").trim() || `License: ${meta.license ?? "unknown"} (no license file in the package)`
    sections.push(`${meta.name}@${meta.version} (${meta.license ?? "unknown"})\n\n${body}`)
  }
  return sections.join("\n\n" + "-".repeat(72) + "\n\n") + "\n"
}
