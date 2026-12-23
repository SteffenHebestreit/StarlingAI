import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { Server, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT } from "../product/index.js";

/**
 * A browser that hangs up on a speech request ends the gateway's request to the speech service.
 *
 * The service makes one piece of speech at a time, and the next answer waits behind a piece nobody
 * hears any more. The gateway's bridge gives each Request a signal that aborts when the connection
 * closes before the reply is out, and the speech and transcription routes hand it on. Every other
 * route runs to its end. These tests show that the service is told. Whether it then stops what it
 * has begun is decided there, which the service below cannot show.
 */

/** A speech service that answers when told to, and knows which callers gave up on it. */
class SpeechService {
  readonly requests: Array<{ path: string; body: string; res: ServerResponse; gaveUp: boolean }> = [];
  /** Sends the headers and the first bytes at once and holds the rest. */
  startsAnswer = false;
  baseUrl = "";
  private readonly server = createServer((req, res) => {
    const received: Buffer[] = [];
    req.on("data", (chunk: Buffer) => received.push(chunk));
    req.on("end", () => {
      const entry = { path: req.url ?? "", body: Buffer.concat(received).toString("latin1"), res, gaveUp: false };
      res.once("close", () => { if (!res.writableFinished) entry.gaveUp = true; });
      this.requests.push(entry);
      if (this.startsAnswer) {
        res.writeHead(200, { "Content-Type": "audio/wav" });
        res.write("RIFF");
      }
    });
  });

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_MASTER_KEY", "SAI_CRED_STORE", "SAI_AUDIT_LOG", "SAI_JWT_SECRET"];
const cleanups: Array<() => Promise<void> | void> = [];

// The whole gateway is loaded here once, so that no test's own time limit has to cover it.
beforeAll(async () => { await import("../gateway/index.js"); }, 180_000);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await (await import("../audit/logger.js")).flushAuditLog();
  (await import("../config/loader.js")).resetConfigForTests();
  (await import("../gateway/auth.js")).resetAuthStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  vi.resetModules();
});

