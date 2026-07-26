import { Readable } from "node:stream";

// Headers that would throw or misbehave if copied onto a fetch Request.
const SKIP_INBOUND = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

/**
 * Turn a Node IncomingMessage into a web-standard Request.
 * @param {import("node:http").IncomingMessage} req
 * @param {{ protocol?: string }} [opts]
 * @returns {Promise<Request>}
 */
export async function toWebRequest(req, opts = {}) {
  const proto =
    opts.protocol ??
    (req.headers["x-forwarded-proto"]?.split(",")[0].trim() ||
      (req.socket?.encrypted ? "https" : "http"));
  const host = req.headers.host ?? "localhost";
  const url = `${proto}://${host}${req.url}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (SKIP_INBOUND.has(key.toLowerCase())) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length) {
      const buf = Buffer.concat(chunks);
      if (buf.length) body = buf;
    }
  }

  return new Request(url, { method: req.method, headers, body });
}

/**
 * Write a web-standard Response out through a Node ServerResponse.
 * @param {import("node:http").ServerResponse} res
 * @param {Response} response
 * @param {string} method
 */
export async function sendWebResponse(res, response, method) {
  const headers = {};
  for (const [key, value] of response.headers) {
    if (key.toLowerCase() === "set-cookie") continue;
    headers[key] = value;
  }

  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  if (cookies.length) headers["set-cookie"] = cookies;

  res.writeHead(response.status, headers);

  if (!response.body || method === "HEAD") {
    res.end();
    return;
  }

  const stream = Readable.fromWeb(response.body);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

/** True if the argument is a web-standard Request rather than a Node req. */
export function isWebRequest(value) {
  return (
    value &&
    typeof value.url === "string" &&
    /^https?:\/\//i.test(value.url) &&
    typeof value.headers?.get === "function"
  );
}
