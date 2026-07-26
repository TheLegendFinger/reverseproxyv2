import { TARGET, options } from "../config.js";
import { createRewriter, internalHosts, EXT } from "./rewrite.js";
import { buildShim } from "./client-shim.js";

// Headers that describe a single network hop and must never be forwarded.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const upstream = new URL(TARGET);
const basePath = upstream.pathname.replace(/\/+$/, "");
const hosts = internalHosts(upstream);

const rewriter = createRewriter(upstream, basePath);
const shim = options.injectRuntimeShim ? buildShim(upstream, basePath) : "";

/**
 * Proxy a web-standard Request to the configured upstream.
 *
 * @param {Request} request
 * @param {{ pathOverride?: string }} [opts]
 * @returns {Promise<Response>}
 */
export async function proxy(request, opts = {}) {
  const incoming = new URL(request.url);
  const path = opts.pathOverride ?? incoming.pathname;

  if (options.statusEndpoint && path === "/__proxy") {
    return statusPage(incoming);
  }
  if (options.statusEndpoint && path === "/__proxy/check") {
    return checkPage(incoming);
  }

  if (options.allowedMethods && !options.allowedMethods.includes(request.method)) {
    return text(405, `Method ${request.method} not allowed by this proxy.`, {
      allow: options.allowedMethods.join(", "),
    });
  }

  // Subdomain routing: /__x/cdn.example.com/foo -> https://cdn.example.com/foo
  let currentHost = upstream.host;
  let targetUrl;

  if (path.startsWith(EXT)) {
    const rest = path.slice(EXT.length);
    const slash = rest.indexOf("/");
    const wanted = slash === -1 ? rest : rest.slice(0, slash);
    const subPath = slash === -1 ? "/" : rest.slice(slash);

    if (!rewriter.isSiteHost(wanted.replace(/:\d+$/, ""))) {
      // Refusing anything outside the configured site keeps this a mirror of
      // one site rather than an open relay anyone can point anywhere.
      return text(403, `This proxy only serves ${rewriter.domain} and its subdomains.`);
    }
    currentHost = wanted;
    targetUrl = new URL(subPath + incoming.search, upstream.protocol + "//" + wanted);
  } else {
    targetUrl = new URL(basePath + path + incoming.search, upstream.origin);
  }

  // ---- build outbound headers -------------------------------------------
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k)) continue;
    if (k === "host") continue; // fetch derives this from targetUrl
    if (k === "content-length") continue; // recalculated by fetch
    if (k === "accept-encoding") continue; // see note below
    if (k.startsWith("x-vercel-")) continue; // platform noise
    if (k === "x-forwarded-host" || k === "x-forwarded-proto") continue;
    headers.set(key, value);
  }

  // accept-encoding is stripped on purpose. Node's fetch transparently
  // decompresses the response, so forwarding the client's preference would hand
  // back a decompressed body still labelled `content-encoding: gzip` and the
  // browser would choke on it.

  // Some sites vary their response on Referer or Origin and will bounce a
  // request whose origin doesn't match theirs, so both are rewritten upstream.
  if (headers.has("referer")) {
    headers.set("referer", swapOrigin(headers.get("referer")));
  }
  if (headers.has("origin")) {
    headers.set("origin", upstream.origin);
  }

  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));

  const clientIp =
    request.headers.get("x-forwarded-for") ?? request.headers.get("x-real-ip");
  if (clientIp) headers.set("x-forwarded-for", clientIp);

  // ---- body --------------------------------------------------------------
  let body;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 0) body = buf;
  }

  // ---- send --------------------------------------------------------------
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  let upstreamRes;
  let chainCookies = [];
  try {
    const result = await fetchFollowing(targetUrl, {
      method: request.method,
      headers,
      body,
      signal: controller.signal,
    });
    upstreamRes = result.response;
    chainCookies = result.cookies;
  } catch (err) {
    const reason =
      err.name === "AbortError"
        ? `Upstream did not respond within ${options.timeoutMs}ms.`
        : err.message;
    return text(502, `Proxy could not reach ${upstream.origin}\n\n${reason}`);
  } finally {
    clearTimeout(timer);
  }

  // ---- rebuild response headers -----------------------------------------
  const out = new Headers();
  for (const [key, value] of upstreamRes.headers) {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k)) continue;
    if (k === "content-encoding" || k === "content-length") continue;
    if (k === "set-cookie") continue; // handled below
    if (k === "location") continue; // handled below
    if (options.stripHSTS && k === "strict-transport-security") continue;
    if (options.stripFrameOptions && k === "x-frame-options") continue;
    if (
      options.stripCSP &&
      (k === "content-security-policy" || k === "content-security-policy-report-only")
    ) {
      continue;
    }
    out.set(key, value);
  }

  const location = upstreamRes.headers.get("location");
  if (location) out.set("location", rewriteLocation(location, upstreamRes.url));

  // ---- cookies -----------------------------------------------------------
  const overHttps = incoming.protocol === "https:";
  for (const cookie of chainCookies) {
    out.append("set-cookie", rewriteCookie(cookie, overHttps));
  }

  // ---- body -------------------------------------------------------------
  const bodyless =
    request.method === "HEAD" || [204, 205, 304].includes(upstreamRes.status);

  if (bodyless) {
    return new Response(null, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: out,
    });
  }

  const kind = rewriteKind(upstreamRes.headers.get("content-type"));

  // Anything we aren't rewriting streams straight through, so large images and
  // downloads never get buffered into memory.
  if (!kind) {
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: out,
    });
  }

  const raw = await upstreamRes.arrayBuffer();

  if (raw.byteLength > options.maxRewriteBytes) {
    return new Response(raw, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: out,
    });
  }

  const charset = charsetOf(upstreamRes.headers.get("content-type"));
  let content;
  try {
    content = new TextDecoder(charset).decode(raw);
  } catch {
    content = new TextDecoder("utf-8").decode(raw);
  }

  if (kind === "html") {
    content = rewriter.rewriteHtml(content, {
      rewriteInlineJs: options.rewriteJs,
      shim,
      proxyHost: incoming.host,
      currentHost,
    });
  } else if (kind === "css") {
    content = rewriter.rewriteCss(content, currentHost);
  } else if (kind === "js") {
    content = rewriter.rewriteJs(content, incoming.host);
  }

  return new Response(content, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: out,
  });
}

