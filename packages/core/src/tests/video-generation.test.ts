/**
 * The video client: a job is created, polled and downloaded, and a job nobody waits for any more is
 * cancelled on the service — a render left running holds the cluster's GPU for up to a quarter of an hour.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { MultimodalVideoGenerationSchema } from "../config/schemas/multimodal.js";
import {
  VideoGenerationError,
  defaultVideoSize,
  describeVideoTierChoices,
  expectedVideoRenderSeconds,
  looksLikeMp4,
  ordersVideoByItself,
  orientationOfSize,
  parseVideoSize,
  requestVideoGeneration,
  resolveNamedVideoEngine,
  roundVideoSize,
  videoQualityAskedFor,
  videoSizeBoundsError,
  videoSoundAskedFor,
  videoTierChoices,
} from "../multimodal/video-generation.js";

const CONFIG = MultimodalVideoGenerationSchema.parse({
  baseUrl: "http://cluster.test/upstream/video/v1",
  apiKey: "test-key",
  model: "video-fast",
  qualityModel: "video-ltx",
  tierLabels: { fast: "FastWan 2.2", quality: "LTX-2.5" },
  soundModels: ["video-ltx"],
});

/** A minimal MP4: a box whose type is "ftyp" at offset 4. */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(32, 1)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const JOB_ID = `video_${"a".repeat(32)}`;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function job(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: JOB_ID, object: "video", model: "video-fast", status, progress: status === "completed" ? 100 : 30,
    seconds: "5", size: "1280x704", fps: 24, frames: 121, has_audio: false, seed: 42, error: null, ...extra,
  };
}

interface Call { method: string; url: string; body?: string; auth?: string | null }

/** A scripted service: `polls` are the GET /videos/{id} answers in order; content and thumbnail follow. */
function service(polls: Array<Response | Error>, create: Response = json(job("queued", { queue_position: 1 }))) {
  const calls: Call[] = [];
  const pending = [...polls];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, ...(typeof init?.body === "string" ? { body: init.body } : {}), auth: new Headers(init?.headers).get("Authorization") });
    if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (method === "POST") return create;
    if (method === "DELETE") return json({ id: JOB_ID, object: "video.deleted", deleted: true });
    if (url.endsWith("/content?variant=thumbnail")) return new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
    if (url.endsWith("/content")) return new Response(MP4, { headers: { "Content-Type": "video/mp4" } });
    const next = pending.shift();
    if (!next) return json(job("in_progress"));
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

