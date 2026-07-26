import { proxy } from "../lib/proxy.js";
import { toWebRequest, sendWebResponse, isWebRequest } from "../lib/node-adapter.js";

const SELF = "/api/proxy";

// vercel.json rewrites every path here. Vercel normally preserves the original
// path on the request, but if the rewrite ever leaks the function's own path
// through we strip it so the upstream doesn't receive "/api/proxy/...".
// If your upstream genuinely serves routes under /api/proxy, delete this.
function normalisePath(pathname) {
  if (pathname === SELF) return "/";
  if (pathname.startsWith(SELF + "/")) return pathname.slice(SELF.length);
  return pathname;
}

export default async function handler(request, maybeRes) {
  // Vercel's Node runtime can invoke either signature depending on config,
  // so support both rather than betting on one.
  if (isWebRequest(request)) {
    const pathOverride = normalisePath(new URL(request.url).pathname);
    return proxy(request, { pathOverride });
  }

  const req = request;
  const res = maybeRes;
  try {
    const webRequest = await toWebRequest(req, { protocol: "https" });
    const pathOverride = normalisePath(new URL(webRequest.url).pathname);
    const response = await proxy(webRequest, { pathOverride });
    await sendWebResponse(res, response, req.method);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end(`Proxy error: ${err.message}`);
  }
}
