import { z } from "zod";

const OptionalEndpointUrlSchema = z.preprocess(
  (value) => typeof value === "string" ? value.trim() : value,
  z.union([z.literal(""), z.string().url()]),
);

/** A later shard can take a model id back: "" is none, as for the embedding model and the tiers. */
const emptyIsNone = (value: unknown): unknown => value === "" ? undefined : value;

export const MultimodalServiceSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(300000).default(60000),
});

export const MultimodalFileServiceSchema = MultimodalServiceSchema.extend({
  baseUrl: z.string().url().default("http://host.docker.internal:8010"),
  mcpServer: z.string().min(1).optional(),
  toolName: z.string().min(1).default("file_to_markdown"),
  /** Vision model used as fallback for images when file_to_markdown returns no content.
   *  Format: same as agents.defaults.model.primary, e.g. "lmstudio/qwen2-vl-7b-instruct"
   *  When set, the gateway encodes the image as base64 and calls the LM Studio vision API. */
  visionModel: z.string().min(1).optional(),
  /** Optional dedicated OpenAI-compatible endpoint for the vision model fallback. */
  visionBaseUrl: z.string().url().optional(),
  /** Optional API key for the dedicated vision endpoint. */
  visionApiKey: z.string().optional(),
  /** Timeout for vision LLM calls in milliseconds (default: 120 000).
   *  Kept separate from timeoutMs (which applies to the file-to-markdown service)
   *  because local LLM inference on large screenshots can take 60–120 s. */
  visionTimeoutMs: z.number().int().positive().default(120_000),
});

export const MultimodalSpeechToTextSchema = MultimodalServiceSchema.extend({
  baseUrl: OptionalEndpointUrlSchema.default(""),
  api: z.enum(["auto", "openai-compatible", "transcribe-only"]).default("auto"),
  model: z.string().min(1).default("whisper-1"),
  /** The language spoken into the microphone when the client names none: "auto" lets the speech
   *  service detect it; a code ("de", "en") pins it. The client used to send the wake-word locale
   *  (en-US by default), so German speech was decoded as English. */
  language: z.string().min(1).default("auto"),
});

export const MultimodalTextToSpeechSchema = MultimodalServiceSchema.extend({
  baseUrl: OptionalEndpointUrlSchema.default(""),
  /** "tts-stt-gateway": a speech service with several engines behind its own API
   *  (multimodal/tts-stt-gateway.ts), whose voices are named "<engine>:<voice>" or "saved:<id>". */
  api: z.enum(["qwen-compatible", "openai-compatible", "tts-stt-gateway"]).default("openai-compatible"),
  /** On "tts-stt-gateway": the voice that speaks each language, keyed by two-letter code, with "*"
   *  for any other — e.g. { "de": "saved:luna", "en": "piper:en_US-lessac-medium" }. */
  voices: z.record(z.string(), z.string()).default({}),
  // Empty string is a meaningful value: on qwen-compatible it tells the
  // runtime to skip the /load_model preflight (use whatever the upstream
  // already has loaded); on openai-compatible the runtime falls back to
  // "tts-1" when this is empty. See sendSingleTtsRequest in multimodal.ts.
  model: z.string().default("tts-1"),
  defaultLanguage: z.string().min(2).default("English"),
  defaultSpeaker: z.string().min(1).default("alloy"),
  defaultVoiceId: z.string().min(1).optional(),
  voiceSamplePath: z.string().min(1).optional(),
  voiceSampleText: z.string().min(1).optional(),
  defaultQuality: z.string().min(1).default("medium"),
  // (`speakReplySummary` used to gate this; nothing ever read it. The web client
  // decides from TTS availability + the caller's forceFullText, so the flag was a
  // switch wired to nothing.)
  /** Maximum number of spoken sentences in the auto-generated reply summary. */
  speakReplySummaryMaxSentences: z.number().int().min(1).max(5).default(3),
});

