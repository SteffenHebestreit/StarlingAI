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
  orientationOfSize,
  parseVideoSize,
  requestVideoGeneration,
  resolveNamedVideoEngine,
  roundVideoSize,
  videoEngineLabel,
  videoGenerationConfigured,
  videoModelForTier,
  videoModelHasSound,
  videoSizeBoundsError,
  videoTierChoices,
  type VideoGenerationConfig,
  type VideoGenerationTier,
  type VideoOrientation,
  type VideoSize,
} from "../multimodal/video-generation.js";
import { writeSharedFact } from "../swarm/memory.js";
import { deriveSharedSessionId } from "./memory.js";
import { readWorkspaceBinaryFile, type WorkspaceBinaryFile } from "./multimodal.js";
import { registerTool, type ToolResult } from "./registry.js";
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
          + " quality; otherwise 'fast'. A user who names an engine gets exactly that one; if it fails, say so —"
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
        return fail(`Unknown tier "${statedTier}". This deployment has: ${describeVideoTierChoices(config)}. Nothing was rendered.`);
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
    if (result.hasAudio === false && /\b(sound|music|speaks?|says|voice|dialog|ton|musik|sprich|sagt|stimme)\b/i.test(prompt) && !videoModelHasSound(config, result.model)) {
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
