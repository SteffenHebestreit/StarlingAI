/**
 * HTTP/1.1 written by hand on a connection of its own, for tests of what a server answers to bytes
 * that fetch and node:http's client never send: a method the Fetch standard forbids (fetch refuses
 * it, and node:http's client writes every method in upper case), a target exactly as written, a
 * body that keeps coming after the answer.
 */
import net from "node:net";
import { expect } from "vitest";

/** How long an answer may take, by default. */
const DEADLINE_MS = 2_000;

export interface RawAnswer {
  /** The answer's status line, "" when the connection closed, or the deadline passed, without one. */
  statusLine: string;
  /**
   * The status line of every answer that came, in order: for requests pipelined on the connection,
   * one each. An answer is taken to end where its Content-Length or chunked coding says; one with
   * neither runs to the end, and is the last.
   */
  statusLines: string[];
  /** Header fields by lower-case name. */
  headers: Record<string, string>;
  /** Everything after the header block, with a chunked transfer coding taken off; else as it came. */
  body: string;
  /** Whether the server closed the connection within the deadline. */
  closed: boolean;
  /** When the end of the answer's head came, in ms after the connection opened; undefined when it never came. */
  answeredAfterMs: number | undefined;
  /** When the connection closed, in ms after it opened; undefined when it was still open at the deadline. */
  closedAfterMs: number | undefined;
}

export interface RawHttp {
  /** A request head: the request line, a Host field naming the server, the given fields, and the blank line. */
  head(requestLine: string, ...fields: string[]): string;
  /** A WebSocket handshake with `method` on `target`. */
  handshakeHead(method: string, target: string, ...fields: string[]): string;
  /**
   * Opens a connection of its own, hands it to `send`, and reads what comes back until the server
   * closes the connection or `deadlineMs` passes.
   */
  converse(send: (client: net.Socket) => void, deadlineMs?: number): Promise<RawAnswer>;
  /** Writes `bytes` exactly as given on a connection of its own, and reads what comes back as `converse` does. */
  exchange(bytes: string, deadlineMs?: number): Promise<RawAnswer>;
  /**
   * Writes the request head `requestHead`, then `sentBytes` of body as fast as the connection takes
   * them, whatever the server answers, as curl uploads, and reads what comes back as `converse` does,
   * for up to 10 s. `written` says how much of the body went out before the server closed the
   * connection.
   */
  upload(requestHead: string, sentBytes: number): Promise<RawAnswer & { written: number }>;
  /** Sends every request at once, each on a connection of its own, and expects `expected` of each answer. */
  expectEach(requests: Record<string, string>, expected: Record<string, unknown>): Promise<void>;
}

