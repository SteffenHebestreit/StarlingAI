import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sendReply } from "../gateway/send-reply.js";

let server: Server;
let base = "";
let next: { reply: () => Response; done: (outcome: Promise<void>, res: ServerResponse) => void };

beforeAll(async () => {
  server = createServer((_req, res) => { next.done(sendReply(next.reply(), res), res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Asks for `reply` and tells how sending it went. */
function ask(reply: () => Response, init: RequestInit = {}) {
  const outcome: { error?: unknown; sent: boolean } = { sent: false };
  next = {
    reply,
    done: (sending) => { sending.then(() => { outcome.sent = true; }, (error: unknown) => { outcome.error = error; }); },
  };
  return { answer: fetch(base, init), outcome };
}

const bytes = (text: string) => new TextEncoder().encode(text);

/** A reply whose first part is there, and the route's end of it. (Node sends the head with the first part.) */
function begun(source: UnderlyingDefaultSource<Uint8Array> = {}) {
  let route!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ ...source, start(controller) { route = controller; controller.enqueue(bytes("one")); } });
  return { route, reply: () => new Response(body) };
}

describe("a reply on its way through the bridge", () => {
  it("keeps its status, headers and body, and may have no body", async () => {
    const text = await ask(() => new Response("Grüße aus Moosgrund", { status: 201, headers: { "X-Voice": "anna" } })).answer;
    expect([text.status, text.headers.get("x-voice"), await text.text()]).toEqual([201, "anna", "Grüße aus Moosgrund"]);
    const large = await ask(() => new Response(new Uint8Array(3_000_000).fill(7))).answer;
    expect(Buffer.from(await large.arrayBuffer()).equals(Buffer.alloc(3_000_000, 7))).toBe(true);
    const { answer, outcome } = ask(() => new Response(null, { status: 204 }));
    expect((await answer).status).toBe(204);
    await vi.waitFor(() => expect(outcome.sent).toBe(true));
    const head = await ask(() => new Response("not for a HEAD request"), { method: "HEAD" }).answer;
    expect([head.status, await head.text()]).toEqual([200, ""]);
  });

  it("goes out part by part, while the route still works on the rest", async () => {
    const { route, reply } = begun();
    const { answer, outcome } = ask(reply);
    const reader = (await answer).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one");
    expect(outcome.sent).toBe(false);
    route.enqueue(bytes("two"));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("two");
    route.close();
    expect((await reader.read()).done).toBe(true);
    await vi.waitFor(() => expect(outcome.sent).toBe(true));
  });

  it("breaks off when its body does, instead of ending early", async () => {
    const { route, reply } = begun();
    const { answer, outcome } = ask(reply);
    const reader = (await answer).body!.getReader();
    await reader.read();
    route.error(new Error("The voice failed"));
    await expect(reader.read()).rejects.toThrow();
    await vi.waitFor(() => expect(outcome.error).toMatchObject({ message: "The voice failed" }));
  });

  it("gives its body up when the client leaves", async () => {
    const givenUp = vi.fn();
    const client = new AbortController();
    const { answer, outcome } = ask(begun({ cancel: givenUp }).reply, { signal: client.signal });
    const reader = (await answer).body!.getReader();
    await reader.read();
    reader.closed.catch(() => undefined);
    client.abort();
    await vi.waitFor(() => expect(givenUp).toHaveBeenCalled());
    expect(outcome.sent).toBe(false);
  });
});