/** The whole gateway on a free loopback port, in front of a speech service of the given kind. */
async function boot(
  api: "tts-stt-gateway" | "openai-compatible" | "qwen-compatible" = "tts-stt-gateway",
  sttApi: "openai-compatible" | "transcribe-only" = "openai-compatible",
) {
  const service = new SpeechService();
  await service.start();
  const dir = mkdtempSync(join(tmpdir(), "sai-hangup-"));
  writeFileSync(join(dir, "mira.wav"), new Uint8Array([1, 2, 3, 4]));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    gateway: { port: 39_000, jwtSecret: "j".repeat(40) },
    workspacePath: dir,
    multimodal: {
      stt: { baseUrl: service.baseUrl, api: sttApi, timeoutMs: 60_000 },
      tts: { baseUrl: service.baseUrl, api, timeoutMs: 60_000, ...(api === "tts-stt-gateway" ? { voices: { de: "saved:luna" } } : {}), ...(api === "qwen-compatible" ? { model: "base-1.7b" } : {}) },
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  process.env["SAI_MASTER_KEY"] = "m".repeat(32);
  process.env["SAI_CRED_STORE"] = join(dir, PRODUCT.stateDirName, "credentials.enc");
  process.env["SAI_AUDIT_LOG"] = join(dir, "audit.jsonl");
  vi.resetModules();
  const [{ createGateway }, auth] = await Promise.all([import("../gateway/index.js"), import("../gateway/auth.js")]);
  const gateway = createGateway();
  // The gateway's own start(), listening on a free port instead of the configured one.
  const originalListen = Server.prototype.listen;
  let listening: Server | undefined;
  Server.prototype.listen = function redirected(this: Server, ...args: unknown[]) {
    listening = this;
    return (originalListen as (...listenArgs: unknown[]) => Server).apply(this, [0, "127.0.0.1", ...args.slice(2)]);
  } as typeof Server.prototype.listen;
  try {
    await gateway.start();
  } finally {
    Server.prototype.listen = originalListen;
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }), () => service.stop(), () => gateway.stop());
  const base = `http://127.0.0.1:${(listening!.address() as AddressInfo).port}`;
  const token = await auth.createToken("admin", { role: "admin" });

  /** A request in flight, once the service has it; hangUp() closes the browser's connection. */
  const send = async (path: string, body: FormData | Record<string, unknown>) => {
    const browser = new AbortController();
    const before = service.requests.length;
    const reply = fetch(`${base}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, ...(body instanceof FormData ? {} : { "Content-Type": "application/json" }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
      signal: browser.signal,
    });
    reply.catch(() => undefined);
    await vi.waitFor(() => expect(service.requests.length).toBeGreaterThan(before), { timeout: 10_000 });
    return { reply, hangUp: () => browser.abort() };
  };
  return { service, send };
}

/** A WAV of 16 bit at 24 kHz with these bytes of sound. */
const wav = (sound: number[]): Buffer => {
  const header = Buffer.from("RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\0\0\0\0\0\0\0\0\x02\0\x10\0data\0\0\0\0", "latin1");
  header.writeUInt32LE(36 + sound.length, 4);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt32LE(sound.length, 40);
  return Buffer.concat([header, Buffer.from(sound)]);
};
const recording = (): FormData => {
  const form = new FormData();
  form.append("file", new File([new Uint8Array([1, 2, 3, 4])], "recording.wav", { type: "audio/wav" }));
  return form;
};
const gaveUp = async (service: SpeechService) =>
  vi.waitFor(() => expect(service.requests.every((request) => request.gaveUp)).toBe(true), { timeout: 5_000 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
/** Answers the newest request, which must be for `path` and still be waited for. */
const answer = async (service: SpeechService, path: string, body: unknown) => {
  await vi.waitFor(() => expect(service.requests.at(-1)?.path).toBe(path), { timeout: 5_000 });
  const { res, gaveUp: left } = service.requests.at(-1)!;
  expect(left).toBe(false);
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};

describe("a browser that hangs up", () => {
  it("ends the request for a saved voice, and sends none of the pieces still to come", async () => {
    const { service, send } = await boot();
    const text = Array.from({ length: 5 }, (_, i) => `${"Der Bus nach Moosgrund fährt heute später ".repeat(8)}Nummer ${i + 1}.`).join(" ");
    const request = await send("/api/multimodal/tts", { text, language: "de" });
    await vi.waitFor(() => expect(service.requests).toHaveLength(2));
    request.hangUp();
    await gaveUp(service);
    await settle();
    expect(service.requests.map((entry) => entry.path)).toEqual(Array(2).fill("/api/providers/qwen3/saved-voices/luna/tts"));
  });

  it("ends an answer whose sound has begun to arrive", async () => {
    const { service, send } = await boot();
    service.startsAnswer = true;
    const request = await send("/api/multimodal/tts", { text: "Um neun.", language: "de", voice: "piper:de_DE-thorsten-medium" });
    await settle();
    expect(service.requests).toMatchObject([{ path: "/api/tts", gaveUp: false }]);
    request.hangUp();
    await gaveUp(service);
  });

  it("ends the request to an OpenAI-compatible service", async () => {
    const { service, send } = await boot("openai-compatible");
    const request = await send("/api/multimodal/tts", { text: "At nine." });
    request.hangUp();
    await gaveUp(service);
    expect(service.requests.map((entry) => entry.path)).toEqual(["/v1/audio/speech"]);
  });

  it("ends the request for a transcription, and sends no second one", async () => {
    const { service, send } = await boot();
    const request = await send("/api/multimodal/transcribe", recording());
    request.hangUp();
    await gaveUp(service);
    await settle();
    expect(service.requests.map((entry) => entry.path)).toEqual(["/v1/audio/transcriptions"]);
  });

  it("ends it at a service that only transcribes, and does not try again without the language", async () => {
    const { service, send } = await boot("tts-stt-gateway", "transcribe-only");
    const form = recording();
    form.append("language", "de");
    const request = await send("/api/multimodal/transcribe", form);
    request.hangUp();
    await gaveUp(service);
    await settle();
    expect(service.requests.map((entry) => entry.path)).toEqual(["/transcribe"]);
  });

  it.each([
    ["a saved voice", { voiceId: "mira" }, "voice_clone", "/voices/mira/tts"],
    ["a speaker of its own", { speaker: "Vivian" }, "custom_voice", "/tts"],
    ["a sample", { audioExamplePath: "mira.wav" }, "voice_clone", "/clone"],
  ])("ends the request to a Qwen service for %s", async (_voice, choice, capability, path) => {
    const { service, send } = await boot("qwen-compatible");
    const request = await send("/api/multimodal/tts", { text: "Um neun.", language: "de", ...choice });
    await answer(service, "/load_model", { ok: true });
    await answer(service, "/models", { models: { "base-1.7b": { capabilities: [capability] } }, current_model: "base-1.7b" });
    await vi.waitFor(() => expect(service.requests.at(-1)?.path).toBe(path), { timeout: 5_000 });
    request.hangUp();
    await vi.waitFor(() => expect(service.requests.at(-1)?.gaveUp).toBe(true), { timeout: 5_000 });
  });

  it("leaves a model being loaded alone, and the voice that is to be saved with it is saved", async () => {
    const { service, send } = await boot("qwen-compatible");
    const request = await send("/api/multimodal/tts", { text: "Um neun.", language: "de", saveVoiceAs: "mira", audioExamplePath: "mira.wav" });
    request.hangUp();
    await settle();
    await answer(service, "/load_model", { ok: true });
    await answer(service, "/models", { models: { "base-1.7b": { capabilities: ["voice_clone"] } }, current_model: "base-1.7b" });
    await answer(service, "/voices/save", { voice_id: "mira" });
    await settle();
    // The sentence itself is asked for no more.
    expect(service.requests.map((entry) => entry.path)).toEqual(["/load_model", "/models", "/voices/save"]);
  });

  it("changes nothing for a route that does not read the signal: a voice being warmed is warmed", async () => {
    const { service, send } = await boot();
    const request = await send("/api/multimodal/tts/warm", { language: "de" });
    request.hangUp();
    await settle();
    expect(service.requests).toMatchObject([{ gaveUp: false }]);
  });
});

describe("a browser that listens while the voice is still being made", () => {
  const streamed = { text: "Um neun.", language: "de", stream: true };
  const asksForStream = /name="stream"\r\n\r\ntrue\r\n/;

  it("ends the request in the middle of the sound when it hangs up", async () => {
    const { service, send } = await boot();
    service.startsAnswer = true;
    const request = await send("/api/multimodal/tts", streamed);
    const sound = (await request.reply).body!.getReader();
    await sound.read();
    await settle();
    expect(service.requests).toMatchObject([{ gaveUp: false }]);
    sound.closed.catch(() => undefined);
    request.hangUp();
    await gaveUp(service);
  });

  // One gateway for all of these: each start of it takes seconds.
  it("gets the sound as it comes, a broken one as broken, and a refusal or a long text as ever", async () => {
    const { service, send } = await boot();
    const newest = () => service.requests.at(-1)!;

    service.startsAnswer = true;
    const reply = await (await send("/api/multimodal/tts", streamed)).reply;
    const sound = reply.body!.getReader();
    const heard = async () => new TextDecoder().decode((await sound.read()).value);
    expect(reply.headers.get("content-type")).toBe("audio/wav");
    expect(reply.headers.get("x-accel-buffering")).toBe("no");
    expect(await heard()).toBe("RIFF");
    newest().res.write("first");
    expect(await heard()).toBe("first");
    newest().res.end("last");
    expect(await heard()).toBe("last");
    expect((await sound.read()).done).toBe(true);
    expect(newest().body).toMatch(asksForStream);

    const broken = (await (await send("/api/multimodal/tts", streamed)).reply).body!.getReader();
    await broken.read();
    newest().res.destroy();
    await expect(broken.read()).rejects.toThrow();

    service.startsAnswer = false;
    const refused = await send("/api/multimodal/tts", { ...streamed, voice: "piper:de_DE-thorsten-medium" });
    newest().res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: "The queue is full" }));
    expect((await refused.reply).status).toBe(503);
    expect(await (await refused.reply).json()).toEqual({ error: "The queue is full" });

    // Put together from chunks, which are asked for whole.
    const before = service.requests.length;
    const text = Array.from({ length: 2 }, (_, i) => `${"Der Bus nach Moosgrund fährt heute später ".repeat(8)}Nummer ${i + 1}.`).join(" ");
    const long = await send("/api/multimodal/tts", { ...streamed, text });
    await vi.waitFor(() => expect(service.requests).toHaveLength(before + 2));
    for (const { body, res } of service.requests.slice(before)) {
      expect(body).not.toMatch(/name="stream"/);
      res.writeHead(200, { "Content-Type": "audio/wav" }).end(wav([7, 0]));
    }
    expect(Buffer.from(await (await long.reply).arrayBuffer())).toEqual(wav([7, 0, 7, 0]));

    // Only `true` says that the client can play a stream.
    const whole = await send("/api/multimodal/tts", { ...streamed, stream: "yes" });
    expect(newest().body).not.toMatch(/name="stream"/);
    newest().res.writeHead(200, { "Content-Type": "audio/wav" }).end("RIFFtest");
    expect((await whole.reply).headers.has("x-accel-buffering")).toBe(false);
    expect(await (await whole.reply).text()).toBe("RIFFtest");
  });
});

describe("a browser that waits", () => {
  it("gets its sound, and the confidence of a transcript", async () => {
    const { service, send } = await boot();
    const speech = await send("/api/multimodal/tts", { text: "Um neun.", language: "de" });
    service.requests[0]!.res.writeHead(200, { "Content-Type": "audio/wav" }).end("RIFFtest");
    expect(await (await speech.reply).text()).toBe("RIFFtest");

    const transcript = async (segments: unknown) => {
      const { reply } = await send("/api/multimodal/transcribe", recording());
      service.requests.at(-1)!.res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text: "Um neun.", language: "de", duration: 1.5, segments }));
      return (await reply).json();
    };
    expect(await transcript([{ start: 0, end: 1.5, text: "Um neun.", avg_logprob: -0.25 }]))
      .toEqual({ text: "Um neun.", language: "de", duration: 1.5, confidence: expect.closeTo(Math.exp(-0.25), 6) });
    expect(await transcript([{ start: 0, end: 1.5, text: "Um neun." }])).toEqual({ text: "Um neun.", language: "de", duration: 1.5 });
  });
});
