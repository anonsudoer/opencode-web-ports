// Drives the real Ports panel in the built OpenCode frontend. Started by test/e2e/stack.sh.
import test from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { chromium } from "playwright"

const base = "http://localhost:4097"

async function retry(attempt, tries = 5) {
  for (let i = 1; ; i++) {
    try {
      return await attempt()
    } catch (error) {
      if (i === tries) throw error
    }
  }
}
const shots = process.env.E2E_SHOTS ?? "/tmp"

// A paired-browser session cookie, signed the way upstream's server/src/auth.ts does for the dummy password.
function sessionCookie() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600)
  const key = createHmac("sha256", process.env.OPENCODE_PASSWORD).update("opencode-session-v1").digest()
  const value = `${expires}.${createHmac("sha256", key).update(expires).digest("base64url")}`
  return { name: "opencode_session_4097", value, url: base }
}

/** Starts a session (the side region exists only for a real one) and opens its Ports panel. */
async function openPorts(page) {
  // An early click can land before the app router is ready, so retry until it navigates.
  await retry(async () => {
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await page.waitForURL(/new-session/, { timeout: 3000 })
  })
  await page.locator("[contenteditable=true], textarea").first().click()
  await page.keyboard.type("hello")
  // The offline model failure afterwards is expected.
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/session\//)
  await page.getByRole("button", { name: "Toggle review" }).click()
  // The side region opens on upstream's "New tab" launcher view; Ports is one of its rows.
  await page.getByRole("button", { name: "Ports", exact: true }).click()
  const panel = page.locator(".wv-panel").filter({ has: page.getByRole("heading", { name: "Server ports" }) })
  await panel.waitFor()
  return panel
}