export const MultimodalImageGenerationSchema = MultimodalServiceSchema.extend({
  baseUrl: OptionalEndpointUrlSchema.default(""),
  /**
   * `openai-compatible` targets `POST {baseUrl}/images/generations` and expects base64 in
   * `b64_json` — there is no file host behind such an endpoint, so a response carrying a URL
   * is treated as a contract change rather than a success.
   */
  api: z.enum(["automatic1111-compatible", "comfyui", "openai-compatible"]).default("automatic1111-compatible"),
  /** The default model: the FAST tier where a backend offers more than one. */
  model: z.preprocess(emptyIsNone, z.string().min(1).optional()),
  /**
   * The slow, higher-fidelity tier, when the backend has one.
   *
   * Left unset unless a deployment really has a second tier, because the choice is a cost
   * decision and not a quality dial. On the cluster this was written for, the quality tier
   * takes about 120 s against the fast tier's 10 s, runs on the worker station's graphics
   * chip, drops that station's chat throughput by roughly 70% while it runs, and serialises
   * cluster-wide. A turn that picks it is spending everyone else's latency.
   */
  qualityModel: z.preprocess(emptyIsNone, z.string().min(1).optional()),
  /**
   * Wall clock for the quality tier. Separate from `timeoutMs` so the fast tier is not made
   * to hang for minutes on a stalled request.
   *
   * The documented worst case is 150 s of generation plus about 25 s of weight reload after
   * ten minutes idle, so anything under ~180 s abandons requests that were going to succeed.
   *
   * Both this and `timeoutMs` bound the tier's REFERENCE render (IMAGE_TIER_REFERENCE_RENDER:
   * 1024x1024, 20 steps, guidance ≤ 1 on the quality tier) — not its configured defaults, which
   * may be heavier. A request with more steps, a larger size or true CFG on an engine that renders
   * without it gets proportionally more, never less (imageRequestTimeoutMs): 57 steps at 1344x768
   * is ~8 minutes on the quality engine, and a flat 300 s abandoned it while the device kept
   * rendering (session 807684e9).
   */
  qualityTimeoutMs: z.number().int().min(10_000).max(600_000).default(210_000),
  /**
   * Model id for a tier BETWEEN the two in cost. Unset unless the deployment has one. On the cluster
   * this was written for it is FLUX 3 Image Klein on the quality tier's graphics chip: 64.6 s at
   * 1024x1024 against 10 s fast and 322-335 s quality (measured 2026-10-26), and it edits by
   * reference (see `referenceEditModels`).
   */
  balancedModel: z.preprocess(emptyIsNone, z.string().min(1).optional()),
  /** Wall clock for the balanced tier's reference render (16 steps at 1024x1024); the quality tier's when unset. */
  balancedTimeoutMs: z.number().int().min(10_000).max(600_000).optional(),
  /** Generation defaults for the BALANCED tier, where they differ from the fast tier's. */
  balancedDefaults: z.object({
    steps: z.number().int().min(1).max(100).optional(),
    guidanceScale: z.number().min(0).max(20).optional(),
    negativePrompt: z.string().optional(),
  }).optional(),
  /**
   * Models (also listed in `initImageModels`) that EDIT BY REFERENCE: the engine reads the base
   * picture beside the instruction and keeps whatever the prompt does not ask to change. They take
   * no `strength` and no `mask` — the endpoint refuses both by name — so the client sends neither,
   * routes a masked edit to an engine that edits by img2img, and checks for `usage.mode` "reference".
   */
  referenceEditModels: z.array(z.string()).default([]),
  /**
   * Models that render on ONE device, keyed by a name for it, e.g. `{ "igpu": ["image-quality",
   * "image-balanced"] }`. Their renders take one slot between them (`maxConcurrent`; a per-model
   * ceiling does not apply), because two at once on one graphics chip each take about twice as long.
   */
  deviceGroups: z.record(z.string(), z.array(z.string())).default({}),
  /**
   * How long the image SERVER waits for a render before it gives up — set it to the limit of the
   * server or of a proxy in front of it (llama-swap: `peers.<peer>.timeouts.responseHeader`). Unset
   * where there is none.
   *
   * No timeout on this side can extend it. An image engine sends no response headers until the
   * picture is done, so every render longer than a proxy's response-header limit is cut at exactly
   * that limit while the engine renders on. Session fa673f2c: 60 steps with guidance 2.5 on the
   * quality engine, about 17 minutes, was cut at 600 s, sent again and cut again. With this set, a
   * render expected to take longer than 90% of it is refused before it is sent, with the steps or
   * guidance that would fit, and the settings form stops a person choosing one.
   */
  maxRenderMs: z.number().int().min(10_000).max(86_400_000).optional(),
  /**
   * How many generations may run at once for a model, when the backend serialises per device.
   *
   * One by default, because a single image device generates serially: a second request does
   * not run in parallel, it waits inside the backend with the client's clock already running.
   * Queueing client-side instead keeps the timeout a measure of generation rather than of
   * queue position.
   *
   * This is a HARDWARE fact, so it is configuration and not a constant. The cluster this was
   * written for changed under exactly this feature: the fast tier moved from one NPU to two
   * and now load-balances across them — six concurrent requests finished in 38.5 s in a
   * 9.9 / 10.0 / 19.5 / 19.5 / 29.1 / 38.5 stagger, which is two at a time. A ceiling of one
   * there would leave half the tier idle; a ceiling of two on the single-iGPU quality tier
   * would go back to lying about the timeout.
   */
  maxConcurrent: z.number().int().min(1).max(16).default(1),
  /** Per-model override of `maxConcurrent`, keyed by the model id sent upstream. */
  maxConcurrentPerModel: z.record(z.string(), z.number().int().min(1).max(16)).default({}),
  /**
   * Models that generate ONE fixed resolution and reject anything else.
   *
   * Measured rather than assumed, because the two tiers on this cluster disagree. The NPU
   * tier (`image`) answers HTTP 502 in about 13 ms for any size but 1024x1024 — an ugly
   * rejection, but a rejection, and worth catching locally so the caller gets a reason
   * instead of a bad gateway. The iGPU tier (`image-quality`, Qwen-Image via
   * stable-diffusion.cpp) accepts whatever it is given: 64x64 came back in 1.2 s and
   * 1024x768 in 91 s.
   *
   * Applying one rule to both was wrong in the expensive direction: an agent asked for
   * 1024x768 on the quality tier and this client refused a request the backend would have
   * served.
   */
  fixedSizeModels: z.array(z.string()).default([]),
  /**
   * Models whose backend genuinely honours a base image, for "change this picture" rather
   * than "make a new one". EMPTY by default, which disables editing.
   *
   * An allowlist, because the endpoint measured here accepts a reference image under six
   * different field names with HTTP 200 and ignores all of them — so an attempt returns a
   * brand-new unrelated picture that looks like a successful edit. A user asked three times
   * to continue from an earlier render and got three unrelated beaches, losing the palms
   * they had asked to keep. Refusing is the honest answer until a route exists.
   *
   * To enable: expose a reference image on the generation route (or A1111's
   * POST /sdapi/v1/img2img with `init_images` + `denoising_strength`), then list the model
   * here. The client already sends both shapes.
   */
  initImageModels: z.array(z.string()).default([]),
  /**
   * Generation defaults for the QUALITY tier, where they differ from the fast tier's.
   *
   * They do differ, and one value for both is actively harmful. Measured against the live
   * endpoint with the seed pinned so only the parameter could vary: the fast tier at
   * guidance 1.0 and at 7.5 produced different images, so it genuinely reads the field and
   * wants 7.5. The quality tier wants 1.0 — Qwen-Image 2.1 is meant to be sampled without
   * guidance (its pipeline defaults `true_cfg_scale` to 1.0; the transformer has no guidance
   * input, so the "Guidance: 3.5" in each render's record is sd.cpp's unused default, NOT
   * embedded guidance as this comment once claimed). True CFG there doubles the forward passes
   * per step — guidance 4 measured 22 s against 11 s at guidance 1 — and is what a negative
   * prompt needs: at guidance 1 a negative prompt changes nothing (identical pixels, measured).
   *
   * So sending the fast tier's 7.5 to the quality tier would double its cost, and sending the
   * quality tier's 1.0 to the fast tier would flatten that one. Anything left unset here falls
   * back to the `default*` fields above.
   */
  qualityDefaults: z.object({
    steps: z.number().int().min(1).max(100).optional(),
    guidanceScale: z.number().min(0).max(20).optional(),
    negativePrompt: z.string().optional(),
  }).optional(),
  /**
   * A DIFFERENT backend for the quality tier, when the fast tier's protocol cannot express
   * what the quality tier needs.
   *
   * It was written for an earlier build of the cluster's OpenAI-compatible route, which parsed
   * `prompt` and `size` and discarded the rest (eight probes varying steps, seed, cfg and
   * negative prompt returned one identical record) and randomised `--seed -1` once per server
   * process. That no longer holds: re-measured 2026-09-23 with the seed pinned, BOTH engines
   * on that route honour seed, steps, guidance and negative prompt (fast engine, mean pixel
   * distance from the control: another seed 55, 8 steps 27 in half the time, guidance 2 29,
   * a negative prompt 21). Whether an omitted seed still repeats until a restart was not
   * re-measured.
   *
   * The same sd-server also speaks the AUTOMATIC1111 protocol, where `seed: -1` gives a
   * different seed and a different image on every request, an explicit seed reproduces
   * byte-for-byte, and `steps` / `cfg_scale` come back echoed in `info`. Anything left unset
   * here falls through to the settings above.
   */
  qualityBackend: z.object({
    api: z.enum(["automatic1111-compatible", "comfyui", "openai-compatible"]).optional(),
    baseUrl: OptionalEndpointUrlSchema.optional(),
    /** The checkpoint name this backend reports, not the tier alias the router uses. */
    model: z.string().min(1).optional(),
    apiKey: z.string().optional(),
    timeoutMs: z.number().int().min(10_000).max(900_000).optional(),
  }).optional(),
  defaultWidth: z.number().int().min(256).max(2048).default(1024),
  defaultHeight: z.number().int().min(256).max(2048).default(1024),
  defaultSteps: z.number().int().min(1).max(100).default(28),
  defaultGuidanceScale: z.number().min(0).max(20).default(7),
  /** Default negative prompt appended to every generate_image call unless the agent supplies one. */
  defaultNegativePrompt: z.string().optional(),
  /**
   * What each tier's engine is called ("Qwen-Image 2.1"), shown to agents in generate_image's
   * description and accepted as a name for the tier. Without it a user asking for "the qwen
   * model" had nothing to be matched against: the agent guessed `model: "Qwen"`, the router
   * answered 404, and the retry quietly landed on the other engine.
   */
  // Partial: zod 4 reads a record keyed by an enum as one that holds every key.
  tierLabels: z.partialRecord(z.enum(["fast", "balanced", "quality"]), z.string().min(1)).default({}),
  /**
   * The settings step: before every render in an interactive chat turn, generate_image shows the
   * person what it is about to run (engine, prompt, size, steps, seed, base picture) and lets them
   * take it, change it, paint a mask, or skip the render. Nobody is asked where nobody can answer
   * (channels, scenes, jobs, --auto), or in a chat whose `imageSettingsPrompt` setting is "auto".
   *
   * `timeoutMs` is how long the card waits before the agent's settings run on their own;
   * `configureTimeoutMs` is the longer window a person gets once they open the full form.
   */
  settingsPrompt: z.object({
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().min(10_000).max(900_000).default(120_000),
    configureTimeoutMs: z.number().int().min(10_000).max(900_000).default(600_000),
    /** How many earlier pictures the form offers as the base of an edit. */
    maxBaseCandidates: z.number().int().min(0).max(12).default(6),
  }).prefault({}),
});

