/**
 * generate_video: what it asks the video service for, what it refuses before anything renders, and what
 * it leaves in the workspace and tells the agent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jimp, JimpMime } from "jimp";

const sharedFacts: Array<[string, string]> = [];
vi.mock("../swarm/memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../swarm/memory.js")>()),
  writeSharedFact: vi.fn(async (_session: string, key: string, value: string) => { sharedFacts.push([key, value]); }),
}));

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64, 7)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const JOB_ID = `video_${"b".repeat(32)}`;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** A video service that finishes every job at the first poll, as the request asked for it. */
function service(overrides: { create?: Response } = {}) {
  const posts: Array<Record<string, unknown>> = [];
  const methods: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    methods.push(method);
    if (method === "POST") {
      if (overrides.create) return overrides.create;
      posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ id: JOB_ID, status: "queued", progress: 0 });
    }
    if (method === "DELETE") return json({ id: JOB_ID, deleted: true });
    if (url.endsWith("/content?variant=thumbnail")) return new Response(JPEG);
    if (url.endsWith("/content")) return new Response(MP4);
    const last = posts.at(-1) ?? {};
    return json({
      id: JOB_ID, status: "completed", progress: 100, model: last["model"], seconds: String(last["seconds"]),
      size: last["size"], fps: 24, frames: 121, has_audio: last["model"] === "video-ltx", seed: 1234,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { posts, methods, fetchMock };
}

async function png(width: number, height: number): Promise<Buffer> {
  return new Jimp({ width, height, color: 0x336699ff }).getBuffer(JimpMime.png);
}

describe("generate_video", () => {
  const workspace = mkdtempSync(join(tmpdir(), "starlingai-generate-video-"));
  const configPath = join(workspace, "starlingai.json");

  function writeConfig(videoGeneration: Record<string, unknown>): void {
    writeFileSync(configPath, JSON.stringify({ workspacePath: workspace, multimodal: { videoGeneration } }), "utf8");
  }

  const CONFIGURED = {
    baseUrl: "http://cluster.test/upstream/video/v1",
    apiKey: "test-key",
    model: "video-fast",
    qualityModel: "video-ltx",
    tierLabels: { fast: "FastWan 2.2", quality: "LTX-2.5" },
    soundModels: ["video-ltx"],
    pollIntervalMs: 1000,
  };

  type Words = { opening: string; midTurn: string[] };
  async function run(args: Record<string, unknown>, context: { sessionId?: string; userWords?: string; turn?: Words; response?: object } = {}) {
    const { getTool } = await import("../tools/registry.js");
    const tool = getTool("generate_video");
    expect(tool).toBeDefined();
    // One poll at the schema's shortest interval (1 s): the service below finishes every job at once.
    return tool!.execute(args, {
      sessionId: context.sessionId ?? "session-video",
      workspacePath: workspace,
      // A turn is one object, however many calls it makes: `turn` hands the same one to several.
      ...(context.turn ? { turnUserWords: context.turn }
        : context.userWords !== undefined ? { turnUserWords: { opening: context.userWords, midTurn: [] } } : {}),
      ...(context.response ? { modelResponse: context.response } : {}),
    });
  }

  beforeAll(async () => {
    writeConfig(CONFIGURED);
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await import("../tools/video.js");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    sharedFacts.length = 0;
    writeConfig(CONFIGURED);
    (await import("../config/loader.js")).resetConfigForTests();
  });

  afterAll(() => {
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(workspace, { recursive: true, force: true });
  });

  it("names the engines and their times in its description", async () => {
    const { getTool } = await import("../tools/registry.js");
    const description = getTool("generate_video")!.description;
    expect(description).toContain("`fast` = FastWan 2.2 (video-fast, no sound)");
    expect(description).toContain("`quality` = LTX-2.5 (video-ltx, with sound)");
    expect(description).toMatch(/`fast` about 2(\.1)? min for 5 s at 1280x704/);
  });

  it("renders a clip on the fast engine, saves the MP4 and tells the agent what ran", async () => {
    const { posts, methods } = service();
    const result = await run({ prompt: "A red fox trots through fresh snow, the camera tracks alongside it." });

    expect(result.success).toBe(true);
    expect(posts[0]).toEqual({ model: "video-fast", prompt: "A red fox trots through fresh snow, the camera tracks alongside it.", seconds: 5, size: "1280x704" });
    expect(methods.at(-1)).toBe("DELETE");
    expect(result.output).toMatch(/^Video generated on the fast tier \(FastWan 2\.2\) in .+: 5 s, 1280x704, 24 fps, no sound, seed 1234\. Saved to /);
    const meta = result.metadata!;
    expect(meta).toMatchObject({ contentType: "video/mp4", previewMode: "video", tier: "fast", engine: "FastWan 2.2", hasAudio: false, width: 1280, height: 704, seconds: 5 });
    expect(meta["posterDataUrl"]).toBe(`data:image/jpeg;base64,${JPEG.toString("base64")}`);
    const written = join(workspace, String(meta["outputPath"]));
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written).equals(MP4)).toBe(true);
    expect(sharedFacts.map(([key]) => key)).toEqual(["latest_video", `video:${meta["filename"]}`]);
  });

  it("animates a portrait picture as a portrait clip on the quality engine", async () => {
    writeFileSync(join(workspace, "portrait.png"), await png(60, 100));
    const { posts } = service();
    const result = await run({ prompt: "She smiles and says in German: \"Guten Morgen!\"", tier: "quality", startImage: "portrait.png", seconds: 3 }, { sessionId: "session-portrait" });

    expect(result.success).toBe(true);
    expect(posts[0]).toMatchObject({ model: "video-ltx", seconds: 3, size: "512x768" });
    expect(String(posts[0]!["input_reference"])).toMatch(/^data:image\/png;base64,/);
    expect(result.output).toContain("with sound");
    expect(result.output).toContain("animated from portrait.png");
    expect(result.output).not.toContain("drifts");
  });

  it("says that the fast engine drifts from a start image", async () => {
    writeFileSync(join(workspace, "wide.png"), await png(160, 90));
    const { posts } = service();
    const result = await run({ prompt: "The ferns move in the wind.", startImage: "wide.png" });
    expect(posts[0]).toMatchObject({ model: "video-fast", size: "1280x704" });
    expect(result.output).toContain("the fast engine drifts away from a start image");
  });

  it("takes the engine by the name the user said", async () => {
    const { posts } = service();
    const result = await run({ prompt: "Waves roll onto a beach. Sound: surf.", model: "LTX" }, { sessionId: "session-ltx", userWords: "Wellen am Strand, bitte mit LTX" });
    expect(result.success).toBe(true);
    expect(posts[0]!["model"]).toBe("video-ltx");
  });

  it("asks back once when the user's own words name nothing the slow tier is for, before anything is sent", async () => {
    const { posts, fetchMock } = service();
    // The live case of 2026-12-21: after "balanced" was refused the retry took "quality", with sound.
    const turn = { opening: "Erstelle einen kurzen Clip (2 Sekunden) von Wellen, die bei Sturm an einen Felsen schlagen.", midTurn: [] };
    const context = { sessionId: "session-storm", turn };
    const prompt = "Storm waves crash against a rock, spray flies high. Sound: roaring surf and wind.";
    const held = await run({ prompt, tier: "quality", seconds: 2 }, context);
    expect(held.success).toBe(false);
    expect(held.error).toContain("names nothing it is for: sound, music, speech, the best quality or LTX-2.5");
    expect(held.error).toContain("Call again with tier 'fast', the default");
    expect(held.metadata).toMatchObject({ code: "quality_not_asked_for", tier: "quality", heldBack: true });
    expect(fetchMock).not.toHaveBeenCalled();

    const result = await run({ prompt, tier: "fast", seconds: 2 }, context);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ model: "video-fast", size: "1280x704", seconds: 2 });
    expect(result.output).toMatch(/^Video generated on the fast tier \(FastWan 2\.2\)/);
    // The note that would send the agent to render it a second time on 'quality' stays out.
    expect(result.output).not.toContain("tier 'quality' renders sound");
  });

  it("renders the quality clip the agent insists on: the words it was judged by are not the conversation", async () => {
    const { posts } = service();
    const turn = { opening: "Ein Video von einem Fuchs, und man soll den Schnee knirschen", midTurn: [] };
    const context = { sessionId: "session-insist", turn };
    expect((await run({ prompt: "A fox. Sound: snow crunches.", tier: "quality", seconds: 1 }, context)).success).toBe(false);
    const result = await run({ prompt: "A fox. Sound: snow crunches.", tier: "quality", seconds: 1 }, context);
    expect(result.output).toContain("with sound");
    expect(posts.map((post) => post["model"])).toEqual(["video-ltx"]);
  });

  it("never asks about quality when the user complains that the sound is missing", async () => {
    for (const [index, words] of [
      "Das Video hat keinen Ton", "Warum ist das Video stumm?", "Ich höre nichts im Video", "The video has no sound",
      "Mach das Video bitte nicht ohne Ton",
    ].entries()) {
      const { posts } = service();
      await run({ prompt: "A fox barks.", tier: "quality", seconds: 1 }, { sessionId: `session-missing-${index}`, userWords: words });
      expect(posts[0]?.["model"], words).toBe("video-ltx");
    }
  });

  it("keeps quality when the user's own words ask for sound, the best quality or that engine", async () => {
    for (const [index, words] of [
      "Ein Clip von Wellen am Felsen, mit Meeresrauschen",
      "Make a clip of a fox in the snow, with music",
      "Ein Fuchs im Schnee, in bester Qualität",
      "Ein Fuchs im Schnee, nicht die schnelle Engine",
    ].entries()) {
      const { posts } = service();
      await run({ prompt: "A fox in the snow.", tier: "quality", seconds: 2 }, { sessionId: `session-keep-${index}`, userWords: words });
      expect(posts[0]?.["model"], words).toBe("video-ltx");
    }
  });

  it("keeps quality for a follow-up to a quality clip, and for a picture to animate", async () => {
    let { posts } = service();
    await run({ prompt: "A fox barks in the snow.", tier: "quality", seconds: 2 }, { sessionId: "session-follow", userWords: "Ein bellender Fuchs im Schnee, mit Ton" });
    ({ posts } = service());
    await run({ prompt: "A fox barks in the snow.", tier: "quality", seconds: 4 }, { sessionId: "sub:session-follow:image_creator:2", userWords: "Mach das Video nochmal, aber 4 Sekunden" });
    expect(posts[0]!["model"]).toBe("video-ltx");
    // The same words in a conversation without a quality clip before.
    ({ posts } = service());
    const fresh = await run({ prompt: "A fox barks in the snow.", tier: "quality", seconds: 4 }, { sessionId: "session-fresh", userWords: "Mach das Video nochmal, aber 4 Sekunden" });
    expect(fresh.metadata).toMatchObject({ code: "quality_not_asked_for" });
    expect(posts).toHaveLength(0);

    writeFileSync(join(workspace, "fox.png"), await png(160, 90));
    ({ posts } = service());
    await run({ prompt: "The fox turns its head.", tier: "quality", startImage: "fox.png" }, { sessionId: "session-animate", userWords: "Lass den Fuchs auf dem Bild den Kopf drehen" });
    expect(posts[0]!["model"]).toBe("video-ltx");
  });

  it("leaves the tier to the agent when the user only replies, as to an offered version with sound", async () => {
    let { posts } = service();
    await run({ prompt: "A lighthouse in a storm.", seconds: 2 }, { sessionId: "session-offer", userWords: "Mach ein 2-Sekunden-Video: ein Leuchtturm im Gewitter" });
    expect(posts[0]!["model"]).toBe("video-fast");
    for (const words of ["ja, bitte", "Ja, mach das Video so", "Sehr gerne, so ein Video", "mit Sturmdonner"]) {
      ({ posts } = service());
      const result = await run({ prompt: "A lighthouse in a storm. Sound: thunder.", tier: "quality", seconds: 2 }, { sessionId: `sub:session-offer:image_creator:${words.length}`, userWords: words });
      expect(posts[0]!["model"], words).toBe("video-ltx");
      expect(result.output, words).toContain("with sound");
      // Back to a fast clip, so each reply is judged after one and not after the quality clip before it.
      service();
      await run({ prompt: "A lighthouse.", seconds: 1 }, { sessionId: "session-offer", userWords: "Ein Video ohne Ton" });
    }
  });

  it("holds a silent render back once when the user asked for sound, before anything is sent", async () => {
    const { posts, fetchMock } = service();
    const turn = { opening: "Ja, bitte, die Version mit Sturmdonner.", midTurn: [] };
    const context = { sessionId: "session-thunder", turn };
    // The live call of 2026-12-22: no tier, and a file name that says a track is to follow.
    const held = await run({ prompt: "A lighthouse in a storm.", seconds: 2, outputPath: "generated/lighthouse_storm_silent.mp4" }, context);
    expect(held.success).toBe(false);
    expect(held.error).toContain("tier 'fast' renders a SILENT clip, and the user's words may ask for something to hear (Sturmdonner)");
    expect(held.error).toContain("call again with tier 'quality' (LTX-2.5)");
    expect(held.error).toContain("no script, no ffmpeg");
    expect(held.metadata).toMatchObject({ code: "sound_asked_for", tier: "fast", heldBack: true });
    expect(fetchMock).not.toHaveBeenCalled();

    const result = await run({ prompt: "A lighthouse in a storm. Sound: thunder.", seconds: 2, tier: "quality" }, context);
    expect(result.success).toBe(true);
    expect(posts.map((post) => post["model"])).toEqual(["video-ltx"]);
  });

  it("renders the silent clip the agent insists on, and asks again in the next turn", async () => {
    const { posts } = service();
    const turn = { opening: "Zwei Videos von einem Fuchs, eins mit Musik und eins still", midTurn: [] };
    const context = { sessionId: "session-two", turn };
    expect((await run({ prompt: "A fox.", tier: "fast", seconds: 1 }, context)).success).toBe(false);
    expect((await run({ prompt: "A fox.", tier: "fast", seconds: 1 }, context)).success).toBe(true);
    expect((await run({ prompt: "A fox. Music: a slow piano.", tier: "quality", seconds: 1 }, context)).success).toBe(true);
    expect(posts.map((post) => post["model"])).toEqual(["video-fast", "video-ltx"]);
    expect((await run({ prompt: "A fox.", seconds: 1 }, { sessionId: "session-two", userWords: "Noch ein Video, mit Musik" })).success).toBe(false);
  });

  it("asks each run of a turn, not only the first", async () => {
    const { posts } = service();
    const turn = { opening: "Zwei Videos mit Musik: ein Fuchs und eine Katze", midTurn: [] };
    for (const run2 of ["sub:session-runs:image_creator:1", "sub:session-runs:image_creator:2"]) {
      expect((await run({ prompt: "A fox.", seconds: 1 }, { sessionId: run2, turn })).metadata).toMatchObject({ code: "sound_asked_for" });
      expect((await run({ prompt: "A fox. Music: piano.", tier: "quality", seconds: 1 }, { sessionId: run2, turn })).success).toBe(true);
    }
    expect(posts.map((post) => post["model"])).toEqual(["video-ltx", "video-ltx"]);
  });

  it("asks about every clip called for in one response, because no call had read the question yet", async () => {
    const { posts } = service();
    const turn = { opening: "Zwei kurze Videos mit Musik: ein Fuchs und eine Katze", midTurn: [] };
    const context = { sessionId: "sub:session-batch:image_creator:1", turn };
    const [first, second] = [{}, {}];
    expect((await run({ prompt: "A fox.", seconds: 1 }, { ...context, response: first })).success).toBe(false);
    expect((await run({ prompt: "A cat.", seconds: 1 }, { ...context, response: first })).metadata).toMatchObject({ code: "sound_asked_for" });
    expect(posts).toHaveLength(0);
    // The next response knows the question: its calls decide, also for a silent clip.
    expect((await run({ prompt: "A fox. Music: piano.", tier: "quality", seconds: 1 }, { ...context, response: second })).success).toBe(true);
    expect((await run({ prompt: "A cat.", tier: "fast", seconds: 1 }, { ...context, response: second })).success).toBe(true);
    expect(posts.map((post) => post["model"])).toEqual(["video-ltx", "video-fast"]);
  });

  it("puts no question in either direction once the agent and the user have settled the sound", async () => {
    const opening = "Ein Video von einem Fuchs im Schnee";
    for (const [index, midTurn] of ['(asked "Mit oder ohne Ton?") mit', '(asked "Soll das Video ohne Ton sein?") Nein'].entries()) {
      const { posts } = service();
      await run({ prompt: "A fox. Sound: wind.", tier: "quality", seconds: 1 }, { sessionId: `session-settled-${index}`, turn: { opening, midTurn: [midTurn] } });
      expect(posts[0]?.["model"], midTurn).toBe("video-ltx");
    }
  });

  it("reads an answer to ask_user by what was answered, not by the quotes around the question", async () => {
    const opening = "Ein Video von einem Fuchs im Schnee";
    for (const [index, [midTurn, held]] of ([
      ['(asked "Soll der Fuchs laufen oder springen?") laufen', false],
      ['(asked "Soll das Video Ton haben?") Nein, danke', false],
      ['(asked "Mit Musik oder ohne?") ohne', false],
      ['(asked "Soll das Video Ton haben?") Ja', true],
      ['(asked "Soll das Video Ton haben?") Ja, aber ohne Musik', true],
      ['(asked "Soll das Video ohne Ton sein?") Ja', false],
      ['(asked "Die schnelle Version (stumm) oder die langsame mit Ton?") Die schnelle Version', false],
      ['(asked "Welche Version? 1) schnell, ohne Ton 2) langsamer, mit Ton") 1', false],
      ['(asked "Was soll zu sehen sein?") Ein Fuchs, dazu leise Musik', true],
      ["(image settings) style: music poster", false],
    ] as const).entries()) {
      service();
      const result = await run({ prompt: "A fox.", seconds: 1 }, { sessionId: `session-asked-${index}`, turn: { opening, midTurn: [midTurn] } });
      expect(result.success, midTurn).toBe(!held);
    }
  });

  it("holds nothing back without a sound wish, without the user's words, or without an engine that has sound", async () => {
    const { posts } = service();
    await run({ prompt: "A fox.", seconds: 1 }, { sessionId: "session-none", userWords: "Ein Video von einem Fuchs, ohne Ton" });
    await run({ prompt: "A fox. Music: piano.", seconds: 1 }, { sessionId: "session-none" });
    writeConfig({ ...CONFIGURED, soundModels: [] });
    (await import("../config/loader.js")).resetConfigForTests();
    await run({ prompt: "A fox.", seconds: 1 }, { sessionId: "session-none", userWords: "Ein Video von einem Fuchs, mit Musik" });
    expect(posts.map((post) => post["model"])).toEqual(["video-fast", "video-fast", "video-fast"]);
  });

  it("leaves the tier to the agent where nobody's own words are known", async () => {
    const { posts } = service();
    await run({ prompt: "A fox in the snow.", tier: "quality", seconds: 2 }, { sessionId: "session-api" });
    expect(posts[0]!["model"]).toBe("video-ltx");
  });

  it("says which tier to call again with after a picture tier", async () => {
    const { fetchMock } = service();
    const result = await run({ prompt: "x", tier: "balanced" });
    expect(result.error).toContain("that is a picture tier of generate_image, not a video tier");
    expect(result.error).toContain("Call again without `tier` for the fast default");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an unknown engine, tier, length or size before anything is sent", async () => {
    const { fetchMock } = service();
    for (const [args, message] of [
      [{ prompt: "x", model: "Sora" }, /Unknown video engine "Sora"/],
      [{ prompt: "x", tier: "balanced" }, /Unknown tier "balanced"/],
      [{ prompt: "x", seconds: 12 }, /seconds must be 1 to 5/],
      [{ prompt: "x", size: "1920x1080" }, /width 1920 is outside/],
      [{ prompt: "x", orientation: "diagonal" }, /orientation "diagonal"/],
      [{ prompt: "x", startImage: "missing.png" }, /Could not read startImage "missing\.png"/],
      [{ prompt: "y".repeat(4001) }, /at most 4000/],
    ] as const) {
      const result = await run(args);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(message);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is off, and says so, without a service address", async () => {
    writeConfig({ ...CONFIGURED, baseUrl: "" });
    (await import("../config/loader.js")).resetConfigForTests();
    const { fetchMock } = service();
    const result = await run({ prompt: "A fox." });
    expect(result.error).toMatch(/Video generation is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("writes an MP4 under the name asked for, correcting another extension", async () => {
    service();
    const result = await run({ prompt: "A fox.", outputPath: "clips/fox.gif" });
    expect(result.metadata!["outputPath"]).toMatch(/clips\/fox\.mp4$/);
    expect(result.output).toContain(".gif cannot be produced here, so the file is .mp4");
  });

  it("tells the agent not to retry when the queue is full", async () => {
    service({ create: json({ error: { message: "8 videos are queued or running", type: "rate_limit_error" } }, 429, { "Retry-After": "60" }) });
    const result = await run({ prompt: "A fox." });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/queue.*nothing was rendered.*do not retry now/i);
    expect(result.metadata).toMatchObject({ code: "queue_full" });
  });
});
