# Reverse Proxy

A single-target reverse proxy. Everything that hits it gets forwarded to one
upstream server. Same engine runs on Vercel and on your Windows PC.

No dependencies. Just Node 18.17+.

## Set the target

Open `config.js` and change one line:

```js
export const TARGET = "https://example.com";
```

That's the whole configuration. If `TARGET` has a path, it becomes a prefix —
`https://example.com/v2` turns a request for `/users` into `/v2/users`.

---

## Run it on Windows

1. Install [Node.js](https://nodejs.org) (LTS installer, click through the defaults).
2. Double-click **`start-windows.bat`**.
3. Open <http://localhost:8080>.

Windows Firewall will pop up the first time. **Allow** it, or the server can't
accept connections.

A console window stays open showing every request. Close it or press Ctrl+C to stop.

### Change the port

```
set PORT=3000
node server.js
```

### Reach it from other devices on your network

By default the server only listens on `127.0.0.1`, meaning this PC only. To open
it to your LAN:

```
set HOST=0.0.0.0
node server.js
```

Then other devices use `http://<your-pc-ip>:8080`. Find your IP with `ipconfig`.

To reach it from *outside* your network you need either a router port-forward or
a tunnel — [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
is free and doesn't require touching your router.

---

## Deploy it on Vercel

1. Push this folder to a GitHub repo.
2. On [vercel.com](https://vercel.com) → **Add New** → **Project** → import the repo.
3. Leave every build setting at its default. Click **Deploy**.

`vercel.json` routes every path into `api/proxy.js`, so `your-app.vercel.app/anything`
forwards to `TARGET/anything`.

To change the target later, edit `config.js`, commit, and push — Vercel redeploys
automatically.

---

## Files

| File | What it does |
|---|---|
| `config.js` | **The target URL and options. The only file you need to edit.** |
| `lib/proxy.js` | The proxy engine. Takes a `Request`, returns a `Response`. |
| `lib/rewrite.js` | Rewrites URLs in HTML/CSS/JS so the site stays on the proxy. |
| `lib/client-shim.js` | Script injected into pages to catch runtime navigation. |
| `lib/node-adapter.js` | Bridges Node's `req`/`res` to web `Request`/`Response`. |
| `server.js` | Local server entry point. |
| `api/proxy.js` | Vercel serverless entry point. |
| `start-windows.bat` | Double-click launcher for Windows. |
| `vercel.json` | Routes all paths to the function. |

Two paths are reserved: `/__proxy` for the status page (turn off with
`statusEndpoint: false`) and `/api/proxy` on Vercel.

---

## What it handles

**Keeping the whole site on the proxy.** Links, assets and API calls that point at
the upstream get rewritten to paths on your deployment, so browsing around never
sends the visitor to the real domain. That covers:

- `href`, `src`, `action`, `poster`, `srcset`, `imagesrcset`, inline `style`
- `<base href>` — critical, since one of these silently re-points every relative
  URL on the page at the real site
- `<meta http-equiv="refresh">` redirects
- `url()` and `@import` in both `<style>` blocks and proxied `.css` files
- absolute URLs inside `<script>` blocks, JSON-LD, and proxied `.js` files
- `integrity` hashes are dropped, since rewritten files no longer match them

**The site's own subdomains.** Assets and APIs on `cdn.`, `static.`, `api.` and
friends are proxied through `/__x/<host>/`. Left alone they load straight from the
real domain, which breaks anything needing your session cookies and gets
XHR/fetch calls blocked by CORS. Only hosts under the target's own registrable
domain are allowed — anything else gets a 403, so this stays a mirror of one site
rather than an open relay.

**WebSockets**, on the local server. Live chat, notifications and anything else
real-time need a raw socket bridge, which `fetch` can't provide. Vercel functions
can't carry an `Upgrade` at all, so those features stay dead there.

**Service workers are blocked.** A worker registered against the proxy origin
caches proxied responses and keeps serving stale ones long after you've fixed
something, which looks exactly like the proxy being broken.

**The site's own redirects.** Most sites 301 between their apex and `www` forms,
or from `/page` to `/page/`. Those redirects are followed on the server so the
browser never sees them — otherwise the visitor gets bounced onto the real domain
on the very first request. Redirects pointing somewhere genuinely external are
still passed through. `Set-Cookie` headers are collected from every hop, since
login flows often set the session cookie on a 302.

**Runtime navigation.** A small script is injected into each page that patches
`fetch`, `XMLHttpRequest`, `history.pushState`, `window.open`, `setAttribute` and
click/submit events. Static rewriting only sees the markup as delivered; this
catches links and requests a framework builds afterwards.

**Everything else:**

- **Compression.** `accept-encoding` is stripped outbound and `content-encoding`
  inbound, so you never get a decompressed body still labelled as gzip — the
  single most common way a hand-rolled proxy breaks.
- **Redirects.** `Location` headers pointing at the upstream get rewritten to
  relative paths, so 3xx responses stay inside the proxy.
- **Cookies.** `Domain=` is stripped so cookies bind to your host instead of being
  silently discarded. Over plain http, `Secure` is dropped and `SameSite=None` is
  downgraded to `Lax` (they're invalid together otherwise). Multiple `Set-Cookie`
  headers stay separate, so `Expires=` commas don't corrupt them.
- **Hop-by-hop headers.** `Connection`, `Transfer-Encoding`, `Upgrade` and friends
  are dropped in both directions per RFC 7230.
- **Streaming.** Only HTML, CSS and JS are buffered for rewriting. Images, video
  and downloads stream straight through, so large files don't blow up memory.
- **Failures.** Unreachable or slow upstreams return a plain 502 instead of hanging.

## Known limits

- **Only the site's own domain is proxied.** Assets on a genuinely third-party
  host — Google Fonts, an analytics CDN, an embedded video player — still load
  direct. That's usually fine, but anything CORS-locked to the real origin fails.
- **WebSockets work locally only.** Vercel functions can't carry an `Upgrade`.
- **Logins are hit and miss.** OAuth redirects, CSRF tokens and origin checks are
  usually bound to the real domain and will reject a proxy.
- **Request bodies are buffered**, not streamed. Vercel caps them at 4.5 MB on the
  Hobby plan anyway.
- **Reserved paths:** `/__x/` for subdomains, `/__proxy` for the status page,
  `/api/proxy` on Vercel.
- Vercel functions time out (10s on Hobby by default), so long-polling upstreams
  get cut off there. The local server has no such limit.

## Checking what's wrong

Visit **`/__proxy/check`** on your deployment. It loads the site's front page
through the proxy, pulls out every resource the page asks for, and fetches each
one the way a browser would. Results are grouped:

- **Escaped to the real domain** — URLs the rewriter missed. They load from the
  real site, so they miss your session and get blocked by CORS. These are almost
  always what's breaking the page.
- **Failed** — requested through the proxy but didn't come back cleanly.
- **Third party** — genuinely external hosts, expected to load direct.
- **OK** — loaded fine.

It replaces reading the browser console for most problems.

Visit **`/__proxy`** for the shorter version. It shows the target, which hostnames are
treated as the same site, and what the upstream actually returns when probed —
including whether it redirects and to where.

If it reports the site redirecting to a host that isn't in the "same site" list,
set `TARGET` to that exact URL and redeploy. That's the usual cause of landing on
the real site.

If the page doesn't load at all, the deployment isn't running this code — check
that `vercel.json` and `package.json` are at the top level of the repo rather
than inside a subfolder.

## If a site renders wrong

Open the browser console (F12) and look at the failed requests first — the
hostname in a failing URL usually names the cause outright.

Then work through `config.js` in this order:

1. `rewriteJs: false` — the most aggressive transform. It blanks the site's
   origins out of every script, which breaks pages that compare their own origin
   against a hardcoded string.
2. `proxySubdomains: false` — if subdomain assets 404 or come back wrong.
3. `injectRuntimeShim: false` — if scripts throw errors on load.
4. `stripCSP: false` — if embedded content behaves oddly.
5. `rewriteHostStrings: true` — the opposite direction. Turn this **on** only if
   the site keeps bouncing you to the real domain despite everything above.

Turning 1–4 off gives you a plain forwarding proxy with no page rewriting.
