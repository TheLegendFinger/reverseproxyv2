// ============================================================
//  >>> PUT YOUR TARGET URL HERE <<<
//  This is the ONLY line you have to change.
//  Everything hitting your proxy gets forwarded to this server.
// ============================================================

export const TARGET = "https://www.roblox.com/login";

// Examples:
//   "https://api.github.com"          -> proxies the whole API
//   "https://example.com/v2"          -> /users  becomes  /v2/users
//   "http://192.168.1.50:3000"        -> a box on your LAN

// ============================================================
//  Optional knobs. The defaults are fine for most cases.
// ============================================================

export const options = {
  // Drop Content-Security-Policy. Many sites ship a CSP that names their own
  // domain, which breaks once the page is served from a different host.
  stripCSP: true,

  // Drop X-Frame-Options so the proxied page can be embedded in an iframe.
  stripFrameOptions: true,

  // Drop Strict-Transport-Security. Prevents the upstream from forcing HTTPS
  // on your proxy's hostname (which would break local http testing).
  stripHSTS: true,

  // Rewrite Location headers on 3xx so redirects stay inside the proxy
  // instead of bouncing the browser to the upstream domain.
  rewriteRedirects: true,

  // Strip "Domain=" from Set-Cookie so cookies bind to your proxy's host.
  // Without this the browser silently throws every cookie away.
  rewriteCookieDomain: true,

  // How long to wait for upstream response headers, in milliseconds.
  timeoutMs: 30000,

  // Set to an array like ["GET", "HEAD"] to make the proxy read-only.
  // null means all methods are allowed.
  allowedMethods: null,

  // ---- keeping the site inside the proxy --------------------------------

  // Rewrite links in HTML so clicking around stays on your deployment
  // instead of jumping to the real domain. This is the main one.
  rewriteHtml: true,

  // Rewrite url() and @import inside stylesheets.
  rewriteCss: true,

  // Strip the upstream origin out of JavaScript so absolute fetch/XHR calls
  // become same-origin. Turn this OFF first if a site starts misbehaving —
  // some pages compare their own origin against a hardcoded string.
  rewriteJs: true,

  // Inject a small script that patches fetch, XHR, history and link clicks at
  // runtime. Catches navigation that frameworks build after the page loads.
  injectRuntimeShim: true,

  // Also proxy the site's other subdomains (cdn., static., api., img. ...)
  // through /__x/<host>/. Without this they load straight from the real domain,
  // which breaks anything CORS-sensitive or needing your session cookies.
  // Only hosts under the target's own domain are allowed.
  proxySubdomains: true,

  // Block service workers. A worker registered against the proxy caches
  // responses and keeps serving stale ones, which looks like the proxy is
  // broken long after you've fixed it.
  disableServiceWorkers: true,

  // Tunnel WebSocket connections. Local server only — Vercel functions can't
  // carry an Upgrade, so live features stay dead there.
  proxyWebSockets: true,

  // Replace the target's bare hostname in scripts with your proxy's hostname.
  // Off by default: it also corrupts analytics config, comparison strings and
  // visible text. Turn on only if a site keeps bouncing you to the real domain.
  rewriteHostStrings: false,

  // Follow the site's own redirects on the server instead of passing them to
  // the browser. This is what stops apex/www and http/https redirects from
  // kicking visitors straight off the proxy. Leave this on.
  followInternalRedirects: true,
  maxRedirectHops: 5,

  // Serve diagnostics at /__proxy and /__proxy/check.
  statusEndpoint: true,

  // How many page resources /__proxy/check will test.
  checkLimit: 60,

  // Responses larger than this stream through unmodified rather than being
  // buffered for rewriting. 8 MB.
  maxRewriteBytes: 8 * 1024 * 1024,
};