/**
 * Fetch, following redirects that stay on the site ourselves rather than
 * handing them to the browser.
 *
 * This is the difference between the proxy working and the visitor being dumped
 * on the real domain. Sites very commonly 301 from apex to www, from http to
 * https, or from `/page` to `/page/`. Passing any of those through means the
 * browser leaves the proxy on the very first request. Redirects pointing
 * somewhere genuinely external are still passed through untouched.
 *
 * Set-Cookie headers are collected from every hop, because login flows routinely
 * set a session cookie on a 302 that would otherwise be dropped.
 */
async function fetchFollowing(startUrl, init) {
  let url = startUrl;
  let current = init;
  const cookies = [];
  const jar = [];

  for (let hop = 0; hop <= options.maxRedirectHops; hop++) {
    if (jar.length) {
      const headers = new Headers(current.headers);
      const existing = headers.get("cookie");
      headers.set("cookie", [existing, jar.join("; ")].filter(Boolean).join("; "));
      current = { ...current, headers };
    }

    const response = await fetch(url, { ...current, redirect: "manual" });

    collectCookies(response, cookies, jar);

    if (!options.followInternalRedirects) return { response, cookies };
    if (!REDIRECT_CODES.has(response.status)) return { response, cookies };

    const location = response.headers.get("location");
    if (!location) return { response, cookies };

    let next;
    try {
      next = new URL(location, url);
    } catch {
      return { response, cookies };
    }

    // Off-site redirect: let the browser handle it. Redirects onto the site's
    // own subdomains are handed back so they get the /__x/ prefix instead.
    if (!hosts.includes(next.hostname.toLowerCase())) {
      return { response, cookies };
    }

    // Don't leave an unread body hanging on an intermediate hop.
    response.body?.cancel().catch(() => {});

    // 301/302/303 turn the follow-up request into a GET.
    if ([301, 302, 303].includes(response.status) && current.method !== "HEAD") {
      current = { ...current, method: "GET", body: undefined };
    }
    url = next;
  }

  // Too many hops. Fetch once more without following so the client sees it.
  const response = await fetch(url, { ...current, redirect: "manual" });
  collectCookies(response, cookies, jar);
  return { response, cookies };
}