export const MultimodalWakeWordSchema = z.object({
  enabled: z.boolean().default(false),
  language: z.enum(["de-DE", "en-US", "pl-PL"]).default("en-US"),
  keywords: z.array(z.string().min(1)).default(["Hey Guarded", "Okay Guarded", "Luna"]),
  stopPhrases: z.array(z.string().min(1)).default(["stop recording", "end recording", "stop listening", "luna stop"]),
  silenceTimeoutMs: z.number().int().min(1000).max(15000).default(4000),
});

/** A ComfyUI server the comfyui_* tools build, change and run node workflows on. */
export const MultimodalComfyUiSchema = z.object({
  /** Where the gateway reaches ComfyUI's API. Empty turns the comfyui_* tools off.
   *  `sai start --comfyui` runs the bundled server and sets SAI_COMFYUI_URL. */
  baseUrl: OptionalEndpointUrlSchema.default(""),
  /** The address a person opens the ComfyUI editor at, which the gateway's address for the
   *  same server usually is not (http://comfyui:8188 means nothing in a browser). Given to the
   *  user with a workflow saved to the editor; empty leaves the link out. */
  editorUrl: OptionalEndpointUrlSchema.default(""),
  /** How long one run may take from submission to its last output file, queue included. */
  runTimeoutMs: z.number().int().min(10_000).max(3_600_000).default(900_000),
});

