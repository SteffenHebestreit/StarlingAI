import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jimp, JimpMime } from "jimp";
import { loadWorkspaceAgents } from "./support/workspace-shards.js";

// One fake MCP server answering from `answers` with content parts. Its code tool answers the
// draw check (mcp/blender-window.ts) as `window.drawn` says: undefined = an add-on that cannot tell.
const { answers, callTool, window } = vi.hoisted(() => {
  const answers: Record<string, Array<Record<string, string>>> = {};
  const window: { drawn: boolean | undefined } = { drawn: undefined };
  const callTool = vi.fn(async (input: { name: string; arguments?: Record<string, unknown> }) => {
    if (input.name === "execute_blender_code") {
      const code = String(input.arguments?.["code"] ?? "");
      if (window.drawn === undefined) return { content: [{ type: "text", text: '{"status": "error", "message": "unknown"}' }] };
      const result = code.includes("draw_handler_add") ? '{"armed": 4}' : `{"drawn": ${window.drawn}}`;
      return { content: [{ type: "text", text: `{"status": "ok", "result": ${result}}` }] };
    }
    return { content: answers[input.name] ?? [] };
  });
  return { answers, callTool, window };
});

vi.mock("../mcp/client.js", () => ({
  connectMcpServer: vi.fn(async (serverName: string) => ({
    serverName,
    client: { callTool },
    tools: ["get_screenshot_of_window_as_image", "execute_blender_code"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    disconnect: vi.fn(async () => {}),
  })),
  cleanupConfiguredDockerMcpContainers: vi.fn(async () => {}),
}));

it("every shipped agent that takes a screenshot of the browser can look at it", () => {
  const agents = Object.entries(loadWorkspaceAgents<{ tools?: string[] }>());
  const photographers = agents.filter(([, { tools }]) => tools?.some((tool) => /browser_(?:take_)?screenshot$/.test(tool)));
  expect(photographers.length).toBeGreaterThan(1);
  expect(photographers.filter(([, { tools }]) => !tools!.includes("analyze_image")).map(([name]) => name)).toEqual([]);
});

async function png(draw: (x: number, y: number) => number): Promise<string> {
  const image = new Jimp({ width: 64, height: 48, color: 0x1a1a1aff });
  image.scan(0, 0, 64, 48, (x, y, idx) => {
    const v = draw(x, y);
    image.bitmap.data[idx] = v; image.bitmap.data[idx + 1] = v; image.bitmap.data[idx + 2] = v; image.bitmap.data[idx + 3] = 255;
  });
  return (await image.getBuffer(JimpMime.png)).toString("base64");
}

/**
 * Blender's window screenshot came back as an MCP image part, which the bridge turned into JSON
 * text with the base64 inside; the tool-result cap then cut it into noise, so no agent saw the
 * window. A minimized window's screenshot is one flat colour, which reads as an empty scene.
 */
describe("a picture in a bridged MCP answer is kept as a workspace file", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sai-mcp-pictures-"));
  const workspace = join(tempDir, "workspace");
  const ctx = { sessionId: "session-mcp-pictures", workspacePath: workspace };
  const TOOL = "mcp__blender__get_screenshot_of_window_as_image";
  let getTool: typeof import("../tools/registry.js").getTool;
  let shutdown: () => Promise<void>;

  beforeAll(async () => {
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { blender: { transport: "stdio", command: "echo", args: [], autoStart: true } } },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const registry = await import("../mcp/registry.js");
    ({ getTool } = await import("../tools/registry.js"));
    shutdown = registry.shutdownMcpServers;
    await registry.syncMcpServers();
  });

  afterEach(() => {
    for (const key of Object.keys(answers)) delete answers[key];
    window.drawn = undefined;
    callTool.mockClear();
  });

  const called = () => callTool.mock.calls.map(([input]) =>
    input.name === "execute_blender_code"
      ? (String(input.arguments?.["code"]).includes("draw_handler_add") ? "arm draw check" : "read draw check")
      : input.name);

  // A minimized Blender drew nothing: its screenshot was the last picture it had drawn, a scene
  // without the model just imported, and the agent explained that as a view not yet turned to it.
  it("takes no screenshot of a Blender window that does not draw, and says why", async () => {
    window.drawn = false;
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data: await png((x) => x), mimeType: "image/png" }];

    const r = await getTool(TOOL)!.execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("No screenshot taken: Blender's window is not drawing, as when it is minimized, so the picture would be an old one or empty. Ask the user to bring the Blender window up, then take it again.");
    expect(called()).toEqual(["arm draw check", "read draw check"]);
  });

  it("takes the screenshot once the window has drawn", async () => {
    window.drawn = true;
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data: await png((x) => x), mimeType: "image/png" }];

    const r = await getTool(TOOL)!.execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toMatch(/^Picture saved as /);
    expect(called()).toEqual(["arm draw check", "read draw check", "get_screenshot_of_window_as_image"]);
  });

  afterAll(async () => {
    await shutdown();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("saves the picture, names it in the answer and hands it to the chat, with no base64 in the text", async () => {
    const data = await png((x, y) => (x * 4 + y * 2) % 256);
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data, mimeType: "image/png" }];

    const r = await getTool(TOOL)!.execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).not.toContain(data.slice(0, 40));
    expect(r.output).toMatch(/^Picture saved as \S+\.png \(64x48\)\. Pass it to analyze_image to see what it shows\.$/);
    expect(r.output).not.toContain("flat colour");
    const [artifact] = (r.metadata?.["artifacts"] ?? []) as Array<Record<string, unknown>>;
    expect(artifact).toMatchObject({ contentType: "image/png", width: 64, height: 48 });
    const path = String(artifact!["outputPath"]);
    expect(path).toMatch(/mcp\/blender_get_screenshot_of_window_as_image_\d+\.png$/);
    expect(r.output).toContain(path);
    expect(readFileSync(join(workspace, path)).toString("base64")).toBe(data);
  });

  it("says a flat picture shows nothing and why, so the agent does not report an empty scene", async () => {
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data: await png(() => 26), mimeType: "image/png" }];

    const r = await getTool(TOOL)!.execute({}, ctx);
    expect(r.output).toContain("It is one flat colour, so it shows nothing: a screenshot of a minimized window looks like this.");
    expect((r.metadata?.["artifacts"] as Array<Record<string, unknown>>)[0]).toMatchObject({ flat: true });
  });

  it("leaves the pictures of this server the files they are, and marks the browser's as what the agent saw", async () => {
    const data = await png((x, y) => (x * 4 + y * 2) % 256);
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data, mimeType: "image/png" }];
    const { withKeptPictures } = await import("../mcp/answer-pictures.js");
    const { isScreenshot } = await import("../agent/artifact-metadata.js");
    const marks = (metadata: Record<string, unknown> | undefined) => (metadata?.["artifacts"] as object[]).map(isScreenshot);

    expect(marks((await getTool(TOOL)!.execute({}, ctx)).metadata)).toEqual([false]);
    const seen = await withKeptPictures({ success: true, output: "### Page" }, [{ type: "image", data, mimeType: "image/png" }], "browser_take_screenshot", ctx);
    expect(marks(seen.metadata)).toEqual([true]);
  });

  it("says of a flat picture of the browser that the page may be blank: it has no window anybody could bring up", async () => {
    const { withKeptPictures } = await import("../mcp/answer-pictures.js");
    const { output } = await withKeptPictures({ success: true, output: "" }, [{ type: "image", data: await png(() => 255), mimeType: "image/png" }], "browser_take_screenshot", ctx);
    expect(output).toMatch(/It looks like one flat colour: the page may be blank or not painted yet\. Open it or wait for it, then take the screenshot again\.$/);
    expect(output).not.toMatch(/minimized|window/);
  });

  it("keeps the text parts and names each of several pictures", async () => {
    const first = await png((x) => x * 3);
    const second = await png((_x, y) => y * 5);
    answers["get_screenshot_of_window_as_image"] = [
      { type: "text", text: "window 3840x2054" },
      { type: "image", data: first, mimeType: "image/png" },
      { type: "image", data: second, mimeType: "image/png" },
    ];

    const r = await getTool(TOOL)!.execute({}, ctx);
    const lines = r.output.split("\n");
    expect(lines[0]).toBe("window 3840x2054");
    expect(lines[1]).toMatch(/_1\.png \(64x48\)/);
    expect(lines[2]).toMatch(/_2\.png \(64x48\)/);
    for (const artifact of r.metadata?.["artifacts"] as Array<Record<string, unknown>>) {
      expect(existsSync(join(workspace, String(artifact["outputPath"])))).toBe(true);
    }
  });

  it("puts no base64 into the answer when there is no workspace to keep the picture in", async () => {
    const data = await png((x) => x);
    answers["get_screenshot_of_window_as_image"] = [{ type: "image", data, mimeType: "image/png" }];

    const r = await getTool(TOOL)!.execute({}, { sessionId: "no-workspace" } as never);
    expect(r.output).toBe("(A picture came back; with no workspace it is not kept.)");
    expect(r.metadata?.["artifacts"]).toBeUndefined();
  });
});
