/**
 * The URL a request is routed on, and the refusal of a target the gateway would read differently
 * than it was sent.
 *
 * createServer reads every request target the WHATWG way, `new URL(req.url, "http://localhost")`,
 * and the raw handlers, the upgrade listener and Hono all route on that URL's pathname. That is not
 * the path as sent wherever the URL parser rewrites it: a backslash is a slash, "//" at the start
 * begins a host name, "." and ".." segments are resolved (a dot also as %2E), and a "#" ends the
 * path. A proxy in front reads a path its own way and forwards it as sent. The web container's
 * nginx percent-decodes it, takes %2F and "//" as one slash and resolves dot segments, so a request
 * it sent to /api/ reached another surface here: /api/..\a2a/agents/<name>, //api/a2a/agents/<name>
 * and /api/a%2Fb/../../mcp reached /a2a/agents/<name> and /mcp, and the same way /channels/*, the
 * probes and the WebSocket upgrades, past the loopback binding of the gateway's port.
 *
 * nginx refuses such paths now (docker/web/nginx.conf). The gateway refuses them as well, whatever
 * proxy is in front: a request whose path as sent is not the pathname it is routed on gets a plain
 * 400 when that pathname lies outside /api's routes. That covers every surface outside /api, raw or
 * Hono's, those added later included, and the /api paths the Node server answers before Hono
 * (RAW_API_PATHS). /api's routes are left to Hono's matching, as before: a proxy that forwards /api/
 * forwards every one of them in canonical form anyway. A request in canonical form is never refused.
 *
 * Only an http or https URL without credentials reaches Hono with the same path. Hono takes the path
 * out of the URL's text, past the scheme and at least one character of host; an absolute-form
 * target with another scheme can have an empty host (file:///api/healthz, x:///api/readyz), and
 * there Hono skipped the first segment and served /healthz and /readyz. From a URL with a user name
 * or password (//user:pass@host/..., http://user@host/...) the bridge to Hono cannot build a
 * Request at all: the handler threw and the request went unanswered. Both are refused with the same
 * 400, wherever their path lies.
 *
 * The gateway of a maintenance boot (./maintenance-gateway.ts), on the same port behind the same
 * proxy, and the remote access sidecar (agent/computer-remote/server.ts) build a Request from every
 * request as well, and read and refuse their targets the same way, before the method check of
 * ./request-method.ts, as the gateway does.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { afterEarlierAnswers } from "./request-method.js";
import { discardUnreadBody } from "./unread-body.js";

/**
 * The /api paths the Node server answers itself, before Hono: the federation stream
 * (gateway/federation-stream.ts) and the AG-UI stream (gateway/index.ts). A raw handler added for
 * another /api path belongs here too.
 */
const RAW_API_PATHS: ReadonlySet<string> = new Set(["/api/federation/delegate/stream", "/api/chat/stream"]);

/** scheme "://" authority: the head of an absolute-form target, which a server must accept (RFC 9112, 3.2.2). */
const ABSOLUTE_FORM_HEAD = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i;

/**
 * The path of a request target as the client sent it: the part before "?", after the scheme and
 * authority of an absolute-form target (whose empty path is "/"). A "#" stays in it. The "*" of
 * `OPTIONS *` is no path; it is read as the URL parser reads it.
 */
function sentPath(target: string): string {
  if (target === "*") return "/*";
  const head = ABSOLUTE_FORM_HEAD.exec(target)?.[0] ?? "";
  const rest = target.slice(head.length);
  const query = rest.indexOf("?");
  const path = query < 0 ? rest : rest.slice(0, query);
  return head && !path ? "/" : path;
}

/** Whether Hono matches a pathname among /api's routes (not a raw /api path). */
function isApiRoute(pathname: string): boolean {
  return (pathname === "/api" || pathname.startsWith("/api/")) && !RAW_API_PATHS.has(pathname);
}

/**
 * The URL a request is routed on, or null when the gateway refuses its target: one the URL parser
 * cannot read (`//x:99999/`), one of another scheme than http (`foo:/mcp`: its path as sent would be
 * read apart from the pathname Hono routes on), one that carries a user or a password (no Request
 * can be built on it), or one whose path as sent differs from the pathname it is read as, where that
 * pathname lies outside /api's routes.
 */
export function routableRequestUrl(target: string | undefined): URL | null {
  const sent = target ?? "/";
  let url: URL;
  try {
    url = new URL(sent, "http://localhost");
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return sentPath(sent) === url.pathname || isApiRoute(url.pathname) ? url : null;
}

/** The answer to a refused target: a plain 400 that repeats nothing of it. */
export function refuseRequestTarget(req: IncomingMessage, res: ServerResponse): void {
  // A body is dropped after the reply, within bounds, as the bridge to Hono drops one (./unread-body.ts).
  res.once("finish", () => discardUnreadBody(req));
  res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Bad Request\n");
}

/**
 * The answer to a WebSocket handshake with a refused target, or with a method no Request can carry
 * (./request-method.ts): the same 400, once the requests in front of it on the connection are
 * answered (afterEarlierAnswers), then the socket closes.
 */
export function refuseUpgradeTarget(socket: Duplex): void {
  // Node takes its own error listener off the socket before it emits "upgrade": a reset while the
  // answers in front are still coming would be an uncaught exception.
  socket.on("error", () => socket.destroy());
  afterEarlierAnswers(socket, () => {
    // An earlier answer that closed the connection has ended the socket already.
    if (socket.writable) socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
  });
}