/** The headless Blender worker (docker/blender-worker) the model3d_* tools repair, size and
 *  export 3D models with: STL and 3MF for printing, GLB, FBX, USDZ, OBJ, PLY, and previews. */
export const MultimodalBlenderSchema = z.object({
  /** Where the gateway reaches the worker. Empty turns the model3d_* tools off.
   *  `sai start --blender` (and --all) runs the bundled worker and sets SAI_BLENDER_URL. */
  baseUrl: OptionalEndpointUrlSchema.default(""),
  /** How long one job may take, queue included: a watertight remesh of a large model and four
   *  Cycles previews on the CPU take minutes. */
  jobTimeoutMs: z.number().int().min(10_000).max(3_600_000).default(900_000),
});

/**
 * A video service with an ASYNCHRONOUS job API in the shape of OpenAI's Videos API: POST
 * {baseUrl}/videos creates a job, GET {baseUrl}/videos/{id} reports it, GET .../content returns the
 * MP4 (and `?variant=thumbnail` its first frame), DELETE cancels and deletes. A clip takes minutes,
 * so nothing here is one long request: generate_video creates the job, polls it and downloads it.
 */
export const MultimodalVideoGenerationSchema = z.object({
  /** Where the job API lives, ending in the version segment (".../v1"). Empty turns generate_video off. */
  baseUrl: OptionalEndpointUrlSchema.default(""),
  apiKey: z.string().optional(),
  /** The default engine: short, silent clips in about two minutes. */
  model: z.string().min(1).default("video-fast"),
  /** The slower engine, when the service has one: sound and speech, and it keeps closer to a start image. */
  qualityModel: z.string().min(1).optional(),
  /** The engines' own names, which is what users say ("nimm LTX"). */
  tierLabels: z.object({
    fast: z.string().min(1).optional(),
    quality: z.string().min(1).optional(),
  }).prefault({}),
  /** The models that render a sound track with the picture. */
  soundModels: z.array(z.string().min(1)).default([]),
  /** The longest clip the service renders, in seconds; also the default length. */
  maxSeconds: z.number().int().min(1).max(60).default(5),
  /** Sizes per tier and orientation, "WxH". The service rounds each side down to a multiple of 32. */
  sizes: z.object({
    fast: z.object({
      landscape: z.string().regex(/^\d+x\d+$/).default("1280x704"),
      portrait: z.string().regex(/^\d+x\d+$/).default("704x1280"),
      square: z.string().regex(/^\d+x\d+$/).default("896x896"),
    }).prefault({}),
    quality: z.object({
      landscape: z.string().regex(/^\d+x\d+$/).default("768x512"),
      portrait: z.string().regex(/^\d+x\d+$/).default("512x768"),
      square: z.string().regex(/^\d+x\d+$/).default("640x640"),
    }).prefault({}),
  }).prefault({}),
  /** The largest frame the service accepts, in pixels (width x height). */
  maxPixels: z.number().int().min(65_536).default(1376 * 768),
  /** How often a running job is asked for its state. */
  pollIntervalMs: z.number().int().min(1000).max(60_000).default(5000),
  /** One HTTP request to the service (create, poll, download), not the render. */
  requestTimeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
  /** The whole job from creation to download, waiting in the service's queue included. Past it the
   *  job is cancelled on the service, so an abandoned render does not keep the GPU. */
  jobTimeoutMs: z.number().int().min(60_000).max(7_200_000).default(2_700_000),
});

