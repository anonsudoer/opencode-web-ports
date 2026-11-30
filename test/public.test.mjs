import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { createWebview } from "../src/server/server.mjs"
import { parsePublicUrl } from "../src/server/site.mjs"

const ui = "opencode.example.test"

test("WEBVIEW_PUBLIC_URL accepts only an https origin on a DNS name", () => {
  assert.equal(parsePublicUrl(undefined), undefined)
  assert.deepEqual(parsePublicUrl(`https://${ui}`), {
    scheme: "https:",
    ui: [ui],
    suffix: "." + ui,
    origin: `https://${ui}`,
  })
  assert.equal(parsePublicUrl(`https://${ui}:4097/`).origin, `https://${ui}:4097`)
  for (const bad of [`http://${ui}`, `https://${ui}/opencode`, "https://203.0.113.5", "https://u:p@x.test", "x"])
    assert.throws(() => parsePublicUrl(bad), /WEBVIEW_PUBLIC_URL/)
})

test("WEBVIEW_APP_HOSTS=sibling needs an alias host: 1-20 letters or digits under a two-label domain", () => {
  assert.equal(parsePublicUrl("https://k1.opencode.example.test", "sibling").suffix, "-k1.opencode.example.test")
  assert.equal(parsePublicUrl("https://k1.opencode.example.test", "subdomain").suffix, ".k1.opencode.example.test")
  for (const bad of ["my-k1.opencode.example.test", "a".repeat(21) + ".example.test", "k1.test"])
    assert.throws(() => parsePublicUrl(`https://${bad}`, "sibling"), /WEBVIEW_APP_HOSTS=sibling/)
  assert.throws(() => parsePublicUrl(`https://${ui}`, "flat"), /WEBVIEW_APP_HOSTS must be/)
  assert.throws(() => parsePublicUrl(undefined, "flat"), /WEBVIEW_APP_HOSTS must be/)
})

async function fixture(t, { ui = "opencode.example.test", appHosts } = {}) {
  const app = http.createServer((req, res) => {
    if (req.url === "/go") {
      res.writeHead(302, { location: `http://127.0.0.1:${app.address().port}/landed` })
      return res.end()
    }
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("dummy app")
  })
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "opencode_session=dummy; Path=/; HttpOnly" })
    res.end("{}")
  })
  for (const server of [app, backend]) {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
  }
  const gateway = createWebview({
    upstream: `http://127.0.0.1:${backend.address().port}`,
    ports: "1-65535",
    publicUrl: `https://${ui}`,
    appHosts,
    frontend: false,
    authCheck: (req) => req.headers.authorization === "Bearer dummy-operator",
  })
  gateway.listen(0, "127.0.0.1")
  await once(gateway, "listening")
  t.after(async () => {
    await gateway.shutdown()
    for (const server of [app, backend]) await new Promise((resolve) => server.close(resolve))
  })
  // What Caddy sends: the public Host on a plain-http loopback connection.
  const request = (host, path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: gateway.address().port, path, method, headers: { host, ...headers } },
        (res) => {
          let text = ""
          res.on("data", (chunk) => (text += chunk))
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }))
        },
      )
      req.on("error", reject)
      req.end(body)
    })
  const control = (path, data, headers = {}) =>
    request(ui, "/__remote_webview/" + path, {
      method: data ? "POST" : "GET",
      headers: {
        authorization: "Bearer dummy-operator",
        "content-type": "application/json",
        origin: `https://${ui}`,
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      body: data && JSON.stringify(data),
    })
  return { app, gateway, request, control, appPort: app.address().port, ui }
}

