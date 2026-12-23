import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchHubVoiceCatalog,
  formatHubVoice,
  hubLanguage,
  hubVoiceFor,
  parseHubVoice,
  requestHubSpeech,
} from "../multimodal/tts-stt-gateway.js";
import { withQwenModel } from "../multimodal/qwen-voice-model.js";

/**
 * A TTS-STT GATEWAY'S VOICES (2026-10-14).
 *
 * The user's speech service runs several engines behind one host. Its OpenAI route always speaks with
 * the default engine, and a cloned voice ("Luna") is spoken only at its saved-voice route, with the
 * language as `lang` — a `language` field there is ignored, and the voice speaks German.
 */

type Seen = { path: string; json?: Record<string, unknown>; form?: Record<string, string> };
const seen: Seen[] = [];
let server: Server;
let baseUrl = "";

/**
 * The qwen3 engine holds one model, and a saved voice plays only on the Base model it was saved
 * with (2026-12-04: the service's own page had loaded 1.7B CustomVoice for a built-in speaker, and
 * every Listen failed with "does not support voice clone"; Luna, saved with 0.6B Base, is refused
 * by 1.7B Base too). The fake answers as the service does.
 */
const SMALL_BASE = "Qwen/Qwen3-TTS-12Hz-0.6B-Base";
const BIG_BASE = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const CUSTOM = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const MODELS = [
  { id: BIG_BASE, capabilities: ["tts", "voice_clone"] },
  { id: SMALL_BASE, capabilities: ["tts", "voice_clone"] },
  { id: CUSTOM, capabilities: ["tts", "custom_voice"] },
  { id: "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign", capabilities: ["tts", "voice_design"] },
];
const SAVED = [
  { id: "anna", name: "Anna", language: "German", model_used: BIG_BASE },
  { id: "luna", name: "Luna", language: "German", model_used: SMALL_BASE },
];
let current: string | null = SMALL_BASE;

async function readRequest(req: IncomingMessage): Promise<Seen> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const type = String(req.headers["content-type"] ?? "");
  const entry: Seen = { path: req.url ?? "" };
  if (type.includes("application/json")) entry.json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  if (type.includes("multipart/form-data")) {
    const form = await new Response(body, { headers: { "content-type": type } }).formData();
    entry.form = {};
    form.forEach((value, key) => { if (typeof value === "string") entry.form![key] = value; });
  }
  return entry;
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const entry = await readRequest(req);
    seen.push(entry);
    const savedTts = /^\/api\/providers\/qwen3\/saved-voices\/([^/]+)\/tts$/.exec(entry.path);
    if (req.method === "POST" && savedTts) {
      const voice = SAVED.find((saved) => saved.id === savedTts[1]);
      if (!voice) return json(res, { detail: `Voice '${savedTts[1]}' not found` }, 404);
      if (!MODELS.find((model) => model.id === current)?.capabilities.includes("voice_clone")) {
        return json(res, { detail: `Current model '${current}' does not support voice clone. Please switch to a Base model.` }, 400);
      }
      if (current !== voice.model_used) return json(res, { detail: `Voice '${voice.name}' was saved with another model size.` }, 400);
    }
    if (req.method === "POST" && (entry.path === "/api/tts" || savedTts)) {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(Buffer.from("RIFF"));
      return;
    }
    if (entry.path === "/providers") {
      return json(res, { providers: { piper: { kind: "tts" }, qwen3: { kind: "tts" }, whisper: { kind: "stt" } } });
    }
    if (entry.path === "/api/providers/piper/voices") {
      return json(res, { voices: [{ id: "de_DE-thorsten-medium", name: "de_DE-thorsten-medium", language: "de_DE", kind: "default" }] });
    }
    if (entry.path === "/api/providers/qwen3/saved-voices") return json(res, { provider: "qwen3", voices: SAVED });
    // The service reports the loaded model as an object, not a bare id.
    if (entry.path === "/api/providers/qwen3/models") {
      return json(res, { provider: "qwen3", current_model: current ? { id: current, name: current } : null, models: MODELS });
    }
    if (req.method === "POST" && entry.path === "/api/providers/qwen3/models/select") {
      current = String(entry.json?.["model"]);
      return json(res, { provider: "qwen3", model: { id: current } });
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  seen.length = 0;
  current = SMALL_BASE;
});

const paths = () => seen.map((entry) => entry.path);
const selected = () => seen.filter((entry) => entry.path.endsWith("/models/select")).map((entry) => entry.json?.["model"]);

describe("voice references", () => {
  it("name an engine's voice, or a saved voice, and nothing without an engine", () => {
    expect(parseHubVoice("piper:de_DE-thorsten-medium")).toEqual({ kind: "engine", engine: "piper", voice: "de_DE-thorsten-medium" });
    expect(parseHubVoice("saved:luna")).toEqual({ kind: "saved", id: "luna" });
    expect(parseHubVoice("magpie:")).toEqual({ kind: "engine", engine: "magpie" });
    expect(parseHubVoice("Vivian")).toBeUndefined();
    expect(parseHubVoice("saved:")).toBeUndefined();
    expect(formatHubVoice({ kind: "saved", id: "luna" })).toBe("saved:luna");
  });

  it("carry the language as a two-letter code, or auto", () => {
    expect(["de-DE", "German", "de", "DE_de", "en-US", "", undefined, "auto", "Klingonisch"].map(hubLanguage))
      .toEqual(["de", "de", "de", "de", "en", "auto", "auto", "auto", "auto"]);
  });

  it("pick the voice the request names, else the language's, else the one for any language", () => {
    const voices = { de: "saved:luna", "*": "piper:en_US-lessac-medium" };
    expect(hubVoiceFor(voices, "de-DE")).toEqual({ kind: "saved", id: "luna" });
    expect(hubVoiceFor(voices, "en")).toEqual({ kind: "engine", engine: "piper", voice: "en_US-lessac-medium" });
    expect(hubVoiceFor(voices, "de", "magpie:Sofia")).toEqual({ kind: "engine", engine: "magpie", voice: "Sofia" });
    expect(hubVoiceFor({}, "de")).toBeUndefined();
  });
});

