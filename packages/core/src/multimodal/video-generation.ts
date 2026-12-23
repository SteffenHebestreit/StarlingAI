/**
 * Client for an asynchronous video service: create a job, poll it, download the MP4.
 *
 * The service this was built against is the Halo cluster's (halo-video, live since 2026-12-21):
 * POST {baseUrl}/videos, GET {baseUrl}/videos/{id}, GET .../content (`?variant=thumbnail` for the first
 * frame as JPEG), DELETE {baseUrl}/videos/{id} — the shape of OpenAI's Videos API. One clip renders at a
 * time on one GPU, and a clip takes minutes (FastWan ~2 min for 5 s at 1280x704, LTX-2.5 ~4.5 min at
 * 768x512 and ~13 min at 1280x704), so a single long request would sit behind every proxy timeout on the
 * way. Hence the job.
 *
 * Two rules this module keeps:
 * - A job nobody waits for any more is CANCELLED on the service (DELETE), whether the turn was stopped or
 *   our own deadline passed. A render left running would hold the worker station's GPU — and with it the
 *   on-demand models that wait for it — for up to a quarter of an hour, for nobody.
 * - A job that finished is deleted on the service once its files are here: the workspace holds the copy,
 *   and the service keeps nothing it does not have to.
 */
import type { MultimodalVideoGenerationConfig } from "../config/schemas/multimodal.js";
import { childLogger } from "../logger.js";
import { judgedModelFetch } from "../providers/endpoint-policy.js";

const log = childLogger("video-generation");

export const VIDEO_GENERATION_TIERS = ["fast", "quality"] as const;
export type VideoGenerationTier = (typeof VIDEO_GENERATION_TIERS)[number];
export const VIDEO_ORIENTATIONS = ["landscape", "portrait", "square"] as const;
export type VideoOrientation = (typeof VIDEO_ORIENTATIONS)[number];

/** The service's own limits: each side is rounded DOWN to a multiple of 32 and must stay within these. */
export const VIDEO_SIDE_STEP = 32;
export const VIDEO_MIN_SIDE = 256;
export const VIDEO_MAX_SIDE = 1376;
/** The service refuses a longer prompt (400). */
export const VIDEO_MAX_PROMPT_CHARS = 4000;
/** The service refuses a larger start image (413/400). */
export const VIDEO_MAX_START_IMAGE_BYTES = 20 * 1024 * 1024;
export const VIDEO_START_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type VideoGenerationConfig = MultimodalVideoGenerationConfig;

export interface VideoSize {
  width: number;
  height: number;
}

export interface VideoTierChoice {
  tier: VideoGenerationTier;
  model: string;
  label?: string;
  sound: boolean;
}

export interface VideoGenerationRequest {
  prompt: string;
  tier: VideoGenerationTier;
  seconds: number;
  width: number;
  height: number;
  seed?: number;
  /** A picture to animate: the first frame the clip starts from. */
  startImage?: { bytes: Uint8Array; contentType: string };
}

export interface VideoJobState {
  id: string;
  status: "queued" | "in_progress" | "completed" | "failed";
  /** 0-100, the service's estimate. */
  progress: number;
  /** In progress: waiting_for_gpu, rendering or encoding. */
  phase?: string;
  /** Queued: 1 is next. */
  queuePosition?: number;
}

export interface VideoGenerationResult {
  jobId: string;
  model: string;
  tier: VideoGenerationTier;
  video: Buffer;
  /** The first frame as JPEG, when the service gave one. */
  thumbnail?: Buffer;
  width: number;
  height: number;
  seconds: number;
  fps?: number;
  frames?: number;
  hasAudio: boolean;
  seed?: number;
  /** From creating the job to the downloaded file. */
  elapsedMs: number;
}

/**
 * Why a video did not come back, as a code the tool can phrase for the agent. The service's own failure
 * codes (gpu_unavailable, render_failed, gpu_reset, host_memory, timeout, encode_failed, interrupted)
 * pass through unchanged; the rest are this client's.
 */
export class VideoGenerationError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly param?: string;
  readonly retryAfterSeconds?: number;
  /** The service could not be reached at all: not a failed render. */
  readonly unreachable: boolean;
  /** The service's job, when one was created. It was cancelled where the error says so. */
  readonly jobId?: string;

  constructor(code: string, message: string, extra: {
    status?: number; param?: string; retryAfterSeconds?: number; unreachable?: boolean; jobId?: string;
  } = {}) {
    super(message);
    this.name = "VideoGenerationError";
    this.code = code;
    this.unreachable = extra.unreachable ?? false;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.param !== undefined) this.param = extra.param;
    if (extra.retryAfterSeconds !== undefined) this.retryAfterSeconds = extra.retryAfterSeconds;
    if (extra.jobId !== undefined) this.jobId = extra.jobId;
  }
}

