/**
 * The request methods no Request can carry, answered before any handler.
 *
 * The Fetch standard forbids CONNECT, TRACE and TRACK, compared case-insensitively: `new Request()`
 * throws on each. createServer hands every request it does not answer itself to Hono as a Request,
 * so a TRACE made that bridge throw: the rejection was only logged, and the client waited for an
 * answer that never came. On its way there it passed the route policies and sign-in checks of the
 * surfaces the Node server answers before Hono, which refused and audited it like any request. Node
 * hands a CONNECT to the server's "connect" event, never to the request handler, and with no
 * listener for it dropped the connection unanswered.
 *
 * The gateway serves none of them. Right after the target check (./request-target.ts), a TRACE or
 * TRACK request gets 405 with the methods the gateway serves, and its connection closes once a body
 * sent with it is dropped; a CONNECT gets the same 405 status line, and its socket ends; a WebSocket
 * handshake with such a method gets the 400 of an unreadable target. The last two are written on the
 * socket, once the requests a client pipelined in front of them are answered. Node's parser answers
 * 400 itself to a method it does not know, TRACK among them, and to one not written in upper case,
 * so of the three only TRACE and CONNECT reach the gateway; the check still takes all three,
 * case-insensitively, as Fetch does.
 *
 * The remote access sidecar (agent/computer-remote/server.ts) builds a Request from every request
 * the same way, in its request listener itself, where a throw ended the process, and so does the
 * gateway of a maintenance boot (./maintenance-gateway.ts), which answered a TRACE with 500. Both
 * answer them as the gateway does, with the methods they serve in place of the gateway's.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { dropRequestBody, UNREAD_BODY_LIMITS, type UnreadBodyLimits } from "./unread-body.js";

/** CONNECT, TRACE and TRACK, compared as Fetch compares a forbidden method: ASCII case-insensitively. */
const FORBIDDEN_METHOD = /^(?:CONNECT|TRACE|TRACK)$/i;

/**
 * The methods the gateway's routes are declared for, as the Allow field of a 405, HEAD coming with
 * every GET route and OPTIONS with the CORS preflight. The live-app proxy (/api/app/*) also passes
 * other methods on to its app. Another server names its own.
 */
const GATEWAY_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";

/** Whether `method` is one the Fetch standard forbids, which no Request can carry. */
export function isForbiddenMethod(method: string | undefined): boolean {
  return method !== undefined && FORBIDDEN_METHOD.test(method);
}

/**
 * The answer to a TRACE or TRACK request: 405 with `allow`, the methods the server serves (the
 * gateway's unless another server names its own), sent at once, and then the connection closes.
 *
 * It closes once a body sent with the request has been read and dropped, within the bounds the
 * bridge to Hono drops an unread body with (./unread-body.ts): a socket closed with unread bytes in
 * it is reset, and the client then often never sees the 405 that went out just before. A client
 * must not send a body with TRACE (RFC 9110, 9.3.8), but one that does gets the answer too.
 */
export function refuseForbiddenMethod(
  req: IncomingMessage,
  res: ServerResponse,
  allow: string = GATEWAY_METHODS,
  limits: UnreadBodyLimits = UNREAD_BODY_LIMITS,
): void {
  const body = "Method Not Allowed\n";
  res.writeHead(405, {
    Allow: allow,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    Connection: "close",
  });
  // The whole answer goes out now. Ending the response is what closes the connection, so it ends
  // once the body has ended, or the bounds have cut it short.
  res.write(body);
  dropRequestBody(req, limits, () => res.end());
}

/**
 * The answer to a CONNECT request, the server's "connect" event: the 405 status line with `allow`
 * (the gateway's methods unless another server names its own), once the requests in front of it on
 * the connection are answered (afterEarlierAnswers), then the socket ends, and is destroyed once
 * the answer is out.
 */
export function refuseConnectRequest(socket: Duplex, allow: string = GATEWAY_METHODS): void {
  // Node takes its own error listener off the socket before it emits "connect". Without one, a
  // client that resets the connection raises an "error" nobody listens for: an uncaught exception,
  // which shuts the server down.
  socket.on("error", () => socket.destroy());
  afterEarlierAnswers(socket, () => {
    // An earlier answer that closed the connection has ended the socket already.
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    // The server's sockets stay open for reading after their own end, until the client closes them,
    // and no server timeout covers them any more: a client that never closed one would hold it, and
    // the server's close() with it.
    socket.end(
      `HTTP/1.1 405 Method Not Allowed\r\nAllow: ${allow}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      () => socket.destroy(),
    );
  });
}

/**
 * Calls `then` once the server has answered every request that came on `socket` in front of the
 * CONNECT or the upgrade handed over with it, for an answer written on the socket itself.
 *
 * Node parses a CONNECT or an upgrade only after the requests a client pipelined in front of it,
 * and hands over the socket while their answers may still be coming: written at once, the refusal
 * came first, and once the socket closed their answers were lost, so the client read the refusal as
 * the answer to its first request. Node keeps the answer it is sending on a connection as the
 * socket's `_httpMessage` until that answer has finished, then hands the socket to the next one
 * waiting behind it.
 */
export function afterEarlierAnswers(socket: Duplex, then: () => void): void {
  const sending = (socket as Duplex & { _httpMessage?: ServerResponse | null })._httpMessage;
  if (!sending || socket.destroyed) {
    then();
    return;
  }
  // "close" comes after "finish", once the next answer has the socket, and also when the socket closes first.
  sending.once("close", () => afterEarlierAnswers(socket, then));
}
