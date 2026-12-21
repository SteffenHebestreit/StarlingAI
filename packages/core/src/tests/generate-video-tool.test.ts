/**
 * generate_video: what it asks the video service for, what it refuses before anything renders, and what
 * it leaves in the workspace and tells the agent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Jimp from "jimp";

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
  return new Jimp(width, height, 0x336699ff).getBufferAsync(Jimp.MIME_PNG);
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

  async function run(args: Record<string, unknown>) {
    const { getTool } = await import("../tools/registry.js");
    const tool = getTool("generate_video");
    expect(tool).toBeDefined();
    // One poll at the schema's shortest interval (1 s): the service below finishes every job at once.
    return tool!.execute(args, { sessionId: "session-video", workspacePath: workspace });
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
    const result = await run({ prompt: "She smiles and says in German: \"Guten Morgen!\"", tier: "quality", startImage: "portrait.png", seconds: 3 });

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
    const result = await run({ prompt: "Waves roll onto a beach. Sound: surf.", model: "LTX" });
    expect(result.success).toBe(true);
    expect(posts[0]!["model"]).toBe("video-ltx");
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
