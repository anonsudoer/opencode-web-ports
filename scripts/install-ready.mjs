import { setTimeout } from "node:timers/promises"
import { backendReady } from "../src/server/upstream.mjs"

const url = `http://127.0.0.1:${process.argv[2]}`
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    const response = await fetch(url, {
      headers: { accept: "text/html" },
      redirect: "error",
      signal: AbortSignal.timeout(800),
    })
    await response.body?.cancel()
    if (response.status === 200 && (await backendReady(url))) process.exit(0)
  } catch {}
  await setTimeout(250)
}
process.exit(1)