function collectCookies(response, cookies, jar) {
  const found =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie")].filter(Boolean);

  for (const cookie of found) {
    cookies.push(cookie);
    const pair = cookie.split(";")[0];
    if (pair.includes("=")) jar.push(pair.trim());
  }
}

/** Point a Referer at the upstream so origin-sensitive endpoints accept it. */
function swapOrigin(value) {
  try {
    const url = new URL(value);
    return upstream.origin + url.pathname + url.search;
  } catch {
    return value;
  }
}

function rewriteLocation(location, baseUrl) {
  if (!options.rewriteRedirects) return location;
  try {
    const abs = new URL(location, baseUrl || upstream.origin);

    if (hosts.includes(abs.hostname.toLowerCase())) {
      let p = abs.pathname;
      if (basePath && p.startsWith(basePath)) p = p.slice(basePath.length) || "/";
      if (!p.startsWith("/")) p = "/" + p;
      return p + abs.search + abs.hash;
    }
    if (rewriter.isSiteHost(abs.hostname)) {
      return EXT + abs.host + abs.pathname + abs.search + abs.hash;
    }
    return location;
  } catch {
    return location;
  }
}

function rewriteCookie(cookie, overHttps) {
  let out = cookie;
  if (options.rewriteCookieDomain) {
    out = out.replace(/;\s*Domain=[^;]*/gi, "");
  }
  if (!overHttps) {
    // Secure cookies are dropped over plain http, and SameSite=None is only
    // valid alongside Secure, so both have to be downgraded together.
    out = out.replace(/;\s*Secure/gi, "");
    out = out.replace(/;\s*SameSite=None/gi, "; SameSite=Lax");
  }
  return out;
}

/** Which rewriter, if any, applies to this content type. */
function rewriteKind(contentType) {
  if (!contentType) return null;
  const type = contentType.split(";")[0].trim().toLowerCase();

  if (options.rewriteHtml && (type === "text/html" || type === "application/xhtml+xml")) {
    return "html";
  }
  if (options.rewriteCss && type === "text/css") return "css";
  if (
    options.rewriteJs &&
    (type === "application/javascript" ||
      type === "text/javascript" ||
      type === "application/x-javascript")
  ) {
    return "js";
  }
  return null;
}

function charsetOf(contentType) {
  const match = contentType && contentType.match(/charset\s*=\s*["']?([\w-]+)/i);
  return match ? match[1] : "utf-8";
}

function text(status, message, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...extraHeaders },
  });
}

/**
 * Diagnostic page at /__proxy. Confirms which build is deployed and probes the
 * upstream, which turns "it isn't working" into a specific cause.
 */
