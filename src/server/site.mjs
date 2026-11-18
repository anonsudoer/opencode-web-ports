// Which hosts belong to the companion and over which scheme. Loopback always works: the UI on
// localhost and apps on *.wv.localhost over http. An optional public URL (for example
// https://opencode.example.com behind Caddy) adds that host for the UI and its subdomains for apps.
// No imports: the installer uses parsePublicUrl before dependencies are in place.
const hostname = (req) => new URL("http://" + req.headers.host).hostname

const loopback = {
  scheme: "http:",
  ui: ["127.0.0.1", "localhost", "[::1]", "opencode.wv.localhost"],
  suffix: ".wv.localhost",
}
const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/

/** Validates WEBVIEW_PUBLIC_URL: an https origin on a DNS name, with no path, query or credentials. */
export function parsePublicUrl(value) {
  if (!value) return
  let url
  try {
    url = new URL(value)
  } catch {}
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !dnsName.test(url.hostname)
  )
    throw new Error("WEBVIEW_PUBLIC_URL must look like https://opencode.example.com (a DNS name, no path).")
  return { scheme: "https:", ui: [url.hostname], suffix: "." + url.hostname, origin: url.origin }
}

export function createSite(publicUrl) {
  const pub = parsePublicUrl(publicUrl)
  const sites = pub ? [pub, loopback] : [loopback]
  /** The site a request's Host belongs to (its UI host or one of its app hosts), or undefined. */
  const of = (req) => {
    const host = hostname(req)
    return sites.find((site) => site.ui.includes(host) || host.endsWith(site.suffix))
  }
  return {
    public: pub,
    of,
    /** The browser-visible origin of this request, e.g. https://p3000-x.opencode.example.com. */
    origin: (req) => `${of(req)?.scheme ?? "http:"}//${req.headers.host}`,
    /** The first label of an app host (e.g. "p3000-ab12…"), or undefined for any other host. */
    appLabel(req) {
      const host = hostname(req)
      const site = sites.find((value) => host.endsWith(value.suffix))
      const label = site && host.slice(0, -site.suffix.length)
      return label && !label.includes(".") ? label : undefined
    },
    /** The UI host this request came in on, if it is one; app links are minted only there. */
    uiSite: (req) => sites.find((site) => site.ui.includes(hostname(req))),
  }
}
