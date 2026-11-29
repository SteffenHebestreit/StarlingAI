/**
 * The automation browser's only way out (policy.mjs says what it may reach and why).
 *
 * An HTTP proxy for Chrome's `--proxy-server`: HTTPS goes through CONNECT tunnels, plain HTTP as
 * absolute-URI requests. Each connection is checked as it opens and sent to the address that was
 * checked. A refusal answers 403 and logs the host (never the path or a header). No dependencies:
 * it runs on the plain node image.
 */
import http from "node:http";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { allowList, pickTarget } from "./policy.mjs";

const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 120_000;
/** Request headers that are for this proxy, not for the site. */
const PROXY_HEADERS = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate"]);

const defaultResolve = (host) => lookup(host, { all: true, verbatim: true });

/** `host:port` of a CONNECT line, IPv6 in brackets; undefined when it does not read as one. */
export function parseAuthority(authority) {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(String(authority ?? "").trim());
  if (!match) return undefined;
  const port = Number(match[2]);
  return port > 0 && port < 65_536 ? { host: match[1], port } : undefined;
}

export function createEgressProxy({ allowed = allowList(process.env["BROWSER_EGRESS_ALLOW"]), resolve = defaultResolve, connect = net.connect, log = console.log } = {}) {
  const refuse = (host, why) => log(JSON.stringify({ msg: "refused", host: String(host).slice(0, 200), why }));

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("Only absolute http:// URLs are proxied.");
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end("Only http:// is proxied without CONNECT.");
      return;
    }
    const target = await pickTarget(url.hostname, allowed, resolve);
    if ("refused" in target) {
      refuse(url.hostname, target.refused);
      res.writeHead(403, { "content-type": "text/plain" }).end(`Blocked by the browser's egress policy: ${target.refused}.`);
      return;
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !PROXY_HEADERS.has(name.toLowerCase())));
    const upstream = http.request({
      host: target.address,
      family: target.family,
      port: Number(url.port || 80),
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host },
      timeout: CONNECT_TIMEOUT_MS,
      createConnection: (options) => connect({ host: target.address, port: options.port, family: target.family }),
    }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
    req.pipe(upstream);
  });

  server.on("connect", async (req, client, head) => {
    client.on("error", () => client.destroy());
    const authority = parseAuthority(req.url);
    if (!authority) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const target = await pickTarget(authority.host, allowed, resolve);
    if ("refused" in target) {
      refuse(authority.host, target.refused);
      client.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by the browser's egress policy.\r\n");
      return;
    }
    const upstream = connect({ host: target.address, port: authority.port, family: target.family });
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error("connect timeout")));
    upstream.once("connect", () => {
      upstream.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy());
      client.setTimeout(IDLE_TIMEOUT_MS, () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    client.on("close", () => upstream.destroy());
  });

  return server;
}

// Started as the container's command; imported by tests without starting.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const port = Number(process.env["PORT"] ?? 3128);
  createEgressProxy().listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "browser egress proxy listening", port })));
}
