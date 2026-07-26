// Rewrites URLs in HTML, CSS and JS so the site stays inside the proxy.
//
// Three buckets:
//   the main host (and its www/apex twin)  ->  /path
//   another host on the same domain        ->  /__x/<host>/path
//   anything else                          ->  left alone, loads direct

import { options } from "../config.js";

const SKIP_SCHEME = /^(?:data|blob|javascript|mailto|tel|sms|about|magnet):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.\-]*:/i;

/** Path prefix used to proxy the site's other subdomains. */
export const EXT = "/__x/";

const URL_ATTRS = [
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data-src",
  "data-href",
  "data-url",
  "cite",
  "background",
];

// Second-level labels that sit under a two-letter country code, so that
// example.co.uk is treated as one site rather than everything under .co.uk.
const SLD = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go", "in"]);

/** Best-effort registrable domain. Not a full public-suffix list, but close. */
export function registrableDomain(hostname) {
  const host = String(hostname).toLowerCase();
  if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(host)) return host; // IP literal
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const [sld, tld] = parts.slice(-2);
  if (SLD.has(sld) && tld.length === 2) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

/**
 * Hostnames treated as the main site.
 *
 * Sites routinely 301 between apex and www, so both forms map to bare paths.
 */
export function internalHosts(upstream) {
  const host = upstream.hostname.toLowerCase();
  const bare = host.replace(/^www\./, "");
  return [...new Set([host, bare, "www." + bare])];
}