/** Raw HTTP to the server on `port` of 127.0.0.1. */
export function rawHttp(port: number): RawHttp {
  const head = (requestLine: string, ...fields: string[]): string =>
    [requestLine, `Host: 127.0.0.1:${port}`, ...fields, "", ""].join("\r\n");

  const converse = (send: (client: net.Socket) => void, deadlineMs = DEADLINE_MS): Promise<RawAnswer> =>
    new Promise<RawAnswer>((resolve) => {
      const client = net.connect(port, "127.0.0.1");
      const openedAt = Date.now();
      const chunks: Buffer[] = [];
      let answeredAfterMs: number | undefined;
      let settled = false;
      const settle = (closed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.destroy();
        const text = Buffer.concat(chunks).toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        const [statusLine = "", ...fields] = (end < 0 ? text : text.slice(0, end)).split("\r\n");
        const headers: Record<string, string> = {};
        for (const field of fields) {
          const colon = field.indexOf(":");
          if (colon > 0) headers[field.slice(0, colon).trim().toLowerCase()] = field.slice(colon + 1).trim();
        }
        const body = end < 0 ? "" : text.slice(end + 4);
        resolve({
          statusLine,
          statusLines: statusLinesOf(text),
          headers,
          body: headers["transfer-encoding"]?.toLowerCase() === "chunked" ? unchunked(body) : body,
          closed,
          answeredAfterMs,
          closedAfterMs: closed ? Date.now() - openedAt : undefined,
        });
      };
      const timer = setTimeout(() => settle(false), deadlineMs);
      client.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        if (answeredAfterMs === undefined && Buffer.concat(chunks).includes("\r\n\r\n")) answeredAfterMs = Date.now() - openedAt;
      });
      // A reset is the server closing the connection as well; "close" follows it.
      client.on("error", () => {});
      client.on("close", () => settle(true));
      send(client);
    });

  const exchange = (bytes: string, deadlineMs = DEADLINE_MS): Promise<RawAnswer> =>
    converse((client) => client.write(bytes), deadlineMs);

  return {
    head,
    handshakeHead: (method, target, ...fields) => head(
      `${method} ${target} HTTP/1.1`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      ...fields,
    ),
    converse,
    exchange,
    async upload(requestHead, sentBytes) {
      let written = 0;
      const answer = await converse((client) => {
        client.write(requestHead);
        const piece = Buffer.alloc(256 * 1024, "a");
        const pump = () => {
          while (written < sentBytes && !client.destroyed) {
            const chunk = piece.subarray(0, Math.min(piece.length, sentBytes - written));
            written += chunk.length;
            if (!client.write(chunk)) {
              client.once("drain", pump);
              return;
            }
          }
        };
        pump();
      }, 10_000);
      return { ...answer, written };
    },
    async expectEach(requests, expected) {
      const names = Object.keys(requests);
      const answers = await Promise.all(names.map((name) => exchange(requests[name]!)));
      expect(Object.fromEntries(names.map((name, index) => [name, shaped(answers[index]!, expected)])))
        .toEqual(Object.fromEntries(names.map((name) => [name, expected])));
    },
  };
}

/** The status line of each answer in `text`, in order (RawAnswer.statusLines). */
function statusLinesOf(text: string): string[] {
  const lines: string[] = [];
  let rest = text;
  while (rest.startsWith("HTTP/")) {
    const end = rest.indexOf("\r\n\r\n");
    const [statusLine = "", ...fields] = (end < 0 ? rest : rest.slice(0, end)).split("\r\n");
    lines.push(statusLine);
    if (end < 0) break;
    rest = rest.slice(end + 4);
    const field = (name: string) => fields.find((line) => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
    if (field("transfer-encoding")?.toLowerCase() === "chunked") {
      const length = chunkedLength(rest);
      if (length === undefined) break;
      rest = rest.slice(length);
    } else if (field("content-length") !== undefined) {
      rest = rest.slice(Number(field("content-length")));
    } else {
      break;
    }
  }
  return lines;
}

/** How long the complete chunked body at the start of `coded` is, its last chunk and trailers included; undefined when it is not complete. */
function chunkedLength(coded: string): number | undefined {
  let at = 0;
  for (;;) {
    const lineEnd = coded.indexOf("\r\n", at);
    const size = lineEnd < 0 ? Number.NaN : Number.parseInt(coded.slice(at, lineEnd), 16);
    if (Number.isNaN(size)) return undefined;
    if (size === 0) {
      const trailersEnd = coded.indexOf("\r\n\r\n", lineEnd);
      return trailersEnd < 0 ? undefined : trailersEnd + 4;
    }
    at = lineEnd + 2 + size + 2;
  }
}

/** A chunked body with its coding taken off, its chunk extensions and trailers left out; as it came when it is not complete. */
function unchunked(coded: string): string {
  let rest = coded;
  let body = "";
  for (;;) {
    const lineEnd = rest.indexOf("\r\n");
    const size = lineEnd < 0 ? Number.NaN : Number.parseInt(rest.slice(0, lineEnd), 16);
    if (Number.isNaN(size)) return coded;
    if (size === 0) return body;
    body += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
}

/** The parts of `answer` that `expected` names. */
export function shaped(answer: RawAnswer, expected: Record<string, unknown>): Record<string, unknown> {
  const parts: Record<string, unknown> = {
    statusLine: answer.statusLine,
    statusLines: answer.statusLines,
    allow: answer.headers["allow"],
    contentType: answer.headers["content-type"],
    connection: answer.headers["connection"],
    body: answer.body,
    closed: answer.closed,
  };
  return Object.fromEntries(Object.keys(expected).map((key) => [key, parts[key]]));
}
