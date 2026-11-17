import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createPolicy, parsePorts, parseHttpsTargets } from "../src/server/policy.mjs"

test("port ranges and HTTPS targets parse the same way for environment defaults and saved settings", () => {
  assert.deepEqual([...parsePorts("3000-3002, 443,")], [3000, 3001, 3002, 443])
  for (const bad of ["0-99999", "80-70", "abc", 443]) assert.throws(() => parsePorts(bad))
  assert.deepEqual(parseHttpsTargets("443:app.example,8443:dev.example"), { 443: "app.example", 8443: "dev.example" })
  for (const bad of ["443:", "443:a:b", "x:app.example", "443:https://app.example", `443:${"a".repeat(254)}`])
    assert.throws(() => parseHttpsTargets(bad), /port:hostname/)
  const policy = createPolicy({
    defaults: { ports: "3000-3002", httpsTargets: "3001:app.example" },
    deniedPorts: () => [],
  })
  assert.equal(policy.allows(3002), true)
  assert.deepEqual(policy.target({ port: 3001 }), {
    port: 3001,
    protocol: "https:",
    hostname: "app.example",
    path: "/",
  })
  assert.throws(() => createPolicy({ defaults: { ports: "3000-" }, deniedPorts: () => [] }), /Invalid port range/)
})

test("addresses normalize to loopback destinations; credentials and odd paths are refused", () => {
  const policy = createPolicy({ defaults: { ports: "80,443,8080" }, deniedPorts: () => [] })
  assert.deepEqual(policy.target({ address: "8080/admin?tab=1#x" }), {
    port: 8080,
    protocol: "http:",
    hostname: "127.0.0.1",
    path: "/admin?tab=1#x",
  })
  assert.equal(policy.target({ address: "https://app.example/a/../b" }).path, "/b")
  assert.throws(() => policy.target({ address: "http://user:pass@127.0.0.1:8080/" }), /Credentials/)
  assert.throws(() => policy.target({ address: "8080//evil.example" }), /single \//)
  assert.throws(() => policy.target({ port: 443 }), /full HTTPS URL/)
  assert.throws(() => policy.target({ port: 9000 }), /not allowed/)
})

test("settings persist and port ranges never expose reserved ports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "webview-policy-"))
  try {
    const options = {
      file: join(directory, "settings.json"),
      defaults: { ports: "18080" },
      deniedPorts: () => [49374, 49375],
    }
    const policy = createPolicy(options)
    await policy.set({ mode: "trusted", ports: "443,8000-9000,49370-49380", httpsTargets: "" })
    const restored = createPolicy(options)
    assert.equal(restored.get().mode, "trusted")
    assert.equal(restored.target({ address: "https://app.example/admin" }).protocol, "https:")
    assert.equal(restored.allows(8080), true)
    assert.equal(restored.allows(18080), false, "saved settings replace environment defaults")
    assert.equal(restored.allows(49374), false)
    assert.equal(restored.allows(49375), false)
    await assert.rejects(policy.set({ mode: "trusted", ports: "1-2", httpsTargets: "443:" }), /port:hostname/)
    assert.equal(
      createPolicy(options).get().ports,
      "443,8000-9000,49370-49380",
      "a rejected save leaves the file intact",
    )
  } finally {
    await rm(directory, { recursive: true })
  }
})

test("the full-range allowlist keeps restricted mode and reserved ports; saved empty and narrow policies still win", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "webview-full-range-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const options = {
    file: join(directory, "settings.json"),
    defaults: { ports: "1-65535" },
    deniedPorts: () => [49374, 4097],
  }
  const policy = createPolicy(options)
  assert.equal(policy.get().mode, "restricted")
  assert.equal(policy.get().ports, "1-65535")
  for (const port of [1, 80, 8790, 65535]) assert.equal(policy.allows(port), true)
  for (const port of [0, 65536, 49374, 4097]) assert.equal(policy.allows(port), false)
  await policy.set({ mode: "restricted", ports: "", httpsTargets: "" })
  assert.equal(createPolicy(options).allows(8790), false)
  await policy.set({ mode: "restricted", ports: "8790", httpsTargets: "" })
  const restored = createPolicy(options)
  assert.equal(restored.allows(8790), true)
  assert.equal(restored.allows(8080), false)
})