test("public mode: app links use https under the public host; foreign hosts and origins are refused", async (t) => {
  const f = await fixture(t)
  assert.equal((await f.request("evil.test", "/")).status, 421)
  assert.equal((await f.request("203.0.113.5", "/api/info")).status, 421)
  for (const stray of [`zzz.${ui}`, `p3000-test.${ui}`, `a.b.${ui}`])
    assert.equal((await f.request(stray, "/api/info")).status, 421, `${stray} must not reach OpenCode`)
  assert.equal((await f.request("zzz.wv.localhost:4097", "/")).status, 421, "nor a made-up loopback app host")
  assert.equal((await f.control("open", { port: f.appPort }, { origin: `http://${ui}` })).status, 403)
  const sibling = { origin: `https://p1-aaaaaaaaaaaa.${ui}`, "sec-fetch-site": "same-site" }
  assert.equal((await f.control("open", { port: f.appPort }, sibling)).status, 403)
  const caddyAdmin = await f.control("open", { port: 2019 })
  assert.equal(caddyAdmin.status, 403, "Caddy's admin API port stays reserved even inside 1-65535")

  const opened = await f.control("open", { address: `${f.appPort}/go` })
  assert.equal(opened.status, 200)
  const url = new URL(JSON.parse(opened.text).url)
  assert.equal(url.protocol, "https:")
  assert.match(url.hostname, new RegExp(`^r[a-f0-9]{32}\\.${ui.replaceAll(".", "\\.")}$`))
  const redirected = await f.request(url.host, "/go")
  assert.equal(redirected.headers.location, `https://${url.host}/landed`)
  assert.equal((await f.request(url.host, "/")).text, "dummy app")

  // Loopback keeps working next to the public host, with loopback links.
  const local = await f.control("open", { port: f.appPort }, { origin: "http://localhost:4097" })
  assert.equal(local.status, 403, "Origin must match the Host it came in on")
  const localOpened = await f.request("localhost:4097", "/__remote_webview/open", {
    method: "POST",
    headers: {
      authorization: "Bearer dummy-operator",
      "content-type": "application/json",
      origin: "http://localhost:4097",
    },
    body: JSON.stringify({ port: f.appPort }),
  })
  assert.match(JSON.parse(localOpened.text).url, /^http:\/\/r[a-f0-9]{32}\.wv\.localhost:4097\/$/)
})

test("public mode: trusted sessions use a Secure __Host- cookie; OpenCode's cookie gains Secure", async (t) => {
  const f = await fixture(t)
  assert.equal(
    (await f.control("settings", { mode: "trusted", ports: String(f.appPort), httpsTargets: "" })).status,
    200,
  )
  const url = new URL(JSON.parse((await f.control("open", { port: f.appPort })).text).url)
  assert.equal(url.protocol, "https:")
  assert.match(url.hostname, new RegExp(`^p${f.appPort}-[a-f0-9]{12}\\.${ui.replaceAll(".", "\\.")}$`))
  const redeemed = await f.request(url.host, url.pathname + url.search)
  assert.equal(redeemed.status, 303)
  const cookie = redeemed.headers["set-cookie"][0]
  assert.match(cookie, /^__Host-wv_access=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)
  const session = cookie.split(";")[0]
  assert.equal((await f.request(url.host, "/", { headers: { cookie: session } })).text, "dummy app")
  const plain = session.replace("__Host-wv_access", "__wv_access")
  assert.equal((await f.request(url.host, "/", { headers: { cookie: plain } })).status, 401)

  const publicPage = await f.request(ui, "/api/info", { headers: { origin: `https://${ui}` } })
  assert.match(publicPage.headers["set-cookie"][0], /; Secure$/)
  const localPage = await f.request("localhost:4097", "/api/info")
  assert.doesNotMatch(localPage.headers["set-cookie"][0], /Secure/)
})

test("sibling app hosts: apps open next to the alias host, and nothing else under the parent reaches OpenCode", async (t) => {
  const alias = "k1.opencode.example.test"
  const f = await fixture(t, { ui: alias, appHosts: "sibling" })
  const escaped = alias.replaceAll(".", "\\.")
  const opened = await f.control("open", { address: `${f.appPort}/go` })
  assert.equal(opened.status, 200)
  const url = new URL(JSON.parse(opened.text).url)
  assert.match(url.hostname, new RegExp(`^r[a-f0-9]{32}-${escaped}$`))
  assert.equal((await f.request(url.host, "/go")).headers.location, `https://${url.host}/landed`)
  assert.equal((await f.request(url.host, "/")).text, "dummy app")

  const id = url.hostname.slice(1, 33)
  for (const stray of [
    `zzz-${alias}`,
    "k2.opencode.example.test",
    `r${id}-k2.opencode.example.test`,
    `r${id}.${alias}`,
    "opencode.example.test",
  ])
    assert.equal((await f.request(stray, "/api/info")).status, 421, `${stray} must not reach OpenCode or the app`)

  assert.equal(
    (await f.control("settings", { mode: "trusted", ports: String(f.appPort), httpsTargets: "" })).status,
    200,
  )
  const trustedUrl = new URL(JSON.parse((await f.control("open", { port: f.appPort })).text).url)
  assert.match(trustedUrl.hostname, new RegExp(`^p${f.appPort}-[a-f0-9]{12}-${escaped}$`))
  const redeemed = await f.request(trustedUrl.host, trustedUrl.pathname + trustedUrl.search)
  assert.equal(redeemed.status, 303)
  const session = redeemed.headers["set-cookie"][0].split(";")[0]
  assert.match(session, /^__Host-wv_access=/)
  assert.equal((await f.request(trustedUrl.host, "/", { headers: { cookie: session } })).text, "dummy app")
})