test("Ports panel in the pinned OpenCode Web build", async (t) => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base })
  await context.addCookies([sessionCookie()])
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  t.afterEach(async (subtest) => {
    if (subtest.passed === false) await page.screenshot({ path: `${shots}/failure.png` })
  })

  await page.goto(base)
  const panel = await openPorts(page)
  const row = (port) => panel.getByRole("listitem", { name: `Port ${port}`, exact: true })

  await t.test("web apps are listed first; blocked, reserved and other services are labeled", async () => {
    await row(18080).getByText("HTTP", { exact: true }).waitFor()
    await row(3005).getByText("Blocked").waitFor()
    await row(3005).getByRole("button", { name: "Configure" }).waitFor()
    const other = panel.locator("details.wv-other")
    await other.locator("summary").click()
    for (const port of [4096, 4097]) await row(port).getByText("Reserved for OpenCode").waitFor()
    assert.equal(await other.getByRole("listitem", { name: "Port 18080", exact: true }).count(), 0)
    await page.screenshot({ path: `${shots}/ports-light.png` })
  })

  await t.test("keyboard selection, copy, filter and text selection", async () => {
    const select = row(18080).getByRole("button", { name: "Select port 18080" })
    await select.focus()
    await page.keyboard.press("Enter")
    assert.equal(await select.getAttribute("aria-pressed"), "true")
    assert.equal(await panel.getByRole("textbox", { name: "Remote port or URL" }).inputValue(), "18080")
    await row(18080).getByRole("button", { name: "Copy port 18080" }).click()
    await panel.getByRole("status").filter({ hasText: "Copied port 18080" }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "18080")
    await panel.getByRole("searchbox", { name: "Filter ports or processes" }).fill("3005")
    await row(3005).waitFor()
    assert.equal(await row(18080).count(), 0)
    await panel.getByRole("searchbox", { name: "Filter ports or processes" }).fill("")
    const meta = row(18080).locator(".wv-port-address")
    await meta.click({ clickCount: 3 })
    assert.match(await page.evaluate(() => String(window.getSelection())), /127\.0\.0\.1/)
  })

  await t.test("restricted mode opens the app in a new sandboxed tab without an opener", async () => {
    const [tab] = await Promise.all([
      context.waitForEvent("page"),
      row(18080).getByRole("button", { name: "Open", exact: true }).click(),
    ])
    await tab.waitForURL(/^http:\/\/r[a-f0-9]{32}\.wv\.localhost:4097\/$/)
    await tab.getByText("Fetched from the demo API").waitFor()
    await tab.getByRole("button", { name: "Clicks: 0" }).click()
    await tab.getByRole("button", { name: "Clicks: 1" }).waitFor()
    assert.equal(await tab.evaluate(() => [self.origin, window.opener]).then(JSON.stringify), '["null",null]')
    await panel.getByText("Opened in a new browser tab.").waitFor()
    await tab.close()
    const address = panel.getByRole("textbox", { name: "Remote port or URL" })
    await address.fill("18080/admin?x=1")
    const [admin] = await Promise.all([context.waitForEvent("page"), address.press("Enter")])
    await admin.getByRole("heading", { name: "Admin demo" }).waitFor()
    assert.equal(await admin.locator("#route").textContent(), "/admin?x=1")
    await admin.close()
  })

  await t.test("settings: trusted mode warns, saves, and opens apps on their own origin", async () => {
    await panel.getByRole("button", { name: "Ports settings" }).click()
    const settings = page.locator(".wv-panel").filter({ has: page.getByRole("heading", { name: "Ports settings" }) })
    await settings.getByRole("textbox", { name: "Allowed ports or ranges" }).waitFor()
    assert.equal(await settings.getByRole("textbox", { name: "Allowed ports or ranges" }).inputValue(), "18080")
    await settings.getByRole("button", { name: /Restricted/ }).click()
    await page.getByRole("option", { name: "Trusted" }).click()
    await settings.getByText(/Trusted mode gives signed-in OpenCode users/).waitFor()
    await settings.getByRole("textbox", { name: "Allowed ports or ranges" }).fill("18080,3005")
    await settings.getByRole("button", { name: "Save settings" }).click()
    await settings.getByText("Saved. Reopen app tabs to apply.").waitFor()
    await page.screenshot({ path: `${shots}/settings-trusted.png` })
    await page.getByRole("tab", { name: "Ports", exact: true }).click()
    await panel.getByRole("button", { name: "Refresh ports" }).click()
    await row(3005).getByText("HTTP", { exact: true }).waitFor()
    assert.equal(await row(3005).getByText("Blocked").count(), 0)
    const [tab] = await Promise.all([
      context.waitForEvent("page"),
      row(3005).getByRole("button", { name: "Open", exact: true }).click(),
    ])
    await tab.waitForURL(/^http:\/\/p3005-[a-f0-9]{12}\.wv\.localhost:4097\/$/)
    await tab.getByText("Fetched from the demo API").waitFor()
    assert.equal(await tab.evaluate(() => self.origin), new URL(tab.url()).origin)
    await tab.close()
  })

  await t.test("dark theme, a narrow side panel and the mobile layout keep the panel readable", async () => {
    const overflow = () => panel.evaluate((el) => el.scrollWidth - el.clientWidth)
    const light = await panel.evaluate((el) => getComputedStyle(el).backgroundColor)
    await page.emulateMedia({ colorScheme: "dark" })
    await page.waitForTimeout(300)
    assert.notEqual(await panel.evaluate((el) => getComputedStyle(el).backgroundColor), light)
    await page.screenshot({ path: `${shots}/ports-dark.png` })
    await page.setViewportSize({ width: 800, height: 900 })
    await page.waitForTimeout(300)
    assert.ok((await panel.evaluate((el) => el.clientWidth)) < 400)
    await page.screenshot({ path: `${shots}/ports-narrow.png` })
    assert.ok((await overflow()) <= 0, "narrow side panel overflows horizontally")
    // Below 768px upstream switches to its mobile layout; Ports is a "More…" menu entry there.
    await page.setViewportSize({ width: 600, height: 900 })
    await page
      .getByRole("tab", { name: /More/ })
      .or(page.getByRole("button", { name: /More…|More\.\.\./ }))
      .first()
      .click()
    await page
      .getByRole("menuitem", { name: "Ports" })
      .or(page.getByRole("button", { name: "Ports", exact: true }))
      .first()
      .click()
    await panel.waitFor()
    await page.screenshot({ path: `${shots}/ports-mobile.png` })
    assert.ok((await overflow()) <= 0, "mobile panel overflows horizontally")
  })

  assert.deepEqual(errors, [])
})

test("the panel signs in with a password when there is no session cookie", async (t) => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await context.newPage()
  t.afterEach(async (subtest) => {
    if (subtest.passed === false) await page.screenshot({ path: `${shots}/failure-password.png` })
  })
  const token = Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")
  await page.goto(`${base}/?auth_token=${encodeURIComponent(token)}`)
  const panel = await openPorts(page)
  // Only the session cookie is HttpOnly; the locale cookie does not matter here.
  assert.deepEqual(
    (await context.cookies()).filter((cookie) => cookie.httpOnly),
    [],
  )

  await t.test("listing ports and opening an app", async () => {
    const row = panel.getByRole("listitem", { name: "Port 18080", exact: true })
    await row.getByText("HTTP", { exact: true }).waitFor()
    const [tab] = await Promise.all([
      context.waitForEvent("page"),
      row.getByRole("button", { name: "Open", exact: true }).click(),
    ])
    await tab.getByText("Fetched from the demo API").waitFor()
    await tab.close()
  })

  await t.test("reading and saving settings", async () => {
    await panel.getByRole("button", { name: "Ports settings" }).click()
    const settings = page.locator(".wv-panel").filter({ has: page.getByRole("heading", { name: "Ports settings" }) })
    const ports = settings.getByRole("textbox", { name: "Allowed ports or ranges" })
    await ports.waitFor()
    await page.waitForFunction((input) => /18080/.test(input.value), await ports.elementHandle())
    await settings.getByRole("button", { name: "Save settings" }).click()
    await settings.getByText("Saved. Reopen app tabs to apply.").waitFor()
  })
})
