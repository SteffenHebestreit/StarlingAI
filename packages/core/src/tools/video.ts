/**
 * generate_video — a short clip from a text prompt, or from a picture to animate, saved as an MP4.
 *
 * The render runs on a video service with an asynchronous job API (multimodal/video-generation.ts):
 * minutes per clip, one clip at a time, on a GPU other models wait for while it renders. So this tool
 * says up front how long a clip takes, holds the turn's clocks while it renders (the person asked for
 * a clip; minutes of rendering are not a stall), and cancels the job on the service when the turn is
 * stopped, so the GPU is not held for nobody.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { holdTurnClocks } from "../agent/user-input-broker.js";
import { readImageHeaderSize } from "../multimodal/image-generation.js";
import {
  VIDEO_GENERATION_TIERS,
  VIDEO_MAX_PROMPT_CHARS,
  VIDEO_MAX_START_IMAGE_BYTES,
  VIDEO_ORIENTATIONS,
  VIDEO_START_IMAGE_TYPES,
  VideoGenerationError,
  defaultVideoSize,
  describeVideoDuration,
  describeVideoTierChoices,
  expectedVideoRenderSeconds,
  ordersVideoByItself,
  orientationOfSize,
  parseVideoSize,
  requestVideoGeneration,
  resolveNamedVideoEngine,
  roundVideoSize,
  videoEngineLabel,
  videoGenerationConfigured,
  videoModelForTier,
  videoModelHasSound,
  videoQualityAskedFor,
  videoSizeBoundsError,
  videoSoundAskedFor,
  videoTierChoices,
  type VideoGenerationConfig,
  type VideoGenerationTier,
  type VideoOrientation,
  type VideoSize,
} from "../multimodal/video-generation.js";
import { writeSharedFact } from "../swarm/memory.js";
import { deriveSharedSessionId } from "./memory.js";
import { readWorkspaceBinaryFile, type WorkspaceBinaryFile } from "./multimodal.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { resolvePathWithinWorkspace, resolveWorkspaceWritePath } from "./workspace-path.js";

const log = childLogger("tool:video");

function fail(error: string): ToolResult {
  return { success: false, output: "", error };
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function videoConfig(): VideoGenerationConfig | undefined {
  try {
    return getConfig().multimodal?.videoGeneration;
  } catch {
    return undefined;
  }
}

/**
 * Publish the clip where the next agent and the next turn find it ("make it longer", "the video from
 * before"), as generate_image does for pictures (publishImageArtifact). Best effort: a memory backend
 * that is down must never fail a clip that is already on disk.
 */
async function publishVideoArtifact(sessionId: string | undefined, relativePath: string): Promise<void> {
  if (!sessionId) return;
  try {
    const shared = deriveSharedSessionId(sessionId);
    await writeSharedFact(shared, "latest_video", relativePath);
    await writeSharedFact(shared, `video:${basename(relativePath)}`, relativePath);
  } catch {
    // Nothing here is worth failing a finished clip for.
  }
}

/**
 * The tier of the last clip of each conversation (root session), so "again, but longer" after a clip
 * the person asked to have sound keeps its sound although this turn's words do not say it again.
 * In-process only: after a restart "the video again, but longer" goes by its own words. Kept out of the shared
 * facts, which every agent's prompt and the final answer see.
 */
const lastClipTier = new Map<string, VideoGenerationTier>();
const LAST_CLIP_TIER_MAX = 500;

function rememberClipTier(sessionId: string | undefined, tier: VideoGenerationTier): void {
  if (!sessionId) return;
  const conversation = deriveSharedSessionId(sessionId);
  lastClipTier.delete(conversation);
  lastClipTier.set(conversation, tier);
  if (lastClipTier.size > LAST_CLIP_TIER_MAX) {
    const oldest = lastClipTier.keys().next().value;
    if (oldest !== undefined) lastClipTier.delete(oldest);
  }
}

