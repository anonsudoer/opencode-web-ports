// Harmless loopback-only demo app for manual and e2e checks: `node test/fixtures/demo.mjs [port]`.
// It never reads project files or secrets.
import http from "node:http"

const port = Number(process.argv[2] ?? 18080)
const routes = {
  "/": { title: "Demo home", color: "#f5f7fa", description: "Try /main or /admin in the Ports address field." },
  "/main": { title: "Main page", color: "#e8f5e9", description: "You are viewing the main application page." },
  "/admin": { title: "Admin demo", color: "#fff3e0", description: "A harmless demo admin page." },
}
const script = `
  document.querySelector("#route").textContent = location.pathname + location.search + location.hash
  let clicks = 0
  document.querySelector("#counter").onclick = (event) => (event.target.textContent = "Clicks: " + ++clicks)
  fetch("/api/demo").then((r) => r.json()).then((d) => (document.querySelector("#data").textContent = d.message))
`

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    if (url.pathname === "/api/demo") {
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify({ message: "Fetched from the demo API" }))
    }
    const page = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined
    res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
    res.end(`<!doctype html><html><head><title>Demo app</title>
      <style>body{font:17px system-ui;padding:35px;background:${page?.color ?? "#ffebee"};color:#172033}</style></head>
      <body><h1>Demo app on port ${port}</h1><h2>${page?.title ?? "Page not found"}</h2>
      <p>${page?.description ?? "The demo only provides /, /main and /admin."}</p>
      <p>Requested route: <code id="route"></code></p><button id="counter">Clicks: 0</button>
      <p id="data">Loading demo API…</p><script>${script}</script></body></html>`)
  })
  .listen(port, "127.0.0.1", () => console.log(`Demo app: http://127.0.0.1:${port}`))