export const MultimodalSchema = z.object({
  maxUploadBytes: z.number().int().min(1024).max(104_857_600).default(20_971_520),
  files: MultimodalFileServiceSchema.prefault({}),
  stt: MultimodalSpeechToTextSchema.prefault({}),
  tts: MultimodalTextToSpeechSchema.prefault({}),
  wakeWord: MultimodalWakeWordSchema.prefault({}),
  imageGeneration: MultimodalImageGenerationSchema.optional(),
  videoGeneration: MultimodalVideoGenerationSchema.prefault({}),
  comfyui: MultimodalComfyUiSchema.prefault({}),
  blender: MultimodalBlenderSchema.prefault({}),
});

export type MultimodalFileConfig = z.infer<typeof MultimodalFileServiceSchema>;
export type MultimodalSpeechToTextConfig = z.infer<typeof MultimodalSpeechToTextSchema>;
export type MultimodalTextToSpeechConfig = z.infer<typeof MultimodalTextToSpeechSchema>;
export type MultimodalImageGenerationConfig = z.infer<typeof MultimodalImageGenerationSchema>;
export type MultimodalVideoGenerationConfig = z.infer<typeof MultimodalVideoGenerationSchema>;
export type MultimodalComfyUiConfig = z.infer<typeof MultimodalComfyUiSchema>;