/** An ask_user exchange about sound, by its question. */
const ABOUT_SOUND = /\b(?:ohne|without|stumm\w*|lautlos|tonlos|silent|mute|ton|sound|audio)\b/i;
/** A question that offers a choice, or asks for silence: a bare "ja" to it does not ask for sound. */
const OFFERS_SILENCE = /\b(?:oder|or|ohne|without|keine?\w*|no|stumm\w*|lautlos|tonlos|silent|mute)\b/i;
const SAYS_YES = /^\s*(?:ja|jo|jep|yes|yep|yeah|sure|ok|okay|gern|gerne|klar|bitte)\b/i;

/**
 * What the person said this turn about the clip; empty where nobody's words are known. An answer to
 * ask_user comes as `(asked "<question>") <answer>`. "Ja" to "Soll das Video Ton haben?" asks for sound.
 * Any other exchange about sound ("die schnelle Version", "Ja, aber ...", "1") has settled the tier between
 * the agent and the person, and no word list reads it better than the agent does: `settled`. What they set
 * in the picture settings says nothing about a clip.
 */
function turnWords(ctx: ToolContext): { words: string; settled: boolean } {
  let settled = false;
  const midTurn = (ctx.turnUserWords?.midTurn ?? []).flatMap((words) => {
    if (words.startsWith("(image settings)")) return [];
    const [, question, answer] = /^\(asked "([\s\S]*)"\) ([\s\S]*)$/.exec(words) ?? [];
    if (question === undefined || answer === undefined) return [words];
    if ((ABOUT_SOUND.test(question) || videoSoundAskedFor(question)) && !(SAYS_YES.test(answer) && !OFFERS_SILENCE.test(question))) {
      settled = true;
      return [];
    }
    // The quotes around the question, and those in it, are no spoken line.
    return [question.replace(/["„“”«»]/g, " "), answer];
  });
  return { words: [ctx.turnUserWords?.opening ?? "", ...midTurn].join("\n"), settled };
}

/** The runs whose tier was questioned (tierQuestion), by the turn's own words object, each with the response the question answered. */
const tierQuestioned = new WeakMap<object, Map<string, object | undefined>>();

/** Whether this call was made after the agent read the question: a second call of the same response was not. */
function tierWasQuestioned(ctx: ToolContext): boolean {
  const runs = ctx.turnUserWords && tierQuestioned.get(ctx.turnUserWords);
  if (!runs?.has(ctx.sessionId)) return false;
  const askedIn = runs.get(ctx.sessionId);
  return askedIn === undefined || askedIn !== ctx.modelResponse;
}

/**
 * A tier that does not fit the person's own words comes back to the agent as a question BEFORE anything
 * renders, once per run. Its next call decides.
 *
 * Both directions happened live:
 * - 2026-12-21: 'quality' (minutes on the shared GPU, with sound) for "ein kurzer Clip von Wellen, die bei
 *   Sturm an einen Felsen schlagen", which asks for nothing that tier is for.
 * - 2026-12-22: a silent clip for "Ja, bitte, die Version mit Sturmdonner". The coordinator had planned to
 *   "mux in a synthesized track", so image_creator rendered a silent clip, wrote a script that makes thunder
 *   out of noise, and only then rendered the clip with sound.
 *
 * Two clips called for in one response are both asked about: neither call had read the question.
 *
 * Asked and not switched: words alone do not settle it. A version that rendered every unasked 'quality' on
 * 'fast' made "Das Video hat keinen Ton" and "mit einem Weihnachtslied" silent again, whatever the agent
 * chose. A question put for nothing costs one step; a wrong switch cost the person their clip.
 */
function tierQuestion(
  config: VideoGenerationConfig,
  tier: VideoGenerationTier,
  ctx: ToolContext,
  animatesPicture: boolean,
): { code: string; error: string } | undefined {
  if (!ctx.turnUserWords || tierWasQuestioned(ctx)) return undefined;
  const { words, settled } = turnWords(ctx);
  if (settled) return undefined;
  const question = tier === "quality"
    ? unaskedQualityQuestion(config, words, ctx, animatesPicture)
    : silentClipQuestion(config, tier, words);
  if (!question) return undefined;
  const runs = tierQuestioned.get(ctx.turnUserWords) ?? new Map<string, object | undefined>();
  runs.set(ctx.sessionId, ctx.modelResponse);
  tierQuestioned.set(ctx.turnUserWords, runs);
  return question;
}

/** A silent clip for a person whose words ask for something to hear. */
function silentClipQuestion(config: VideoGenerationConfig, tier: VideoGenerationTier, words: string): { code: string; error: string } | undefined {
  const chosen = videoModelForTier(config, tier);
  const quality = videoModelForTier(config, "quality");
  if (!chosen || !quality || videoModelHasSound(config, chosen) || !videoModelHasSound(config, quality)) return undefined;
  const heard = videoSoundAskedFor(words);
  if (!heard) return undefined;
  const engine = videoEngineLabel(config, "quality");
  return {
    code: "sound_asked_for",
    error: `Not rendered, nothing has run yet: tier '${tier}' renders a SILENT clip, and the user's words may ask for something to hear (${heard}).`
      + ` Read them again and decide. If they want to hear something, call again with tier 'quality'${engine ? ` (${engine})` : ""}: it renders the`
      + " sound into the clip, so describe the sound in the prompt. Render no silent clip first and make no audio track yourself"
      + " (no script, no ffmpeg), also when your task describes that way. If they want this clip without sound, or those words are"
      + " about something else (text shown in the picture, a title, a prompt given in quotes, a colour, a figure of speech), call"
      + ` again with tier '${tier}'.`,
  };
}

/**
 * The slow tier as the agent's own idea: the person's words this turn order a video (ordersVideoByItself)
 * and ask for nothing that tier is for (videoQualityAskedFor), no picture is animated, and the last clip of
 * the conversation was not a quality clip either. A reply ("ja, bitte") is the agent's to read.
 */
function unaskedQualityQuestion(
  config: VideoGenerationConfig,
  words: string,
  ctx: ToolContext,
  animatesPicture: boolean,
): { code: string; error: string } | undefined {
  if (animatesPicture || !ordersVideoByItself(words) || videoQualityAskedFor(config, words)) return undefined;
  if (lastClipTier.get(deriveSharedSessionId(ctx.sessionId)) === "quality") return undefined;
  const engine = videoEngineLabel(config, "quality");
  return {
    code: "quality_not_asked_for",
    error: "Not rendered, nothing has run yet: tier 'quality' takes several times as long on a GPU others wait for, and the"
      + ` user's message names nothing it is for: sound, music, speech, the best quality${engine ? ` or ${engine}` : ""}. A`
      + " beautiful or cinematic look is no reason: 'fast' renders that too. Call again with tier 'fast', the default, and"
      + " leave sound out of the prompt. Only if the user does want one of these, in other words or earlier in the"
      + " conversation, call again with tier 'quality'.",
  };
}

const GENERATE_VIDEO_DESCRIPTION =
  "Generate a short video clip (MP4, 24 fps, a few seconds) from a text prompt, or animate an existing picture"
  + " (`startImage`), and save it to the workspace. A clip takes MINUTES on a shared GPU and renders one at a time,"
  + " so call it once per clip the user asked for, never to try variations they did not ask for. The output says"
  + " which engine rendered it, how long it took and where the file is: report that.";

/** The engines, their sound and their time at the defaults, read from config so the text follows the deployment. */
function describeVideoEngines(): string {
  const config = videoConfig();
  if (!config || !videoGenerationConfigured(config)) return "";
  const times = videoTierChoices(config).map((choice) => {
    const size = defaultVideoSize(config, choice.tier, "landscape");
    return `\`${choice.tier}\` about ${describeVideoDuration(expectedVideoRenderSeconds(choice.tier, config.maxSeconds, size))}`
      + ` for ${config.maxSeconds} s at ${size.width}x${size.height}`;
  }).join(", ");
  return ` Engines: ${describeVideoTierChoices(config)}. A user who names one is asking for that tier.`
    + ` At the defaults a clip takes: ${times}, plus any wait for the GPU. Clips are at most ${config.maxSeconds} s long.`;
}

/** The size a clip renders at, and why: an explicit size, an orientation, the start image's shape, or the default. */
function resolveVideoSize(
  config: VideoGenerationConfig,
  tier: VideoGenerationTier,
  args: Record<string, unknown>,
  startImageSize: VideoSize | undefined,
): { size: VideoSize; orientation?: VideoOrientation; error?: string } {
  const explicit = stringArg(args["size"]);
  if (explicit) {
    const parsed = parseVideoSize(explicit);
    if (!parsed) return { size: { width: 0, height: 0 }, error: `size "${explicit}" is not "WIDTHxHEIGHT"` };
    const size = roundVideoSize(parsed);
    const bounds = videoSizeBoundsError(config, size);
    return bounds ? { size, error: bounds } : { size };
  }
  const stated = stringArg(args["orientation"])?.toLowerCase();
  if (stated && !(VIDEO_ORIENTATIONS as readonly string[]).includes(stated)) {
    return { size: { width: 0, height: 0 }, error: `orientation "${stated}" is not one of ${VIDEO_ORIENTATIONS.join(", ")}` };
  }
  const orientation = (stated as VideoOrientation | undefined)
    ?? (startImageSize ? orientationOfSize(startImageSize) : "landscape");
  return { size: defaultVideoSize(config, tier, orientation), orientation };
}

function describeFailure(error: VideoGenerationError, config: VideoGenerationConfig): string {
  const noRetry = " Do not retry - tell the user.";
  switch (error.code) {
    case "unreachable":
    case "request_timeout":
      return `The video service is offline (${config.baseUrl}): ${error.message}. Nothing was rendered.${noRetry}`;
    case "unauthorized":
      return `The video service refused this deployment's API key; nothing was rendered.${noRetry}`;
    case "queue_full":
      return "The video service already has as many clips queued as it takes; nothing was rendered. Tell the user to try"
        + ` again in a few minutes${error.retryAfterSeconds ? ` (the service suggests ${error.retryAfterSeconds} s)` : ""}; do not retry now.`;
    case "paused":
      return `The video service is paused (after graphics driver resets it waits for an operator): ${error.message}.${noRetry}`;
    case "cancelled":
      return "The clip was cancelled because the turn was stopped; the render was cancelled on the service as well.";
    case "job_timeout":
      return `The clip did not finish in time: ${error.message}.${noRetry}`;
    case "gpu_unavailable":
      return `The GPU did not become free in time (other renders or models held it): ${error.message}.${noRetry}`;
    case "gpu_reset":
      return `The graphics driver reset during the render: ${error.message}. Retry at most once, with a shorter clip or a smaller size.`;
    case "host_memory":
      return `The video station ran out of memory: ${error.message}. Retry at most once, with a shorter clip or a smaller size.`;
    case "bad_request":
      return `${error.message}${error.param ? ` (parameter ${error.param})` : ""}. Nothing was rendered: correct the call or leave the parameter out.`;
    case "unknown_tier":
      return `${error.message}. Nothing was rendered.`;
    default:
      return `The video was not rendered (${error.code}): ${error.message}. Retry at most once.`;
  }
}

registerTool({
  name: "generate_video",
  get description() {
    return GENERATE_VIDEO_DESCRIPTION + describeVideoEngines();
  },
  embeddingDescription:
    "Generate, create or make a video, clip, short film, animation or moving picture from a text prompt, or animate"
    + " an existing image or photo so it moves, optionally with sound, music, ambience and spoken lines. AI text-to-video"
    + " and image-to-video generation, MP4.",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "What happens in the clip, as ONE continuous shot: the subject, what moves and how, the camera (static,"
          + " slow pan, tracking shot, dolly in), the setting, the light and the look (photograph, animation, film)."
          + " Motion is the point — a prompt that describes only a still scene gives a clip where little moves."
          + " With `startImage`, describe the MOTION to add, not the picture itself. On an engine with sound,"
          + " describe the sound too (ambience, effects, music) and put spoken lines in quotes with their language:"
          + ` She says in German: "Guten Morgen!". At most ${VIDEO_MAX_PROMPT_CHARS} characters.`,
      },
      tier: {
        type: "string",
        enum: [...VIDEO_GENERATION_TIERS],
        description:
          "Which engine renders it; this tool's description lists what this deployment has and how long each"
          + " takes. 'fast' is the default: about two minutes, NO sound. 'quality' is several times slower but"
          + " renders sound and speech, and keeps much closer to a `startImage` (the fast engine drifts away from"
          + " the picture after the first second). Choose 'quality' when the user wants sound, music, speech or"
          + " dialogue, when they want a picture animated, or when they name that engine or ask for the best"
          + " quality; otherwise 'fast'. These two are all a video has: generate_image's 'balanced' is not one."
          + " A tier that does not fit the user's own words comes back once as a question, before anything renders."
          + " 'quality' renders the sound INTO the clip: never render a silent clip first to add a track to it."
          + " A user who names an engine gets exactly that one; if it fails, say so —"
          + " never render on the other one and present it as what they asked for.",
      },
      model: {
        type: "string",
        description:
          "Rarely needed — choose the engine with `tier`. Accepts only the model ids or engine names listed in this"
          + " tool's description; any other name is refused before anything renders.",
      },
      seconds: {
        type: "number",
        description: "Length of the clip in whole seconds, 1 up to the maximum in this tool's description (also the default). Time grows with it.",
      },
      orientation: {
        type: "string",
        enum: [...VIDEO_ORIENTATIONS],
        description:
          "landscape (the default, 16:9 or 3:2), portrait (9:16 or 2:3, for phones and stories) or square."
          + " With a `startImage` and no orientation, the picture's own shape decides.",
      },
      size: {
        type: "string",
        description:
          "OMIT THIS unless the user asked for an exact resolution: \"WIDTHxHEIGHT\", each side rounded down to a"
          + " multiple of 32, 256-1376 per side, at most 1376x768 pixels in total. A larger frame takes much longer:"
          + " on 'quality', 1280x704 takes about three times as long as the default 768x512.",
      },
      startImage: {
        type: "string",
        description:
          "Relative workspace path to a picture (PNG, JPEG or WebP, at most 20 MB) to ANIMATE: the clip starts from it."
          + " It is scaled and centre-cropped to the clip's size. Use it when the user wants an existing or just"
          + " generated picture brought to life; prefer tier 'quality' for it.",
      },
      seed: { type: "number", description: "Optional seed for a reproducible clip; the output says which one ran." },
      outputPath: { type: "string", description: "Optional relative output path inside the workspace for the MP4." },
    },
    required: ["prompt"],
  },
  async execute(args, ctx) {
    const prompt = String(args["prompt"] ?? "").trim();
    if (!prompt) return fail("prompt is required");
    if (prompt.length > VIDEO_MAX_PROMPT_CHARS) {
      return fail(`The prompt is ${prompt.length} characters; the video service takes at most ${VIDEO_MAX_PROMPT_CHARS}. Shorten it. Nothing was rendered.`);
    }

    const config = videoConfig();
    if (!config || !videoGenerationConfigured(config)) {
      return fail("Video generation is not configured: set multimodal.videoGeneration.baseUrl to enable it. Nothing was rendered.");
    }

    // Names and tiers are checked before anything reaches the service, as generate_image does: an
    // unknown name must not quietly land on the fast engine.
    const statedTier = stringArg(args["tier"])?.toLowerCase();
    let tier: VideoGenerationTier = "fast";
    if (statedTier) {
      const known = (VIDEO_GENERATION_TIERS as readonly string[]).includes(statedTier)
        && Boolean(videoModelForTier(config, statedTier as VideoGenerationTier));
      if (!known) {
        // Live, 2026-12-21: "balanced" (a picture tier) was refused, and the retry took "quality", the
        // slow tier with sound, for a clip that asked for neither. Say which tier the retry is.
        const pictureTier = statedTier === "balanced" ? " - that is a picture tier of generate_image, not a video tier" : "";
        const retry = videoModelForTier(config, "quality")
          ? " Call again without `tier` for the fast default; 'quality' only when the user's own words ask for sound,"
            + " music, speech, the best quality or that engine, or a picture is animated."
          : " Call again without `tier`.";
        return fail(`Unknown tier "${statedTier}"${pictureTier}. This deployment has: ${describeVideoTierChoices(config)}. Nothing was rendered.${retry}`);
      }
      tier = statedTier as VideoGenerationTier;
    }
    const namedModel = stringArg(args["model"]);
    if (namedModel) {
      const named = resolveNamedVideoEngine(config, namedModel);
      if (!named) {
        return fail(`Unknown video engine "${namedModel}". This deployment has: ${describeVideoTierChoices(config)}. Choose one with \`tier\`. Nothing was rendered.`);
      }
      tier = named;
    }

    const requestedSeconds = typeof args["seconds"] === "number" ? args["seconds"] : config.maxSeconds;
    const seconds = Math.round(requestedSeconds);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > config.maxSeconds) {
      return fail(`seconds must be 1 to ${config.maxSeconds}; ${requestedSeconds} is outside that. Nothing was rendered. For a longer video, say that ${config.maxSeconds} s is the most one clip can be.`);
    }
    const seed = typeof args["seed"] === "number" && Number.isInteger(args["seed"]) && args["seed"] >= 0 ? args["seed"] : undefined;

    // The start image is read before anything reaches the service, so a bad path fails at once and not
    // after minutes in the queue.
    let startImage: WorkspaceBinaryFile | undefined;
    let startImageSize: VideoSize | undefined;
    const startImagePath = stringArg(args["startImage"]);
    if (startImagePath) {
      try {
        startImage = await readWorkspaceBinaryFile(startImagePath, ctx.workspacePath, ctx.sessionId);
      } catch (error) {
        return fail(`Could not read startImage "${startImagePath}": ${error instanceof Error ? error.message : String(error)}. Nothing was rendered.`);
      }
      if (!(VIDEO_START_IMAGE_TYPES as readonly string[]).includes(startImage.contentType)) {
        return fail(`startImage must be a PNG, JPEG or WebP picture; ${startImage.relativePath} is ${startImage.contentType}. Convert it first (transform_image with an outputPath ending in .png). Nothing was rendered.`);
      }
      if (startImage.bytes.byteLength > VIDEO_MAX_START_IMAGE_BYTES) {
        return fail(`startImage is ${(startImage.bytes.byteLength / 1048576).toFixed(1)} MB; the video service takes at most 20 MB. Make it smaller first (transform_image resize). Nothing was rendered.`);
      }
      startImageSize = readImageHeaderSize(startImage.bytes);
    }

    const question = tierQuestion(config, tier, ctx, Boolean(startImage));
    if (question) {
      log.info({ sessionId: ctx.sessionId, tier, code: question.code }, "Video tier does not fit the user's own words: asked back once, nothing rendered");
      return { ...fail(question.error), metadata: { code: question.code, tier, heldBack: true } };
    }

    const sized = resolveVideoSize(config, tier, args, startImageSize);
    if (sized.error) return fail(`${sized.error}. Nothing was rendered: call again within those bounds, or leave size out for the defaults.`);
    const { size } = sized;
    const expectedSeconds = expectedVideoRenderSeconds(tier, seconds, size);
    const engine = videoEngineLabel(config, tier);

    // A clip the person asked for renders for minutes by design; none of the run's clocks may read that
    // as a stall. Bounded by the job deadline (config.jobTimeoutMs), after which the job is cancelled.
    const release = holdTurnClocks(ctx.sessionId, "video_render");
    let result: Awaited<ReturnType<typeof requestVideoGeneration>>;
    try {
      result = await requestVideoGeneration(config, {
        prompt,
        tier,
        seconds,
        width: size.width,
        height: size.height,
        ...(seed !== undefined ? { seed } : {}),
        ...(startImage ? { startImage: { bytes: startImage.bytes, contentType: startImage.contentType } } : {}),
      }, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      if (error instanceof VideoGenerationError) {
        log.warn({ code: error.code, jobId: error.jobId, err: error }, "generate_video failed");
        return {
          ...fail(describeFailure(error, config)),
          metadata: { code: error.code, ...(error.jobId ? { jobId: error.jobId } : {}), tier, ...(engine ? { engine } : {}) },
        };
      }
      log.error({ err: error }, "generate_video failed");
      return fail(error instanceof Error ? error.message : String(error));
    } finally {
      release();
    }

    // The bytes are an MP4 whatever the caller named: a ".mov" or ".gif" request is corrected, not mislabelled.
    const requestedOutputPath = stringArg(args["outputPath"]);
    const requestedExtension = requestedOutputPath ? extname(requestedOutputPath).toLowerCase() : "";
    const outputPath = requestedOutputPath
      ? (requestedExtension ? `${requestedOutputPath.slice(0, -requestedExtension.length)}.mp4` : `${requestedOutputPath}.mp4`)
      : `video-${Date.now()}.mp4`;
    const resolved = requestedOutputPath
      ? resolvePathWithinWorkspace(outputPath, ctx.workspacePath)
      : resolveWorkspaceWritePath(outputPath, ctx.workspacePath);
    try {
      await mkdir(resolve(resolved.resolved, ".."), { recursive: true });
      await writeFile(resolved.resolved, result.video);
    } catch (error) {
      return fail(`The clip was rendered but could not be saved to ${resolved.relativePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await publishVideoArtifact(ctx.sessionId, resolved.relativePath);
    rememberClipTier(ctx.sessionId, tier);

    const sound = result.hasAudio ? "with sound" : "no sound";
    const tookSeconds = Math.round(result.elapsedMs / 1000);
    const renderedBy = `on the ${tier} tier${engine ? ` (${engine})` : ""} in ${describeVideoDuration(tookSeconds)}`;
    const notes: string[] = [];
    if (requestedExtension && requestedExtension !== ".mp4") {
      notes.push(`${requestedExtension} cannot be produced here, so the file is .mp4: use this path, the one you asked for does not exist.`);
    }
    if (!result.hasAudio && videoModelHasSound(config, result.model)) {
      notes.push("the engine renders sound, but this clip came back without a sound track.");
    }
    // Not after the tier was questioned: the agent chose the silent engine knowing that, and "tier 'quality'
    // renders sound" would only send it to render the clip a second time.
    if (!tierWasQuestioned(ctx) && result.hasAudio === false && /\b(sound|music|speaks?|says|voice|dialog|ton|musik|sprich|sagt|stimme)\b/i.test(prompt) && !videoModelHasSound(config, result.model)) {
      notes.push(`the prompt asks for sound, but ${engine ?? "this engine"} renders none: the clip is silent. Say so; tier 'quality' renders sound.`);
    }
    if (startImage && tier === "fast") {
      notes.push("the fast engine drifts away from a start image after the first second; if the user wants the picture itself to move, tier 'quality' keeps it.");
    }

    return {
      success: true,
      output: `Video generated ${renderedBy}: ${result.seconds} s, ${result.width}x${result.height}${result.fps ? `, ${result.fps} fps` : ""}, ${sound}`
        + `${result.seed !== undefined ? `, seed ${result.seed}` : ""}${startImage ? `, animated from ${startImage.relativePath}` : ""}.`
        + ` Saved to ${resolved.relativePath}`
        + (notes.length ? ` — NOTE: ${notes.join(" ")}` : ""),
      metadata: {
        outputPath: resolved.relativePath,
        requestedPath: outputPath,
        filename: basename(resolved.relativePath),
        bytes: result.video.byteLength,
        contentType: "video/mp4",
        previewMode: "video",
        ...(result.thumbnail ? { posterDataUrl: `data:image/jpeg;base64,${result.thumbnail.toString("base64")}` } : {}),
        width: result.width,
        height: result.height,
        seconds: result.seconds,
        ...(result.fps ? { fps: result.fps } : {}),
        ...(result.frames ? { frames: result.frames } : {}),
        hasAudio: result.hasAudio,
        ...(result.seed !== undefined ? { seed: result.seed } : {}),
        model: result.model,
        tier,
        ...(engine ? { engine } : {}),
        elapsedMs: result.elapsedMs,
        expectedSeconds,
        jobId: result.jobId,
        ...(startImage ? { startImage: startImage.relativePath } : {}),
      },
    };
  },
});
