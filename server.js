import http from "node:http";
import https from "node:https";
import { proxy, TARGET, upstream } from "./lib/proxy.js";
import { toWebRequest, sendWebResponse } from "./lib/node-adapter.js";
import { EXT } from "./lib/rewrite.js";
import { options } from "./config.js";

const PORT = Number(process.env.PORT) || 8080;
// 127.0.0.1 = this PC only. Set HOST=0.0.0.0 to accept connections from
// other devices on your network.
const HOST = process.env.HOST || "127.0.0.1";

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    const request = await toWebRequest(req);
    const response = await proxy(request);
    await sendWebResponse(res, response, req.method);
    log(req, response.status, Date.now() - started);
  } catch (err) {
    log(req, 502, Date.now() - started, err.message);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end(`Proxy error: ${err.message}`);
  }
});

server.on("clientError", (err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

// WebSocket tunnelling. fetch() can't carry an Upgrade, so live features —
// chat, notifications, hot reload — are dead without a raw socket bridge.
// Local only; Vercel functions have no equivalent hook.
if (options.proxyWebSockets) {
  server.on("upgrade", (req, clientSocket, head) => {
    let targetHost = upstream.host;
    let path = req.url;

    if (path.startsWith(EXT)) {
      const rest = path.slice(EXT.length);
      const slash = rest.indexOf("/");
      targetHost = slash === -1 ? rest : rest.slice(0, slash);
      path = slash === -1 ? "/" : rest.slice(slash);
    }

    const secure = upstream.protocol === "https:";
    const [hostname, explicitPort] = targetHost.split(":");
    const headers = { ...req.headers, host: targetHost };
    delete headers["x-forwarded-host"];
    delete headers["x-forwarded-proto"];

    const proxyReq = (secure ? https : http).request({
      hostname,
      port: explicitPort || (secure ? 443 : 80),
      path,
      method: req.method,
      headers,
    });

    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      const statusLine = `HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n`;
      const raw = Object.entries(proxyRes.headers)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]))
        .join("\r\n");

      clientSocket.write(statusLine + raw + "\r\n\r\n");
      if (proxyHead?.length) proxySocket.unshift(proxyHead);
      if (head?.length) proxySocket.write(head);

      proxySocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => proxySocket.destroy());
      proxySocket.pipe(clientSocket);
      clientSocket.pipe(proxySocket);
      console.log(`ws    ${targetHost}${path}`);
    });

    proxyReq.on("response", (res) => {
      // Upstream declined the upgrade. Relay its answer rather than hanging.
      clientSocket.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n\r\n`);
      clientSocket.destroy();
    });
    proxyReq.on("error", () => clientSocket.destroy());
    proxyReq.end();
  });
}

server.listen(PORT, HOST, () => {
  console.log("");
  console.log("  Reverse proxy running");
  console.log(`  Listening   http://${HOST}:${PORT}`);
  console.log(`  Forwarding  ${TARGET}`);
  if (upstream.hostname === "example.com") {
    console.log("");
    console.log("  !! TARGET is still the placeholder. Edit config.js.");
  }
  if (HOST === "0.0.0.0") {
    console.log("");
    console.log("  Reachable from other devices on your network.");
  }
  console.log("");
  console.log("  Press Ctrl+C to stop.");
  console.log("");
});

function log(req, status, ms, note) {
  const line = `${status}  ${req.method.padEnd(6)} ${req.url}  ${ms}ms`;
  console.log(note ? `${line}  (${note})` : line);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log("\nShutting down.");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