const noWait = async (): Promise<void> => undefined;
const REQUEST = { prompt: "A red fox trots through snow, the camera tracks it.", tier: "fast" as const, seconds: 5, width: 1280, height: 704 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("engines and sizes", () => {
  it("lists the engines with their sound, and resolves the names users say", () => {
    expect(videoTierChoices(CONFIG).map((choice) => [choice.tier, choice.model, choice.sound])).toEqual([
      ["fast", "video-fast", false],
      ["quality", "video-ltx", true],
    ]);
    expect(describeVideoTierChoices(CONFIG)).toBe("`fast` = FastWan 2.2 (video-fast, no sound), `quality` = LTX-2.5 (video-ltx, with sound)");
    expect(resolveNamedVideoEngine(CONFIG, "LTX")).toBe("quality");
    expect(resolveNamedVideoEngine(CONFIG, "ltx-2.5")).toBe("quality");
    expect(resolveNamedVideoEngine(CONFIG, "video-ltx")).toBe("quality");
    expect(resolveNamedVideoEngine(CONFIG, "FastWan")).toBe("fast");
    expect(resolveNamedVideoEngine(CONFIG, "Sora")).toBeUndefined();
  });

  it("hears in the person's own words what only the quality tier gives", () => {
    for (const [words, reason] of [
      ["Mach ein Video von Wellen mit Meeresrauschen", "sound"],
      ["Ein Clip mit Ton, bitte", "sound"],
      ["Video mit Hintergrundmusik: ein Tanzpaar im Regen", "sound"],
      ["Eine Frau sagt auf Deutsch: Guten Morgen", "sound"],
      ["Make a clip of a dog barking", "sound"],
      ["no problem, but with background music", "sound"],
      ["Vogelgezwitscher im Wald, 3 Sekunden", "sound"],
      ["Video: ein Mann ruft \"Hallo!\"", "sound"],
      ["Ein Clip mit einem Ladenschild, darauf steht „Heute offen“", "sound"],
      ["Ein Clip, in dem eine Frau jemandem etwas ins Ohr flüstert", "sound"],
      ["Video von einem Gewitter mit Donnergrollen", "sound"],
      ["Clip mit Applaus", "sound"],
      ["A video of a man shouting across a valley", "sound"],
      ["Bitte in bester Qualität", "quality"],
      ["best quality please, a red fox", "quality"],
      ["Mach es mit LTX", "engine"],
      ["nimm LTX-2.5 dafür", "engine"],
      ["nicht die schnelle Engine diesmal", "engine"],
    ] as const) {
      expect(videoQualityAskedFor(CONFIG, words), words).toBe(reason);
    }
  });

  it("finds nothing of it in the requests of the live runs, in 'ohne Ton', or in everyday video words", () => {
    for (const words of [
      // The user messages of the 2026-12-21 live runs, none of which asked for sound or quality.
      "Mach mir ein kurzes Video (2 Sekunden): ein Fuchs läuft durch frischen Schnee bei Sonnenaufgang, die Kamera fährt seitlich mit.",
      "Erstelle einen kurzen Clip (2 Sekunden) von Wellen, die bei Sturm an einen Felsen schlagen.",
      "Make a 2-second video of a paper boat drifting down a rain gutter.",
      "Ich brauche eine kleine Animation, 2 Sekunden: eine Kerze flackert im Dunkeln.",
      "Erzeuge ein Video, 2 Sekunden: Regentropfen fallen in eine Pfütze, Nahaufnahme.",
      "Kannst du mir einen 2 Sekunden langen Clip machen, in dem ein Heißluftballon über grüne Hügel schwebt?",
      "Video bitte: eine Katze springt auf ein Fensterbrett, 2 Sekunden.",
      "Bau mir einen ComfyUI-Workflow, der ein kurzes Video erzeugt.",
      "Mach mir ein richtig schönes, filmisches 2-Sekunden-Video: ein Leuchtturm im Gewitter, Blitze zucken über dem Meer.",
      "A video of a thunderstorm over a lighthouse",
      "Bis Donnerstag brauche ich ein Video von einem Fuchs",
      "Ein Video ohne Ton bitte, eine Möwe am Strand",
      "no sound, just the waves",
      "langsame Kamerafahrt über den Horizont, warmer Farbton, höchstens 3 Sekunden",
    ]) {
      expect(videoQualityAskedFor(CONFIG, words), words).toBeUndefined();
    }
  });

  it("quotes what the person wants to hear, the whole word of a compound", () => {
    expect(videoSoundAskedFor("Ja, bitte, die Version mit Sturmdonner.")).toBe("Sturmdonner");
    expect(videoSoundAskedFor("Wellen mit Meeresrauschen, 2 Sekunden")).toBe("Meeresrauschen");
    expect(videoSoundAskedFor("a fox in the snow, with music")).toBe("music");
    expect(videoSoundAskedFor("Ein Ladenschild: „Heute offen“")).toBe("„Heute offen“");
    expect(videoSoundAskedFor("Ein Fuchs im Schnee, ohne Ton")).toBeUndefined();
    expect(videoSoundAskedFor("Ein Fuchs im Schnee, in bester Qualität")).toBeUndefined();
  });

  it("knows songs, voices and animals by their German compounds, and no look-alikes", () => {
    for (const words of [
      "ein Schneemann, im Hintergrund ein Weihnachtslied", "spielende Kinder, man hört Kinderlachen", "mit Kinderstimmen",
      "ein Wald mit Wolfsgeheul", "mit Hundegebell", "with a lovesong", "Lagerfeuer, dazu leises Prasseln",
      "a dog that should bark", "vertone den Clip", "nicht ohne Ton bitte", "not without sound", "bitte nicht stumm",
      "Das Video hat keinen Ton", "warum ist der Clip stumm", "why is there no sound", "ich höre nichts",
      "Das Video ist leider stumm", "Da ist kein Ton", "there's no audio", "Das Video hat ja gar keinen Ton",
      "Bitte kein Video ohne Ton: ein Fuchs", "The clip should not be silent.", "I don't want a silent video",
      "ohne Musik, nur Meeresrauschen", "ein Fuchs ohne Schnee mit Musik", "ohne Musik, Geräusche vom Meer bitte",
    ]) expect(videoSoundAskedFor(words), words).toBeDefined();
    for (const words of [
      "ein Mitglied der Feuerwehr", "a filter applied to the clip", "die Farben sollen übereinstimmen", "eine Wasserlache auf der Straße",
      "ein knallrotes Auto", "the bark of an old oak", "ohne Ton und Musik", "ohne Musik und ohne Ton", "no music or voices",
      // Asking for silence, not complaining about it.
      "Das Video ist für unsere Webseite, also bitte ohne Ton: ein Fuchs im Schnee", "Das Video war gut, mach es nochmal ohne Ton",
      "The video is for our website, so no sound please: a fox", "Wichtig ist, dass das Video stumm ist",
      "ohne Musik, Sprache oder Geräusche", "no sound, music or speech", "without any background music", "no talking, no dialogue",
      "Ein Video ohne Dialog", "ohne Ton/Musik", "ohne störende Musik",
      'Erstelle ein Video: "Ein roter Fuchs trabt durch den Schnee"', 'Make a video from this prompt: "a red fox in the snow"',
    ]) expect(videoSoundAskedFor(words), words).toBeUndefined();
    expect(videoQualityAskedFor(CONFIG, "Ein Fuchs, mit dem LTX-Modell")).toBe("engine");
    expect(videoQualityAskedFor(CONFIG, "Ein Fuchs, nimm die langsame Engine")).toBe("engine");
  });

  it("stays quick on a long pasted text", () => {
    const started = performance.now();
    videoSoundAskedFor("is it was ohne a no b ".repeat(20_000));
    videoSoundAskedFor("ohne ton und ton und ".repeat(20_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("tells a message that orders a video from a reply to something said before", () => {
    for (const words of [
      "Erstelle einen kurzen Clip (2 Sekunden) von Wellen.", "Make a 2-second video of a paper boat.",
      "Video bitte: eine Katze springt auf ein Fensterbrett.", "Bitte eine kleine Animation von einer Kerze",
      "Mach das Video nochmal, aber länger",
    ]) expect(ordersVideoByItself(words), words).toBe(true);
    for (const words of [
      "ja, bitte", "Ja, gerne ein Video davon", "ok mach den Clip so", "yes please, that video", "Sehr gerne, mach das Video", "Oh ja, so ein Video", "Na klar, das Video bitte", "Gute Idee, mach das Video", "Go ahead with the video", "mit Sturmdonner", "Nochmal, aber 4 Sekunden", "",
    ]) expect(ordersVideoByItself(words), words).toBe(false);
  });

  it("has only the fast engine when no quality model is configured", () => {
    const fastOnly = MultimodalVideoGenerationSchema.parse({ baseUrl: "http://x.test/v1" });
    expect(videoTierChoices(fastOnly).map((choice) => choice.tier)).toEqual(["fast"]);
    expect(resolveNamedVideoEngine(fastOnly, "quality")).toBeUndefined();
  });

  it("rounds sides down to multiples of 32 and refuses what the service would", () => {
    expect(parseVideoSize("1280x720")).toEqual({ width: 1280, height: 720 });
    expect(parseVideoSize("1280 × 720")).toEqual({ width: 1280, height: 720 });
    expect(parseVideoSize("big")).toBeUndefined();
    expect(roundVideoSize({ width: 1280, height: 720 })).toEqual({ width: 1280, height: 704 });
    expect(videoSizeBoundsError(CONFIG, { width: 1376, height: 768 })).toBeUndefined();
    expect(videoSizeBoundsError(CONFIG, { width: 1376, height: 1376 })).toMatch(/more than/);
    expect(videoSizeBoundsError(CONFIG, { width: 1920, height: 512 })).toMatch(/width 1920/);
    expect(videoSizeBoundsError(CONFIG, { width: 224, height: 512 })).toMatch(/width 224/);
  });

  it("takes the start image's shape, and the configured size per engine", () => {
    expect(orientationOfSize({ width: 3000, height: 2000 })).toBe("landscape");
    expect(orientationOfSize({ width: 1080, height: 1920 })).toBe("portrait");
    expect(orientationOfSize({ width: 1000, height: 1050 })).toBe("square");
    expect(defaultVideoSize(CONFIG, "fast", "landscape")).toEqual({ width: 1280, height: 704 });
    expect(defaultVideoSize(CONFIG, "quality", "portrait")).toEqual({ width: 512, height: 768 });
  });

  it("expects the times measured on the cluster", () => {
    expect(expectedVideoRenderSeconds("fast", 5, { width: 1280, height: 704 })).toBe(125);
    expect(expectedVideoRenderSeconds("quality", 5, { width: 768, height: 512 })).toBe(313);
    // ~13 min measured at 1280x704, ~16 min at 1376x768.
    expect(expectedVideoRenderSeconds("quality", 5, { width: 1280, height: 704 })).toBeGreaterThan(700);
    expect(expectedVideoRenderSeconds("quality", 5, { width: 1280, height: 704 })).toBeLessThan(900);
    expect(expectedVideoRenderSeconds("quality", 5, { width: 1376, height: 768 })).toBeGreaterThan(850);
  });

  it("recognises an MP4 by its ftyp box", () => {
    expect(looksLikeMp4(MP4)).toBe(true);
    expect(looksLikeMp4(Buffer.from("<html>502 Bad Gateway</html>"))).toBe(false);
  });
});

describe("requestVideoGeneration", () => {
  it("creates the job, polls it, downloads the clip and its first frame, and deletes it on the service", async () => {
    const { calls } = service([json(job("in_progress", { phase: "rendering" })), json(job("completed"))]);
    const progress: string[] = [];
    const startImage = { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), contentType: "image/png" };

    const result = await requestVideoGeneration(CONFIG, { ...REQUEST, seed: 7, startImage }, {
      sleep: noWait,
      onProgress: (state) => progress.push(`${state.status}${state.phase ? `:${state.phase}` : ""}`),
    });

    expect(result.jobId).toBe(JOB_ID);
    expect(result.video.equals(MP4)).toBe(true);
    expect(result.thumbnail?.equals(JPEG)).toBe(true);
    expect(result).toMatchObject({ model: "video-fast", tier: "fast", width: 1280, height: 704, seconds: 5, fps: 24, frames: 121, hasAudio: false, seed: 42 });
    expect(progress).toEqual(["queued", "in_progress:rendering", "completed"]);

    const create = calls[0]!;
    expect(create.method).toBe("POST");
    expect(create.url).toBe("http://cluster.test/upstream/video/v1/videos");
    expect(create.auth).toBe("Bearer test-key");
    expect(JSON.parse(create.body!)).toEqual({
      model: "video-fast", prompt: REQUEST.prompt, seconds: 5, size: "1280x704", seed: 7,
      input_reference: "data:image/png;base64,iVBORw==",
    });
    expect(calls.map((call) => `${call.method} ${call.url.replace("http://cluster.test/upstream/video/v1/", "")}`)).toEqual([
      "POST videos",
      `GET videos/${JOB_ID}`,
      `GET videos/${JOB_ID}`,
      `GET videos/${JOB_ID}/content`,
      `GET videos/${JOB_ID}/content?variant=thumbnail`,
      `DELETE videos/${JOB_ID}`,
    ]);
  });

  it("sends the quality engine's model", async () => {
    const { calls } = service([json(job("completed", { model: "video-ltx", has_audio: true }))]);
    const result = await requestVideoGeneration(CONFIG, { ...REQUEST, tier: "quality", width: 768, height: 512 }, { sleep: noWait });
    expect(JSON.parse(calls[0]!.body!)["model"]).toBe("video-ltx");
    expect(result.hasAudio).toBe(true);
  });

  it("reports the service's failure code and deletes the failed job", async () => {
    const { calls } = service([json(job("failed", { error: { code: "gpu_reset", message: "the graphics driver reset the queue" } }))]);
    const error = await requestVideoGeneration(CONFIG, REQUEST, { sleep: noWait }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VideoGenerationError);
    expect((error as VideoGenerationError).code).toBe("gpu_reset");
    expect((error as VideoGenerationError).message).toBe("the graphics driver reset the queue");
    expect(calls.at(-1)?.method).toBe("DELETE");
  });

  it("cancels the job on the service when the caller gives up", async () => {
    const controller = new AbortController();
    const { calls } = service([json(job("in_progress")), json(job("in_progress"))]);
    let polls = 0;
    const error = await requestVideoGeneration(CONFIG, REQUEST, {
      signal: controller.signal,
      sleep: async () => {
        polls += 1;
        if (polls === 2) {
          controller.abort();
          throw new VideoGenerationError("cancelled", "the request was cancelled");
        }
      },
    }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("cancelled");
    expect((error as VideoGenerationError).jobId).toBe(JOB_ID);
    const cancel = calls.at(-1)!;
    expect(cancel.method).toBe("DELETE");
    expect(cancel.url).toBe(`http://cluster.test/upstream/video/v1/videos/${JOB_ID}`);
    expect(cancel.auth).toBe("Bearer test-key");
  });

  it("cancels the job when the job deadline passes", async () => {
    let clock = 0;
    const { calls } = service([]);
    const error = await requestVideoGeneration(CONFIG, REQUEST, {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("job_timeout");
    expect(clock).toBeGreaterThanOrEqual(CONFIG.jobTimeoutMs);
    expect(calls.at(-1)?.method).toBe("DELETE");
  });

  it("rides out a few failed polls on the way", async () => {
    service([new TypeError("fetch failed"), json({ error: { message: "bad gateway" } }, 502), json(job("completed"))]);
    const result = await requestVideoGeneration(CONFIG, REQUEST, { sleep: noWait });
    expect(result.video.equals(MP4)).toBe(true);
  });

  it("says the queue is full, with the service's retry hint, and creates nothing to cancel", async () => {
    const { calls } = service([], json({ error: { message: "8 videos are queued or running; try again later", type: "rate_limit_error", param: null, code: null } }, 429, { "Retry-After": "60" }));
    const error = await requestVideoGeneration(CONFIG, REQUEST, { sleep: noWait }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("queue_full");
    expect((error as VideoGenerationError).retryAfterSeconds).toBe(60);
    expect(calls.map((call) => call.method)).toEqual(["POST"]);
  });

  it("passes a refused parameter's name on", async () => {
    service([], json({ error: { message: "'seconds' must be 1-5", type: "invalid_request_error", param: "seconds", code: null } }, 400));
    const error = await requestVideoGeneration(CONFIG, { ...REQUEST, seconds: 9 }, { sleep: noWait }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("bad_request");
    expect((error as VideoGenerationError).param).toBe("seconds");
  });

  it("tells an unreachable service from a failed render", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND cluster.test") }); }));
    const error = await requestVideoGeneration(CONFIG, REQUEST, { sleep: noWait }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("unreachable");
    expect((error as VideoGenerationError).unreachable).toBe(true);
    expect((error as VideoGenerationError).message).toContain("ENOTFOUND");
  });

  it("refuses a download that is not an MP4", async () => {
    const { fetchMock } = service([json(job("completed"))]);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input).endsWith("/content")
      ? new Response("<html>502</html>", { headers: { "Content-Type": "text/html" } })
      : inner(input, init));
    const error = await requestVideoGeneration(CONFIG, REQUEST, { sleep: noWait }).catch((caught: unknown) => caught);
    expect((error as VideoGenerationError).code).toBe("bad_response");
  });
});