export function createRewriter(upstream, basePath) {
  const primary = internalHosts(upstream);
  const port = upstream.port || "";
  const domain = registrableDomain(upstream.hostname);

  function isPrimaryHost(hostname) {
    return primary.includes(String(hostname).toLowerCase());
  }

  /** Same site, different subdomain — proxied under the /__x/ prefix. */
  function isSiteHost(hostname) {
    if (!options.proxySubdomains) return false;
    const h = String(hostname).toLowerCase();
    if (isPrimaryHost(h)) return false;
    return h === domain || h.endsWith("." + domain);
  }

  function stripBase(pathname) {
    let p = pathname;
    if (basePath && p.startsWith(basePath)) p = p.slice(basePath.length) || "/";
    return p.startsWith("/") ? p : "/" + p;
  }

  /**
   * Map a URL found in a page onto the proxy.
   *
   * currentHost is the host whose page we're rewriting. It matters for
   * root-relative URLs: on a page served from /__x/cdn.example.com/, an
   * href="/logo.png" means cdn.example.com/logo.png, not the main site's root.
   */
  function toProxyPath(raw, currentHost) {
    if (typeof raw !== "string") return raw;
    const v = raw.trim();
    if (!v || v.startsWith("#")) return raw;
    if (SKIP_SCHEME.test(v)) return raw;

    const onSubdomain = currentHost && !isPrimaryHost(hostOnly(currentHost));

    // Relative URLs.
    if (!HAS_SCHEME.test(v) && !v.startsWith("//")) {
      if (!onSubdomain) return raw; // resolves correctly as-is
      if (!v.startsWith("/")) return raw; // document-relative, also fine
      if (v.startsWith(EXT)) return raw; // already prefixed
      return EXT + currentHost + v;
    }

    let abs;
    try {
      abs = new URL(v.startsWith("//") ? upstream.protocol + v : v);
    } catch {
      return raw;
    }

    if (isPrimaryHost(abs.hostname) && (abs.port || "") === port) {
      return stripBase(abs.pathname) + abs.search + abs.hash;
    }
    if (isSiteHost(abs.hostname)) {
      return EXT + abs.host + abs.pathname + abs.search + abs.hash;
    }
    return raw;
  }

  function rewriteSrcset(value, currentHost) {
    return value
      .split(/\s*,\s*(?=(?:[^"']*["'][^"']*["'])*[^"']*$)/)
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return part;
        const spaceAt = trimmed.search(/\s/);
        if (spaceAt === -1) return toProxyPath(trimmed, currentHost);
        return (
          toProxyPath(trimmed.slice(0, spaceAt), currentHost) +
          trimmed.slice(spaceAt)
        );
      })
      .join(", ");
  }

  function rewriteCss(css, currentHost) {
    return css
      .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
        const fixed = toProxyPath(u, currentHost);
        return fixed === u ? m : `url(${q}${fixed}${q})`;
      })
      .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => {
        const fixed = toProxyPath(u, currentHost);
        return fixed === u ? m : `@import ${q}${fixed}${q}`;
      });
  }

  /**
   * Rewrite absolute site URLs inside script source to proxy paths.
   *
   * Deliberately conservative: only full origins are touched. Replacing bare
   * hostnames as well catches a few more cases but corrupts analytics config,
   * comparison strings and display text, which breaks more than it fixes.
   * `rewriteHostStrings` turns that on for sites that need it.
   */
  function rewriteJs(js, proxyHost) {
    let out = js;

    // One pass over every origin under the site's domain. Scripts calling an
    // API subdomain are the main thing this catches — left absolute they go
    // cross-origin to the real host and get blocked by CORS.
    const pattern = new RegExp(
      `(?:https?:)?//((?:[a-z0-9-]+\\.)*${escapeRe(domain)}(?::\\d+)?)`,
      "gi"
    );
    out = out.replace(pattern, (match, hostPort) => {
      const bare = hostPort.replace(/:\d+$/, "").toLowerCase();
      if (isPrimaryHost(bare) && (hostPort.split(":")[1] || "") === port) return "";
      if (isSiteHost(bare)) return EXT + hostPort;
      return match;
    });

    if (options.rewriteHostStrings && proxyHost) {
      const ordered = [...primary].sort((a, b) => b.length - a.length);
      for (const h of ordered) {
        out = out.split(port ? `${h}:${port}` : h).join(proxyHost);
      }
    }
    return out;
  }

  function rewriteAttributes(html, currentHost) {
    const attrPattern = new RegExp(
      `\\b(${URL_ATTRS.join("|")})(\\s*=\\s*)("([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
      "gi"
    );
    let out = html.replace(attrPattern, (m, name, eq, _a, dq, sq, bare) => {
      const value = dq ?? sq ?? bare ?? "";
      const fixed = toProxyPath(value, currentHost);
      if (fixed === value) return m;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
      return `${name}${eq}${quote}${fixed}${quote}`;
    });

    out = out.replace(
      /\b(srcset|data-srcset|imagesrcset)(\s*=\s*)("([^"]*)"|'([^']*)')/gi,
      (m, name, eq, _a, dq, sq) => {
        const value = dq ?? sq ?? "";
        const fixed = rewriteSrcset(value, currentHost);
        if (fixed === value) return m;
        return `${name}${eq}${dq !== undefined ? '"' : "'"}${fixed}${dq !== undefined ? '"' : "'"}`;
      }
    );

    out = out.replace(/\bstyle(\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, eq, _a, dq, sq) => {
      const value = dq ?? sq ?? "";
      if (!/url\(/i.test(value)) return m;
      const fixed = rewriteCss(value, currentHost);
      if (fixed === value) return m;
      return `style${eq}${dq !== undefined ? '"' : "'"}${fixed}${dq !== undefined ? '"' : "'"}`;
    });

    out = out.replace(/<meta\b[^>]*>/gi, (tag) => {
      if (!/http-equiv\s*=\s*['"]?refresh/i.test(tag)) return tag;
      return tag.replace(
        /(content\s*=\s*["'][^"']*?url\s*=\s*)([^"';]+)/i,
        (m, prefix, url) => prefix + toProxyPath(url, currentHost)
      );
    });

    // Integrity hashes stop matching once we rewrite a script or stylesheet,
    // and the browser then refuses to run the file at all.
    out = out.replace(/\sintegrity\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");

    return out;
  }

  function rewriteHtml(
    html,
    { rewriteInlineJs = true, shim = "", proxyHost = "", currentHost = "" } = {}
  ) {
    const stash = [];
    const ph = (i) => `\u0000RP${i}\u0000`;

    let work = html.replace(
      /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi,
      (m, attrs, body) => {
        const isJson = /type\s*=\s*['"]?application\/(ld\+)?json/i.test(attrs);
        const newBody = isJson || rewriteInlineJs ? rewriteJs(body, proxyHost) : body;
        stash.push(`<script${rewriteAttributes(attrs, currentHost)}>${newBody}</script>`);
        return ph(stash.length - 1);
      }
    );

    work = work.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (m, attrs, body) => {
      stash.push(`<style${attrs}>${rewriteCss(body, currentHost)}</style>`);
      return ph(stash.length - 1);
    });

    work = rewriteAttributes(work, currentHost);
    if (shim) work = injectShim(work, shim);

    return work.replace(/\u0000RP(\d+)\u0000/g, (m, i) => stash[Number(i)]);
  }

  return {
    toProxyPath,
    rewriteHtml,
    rewriteCss,
    rewriteJs,
    isPrimaryHost,
    isSiteHost,
    primary,
    domain,
  };
}

function hostOnly(hostWithPort) {
  return String(hostWithPort).replace(/:\d+$/, "");
}

function injectShim(html, shim) {
  const tag = `<script>${shim}</script>`;
  const head = html.match(/<head\b[^>]*>/i);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const htm = html.match(/<html\b[^>]*>/i);
  if (htm) {
    const at = htm.index + htm[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
