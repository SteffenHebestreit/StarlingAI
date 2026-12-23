/**
 * What the Node→Hono bridge does with a route's reply: each part goes out as soon as the route has it.
 *
 * The bridge used to read a reply to its end before it sent any of it, so speech made while it is
 * played (`POST /api/multimodal/tts` with `stream`) reached the browser only when all of it was made.
 */
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";

/**
 * Sends `reply`. A body that fails after its beginning went out cannot become an error any more: the
 * connection is closed, so the client sees a reply that broke off, not a shorter one. A client that
 * leaves ends the reading of the body.
 */
export async function sendReply(reply: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  reply.headers.forEach((value, key) => { headers[key] = value; });
  res.writeHead(reply.status, headers);
  if (!reply.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(reply.body as ReadableStream<Uint8Array>), res);
}
