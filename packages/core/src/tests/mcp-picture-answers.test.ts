import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Jimp from "jimp";

// One fake MCP server answering from `answers` with content parts.
const { answers, callTool } = vi.hoisted(() => {
  const answers: Record<string, Array<Record<string, string>>> = {};
  const callTool = vi.fn(async (input: { name: string }) => ({ content: answers[input.name] ?? [] }));
  return { answers, callTool };
});

vi.mock("../mcp/client.js", () => ({
  connectMcpServer: vi.fn(async (serverName: string) => ({
    serverName,
    client: { callTool },
    tools: ["get_screenshot_of_window_as_image"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    disconnect: vi.fn(async () => {}),
  })),
  cleanupConfiguredDockerMcpContainers: vi.fn(async () => {}),
}));

async function png(draw: (x: number, y: number) => number): Promise<string> {
  const image = new Jimp(64, 48, 0x1a1a1aff);
  image.scan(0, 0, 64, 48, (x, y, idx) => {
    const v = draw(x, y);
    image.bitmap.data[idx] = v; image.bitmap.data[idx + 1] = v; image.bitmap.data[idx + 2] = v; image.bitmap.data[idx + 3] = 255;
  });
  return (await image.getBufferAsync(Jimp.MIME_PNG)).toString("base64");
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