export function videoGenerationConfigured(config: Pick<VideoGenerationConfig, "baseUrl"> | undefined): boolean {
  return typeof config?.baseUrl === "string" && config.baseUrl.trim().length > 0;
}

export function videoModelHasSound(config: Pick<VideoGenerationConfig, "soundModels">, model: string): boolean {
  return (config.soundModels ?? []).includes(model);
}

/** The engines this deployment has, the fast one first. */
export function videoTierChoices(config: VideoGenerationConfig): VideoTierChoice[] {
  const choices: VideoTierChoice[] = [{
    tier: "fast",
    model: config.model,
    ...(config.tierLabels?.fast ? { label: config.tierLabels.fast } : {}),
    sound: videoModelHasSound(config, config.model),
  }];
  if (config.qualityModel) {
    choices.push({
      tier: "quality",
      model: config.qualityModel,
      ...(config.tierLabels?.quality ? { label: config.tierLabels.quality } : {}),
      sound: videoModelHasSound(config, config.qualityModel),
    });
  }
  return choices;
}

export function videoModelForTier(config: VideoGenerationConfig, tier: VideoGenerationTier): string | undefined {
  return videoTierChoices(config).find((choice) => choice.tier === tier)?.model;
}

export function videoEngineLabel(config: VideoGenerationConfig, tier: VideoGenerationTier): string | undefined {
  return videoTierChoices(config).find((choice) => choice.tier === tier)?.label;
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The tier a user's name for an engine means: its model id, its label, or the label's first word
 * ("LTX" for "LTX-2.5", "FastWan" for "FastWan 2.2"), compared without case, spaces or punctuation.
 * Undefined for a name this deployment does not have — refused before anything renders.
 */
export function resolveNamedVideoEngine(config: VideoGenerationConfig, name: string): VideoGenerationTier | undefined {
  const wanted = normalizeName(name);
  if (!wanted) return undefined;
  for (const choice of videoTierChoices(config)) {
    if (normalizeName(choice.model) === wanted || choice.tier === wanted) return choice.tier;
    if (choice.label) {
      const label = normalizeName(choice.label);
      const firstWord = normalizeName(choice.label.split(/[\s-]+/)[0] ?? "");
      if (label === wanted || (firstWord.length >= 3 && firstWord === wanted)) return choice.tier;
    }
  }
  return undefined;
}

/** "`fast` = FastWan 2.2 (video-fast, no sound), `quality` = LTX-2.5 (video-ltx, with sound)". */
export function describeVideoTierChoices(config: VideoGenerationConfig): string {
  return videoTierChoices(config)
    .map((choice) => `\`${choice.tier}\` = ${choice.label ? `${choice.label} (${choice.model}` : `(${choice.model}`}, ${choice.sound ? "with sound" : "no sound"})`)
    .join(", ");
}

/**
 * WHAT THE QUALITY TIER IS FOR, in a person's own words: sound of any kind (music, speech, dialogue,
 * noises, a voice), the best quality, or the slower engine by name. A picture to animate is the fourth
 * reason; the tool sees that from its startImage, not from words.
 *
 * NO WORD LIST HAS THE LAST WORD HERE. It decides only whether generate_video asks the agent back before a
 * render (tools/video.ts, tierQuestion); the agent, which reads the conversation, answers. A word matched
 * or missed by mistake costs one step. "Ohne Ton", "no sound" and the like are taken out first: they ask
 * for the opposite. "Das Video hat keinen Ton" does not: it says that sound is missing.
 *
 * Live, 2026-12-21: for "Erstelle einen kurzen Clip (2 Sekunden) von Wellen, die bei Sturm an einen Felsen
 * schlagen" image_creator first asked for tier "balanced" (a picture tier), and after that was refused
 * chose "quality": a clip with sound nobody asked for, 2.3 minutes instead of about 47 seconds.
 */
const NEGATABLE_SOUND = String.raw`\w*(?:ton|t[öo]ne|sound\w*|audio|musik|music|ger[äa]usch\w*|stimmen?|voice\w*|sprache|speech|dialog\w*|gesang|talking|speaking|singing|lied(?:er)?|songs?|noises?|sonido|son)\b`;
const NEGATED_SOUND = new RegExp(
  // "Nicht ohne Ton" and "not without sound" ask for it.
  String.raw`\b(?:(?<!\b(?:nicht|not|never|nie)\s+)(?:ohne|without)|keine?[nmrs]?|no|sans|sin|senza|nicht\s+mit)\s+(?:(?:any|jegliche\w*|irgend\w*|the|die|den)\s+)?(?:[\wäöüß]+\s+)?`
    // "ohne Musik, Sprache oder Geräusche". A comma alone ends it: "ohne Musik, Geräusche vom Meer bitte" wants the sea.
    + String.raw`${NEGATABLE_SOUND}(?:\/${NEGATABLE_SOUND})*(?:(?:\s*,\s*${NEGATABLE_SOUND})*\s*,?\s+(?:und|oder|noch|and|or|nor)\s+(?:\w+\s+)?${NEGATABLE_SOUND})*`,
  "gi",
);
const MISSED_SOUND = String.raw`\w*(?:ton|sound|audio|musik|music|ger[äa]usche?)`;
/**
 * "Das Video hat keinen Ton", "why is it silent?", "man hört nichts": a clip without sound is the complaint.
 * Not "das Video ist für unsere Webseite, also bitte ohne Ton", which asks for one.
 */
const SOUND_IS_MISSING = new RegExp([
  String.raw`\b(?:hat|hatte|has|had)\s+(?:[\wäöüß]+\s+){0,2}?(?:keine?[nr]?|no)\s+(?:\w+\s+)?${MISSED_SOUND}\b`,
  String.raw`\b(?:(?:da|es|there)\s+(?:ist|war|gibt|kommt|is|was)|there.s)\s+(?:\w+\s+)?(?:keine?[nr]?|no)\s+(?:\w+\s+)?${MISSED_SOUND}\b`,
  String.raw`\b(?:warum|wieso|why)\b[^.!?\n]{0,80}?\b(?:stumm|lautlos|tonlos|silent|mute|(?:keine?[nr]?|ohne|no|without)\s+(?:\w+\s+)?${MISSED_SOUND})\b`,
  String.raw`\b(?:video|clip|film|es|it)\s+(?:ist|war|is|was)\s+(?:\w+\s+)?(?:stumm|lautlos|tonlos|silent|mute|(?:ohne|without)\s+${MISSED_SOUND})\b`,
  String.raw`\b(?:h[öo]re?t?|hear)\b[^.!?\n]{0,80}?\b(?:nichts|nix|nothing)\b`,
].join("|"), "i");
/** "Bitte kein Video ohne Ton", "it should not be silent". */
const NOT_SILENT =
  /(?:\b(?:nicht|kein\w*|not|no|never)|n['’]t)\s+(?:\w+\s+){0,2}?(?:stumm\w*|lautlos\w*|tonlos\w*|silent|mute|(?:ohne|without)\s+(?:ton|sound|audio|musik|music))\b/i;
/** Whole words. */
const SOUND_WORDS_WHOLE = [
  "ton", "t[öo]ne", "t[öo]nen", String.raw`music\w*`, String.raw`song\w*`, "lied", "lieder", String.raw`melodi\w*`,
  String.raw`verton(?:e|en|t\w*)`, String.raw`voice\w*`, String.raw`stimme\w*`, String.raw`sprech\w*`, String.raw`sprich\w*`,
  "spricht", String.raw`sprache\w*`, String.raw`gesprochen\w*`, "sagt", "sagen", "say(?!,)", "says", "saying", String.raw`speak\w*`,
  "spoken", String.raw`talk\w*`, "sing", "singt", String.raw`singen\w*`, "singing", "sings", String.raw`s[äa]nger\w*`,
  String.raw`singer\w*`, String.raw`narrat\w*`, String.raw`erz[äa]hler\w*`, "bellt", String.raw`bellend\w*`, "barking",
  // Not the bark of a tree.
  String.raw`(?:to|should|must|can|will|dogs?|him|it|her)\s+bark`,
  "laut", "laute[mnrs]?", "lauter", "h[öo]ren", "h[öo]rt", String.raw`h[öo]rbar\w*`, "hear", "hears", "hearing",
  String.raw`noise\w*`, String.raw`ambien\w*`, "atmo", String.raw`lippensync\w*`, String.raw`lip[- ]?sync\w*`, "vocals?",
  "beats?", String.raw`rhythm\w*`, String.raw`instrument\w*`, String.raw`orchest\w*`, "sonore?", String.raw`sonido\w*`,
  "musique", "m[úu]sica", "voix", "voz", "voce", "parle", "parlent", "parlant", String.raw`habla\w*`,
  // Someone speaks, calls or laughs, or something is heard, without the word "sound".
  "ruft", String.raw`rufen\w*`, "fragt", "antwortet", "begr[üu](?:ß|ss)t", "erz[äa]hlt", "redet", "reden",
  String.raw`fl[üu]ster\w*`, "schreit", String.raw`schreien\w*`, String.raw`br[üu]ll\w*`, "lacht", "lachen",
  String.raw`miau\w*`, String.raw`wieher\w*`, String.raw`heul\w*`, String.raw`prassel\w*`, String.raw`pl[äa]tscher\w*`,
  // Not "knallrot".
  String.raw`knall(?!rot|gelb|bunt|blau|gr[üu]n|pink|orange)\w*`, String.raw`pfeif\w*`, String.raw`klingel\w*`, String.raw`jubel\w*`, "loud", "loudly",
  "asks", "tells", "greets", String.raw`shout\w*`, String.raw`scream\w*`, String.raw`whisper\w*`, String.raw`yell(?:s|ing)?`,
  String.raw`laugh\w*`, String.raw`meow\w*`, "barks", String.raw`howl\w*`, String.raw`chirp\w*`, "roars?", "roaring",
  // Not "thunderstorm": that is a picture as much as a sound.
  "thunder(?:s|ing|claps?)?", "applause",
];
/** Also the end of a German compound: Meeresrauschen, Hintergrundmusik, Vogelgezwitscher, Erzählerstimme. */
const SOUND_WORDS_TAIL = [
  String.raw`sound\w*`, String.raw`audio\w*`, "tonspur", "vertonung", String.raw`ger[äa]usch\w*`, String.raw`klang\w*`,
  String.raw`kl[äa]nge\w*`, String.raw`musik\w*`, String.raw`dialog\w*`, String.raw`gesang\w*`, String.raw`rausch\w*`,
  String.raw`knister\w*`, String.raw`zwitscher\w*`, String.raw`l[äa]rm\w*`, "erz[äa]hlstimme", "sprecherstimme",
  String.raw`donner(?!stag)\w*`, String.raw`applaus\w*`,
  // Weihnachtslied, Kinderstimmen, Kinderlachen, but not Mitglied, applied, bestimmen or a Wasserlache.
  "(?<!g|p|al|re|be)lied(?:er|chen)?", "(?<!be|zu|ab|ein|um)stimmen?", "songs?", String.raw`melodi\w*`,
  "(?<!f|wasser|regen|blut|[öo]l)lachen", "gel[äa]chter", String.raw`geheul\w*`, String.raw`gebell\w*`,
  String.raw`gebr[üu]ll\w*`, String.raw`geschrei\w*`, "prasseln", "pl[äa]tschern?", "jubel", "l[äa]uten", "zirpen",
];
/** A quoted line is something to be said: Ein Mann ruft "Hallo!". */
const QUOTED_LINE = /["„“”«»][^"„“”«»]{2,}["„“”«»]/;
/** "Mach ein Video: "Ein Fuchs im Schnee"" puts the whole prompt in quotes; nobody says it. */
const QUOTES_A_PROMPT = /(?:video|clip|film|animation|prompt|text|beschreibung|description|szene|scene)\s*:\s*$/i;
const SOUND_WORDS = new RegExp([
  ...SOUND_WORDS_WHOLE.map((word) => String.raw`\b${word}\b`),
  ...SOUND_WORDS_TAIL.map((word) => String.raw`${word}\b`),
].join("|"), "i");
const QUALITY_WORDS =
  /\b(?:qualit\w*|calidad|hochwertig\w*|bestm[öo]glich\w*|best|beste[nrsm]?|feinste[nrsm]?|premium|highest|h[öo]chste[nrsm]?|so\s+gut\s+wie\s+m[öo]glich|as\s+good\s+as\s+(?:possible|it\s+gets))\b/i;
const NOT_FAST_WORDS =
  /\b(?:nicht\s+(?:mit\s+)?(?:die|das|den|der|dem)\s+schnell\w*|not\s+(?:with\s+)?(?:the\s+)?fast\w*|(?:langsame(?:re)?|andere)[nrsm]?\s+(?:engine|modell|stufe)|langsamere[nrsm]?\s+(?:variante|version)|slower\s+(?:engine|model|tier|version))\b/i;

/**
 * What in the person's own words asks for something to hear, as they wrote it ("Sturmdonner", the line
 * somebody says, or "hat keinen Ton"); undefined when nothing does, or when they ask for a clip without
 * sound.
 */
export function videoSoundAskedFor(words: string): string | undefined {
  const missing = SOUND_IS_MISSING.exec(words) ?? NOT_SILENT.exec(words);
  if (missing) return missing[0];
  const text = words.replace(NEGATED_SOUND, " ");
  const match = SOUND_WORDS.exec(text);
  if (!match) {
    const line = QUOTED_LINE.exec(text);
    if (!line || QUOTES_A_PROMPT.test(text.slice(Math.max(0, line.index - 40), line.index))) return undefined;
    return line[0].length > 80 ? `${line[0].slice(0, 80)}…` : line[0];
  }
  // The list holds the end of a compound; quote the whole word (looked for no further back than one is long).
  const before = /[\p{L}\p{N}-]*$/u.exec(text.slice(Math.max(0, match.index - 60), match.index))?.[0] ?? "";
  const after = /^[\p{L}\p{N}-]*/u.exec(text.slice(match.index + match[0].length))?.[0] ?? "";
  return `${before}${match[0]}${after}`;
}

/**
 * Why the person's own words ask for the quality tier: "sound", "quality" or "engine" (they name the
 * slower engine or say "not the fast one"); undefined when nothing in them does.
 */
export function videoQualityAskedFor(config: VideoGenerationConfig, words: string): "sound" | "quality" | "engine" | undefined {
  if (videoSoundAskedFor(words)) return "sound";
  const text = words.replace(NEGATED_SOUND, " ");
  if (QUALITY_WORDS.test(text)) return "quality";
  if (NOT_FAST_WORDS.test(text)) return "engine";
  const quality = videoTierChoices(config).find((choice) => choice.tier === "quality");
  if (!quality) return undefined;
  const names = new Set([normalizeName(quality.model)]);
  if (quality.label) {
    names.add(normalizeName(quality.label));
    const firstWord = normalizeName(quality.label.split(/[\s-]+/)[0] ?? "");
    if (firstWord.length >= 3) names.add(firstWord);
  }
  names.delete("");
  // "LTX-Modell" names it as "LTX" does.
  return text.split(/\s+/).some((word) => [word, ...word.split("-")].some((part) => names.has(normalizeName(part)))) ? "engine" : undefined;
}

const NAMES_A_VIDEO = /video|clip|animation|animier|animate|film|bewegtbild/i;
const OPENS_AS_A_REPLY =
  /^\s*(?:(?:oh|ah|na|au|sehr)\s+)?(?:ja|jo|jep|jawohl|yes|yep|yeah|sure|ok|okay|gern|gerne|klar|genau|passt|perfekt|super|nein|nee|no|bitte\s+mit|gute\s+idee|good\s+idea|go\s+ahead)\b/i;

/**
 * Whether the message orders a video by itself, so its words alone say which tier it needs. "Ja, bitte"
 * or "mit Donner" answers something said before: after a silent clip the assistant offered "a version
 * with sound" (live, 2026-12-21), and the yes to that names no sound. Only the agent, which sees the
 * conversation, can tell what such a message asks for.
 */
export function ordersVideoByItself(words: string): boolean {
  return NAMES_A_VIDEO.test(words) && !OPENS_AS_A_REPLY.test(words);
}

export function parseVideoSize(value: string): VideoSize | undefined {
  const match = /^\s*(\d{2,5})\s*[xX×]\s*(\d{2,5})\s*$/.exec(value);
  if (!match) return undefined;
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Each side rounded DOWN to a multiple of 32, as the service does: what comes back is what renders. */
export function roundVideoSize(size: VideoSize): VideoSize {
  return {
    width: Math.floor(size.width / VIDEO_SIDE_STEP) * VIDEO_SIDE_STEP,
    height: Math.floor(size.height / VIDEO_SIDE_STEP) * VIDEO_SIDE_STEP,
  };
}

/** Why the service would refuse this (rounded) size, or undefined when it fits. */
export function videoSizeBoundsError(config: Pick<VideoGenerationConfig, "maxPixels">, size: VideoSize): string | undefined {
  for (const [side, value] of [["width", size.width], ["height", size.height]] as const) {
    if (value < VIDEO_MIN_SIDE || value > VIDEO_MAX_SIDE) {
      return `${side} ${value} is outside ${VIDEO_MIN_SIDE}-${VIDEO_MAX_SIDE} pixels`;
    }
  }
  if (size.width * size.height > config.maxPixels) {
    return `${size.width}x${size.height} is ${size.width * size.height} pixels, more than the ${config.maxPixels} the service renders`;
  }
  return undefined;
}

/** A start image's orientation, so a portrait photo becomes a portrait clip instead of being cropped to a strip. */
export function orientationOfSize(size: VideoSize): VideoOrientation {
  const ratio = size.width / size.height;
  if (ratio >= 1.15) return "landscape";
  if (ratio <= 1 / 1.15) return "portrait";
  return "square";
}

export function defaultVideoSize(config: VideoGenerationConfig, tier: VideoGenerationTier, orientation: VideoOrientation): VideoSize {
  const configured = parseVideoSize(config.sizes[tier][orientation]);
  // The schema only admits "WxH", so this cannot miss; the fallback keeps the type honest.
  return roundVideoSize(configured ?? { width: 1280, height: 704 });
}

/**
 * The render times measured on the cluster on 2026-12-21, one clip at a time, as base + per-second at a
 * reference frame size, scaled by area^1.1 (LTX: 311 s at 768x512, ~780 s at 1280x704, ~16 min at
 * 1376x768 with a start image). Time spent waiting for the GPU or in the queue is not in it.
 */
const RENDER_TIME_MODEL: Record<VideoGenerationTier, { baseSeconds: number; perSecond: number; referencePixels: number }> = {
  fast: { baseSeconds: 10, perSecond: 23, referencePixels: 1280 * 704 },
  quality: { baseSeconds: 33, perSecond: 56, referencePixels: 768 * 512 },
};

export function expectedVideoRenderSeconds(tier: VideoGenerationTier, seconds: number, size: VideoSize): number {
  const model = RENDER_TIME_MODEL[tier];
  const area = (size.width * size.height) / model.referencePixels;
  return Math.round((model.baseSeconds + model.perSecond * seconds) * Math.pow(area, 1.1));
}

export function describeVideoDuration(totalSeconds: number): string {
  if (totalSeconds < 90) return `${Math.max(1, Math.round(totalSeconds))} s`;
  const minutes = totalSeconds / 60;
  return minutes < 10 ? `${minutes.toFixed(1).replace(/\.0$/, "")} min` : `${Math.round(minutes)} min`;
}

// ── transport ──────────────────────────────────────────────────────────────────────────────────

function videoUrl(baseUrl: string, path: string): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\//, ""), base).toString();
}

function headers(config: VideoGenerationConfig, extra: Record<string, string> = {}): Headers {
  const result = new Headers(extra);
  if (config.apiKey) result.set("Authorization", `Bearer ${config.apiKey}`);
  return result;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** One request to the service, bounded by its own timer and by the caller's signal. */
async function send(
  config: VideoGenerationConfig,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    return await judgedModelFetch({ purpose: "video", baseUrl: config.baseUrl, model: config.model }, videoUrl(config.baseUrl, path), {
      ...init,
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) throw new VideoGenerationError("cancelled", "the request was cancelled");
    if (timer.aborted || isAbort(error)) {
      throw new VideoGenerationError("request_timeout", `the video service did not answer ${path} within ${Math.round(timeoutMs / 1000)} s`, { unreachable: true });
    }
    if (error instanceof VideoGenerationError) throw error;
    // The endpoint policy's refusal and a redirect keep their own names and messages.
    if (error instanceof Error && /ModelEndpoint/.test(error.name)) throw error;
    const detail = error instanceof Error ? (error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message) : String(error);
    throw new VideoGenerationError("unreachable", `the video service at ${config.baseUrl} could not be reached (${detail})`, { unreachable: true });
  }
}

interface ServiceError {
  message: string;
  param?: string;
}

async function readServiceError(response: Response): Promise<ServiceError> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; param?: unknown } | string; detail?: unknown };
    const error = body.error;
    if (typeof error === "string" && error.trim()) return { message: error.trim() };
    if (error && typeof error === "object") {
      const message = typeof error.message === "string" ? error.message : `HTTP ${response.status}`;
      return { message, ...(typeof error.param === "string" ? { param: error.param } : {}) };
    }
    if (typeof body.detail === "string") return { message: body.detail };
  } catch {
    // Not JSON: the proxy's own page, a gateway error.
  }
  const collapsed = text.replace(/\s+/g, " ").trim();
  return { message: collapsed ? `HTTP ${response.status}: ${collapsed.slice(0, 200)}` : `HTTP ${response.status}` };
}

function retryAfter(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function refusal(response: Response, what: string, jobId?: string): Promise<VideoGenerationError> {
  const error = await readServiceError(response);
  const extra = {
    status: response.status,
    ...(error.param ? { param: error.param } : {}),
    ...(retryAfter(response) ? { retryAfterSeconds: retryAfter(response)! } : {}),
    ...(jobId ? { jobId } : {}),
  };
  switch (response.status) {
    case 400:
    case 413:
      return new VideoGenerationError("bad_request", `the video service refused ${what}: ${error.message}`, extra);
    case 401:
    case 403:
      return new VideoGenerationError("unauthorized", `the video service refused the API key (HTTP ${response.status}); multimodal.videoGeneration.apiKey is missing or wrong`, extra);
    case 404:
      return new VideoGenerationError("not_found", `${what}: ${error.message}`, extra);
    case 429:
      return new VideoGenerationError("queue_full", `the video service's queue is full: ${error.message}`, extra);
    case 503:
      return new VideoGenerationError("paused", `the video service is not taking jobs: ${error.message}`, extra);
    default:
      return new VideoGenerationError("upstream_error", `${what} failed: ${error.message}`, extra);
  }
}

function parseJob(body: unknown): VideoJobState & Record<string, unknown> {
  const job = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const id = typeof job["id"] === "string" ? job["id"] : "";
  const status = job["status"];
  if (!id || (status !== "queued" && status !== "in_progress" && status !== "completed" && status !== "failed")) {
    throw new VideoGenerationError("bad_response", `the video service answered with something that is not a video job: ${JSON.stringify(body).slice(0, 200)}`);
  }
  return {
    ...job,
    id,
    status,
    progress: typeof job["progress"] === "number" ? job["progress"] : 0,
    ...(typeof job["phase"] === "string" ? { phase: job["phase"] } : {}),
    ...(typeof job["queue_position"] === "number" ? { queuePosition: job["queue_position"] } : {}),
  };
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new VideoGenerationError("cancelled", "the request was cancelled"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new VideoGenerationError("cancelled", "the request was cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Best effort, never with the caller's (possibly aborted) signal: the cancel must still go out. */
async function deleteJob(config: VideoGenerationConfig, jobId: string, why: string): Promise<boolean> {
  try {
    const response = await send(config, `videos/${encodeURIComponent(jobId)}`, { method: "DELETE", headers: headers(config) }, 15_000, undefined);
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok && response.status !== 404) {
      log.warn({ jobId, status: response.status, why }, "video job could not be deleted on the service");
      return false;
    }
    return true;
  } catch (error) {
    log.warn({ jobId, err: error, why }, "video job could not be deleted on the service");
    return false;
  }
}

/** An MP4 starts with a box whose type is "ftyp" at offset 4. */
export function looksLikeMp4(bytes: Uint8Array): boolean {
  return bytes.byteLength > 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

function dataUrl(image: { bytes: Uint8Array; contentType: string }): string {
  return `data:${image.contentType};base64,${Buffer.from(image.bytes).toString("base64")}`;
}

export interface VideoGenerationOptions {
  signal?: AbortSignal;
  /** Every poll, with the job as the service reported it. */
  onProgress?: (state: VideoJobState) => void;
  /** Test seam for the poll interval. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  now?: () => number;
}

/** Consecutive failed polls tolerated before the job is given up: the path crosses two sites and a VPN. */
const MAX_POLL_FAILURES = 6;

/**
 * Render one clip: create the job, poll it until it is done, download the MP4 and its first frame,
 * delete it on the service. Throws VideoGenerationError; a job that was created and is not finished
 * when this gives up — the caller's signal, the job deadline — is cancelled on the service first.
 */
export async function requestVideoGeneration(
  config: VideoGenerationConfig,
  request: VideoGenerationRequest,
  options: VideoGenerationOptions = {},
): Promise<VideoGenerationResult> {
  const model = videoModelForTier(config, request.tier);
  if (!model) {
    throw new VideoGenerationError("unknown_tier", `this deployment has no ${request.tier} video engine (${describeVideoTierChoices(config)})`);
  }
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const startedAt = now();
  const body: Record<string, unknown> = {
    model,
    prompt: request.prompt,
    seconds: request.seconds,
    size: `${request.width}x${request.height}`,
    ...(typeof request.seed === "number" ? { seed: request.seed } : {}),
    ...(request.startImage ? { input_reference: dataUrl(request.startImage) } : {}),
  };

  const created = await send(config, "videos", {
    method: "POST",
    headers: headers(config, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  }, config.requestTimeoutMs, options.signal);
  if (!created.ok) throw await refusal(created, "the video request");
  let job = parseJob(await created.json());
  const jobId = job.id;
  log.info({ jobId, model, seconds: request.seconds, size: body["size"], startImage: Boolean(request.startImage) }, "video job created");
  options.onProgress?.(job);

  let finished = false;
  try {
    const deadline = startedAt + config.jobTimeoutMs;
    let failures = 0;
    while (job.status === "queued" || job.status === "in_progress") {
      if (now() >= deadline) {
        throw new VideoGenerationError("job_timeout", `no video within ${describeVideoDuration(config.jobTimeoutMs / 1000)}; the job was cancelled on the service`, { jobId });
      }
      await wait(Math.min(config.pollIntervalMs, Math.max(0, deadline - now())), options.signal);
      try {
        const response = await send(config, `videos/${encodeURIComponent(jobId)}`, { headers: headers(config) }, config.requestTimeoutMs, options.signal);
        if (response.status === 404) {
          throw new VideoGenerationError("job_lost", "the video service no longer knows the job (deleted or the service lost it)", { jobId, status: 404 });
        }
        if (!response.ok) throw await refusal(response, "asking for the job", jobId);
        job = parseJob(await response.json());
        failures = 0;
        options.onProgress?.(job);
      } catch (error) {
        if (error instanceof VideoGenerationError && (error.code === "cancelled" || error.code === "job_lost" || error.code === "unauthorized")) throw error;
        failures += 1;
        log.warn({ jobId, err: error, failures }, "video job poll failed");
        if (failures >= MAX_POLL_FAILURES) throw error;
      }
    }

    if (job.status === "failed") {
      finished = true; // a failed job holds no GPU; it is still deleted below
      const error = (job["error"] && typeof job["error"] === "object" ? job["error"] : {}) as Record<string, unknown>;
      const code = typeof error["code"] === "string" ? error["code"] : "render_failed";
      const message = typeof error["message"] === "string" ? error["message"] : "the render failed";
      throw new VideoGenerationError(code, message, { jobId });
    }

    const content = await send(config, `videos/${encodeURIComponent(jobId)}/content`, { headers: headers(config) }, config.requestTimeoutMs * 2, options.signal);
    if (!content.ok) throw await refusal(content, "downloading the video", jobId);
    const video = Buffer.from(await content.arrayBuffer());
    if (!looksLikeMp4(video)) {
      throw new VideoGenerationError("bad_response", `the video service sent ${video.byteLength} bytes that are not an MP4`, { jobId });
    }
    finished = true;

    let thumbnail: Buffer | undefined;
    try {
      const response = await send(config, `videos/${encodeURIComponent(jobId)}/content?variant=thumbnail`, { headers: headers(config) }, config.requestTimeoutMs, options.signal);
      if (response.ok) thumbnail = Buffer.from(await response.arrayBuffer());
      else await response.body?.cancel().catch(() => undefined);
    } catch {
      // The picture is the clip; its poster is a convenience.
    }

    const size = typeof job["size"] === "string" ? parseVideoSize(job["size"]) : undefined;
    return {
      jobId,
      model,
      tier: request.tier,
      video,
      ...(thumbnail && thumbnail.byteLength > 0 ? { thumbnail } : {}),
      width: size?.width ?? request.width,
      height: size?.height ?? request.height,
      seconds: Number(job["seconds"]) || request.seconds,
      ...(typeof job["fps"] === "number" ? { fps: job["fps"] } : {}),
      ...(typeof job["frames"] === "number" ? { frames: job["frames"] } : {}),
      hasAudio: job["has_audio"] === true,
      ...(typeof job["seed"] === "number" ? { seed: job["seed"] } : {}),
      elapsedMs: now() - startedAt,
    };
  } catch (error) {
    // Every failure after the job exists names it, whichever layer raised it (the poll's sleep, a send).
    if (error instanceof VideoGenerationError && !error.jobId) {
      throw new VideoGenerationError(error.code, error.message, {
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.param !== undefined ? { param: error.param } : {}),
        ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        unreachable: error.unreachable,
        jobId,
      });
    }
    throw error;
  } finally {
    // Finished or failed: delete what the service still keeps. Anything else: CANCEL — the render
    // would otherwise hold the GPU for nobody. Awaited, so the cancel has gone out before the turn
    // hears that the clip was abandoned (bounded at 15 s by deleteJob's own timer).
    const deleted = await deleteJob(config, jobId, finished ? "downloaded" : "abandoned");
    if (!finished) log.info({ jobId, deleted }, "abandoned video job cancelled on the service");
  }
}