async function statusPage(incoming) {
  let probe = { ok: false };
  try {
    const res = await fetch(upstream.origin + (basePath || "/"), {
      redirect: "manual",
      headers: { "user-agent": "reverse-proxy-status-check" },
    });
    probe = {
      ok: true,
      status: res.status,
      location: res.headers.get("location"),
      contentType: res.headers.get("content-type"),
    };
    res.body?.cancel().catch(() => {});
  } catch (err) {
    probe = { ok: false, error: err.message };
  }

  const redirects = probe.ok && REDIRECT_CODES.has(probe.status);
  const escapes =
    redirects &&
    probe.location &&
    !hosts.includes(safeHost(probe.location, upstream.origin));

  const rows = [
    ["Target", TARGET],
    ["Main host", hosts.join(", ")],
    ["Subdomains proxied", options.proxySubdomains ? `*.${rewriter.domain}` : "off"],
    ["Proxy host", incoming.host],
    ["Upstream probe", probe.ok ? `${probe.status}` : `failed — ${probe.error}`],
    ["Upstream redirects to", probe.location || "(none)"],
    ["Follow redirects", String(options.followInternalRedirects)],
    ["Rewrite HTML", String(options.rewriteHtml)],
    ["Rewrite JS", String(options.rewriteJs)],
    ["Runtime shim", String(options.injectRuntimeShim)],
  ];

  let verdict;
  if (!probe.ok) {
    verdict = "The upstream could not be reached at all. Check the TARGET value.";
  } else if (escapes) {
    verdict =
      `The site redirects to ${probe.location}, which is a different host than ` +
      `the one configured. Set TARGET to that URL exactly and redeploy.`;
  } else if (redirects) {
    verdict =
      "The site redirects, but to a host this proxy treats as internal, so it " +
      "is followed server-side. This is fine.";
  } else {
    verdict = "The upstream responds directly with no redirect. Looks healthy.";
  }

  const html = `<!doctype html><meta charset="utf-8">
<title>Proxy status</title>
<style>
body{font:14px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;max-width:46rem;margin:3rem auto;padding:0 1.5rem;color:#111}
h1{font-size:1.1rem;letter-spacing:.02em;text-transform:uppercase;color:#666;margin-bottom:1.5rem}
table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}
td{padding:.45rem .75rem;border-bottom:1px solid #eee;vertical-align:top}
td:first-child{color:#666;white-space:nowrap;width:14rem}
.v{padding:1rem 1.25rem;background:#f6f6f6;border-left:3px solid #333}
</style>
<h1>Reverse proxy status</h1>
<table>${rows
    .map(
      ([k, v]) =>
        `<tr><td>${esc(k)}</td><td>${esc(String(v ?? ""))}</td></tr>`
    )
    .join("")}</table>
<div class="v">${esc(verdict)}</div>
<p><a href="/__proxy/check">Run a full resource check &rarr;</a></p>`;

  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Load the site's front page through the proxy, pull out every resource it
 * asks for, and fetch each one the same way the browser would.
 *
 * The point is to surface the two failure modes that actually matter: a
 * resource that errors, and a resource whose URL still points at the real
 * domain (an "escape" — the rewriter missed it).
 */
async function checkPage(incoming) {
  const origin = incoming.origin;
  const started = Date.now();
  let html = "";
  let homeStatus = 0;
  let homeError = null;

  try {
    const res = await proxy(new Request(origin + "/"));
    homeStatus = res.status;
    html = await res.text();
  } catch (err) {
    homeError = err.message;
  }

  // Pull out everything the page would request.
  const found = new Map();
  const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) && found.size < options.checkLimit) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith("#") || /^(data|javascript|mailto|tel|about):/i.test(raw)) {
      continue;
    }
    if (!found.has(raw)) found.set(raw, true);
  }

  const results = [];
  const list = [...found.keys()];

  // Six at a time — enough to be quick without hammering the upstream.
  for (let i = 0; i < list.length; i += 6) {
    const batch = list.slice(i, i + 6);
    const settled = await Promise.all(batch.map((u) => probeOne(u, origin)));
    results.push(...settled);
  }

  const escaped = results.filter((r) => r.kind === "escaped");
  const failed = results.filter((r) => r.kind === "failed");
  const external = results.filter((r) => r.kind === "external");
  const ok = results.filter((r) => r.kind === "ok");

  const verdict = homeError
    ? `The front page could not be loaded at all: ${homeError}`
    : escaped.length
      ? `${escaped.length} resource(s) still point at the real domain. The rewriter missed them — these are the ones breaking the page.`
      : failed.length
        ? `${failed.length} resource(s) failed to load through the proxy. Check their paths below.`
        : `All ${ok.length} same-origin resources loaded. Anything still broken is likely runtime JavaScript rather than a missing file.`;

  const section = (title, rows, note) =>
    rows.length
      ? `<h2>${esc(title)} <span class="n">${rows.length}</span></h2>` +
        (note ? `<p class="note">${esc(note)}</p>` : "") +
        `<table>${rows
          .map(
            (r) =>
              `<tr><td class="s ${r.kind}">${esc(String(r.status || "—"))}</td>` +
              `<td class="u">${esc(r.url)}</td>` +
              `<td class="t">${esc(r.type || "")}</td></tr>`
          )
          .join("")}</table>`
      : "";

  const body = `<!doctype html><meta charset="utf-8">
<title>Proxy check</title>
<style>
body{font:13px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;max-width:60rem;margin:2.5rem auto;padding:0 1.5rem;color:#111}
h1{font-size:1.05rem;text-transform:uppercase;letter-spacing:.03em;color:#666;margin-bottom:.4rem}
h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:#666;margin:2rem 0 .5rem}
.n{background:#eee;border-radius:.6rem;padding:0 .5rem;color:#333}
.v{padding:1rem 1.25rem;background:#f6f6f6;border-left:3px solid #333;margin:1.25rem 0}
.note{color:#666;margin:.25rem 0 .75rem}
table{border-collapse:collapse;width:100%}
td{padding:.3rem .6rem;border-bottom:1px solid #eee;vertical-align:top}
.s{width:3.5rem;font-weight:700}
.s.ok{color:#137333}.s.failed{color:#c5221f}.s.escaped{color:#b06000}.s.external{color:#888}
.u{word-break:break-all}
.t{color:#888;white-space:nowrap;width:11rem}
a{color:#333}
</style>
<h1>Proxy check</h1>
<p>Front page ${homeStatus || "—"} &middot; ${results.length} resources tested &middot; ${Date.now() - started}ms &middot; <a href="/__proxy">status</a></p>
<div class="v">${esc(verdict)}</div>
${section("Escaped to the real domain", escaped, "These URLs were not rewritten. They load from the real site, so they miss your session and get blocked by CORS.")}
${section("Failed", failed, "Requested through the proxy but did not come back cleanly.")}
${section("Third party", external, "Genuinely external hosts. Expected to load direct — only a problem if they are CORS-locked to the real origin.")}
${section("OK", ok)}`;

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

  async function probeOne(raw, base) {
    let url;
    try {
      url = new URL(raw, base);
    } catch {
      return { url: raw, kind: "failed", status: "bad", type: "unparseable" };
    }

    // Absolute and pointing back at the site itself: the rewriter missed it.
    if (url.origin !== base) {
      const host = url.hostname.toLowerCase();
      // Deliberately checks the domain family directly rather than going
      // through isSiteHost(), which is gated on proxySubdomains. With that
      // option off these are exactly the URLs escaping the proxy, so they must
      // still be reported rather than written off as third party.
      const mine =
        hosts.includes(host) ||
        host === rewriter.domain ||
        host.endsWith("." + rewriter.domain);
      return {
        url: raw,
        kind: mine ? "escaped" : "external",
        status: mine ? "!" : "ext",
        type: host,
      };
    }

    try {
      const res = await proxy(new Request(url.href));
      const type = (res.headers.get("content-type") || "").split(";")[0];
      res.body?.cancel().catch(() => {});
      return {
        url: url.pathname + url.search,
        kind: res.status < 400 ? "ok" : "failed",
        status: res.status,
        type,
      };
    } catch (err) {
      return { url: url.pathname, kind: "failed", status: "err", type: err.message };
    }
  }
}

function safeHost(value, base) {
  try {
    return new URL(value, base).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

export { TARGET, upstream };