describe("requestHubSpeech", () => {
  const connection = () => ({ baseUrl, timeoutMs: 5_000 });

  it("speaks a saved voice at its saved-voice route, with the language as `lang`", async () => {
    const response = await requestHubSpeech({ ...connection(), text: "Einen Moment.", language: "de-DE", voice: { kind: "saved", id: "luna" } });
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ path: "/api/providers/qwen3/saved-voices/luna/tts", form: { text: "Einen Moment.", lang: "de" } }]);
  });

  it("asks for a saved voice's sound while it is being made only when told to", async () => {
    const speak = (stream?: boolean) => requestHubSpeech({ baseUrl, timeoutMs: 5_000, text: "Einen Moment.", language: "de", voice: { kind: "saved", id: "luna" }, ...(stream === undefined ? {} : { stream }) });
    expect((await speak(true)).ok).toBe(true);
    await speak(false);
    await speak();
    expect(seen.map((entry) => entry.form?.["stream"])).toEqual(["true", undefined, undefined]);
  });

  it("found a model that speaks no saved voice loaded, loads the voice's own and speaks", async () => {
    current = CUSTOM;
    const response = await requestHubSpeech({ ...connection(), text: "Hallo.", language: "de", voice: { kind: "saved", id: "luna" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("RIFF");
    expect(selected()).toEqual([SMALL_BASE]);
    expect(paths().filter((path) => path.endsWith("/tts"))).toHaveLength(2);
  });

  it("loads the Base model of the voice's size: a voice saved with 1.7B is refused by 0.6B", async () => {
    const response = await requestHubSpeech({ ...connection(), text: "Hallo.", language: "de", voice: { kind: "saved", id: "anna" } });
    expect(response.status).toBe(200);
    expect(selected()).toEqual([BIG_BASE]);
  });

  it("loads no model for a listener who hung up while an earlier switch was being made", async () => {
    current = CUSTOM;
    const listener = new AbortController();
    let finishEarlier: () => void = () => undefined;
    const earlier = withQwenModel(() => new Promise<void>((resolve) => { finishEarlier = resolve; }));
    const speech = requestHubSpeech({ ...connection(), text: "Hallo.", language: "de", voice: { kind: "saved", id: "luna" }, signal: listener.signal });
    await vi.waitFor(() => expect(paths()).toEqual(["/api/providers/qwen3/saved-voices/luna/tts"]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    listener.abort();
    finishEarlier();
    await earlier;
    await speech.catch(() => undefined);
    expect(selected()).toEqual([]);
    expect(paths()).toHaveLength(1);
  });

  it("a refusal no model fixes (an unknown voice) comes back as the service sent it, nothing switched", async () => {
    const response = await requestHubSpeech({ ...connection(), text: "Hallo.", language: "de", voice: { kind: "saved", id: "nobody" } });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ detail: "Voice 'nobody' not found" });
    expect(selected()).toEqual([]);
    expect(paths().filter((path) => path.endsWith("/tts"))).toHaveLength(1);
  });

  it("speaks an engine's voice at /api/tts, as WAV, in the request's language", async () => {
    await requestHubSpeech({ ...connection(), text: "One moment.", language: "en", voice: { kind: "engine", engine: "piper", voice: "en_US-lessac-medium" }, speed: 1.1 });
    expect(seen[0]).toEqual({
      path: "/api/tts",
      json: { provider: "piper", text: "One moment.", language: "en", output_format: "wav", voice: "en_US-lessac-medium", speed: 1.1 },
    });
  });

  it("speaks with piper when no voice is configured", async () => {
    await requestHubSpeech({ ...connection(), text: "Hallo.", language: undefined });
    expect(seen[0]?.json).toEqual({ provider: "piper", text: "Hallo.", language: "auto", output_format: "wav" });
  });
});

describe("fetchHubVoiceCatalog", () => {
  it("lists every TTS engine's voices and the saved voices, as references to configure", async () => {
    const catalog = await fetchHubVoiceCatalog({ baseUrl, timeoutMs: 5_000 });
    expect(catalog.engines).toEqual(["piper", "qwen3"]);
    expect(catalog.voices).toEqual([
      { id: "piper:de_DE-thorsten-medium", name: "de_DE-thorsten-medium", engine: "piper", kind: "builtin", language: "de_DE" },
      { id: "saved:anna", name: "Anna", engine: "qwen3", kind: "saved", language: "German" },
      { id: "saved:luna", name: "Luna", engine: "qwen3", kind: "saved", language: "German" },
    ]);
  });
});
