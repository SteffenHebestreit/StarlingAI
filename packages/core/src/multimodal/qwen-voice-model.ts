/**
 * The qwen3 engine of a TTS-STT gateway runs ONE model at a time, chosen explicitly and kept until
 * changed: a Base model speaks saved (cloned) voices and clones, a CustomVoice model speaks the
 * built-in speakers (Vivian, Serena, ...), the VoiceDesign model designs. Anyone can switch it — the
 * service's own page loads a CustomVoice model to try a built-in speaker — and every saved voice
 * then fails ("does not support voice clone") until a Base model is loaded again. A saved voice
 * plays only on the Base model it was saved with, so two voices saved with 0.6B and 1.7B Base take
 * a switch (about 5 s) each time the chat moves from one to the other.
 *
 * Every switch made here runs through one queue, so a design and a saved voice never switch the
 * model under each other.
 */
import {
  extractUpstreamError,
  fetchWithTimeout,
  parseUpstreamJsonResponse,
  upstreamHeaders,
  upstreamUrl,
} from "../gateway/upstream-http.js";
import type { HubConnection } from "./tts-stt-gateway.js";
import { assertSpeechEndpointAllowed } from "./speech-endpoint.js";

/** A failure the service reported, with its status, for the route to pass on. */
export class HubVoiceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function hubFailure(response: Response, fallback: string): Promise<never> {
  throw new HubVoiceError(await extractUpstreamError(response, fallback), response.status);
}

/** fetchWithTimeout for connection's service, judged first (multimodal/speech-endpoint.ts). */
export function hubFetch(connection: HubConnection, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  assertSpeechEndpointAllowed(connection.baseUrl);
  return fetchWithTimeout(url, init, timeoutMs);
}

export async function hubJson(connection: HubConnection, path: string, fallback: string): Promise<Record<string, unknown>> {
  const response = await hubFetch(connection, upstreamUrl(connection.baseUrl, path), { headers: upstreamHeaders(connection.apiKey) }, connection.timeoutMs);
  if (!response.ok) await hubFailure(response, fallback);
  return parseUpstreamJsonResponse(response, `${fallback}: the service returned a non-JSON response`);
}

/** The ids of the saved voices, and the model each was made with. */
export async function savedVoiceModels(connection: HubConnection): Promise<Array<{ id: string; modelUsed?: string }>> {
  const body = await hubJson(connection, "/api/providers/qwen3/saved-voices", "Failed to list the saved voices");
  const voices = Array.isArray(body["voices"]) ? body["voices"] as Array<Record<string, unknown>> : [];
  return voices
    .filter((voice) => typeof voice["id"] === "string")
    .map((voice) => ({ id: voice["id"] as string, ...(typeof voice["model_used"] === "string" ? { modelUsed: voice["model_used"] } : {}) }));
}

export interface QwenModel { id: string; capabilities: string[] }

/** The models the engine offers, and the one loaded (none when the service unloaded an idle one). */
export async function qwenModels(connection: HubConnection): Promise<{ models: QwenModel[]; current?: string }> {
  const body = await hubJson(connection, "/api/providers/qwen3/models", "Failed to list the speech models");
  const models = (Array.isArray(body["models"]) ? body["models"] as Array<Record<string, unknown>> : [])
    .filter((model) => typeof model["id"] === "string")
    .map((model) => ({
      id: model["id"] as string,
      capabilities: Array.isArray(model["capabilities"]) ? (model["capabilities"] as unknown[]).map(String) : [],
    }));
  // The service reports the loaded model as an object ({ id, name, capabilities, ... }); a bare id is read too.
  const reported = body["current_model"];
  const current = typeof reported === "string"
    ? reported
    : reported && typeof reported === "object" && typeof (reported as Record<string, unknown>)["id"] === "string"
      ? (reported as Record<string, unknown>)["id"] as string
      : undefined;
  return { models, ...(current ? { current } : {}) };
}

/** Loading a model can take minutes the first time (a download); the service gives up after five. */
const MODEL_SWITCH_TIMEOUT_MS = 300_000;

/** How many switches this process has made: a refused saved voice asks again only if one came since. */
let switches = 0;

export function qwenModelSwitches(): number {
  return switches;
}

export async function selectQwenModel(connection: HubConnection, model: string): Promise<void> {
  switches += 1;
  const response = await hubFetch(connection,
    upstreamUrl(connection.baseUrl, "/api/providers/qwen3/models/select"),
    { method: "POST", headers: upstreamHeaders(connection.apiKey, { "Content-Type": "application/json" }), body: JSON.stringify({ model }) },
    MODEL_SWITCH_TIMEOUT_MS,
  );
  if (!response.ok) await hubFailure(response, `Failed to load the speech model ${model}`);
}

let modelQueue: Promise<unknown> = Promise.resolve();

/** Runs `task` once every earlier model switch has finished, and holds later ones until it has. */
export function withQwenModel<T>(task: () => Promise<T>): Promise<T> {
  const run = modelQueue.then(task, task);
  modelQueue = run.catch(() => undefined);
  return run;
}

const speaksSavedVoices = (models: readonly QwenModel[], id: string | undefined): id is string =>
  Boolean(id && models.some((model) => model.id === id && model.capabilities.includes("voice_clone")));

/**
 * The model to load back after a design: the one loaded before it, else the one the saved voices
 * were made with (the service unloads an idle model and then reports none), else the first Base.
 */
export function modelToRestore(
  before: string | undefined,
  models: readonly QwenModel[],
  voices: ReadonlyArray<{ modelUsed?: string }>,
): string | undefined {
  if (before && !models.find((model) => model.id === before)?.capabilities.includes("voice_design")) return before;
  const used = voices.map((voice) => voice.modelUsed).find((id) => speaksSavedVoices(models, id));
  if (used) return used;
  return models.find((model) => model.capabilities.includes("voice_clone"))?.id;
}

/**
 * After the service refused saved voice `voiceId`: loads the model that speaks it — the one it was
 * saved with (a voice plays only on that model's size: one saved with 0.6B Base is refused by 1.7B
 * Base), else the loaded one if it speaks saved voices, else the first Base. True when asking again
 * can succeed: this loaded a model, or another switch (a design's) came since `switchesSeen`.
 *
 * `signal` is the hang-up of whoever wants to hear the voice. It keeps a switch still waiting in the
 * queue from being made for nobody. A switch under way is finished: the model is the whole service's.
 */
export function loadSavedVoiceModel(connection: HubConnection, voiceId: string, switchesSeen: number, signal?: AbortSignal): Promise<boolean> {
  return withQwenModel(async () => {
    if (signal?.aborted) return false;
    const { models, current } = await qwenModels(connection);
    const made = (await savedVoiceModels(connection)).find((voice) => voice.id === voiceId)?.modelUsed;
    const target = speaksSavedVoices(models, made)
      ? made
      : speaksSavedVoices(models, current) ? current : models.find((model) => model.capabilities.includes("voice_clone"))?.id;
    if (!target) return false;
    if (target === current) return switches !== switchesSeen;
    await selectQwenModel(connection, target);
    return true;
  });
}
