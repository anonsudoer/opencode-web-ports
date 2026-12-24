// Ports panel: a builtin injected into the pinned OpenCode Web build by scripts/build-frontend.mjs.
// It lists the server's listening ports, opens allowed apps in new browser tabs, and edits the port
// policy. All data comes from the companion's same-origin API under /__remote_webview/ (src/server).
import { For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { MenuItem, Panel, Plugin, Style, type PanelProps, type PanelTab, type ServerRef } from "@opencode/plugin/gui"
import { TextInput } from "@opencode/ui/text-input"
import panelStyles from "./native-panel.css?inline"

type Mode = "restricted" | "trusted"
type Launch =
  | { status: "idle" | "loading" | "opened" }
  | { status: "blocked"; url: string } // The popup was blocked; offer a link instead.
  | { status: "error"; message: string }

interface Listener {
  port: number
  addresses: string[]
  processes: { name: string; pid: number }[]
  allowed: boolean
  reserved: boolean
  loopback: boolean
  web: "http" | "https" | "likely" | "other"
  service: string
  nonWeb: boolean
}

type Discovery =
  | { status: "idle" | "loading" }
  | { status: "ready"; listeners: Listener[]; mode: Mode }
  | { status: "error"; message: string }
type CopyState =
  | { status: "idle" }
  | { status: "copying" | "done"; port: number }
  | { status: "error"; message: string }

/**
 * The sign-in header OpenCode Web itself sends when it holds a password or a pairing token instead of the session
 * cookie. Only for the server behind this page: another server's password must never reach this companion.
 */
function authorization(server: ServerRef): Record<string, string> {
  if (!server.password || URL.parse(server.url)?.origin !== location.origin) return {}
  const bytes = new TextEncoder().encode(`opencode:${server.password}`)
  return { authorization: `Basic ${btoa(String.fromCharCode(...bytes))}` }
}

/** Calls the companion API. Resolves with the JSON body; rejects with the server's error message, if any. */
async function api<T>(server: ServerRef, path: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const post = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }
  const response = await fetch(`/__remote_webview/${path}`, {
    ...post,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...authorization(server) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "")
  return data
}

const message = (error: unknown, fallback: string) => (error instanceof Error && error.message) || fallback

export default Plugin.define({
  i18n: {
    en: {
      title: "Ports",
      port: "Remote port or URL",
      open: "Open",
      loading: "Connecting to remote port…",
      failure: "Could not open the app. Check that you are signed in and the port is allowed in Ports settings.",
      settings: "Ports settings",
      mode: "Mode",
      restricted: "Restricted",
      trusted: "Trusted",
      ports: "Allowed ports or ranges",
      https: "Default HTTPS hostnames (optional)",
      save: "Save settings",
      saved: "Saved. Reopen app tabs to apply.",
      warning:
        "Trusted mode gives signed-in OpenCode users local access to allowed services, including localhost-only admin panels. Only use it for apps you trust.",
      listeners: "Listening TCP ports",
      refreshPorts: "Refresh ports",
      filter: "Filter ports or processes",
      empty: "No matching listening ports.",
      processUnknown: "Process unavailable",
      tcpHint:
        "TCP listeners are not necessarily websites. SSH, databases and other non-HTTP services cannot be viewed in a browser.",
      reserved: "Reserved for OpenCode",
      notAllowed: "Not allowed by your port policy",
      notLocal: "Not listening on IPv4 loopback",
      configure: "Configure",
      portRow: "Port {{port}}",
      opened: "Opened in a new browser tab.",
      popupBlocked: "Popup blocked. Allow popups, or use the link below.",
      retryLink: "Open app",
      discoveryError: "Could not read the server's listening ports.",
      webApps: "Web apps",
      otherServices: "Other TCP services",
      likely: "Likely web app",
      checking: "Checking listening ports…",
      notWebsite: "Not normally a website; use the service's own client.",
      serverPorts: "Server ports",
      addressExample: "8080 or https://app.example/admin",
      shortHelp: "Open an app on this server in a new browser tab.",
      blocked: "Blocked",
      selectPort: "Select port {{port}}",
      copyPort: "Copy port {{port}}",
      copiedPort: "Copied port {{port}}",
      copyFailed: "Could not copy. Select the port text and copy it manually.",
      modeDescription: "Choose how apps are isolated and which local access they receive.",
      portsDescription: "Comma-separated ports or ranges, for example 443,3000-9000,18080.",
      httpsDescription: "Optional shortcuts for port-only entry. Full HTTPS URLs work without these mappings.",
    },
  },
  setup(ctx) {
    ctx.add(Style, panelStyles)
    const tabs = new Map<string, PanelTab>()
    const key = (id: string) => `${ctx.id}:${id}`
    const refreshers = new Map<string, () => void>()

    function Settings(props: PanelProps) {
      const [form, setForm] = createStore({
        mode: "restricted",
        ports: "",
        httpsTargets: "",
        phase: "loading",
        message: "",
      })
      const controller = new AbortController()
      async function request(save: boolean) {
        if (controller.signal.aborted) return
        setForm({ phase: save ? "saving" : "loading", message: "" })
        const body = save ? { mode: form.mode, ports: form.ports, httpsTargets: form.httpsTargets } : undefined
        try {
          const data = await api<{ mode: Mode; ports: string; httpsTargets: string }>(
            props.session.server,
            "settings",
            controller.signal,
            body,
          )
          setForm({ ...data, phase: "ready", message: save ? ctx.t("saved") : "" })
        } catch (error) {
          if (!controller.signal.aborted) setForm({ phase: "error", message: message(error, ctx.t("failure")) })
        }
      }
      onMount(() => void request(false))
      onCleanup(() => controller.abort())
      return (
        <div class="wv-panel">
          <header class="wv-toolbar">
            <h2 class="wv-toolbar-title">
              <ctx.ui.Icon name="settings-gear" size="small" />
              {ctx.t("settings")}
            </h2>
          </header>
          <form
            class="wv-settings-scroll"
            data-scrollable
            onSubmit={(event) => {
              event.preventDefault()
              void request(true)
            }}
          >
            <div class="wv-setting">
              <div class="wv-setting-mode">
                <label class="wv-field-label">{ctx.t("mode")}</label>
                <ctx.ui.Select
                  label={ctx.t("mode")}
                  value={form.mode}
                  options={[
                    { value: "restricted", label: ctx.t("restricted") },
                    { value: "trusted", label: ctx.t("trusted") },
                  ]}
                  onChange={(value) => setForm("mode", value)}
                  disabled={form.phase === "loading" || form.phase === "saving"}
                />
              </div>
              <p class="wv-hint">{ctx.t("modeDescription")}</p>
            </div>
            <Show when={form.mode === "trusted"}>
              <div class="wv-warning">
                <ctx.ui.Icon name="circle-exclamation" size="small" />
                <p>{ctx.t("warning")}</p>
              </div>
            </Show>
            <label class="wv-setting">
              <span class="wv-field-label">{ctx.t("ports")}</span>
              <TextInput
                aria-label={ctx.t("ports")}
                value={form.ports}
                placeholder="443,3000-9000,18080"
                onInput={(event) => setForm("ports", event.currentTarget.value)}
                class="wv-field"
                disabled={form.phase === "loading" || form.phase === "saving"}
              />
              <span class="wv-hint">{ctx.t("portsDescription")}</span>
            </label>
            <label class="wv-setting">
              <span class="wv-field-label">{ctx.t("https")}</span>
              <TextInput
                aria-label={ctx.t("https")}
                value={form.httpsTargets}
                placeholder="443:app.example"
                onInput={(event) => setForm("httpsTargets", event.currentTarget.value)}
                class="wv-field"
                disabled={form.phase === "loading" || form.phase === "saving"}
              />
              <span class="wv-hint">{ctx.t("httpsDescription")}</span>
            </label>
            <div class="wv-settings-footer">
              <ctx.ui.Button
                type="submit"
                variant="contrast"
                busy={form.phase === "saving"}
                disabled={form.phase === "loading"}
              >
                {ctx.t("save")}
              </ctx.ui.Button>
            </div>
            <p role="status" class="wv-status" data-error={form.phase === "error"}>
              {form.message}
            </p>
          </form>
        </div>
      )
    }

    function View(props: PanelProps) {
      return (
        <Show when={props.tab.id !== "settings"} fallback={<Settings {...props} />}>
          <Show keyed when={`${props.session.key}/${props.tab.id}`}>
            {(_identity) => <Content {...props} />}
          </Show>
        </Show>
      )
    }

    function Content(props: PanelProps) {
      const [store, setStore] = createStore<{
        address: string
        query: string
        selected: number | null
        copy: CopyState
        launch: Launch
        discovery: Discovery
      }>({
        address: "",
        query: "",
        selected: null,
        copy: { status: "idle" },
        launch: { status: "idle" },
        discovery: { status: "idle" },
      })
      const controller = new AbortController()

      async function launch(address = store.address) {
        if (store.launch.status === "loading" || controller.signal.aborted) return
        // Open the tab synchronously inside the click so popup blockers allow it; navigate it once the URL is known.
        const popup = window.open("about:blank", "_blank")
        if (popup) {
          popup.opener = null
          popup.document.title = ctx.t("title")
          popup.document.body.textContent = ctx.t("loading")
        }
        setStore({ address, launch: { status: "loading" } })
        try {
          const { url } = await api<{ url: string }>(props.session.server, "open", controller.signal, {
            address: address.trim(),
          })
          if (popup && !popup.closed) {
            popup.location.replace(url)
            setStore("launch", { status: "opened" })
          } else setStore("launch", { status: "blocked", url })
        } catch (error) {
          popup?.close()
          if (!controller.signal.aborted)
            setStore("launch", { status: "error", message: message(error, ctx.t("failure")) })
        }
      }

      async function refresh() {
        if (store.discovery.status === "loading" || controller.signal.aborted) return
        setStore("discovery", { status: "loading" })
        try {
          const data = await api<{ listeners: Listener[]; mode: Mode }>(
            props.session.server,
            "listeners",
            controller.signal,
          )
          setStore("discovery", { status: "ready", ...data })
        } catch (error) {
          if (!controller.signal.aborted)
            setStore("discovery", { status: "error", message: message(error, ctx.t("discoveryError")) })
        }
      }

      const identity = `${props.session.key}/${props.tab.id}`
      onMount(() => {
        refreshers.set(identity, () => void refresh())
        void refresh()
      })
      onCleanup(() => {
        refreshers.delete(identity)
        controller.abort()
      })
      const error = () => (store.launch.status === "error" ? store.launch.message : undefined)
      const opened = () => store.launch.status === "opened"
      const blockedURL = () => (store.launch.status === "blocked" ? store.launch.url : undefined)
      const discoveryError = () => (store.discovery.status === "error" ? store.discovery.message : undefined)
      const listeners = () =>
        store.discovery.status === "ready"
          ? store.discovery.listeners.filter((entry) =>
              `${entry.port} ${entry.addresses.join(" ")} ${entry.processes.map((process) => process.name).join(" ")}`
                .toLowerCase()
                .includes(store.query.toLowerCase()),
            )
          : []
      const webListeners = () =>
        listeners()
          .filter((entry) => entry.web !== "other" && !entry.reserved)
          .sort((a, b) => {
            const score = (entry: Listener) => (entry.allowed ? 0 : 10) + (entry.web === "likely" ? 20 : 0)
            return score(a) - score(b) || a.port - b.port
          })
      const otherListeners = () => listeners().filter((entry) => entry.web === "other" || entry.reserved)
      const settings = () => ctx.layout.open(key("settings"), props.session, { tab: "select" })
      const mode = () => (store.discovery.status === "ready" ? store.discovery.mode : undefined)
      const copyError = () => (store.copy.status === "error" ? store.copy.message : undefined)
      const copiedPort = () => (store.copy.status === "done" ? store.copy.port : undefined)

      async function copy(port: number) {
        if (store.copy.status === "copying") return
        setStore("copy", { status: "copying", port })
        await Promise.resolve()
          .then(() => navigator.clipboard.writeText(String(port)))
          .then(
            () => {
              if (!controller.signal.aborted) setStore("copy", { status: "done", port })
            },
            () => {
              if (!controller.signal.aborted) setStore("copy", { status: "error", message: ctx.t("copyFailed") })
            },
          )
      }

      function PortRow(input: { entry: Listener; muted?: boolean }) {
        const copied = () => store.copy.status === "done" && store.copy.port === input.entry.port
        const copying = () => store.copy.status === "copying" && store.copy.port === input.entry.port
        const verified = () => input.entry.web === "http" || input.entry.web === "https"
        return (
          <li
            aria-label={ctx.t("portRow", { port: input.entry.port })}
            class="wv-port-row"
            data-muted={!!input.muted}
            data-selected={store.selected === input.entry.port}
          >
            <div class="wv-port-data">
              <div class="wv-port-heading">
                <button
                  type="button"
                  class="wv-port-number"
                  aria-label={ctx.t("selectPort", { port: input.entry.port })}
                  aria-pressed={store.selected === input.entry.port}
                  onClick={(event) => {
                    const selection = window.getSelection()
                    if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode))
                      return
                    setStore({ selected: input.entry.port, address: String(input.entry.port) })
                  }}
                >
                  {input.entry.port}
                </button>
                <span class="wv-badge" data-verified={verified()}>
                  {input.entry.reserved
                    ? ctx.t("reserved")
                    : verified()
                      ? input.entry.web.toUpperCase()
                      : input.entry.web === "likely"
                        ? ctx.t("likely")
                        : input.entry.service.toUpperCase()}
                </span>
                <Show when={!input.entry.reserved && !input.entry.allowed}>
                  <ctx.ui.Tooltip value={ctx.t("notAllowed")}>
                    <span class="wv-badge" data-blocked>
                      {ctx.t("blocked")}
                    </span>
                  </ctx.ui.Tooltip>
                </Show>
              </div>
              <p class="wv-port-meta">
                {input.entry.processes.length
                  ? input.entry.processes.map((process) => `${process.name} · PID ${process.pid}`).join(", ")
                  : ctx.t("processUnknown")}
              </p>
              <p class="wv-port-meta wv-port-address">{input.entry.addresses.join(", ")}</p>
              <Show when={!input.entry.loopback}>
                <p class="wv-port-meta">{ctx.t("notLocal")}</p>
              </Show>
              <Show when={input.entry.nonWeb}>
                <p class="wv-port-meta">{ctx.t("notWebsite")}</p>
              </Show>
            </div>
            <div class="wv-port-actions">
              <ctx.ui.Tooltip value={ctx.t(copied() ? "copiedPort" : "copyPort", { port: input.entry.port })}>
                <ctx.ui.IconButton
                  icon={copied() ? "check-small" : "copy"}
                  label={ctx.t(copied() ? "copiedPort" : "copyPort", { port: input.entry.port })}
                  size="small"
                  busy={copying()}
                  disabled={store.copy.status === "copying" && !copying()}
                  onClick={() => void copy(input.entry.port)}
                />
              </ctx.ui.Tooltip>
              <Show
                when={input.entry.allowed || input.entry.reserved}
                fallback={
                  <ctx.ui.Button size="small" variant="ghost-muted" onClick={settings}>
                    {ctx.t("configure")}
                  </ctx.ui.Button>
                }
              >
                <ctx.ui.Button
                  size="small"
                  disabled={
                    input.entry.reserved ||
                    input.entry.nonWeb ||
                    !input.entry.loopback ||
                    store.launch.status === "loading"
                  }
                  onClick={() => void launch(String(input.entry.port))}
                >
                  {ctx.t("open")}
                </ctx.ui.Button>
              </Show>
            </div>
          </li>
        )
      }

      return (
        <div class="wv-panel">
          <header class="wv-toolbar">
            <h2 class="wv-toolbar-title">
              <ctx.ui.Icon name="server" size="small" />
              {ctx.t("serverPorts")}
            </h2>
            <div class="wv-toolbar-actions">
              <Show when={mode()}>
                {(value) => <span class="wv-badge">{ctx.t(value() === "trusted" ? "trusted" : "restricted")}</span>}
              </Show>
              <ctx.ui.Tooltip value={ctx.t("refreshPorts")}>
                <ctx.ui.IconButton
                  icon="outline-rotate-clockwise"
                  label={ctx.t("refreshPorts")}
                  size="normal"
                  busy={store.discovery.status === "loading"}
                  onClick={() => void refresh()}
                />
              </ctx.ui.Tooltip>
              <ctx.ui.Tooltip value={ctx.t("settings")}>
                <ctx.ui.IconButton icon="settings-gear" label={ctx.t("settings")} size="normal" onClick={settings} />
              </ctx.ui.Tooltip>
            </div>
          </header>
          <form
            aria-label={ctx.t("title")}
            class="wv-launch-form"
            onSubmit={(event) => {
              event.preventDefault()
              void launch()
            }}
          >
            <label class="wv-field-label" for={`wv-address-${props.tab.id}`}>
              {ctx.t("port")}
            </label>
            <div class="wv-launch-controls">
              <TextInput
                id={`wv-address-${props.tab.id}`}
                aria-label={ctx.t("port")}
                placeholder={ctx.t("addressExample")}
                value={store.address}
                onInput={(event) => setStore({ address: event.currentTarget.value, selected: null })}
                class="wv-field"
              />
              <ctx.ui.Button
                type="submit"
                variant="contrast"
                busy={store.launch.status === "loading"}
                disabled={!store.address.trim()}
              >
                {ctx.t("open")}
              </ctx.ui.Button>
            </div>
            <p class="wv-hint">{ctx.t("shortHelp")}</p>
            <Show when={store.launch.status === "loading"}>
              <p role="status" class="wv-status">
                <ctx.ui.Loader size="small" />
                {ctx.t("loading")}
              </p>
            </Show>
            <Show when={opened()}>
              <p role="status" class="wv-status" data-success>
                {ctx.t("opened")}
              </p>
            </Show>
            <Show when={error()}>
              {(message) => (
                <p role="alert" class="wv-status" data-error>
                  {message()}
                </p>
              )}
            </Show>
            <Show when={copyError()}>
              {(message) => (
                <p role="alert" class="wv-status" data-error>
                  {message()}
                </p>
              )}
            </Show>
            <Show when={copiedPort()}>
              {(port) => (
                <p role="status" class="wv-status">
                  <ctx.ui.Icon name="check-small" size="small" />
                  {ctx.t("copiedPort", { port: port() })}
                </p>
              )}
            </Show>
            <Show when={blockedURL()}>
              {(url) => (
                <div class="wv-status">
                  <p>{ctx.t("popupBlocked")}</p>
                  <a href={url()} target="_blank" rel="noopener noreferrer">
                    {ctx.t("retryLink")}
                  </a>
                </div>
              )}
            </Show>
          </form>
          <div class="wv-search">
            <TextInput
              type="search"
              aria-label={ctx.t("filter")}
              placeholder={ctx.t("filter")}
              value={store.query}
              onInput={(event) => setStore("query", event.currentTarget.value)}
              leadingIcon={<ctx.ui.Icon name="magnifying-glass" size="small" />}
              showClearButton={!!store.query}
              onClearClick={() => setStore("query", "")}
              class="wv-field"
            />
          </div>
          <section class="wv-results" aria-label={ctx.t("listeners")} data-scrollable>
            <Show when={discoveryError()}>
              {(message) => (
                <p role="alert" class="wv-status" data-error>
                  {message()}
                </p>
              )}
            </Show>
            <h3 class="wv-section-heading">
              <span>{ctx.t("webApps")}</span>
              <span class="wv-section-count">{webListeners().length}</span>
            </h3>
            <ul class="wv-port-list">
              <For
                each={webListeners()}
                fallback={
                  <li class="wv-empty">
                    <Show when={store.discovery.status === "loading"}>
                      <ctx.ui.Loader size="small" />
                    </Show>
                    <p>{store.discovery.status === "loading" ? ctx.t("checking") : ctx.t("empty")}</p>
                  </li>
                }
              >
                {(entry) => <PortRow entry={entry} />}
              </For>
            </ul>
            <details class="wv-other" open={!!store.query}>
              <summary>
                <ctx.ui.Icon name="chevron-right" size="small" class="wv-chevron" />
                <span>{ctx.t("otherServices")}</span>
                <span class="wv-section-count">{otherListeners().length}</span>
              </summary>
              <p class="wv-hint">{ctx.t("tcpHint")}</p>
              <ul class="wv-port-list">
                <For each={otherListeners()}>{(entry) => <PortRow entry={entry} muted />}</For>
              </ul>
            </details>
          </section>
        </div>
      )
    }

    ctx.add(Panel, {
      id: "pages",
      region: "side",
      width: 440,
      mobile: {
        get title() {
          return ctx.t("title")
        },
        kind: "menu",
        order: 50,
        icon: "globe",
      },
      list: (input) =>
        input.open.flatMap((id) => {
          if (id !== "ports" && id !== "settings") return []
          const existing = tabs.get(id)
          if (existing) return [existing]
          const tab: PanelTab = {
            id,
            get title() {
              return ctx.t(id === "settings" ? "settings" : "title")
            },
            closable: "compact",
            fallback: true,
          }
          tabs.set(id, tab)
          return [tab]
        }),
      render: (props) => <View {...props} />,
      focus: (input) => refreshers.get(`${input.session.key}/${input.tab.id}`)?.(),
    })
    ctx.add(
      MenuItem,
      (): MenuItem => ({
        menu: "session.panel",
        id: "open",
        title: ctx.t("title"),
        icon: "globe",
        order: 30,
        run() {
          const session = ctx.sessions.current()
          if (session) ctx.layout.open(key("ports"), session, { tab: "select" })
        },
      }),
    )
  },
})
