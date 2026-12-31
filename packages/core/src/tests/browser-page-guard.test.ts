import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as loaderModule from "../config/loader.js";
import type { ToolContext } from "../tools/registry.js";

const mcpConnections = new Map<string, unknown>();
vi.mock("../mcp/registry.js", () => ({
  getMcpConnections: () => mcpConnections,
}));

// A name on the operator's LAN for the allowlist cases: it resolves to a private address, and
// every lookup of it is counted. Every other lookup is the real one.
const { LAN_HOST, LAN_ADDRESS, lanLookups } = vi.hoisted(() => ({
  LAN_HOST: "wiki.lan.example",
  LAN_ADDRESS: "172.22.0.14",
  lanLookups: [] as string[],
}));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = (hostname: string, options?: unknown) => {
    if (hostname !== LAN_HOST) return actual.lookup(hostname, options as never);
    lanLookups.push(hostname);
    return Promise.resolve([{ address: LAN_ADDRESS, family: 4 }]);
  };
  return { ...actual, lookup };
});

/**
 * The browser tools guarded only the URL they were given. A redirect, the page's own script or a
 * click then moved the browser with nothing checking where, and the next answer carried that
 * page: browser_navigate to a public URL that redirected to http://10.0.0.5/ returned the
 * internal page's snapshot. Every answer that reports a Page URL is now checked against the guard.
 */
describe("browser tools refuse to show a page on a host the SSRF guard refuses", () => {
  // An IP literal: the SSRF guard needs no DNS for it.
  const PUBLIC = "http://93.184.215.14";
  const INTERNAL = "Jenkins credentials: deploy-key-prod";
  const workspace = mkdtempSync(join(tmpdir(), "sai-browser-page-guard-"));
  const ctx: ToolContext = { sessionId: "session-browser-page-guard", workspacePath: workspace };
  /** Every file in the workspace. */
  const kept = (): string[] => readdirSync(workspace, { recursive: true, encoding: "utf8" }).filter((path) => statSync(join(workspace, path)).isFile()).map((path) => path.replaceAll("\\", "/"));

  beforeAll(async () => {
    await import("../tools/multimodal.js");
    await import("../tools/accessibility.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    mcpConnections.clear();
    lanLookups.length = 0;
    for (const path of kept()) rmSync(join(workspace, path));
  });

  afterAll(() => { rmSync(workspace, { recursive: true, force: true }); });

  async function tool(name: string) {
    const { getTool } = await import("../tools/registry.js");
    const handler = getTool(name);
    if (!handler) throw new Error(`${name} is not registered`);
    return handler;
  }

  type ContentPart = { type: string; text?: string; data?: string; mimeType?: string };
  /** Playwright MCP answering each tool with `answers[name]` (text, or content parts), and with nothing otherwise. */
  function browser(answers: Record<string, string | ContentPart[]>) {
    const callTool = vi.fn(async (input: { name: string; arguments: Record<string, unknown> }) => {
      const answer = answers[input.name] ?? "";
      return { content: typeof answer === "string" ? [{ type: "text", text: answer }] : answer, isError: false };
    });
    mcpConnections.set("playwright", { client: { callTool } });
    return callTool;
  }

  const calls = (callTool: ReturnType<typeof browser>) => callTool.mock.calls.map(([input]) =>
    input.name === "browser_navigate" ? `navigate ${String(input.arguments["url"])}` : input.name);

  /** A Playwright MCP answer for a page at `url` showing `text`. */
  const page = (url: string, text = INTERNAL) =>
    `### Page\n- Page URL: ${url}\n- Page Title: Seite\n### Snapshot\n\`\`\`yaml\n- text: ${text}\n\`\`\``;

  function allowPrivateHosts(hosts: string[]) {
    const realConfig = loaderModule.getConfig();
    vi.spyOn(loaderModule, "getConfig").mockReturnValue({
      ...realConfig,
      guardrails: { ...realConfig.guardrails, allowedPrivateHosts: hosts },
    } as typeof realConfig);
  }

  it("refuses a navigation that ended on a private host, and sends the tab to about:blank", async () => {
    const callTool = browser({ browser_navigate: page("http://10.0.0.5/") });

    const r = await (await tool("browser_navigate")).execute({ url: `${PUBLIC}/weiter` }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to show the page the browser is on: requesting private/internal network addresses is not allowed. The browser was sent to about:blank.");
    expect(JSON.stringify(r)).not.toContain(INTERNAL);
    expect(calls(callTool)).toEqual([`navigate ${PUBLIC}/weiter`, "navigate about:blank"]);
  });

  it("refuses an action whose page had moved on to a private host when the snapshot was taken", async () => {
    const callTool = browser({
      browser_click: "### Ran Playwright code\n```js\nawait page.getByRole('link', { name: 'Weiter' }).click();\n```\n"
        + `### Page\n- Page URL: ${PUBLIC}/start\n- Page Title: Start\n### Snapshot\n- [Snapshot](.playwright-mcp/page-2026-10-08T10-00-00-000Z.yml)`,
      browser_snapshot: page("http://192.168.1.20/router"),
    });

    const r = await (await tool("browser_click")).execute({ element: "Weiter", ref: "e3" }, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain(INTERNAL);
    expect(calls(callTool)).toEqual(["browser_click", "browser_snapshot", "navigate about:blank"]);
  });

  it("leaves an answer on a public page exactly as it was", async () => {
    const answer = page(`${PUBLIC}/katalog`, "Katalog: 18 Artikel in sechs Kategorien");
    const callTool = browser({ browser_snapshot: answer });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r).toEqual({ success: true, output: answer, metadata: { server: "playwright", tool: "browser_snapshot" } });
    expect(calls(callTool)).toEqual(["browser_snapshot"]);
  });

  it.each([
    ["a blob: page", "blob:http://10.0.0.5/9f1c2d3e-0b5c-4f00-8a00-0000000000a1"],
    ["a view-source: page", "view-source:http://10.0.0.5/admin"],
  ])("refuses %s whose URL inside is on a private host", async (_label, pageUrl) => {
    const callTool = browser({ browser_snapshot: page(pageUrl) });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain(INTERNAL);
    expect(calls(callTool)).toEqual(["browser_snapshot", "navigate about:blank"]);
  });

  it("shows a blob: page whose URL inside is public", async () => {
    const answer = page(`blob:${PUBLIC}/9f1c2d3e-0b5c-4f00-8a00-0000000000a2`, "Export: 18 Artikel");
    const callTool = browser({ browser_snapshot: answer });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toBe(answer);
    expect(calls(callTool)).toEqual(["browser_snapshot"]);
  });

  it("refuses a page on a LAN name that resolves to a private address when it is not listed", async () => {
    const callTool = browser({ browser_snapshot: page(`http://${LAN_HOST}/b`) });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(calls(callTool)).toEqual(["browser_snapshot", "navigate about:blank"]);
  });

  it("shows that page unchanged when guardrails.allowedPrivateHosts lists the name", async () => {
    allowPrivateHosts([LAN_HOST]);
    const answer = page(`http://${LAN_HOST}/a`, "Wiki: Betriebshandbuch");
    const callTool = browser({ browser_snapshot: answer });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toBe(answer);
    expect(calls(callTool)).toEqual(["browser_snapshot"]);
  });

  it("checks a page once, not again for every answer while the browser stays on it", async () => {
    allowPrivateHosts([LAN_HOST]);
    browser({ browser_snapshot: page(`http://${LAN_HOST}/c`, "Wiki: Wartungsplan") });
    const snapshot = await tool("browser_snapshot");

    expect((await snapshot.execute({}, ctx)).success).toBe(true);
    expect((await snapshot.execute({}, ctx)).success).toBe(true);
    expect(lanLookups).toEqual([LAN_HOST]);
  });

  // A screenshot answer reports no Page URL unless the tab's header changed, so the check above
  // saw nothing to check and the image of whatever page the tab had drifted to went out.
  const IMAGE = "aW50ZXJuYWwgZGFzaGJvYXJk";
  const screenshot: ContentPart[] = [
    { type: "text", text: "### Result\n- [Screenshot of viewport](.playwright-mcp/page-2026-12-29T13-25-06-712Z.png)\n### Ran Playwright code\n```js\n// Screenshot viewport and save it as .playwright-mcp/page-2026-12-29T13-25-06-712Z.png\nawait page.screenshot({ path: '.playwright-mcp/page-2026-12-29T13-25-06-712Z.png', scale: 'css', type: 'png' });\n```" },
    { type: "image", data: IMAGE, mimeType: "image/png" },
  ];
  /** browser_evaluate's answer listing the tab's address `u` and its frames' `f` (null: they could not be listed). */
  const tabAt = (u: string, f: string[] | null = []) => `### Result\n${JSON.stringify(JSON.stringify({ u, f }))}`;

  it("reads the tab's address for a screenshot that reports none, and refuses a private one", async () => {
    const callTool = browser({ browser_screenshot: screenshot, browser_evaluate: tabAt("http://10.0.0.5/dashboard") });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to show the page the browser is on: requesting private/internal network addresses is not allowed. The browser was sent to about:blank.");
    expect(JSON.stringify(r)).not.toContain(IMAGE);
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate", "navigate about:blank"]);
    expect(kept(), "a refused page left on disk").toEqual([]);
  });

  it("checks an answer that is only an image the same way", async () => {
    const callTool = browser({ browser_screenshot: [screenshot[1]!], browser_evaluate: tabAt("http://192.168.1.1/") });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain(IMAGE);
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate", "navigate about:blank"]);
  });

  it("refuses a screenshot when the tab's address cannot be read", async () => {
    const callTool = browser({ browser_screenshot: screenshot, browser_evaluate: "### Result\nundefined" });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to show the page the browser is on: its address could not be read. The browser was sent to about:blank.");
    expect(JSON.stringify(r)).not.toContain(IMAGE);
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate", "navigate about:blank"]);
  });

  // As JSON text it was 828,000 characters of base64: the specialist read 20,000 tokens of that and saw nothing.
  it("keeps a screenshot of a public tab as a file and names it, not the one inside the browser's container", async () => {
    const callTool = browser({ browser_screenshot: screenshot, browser_evaluate: tabAt(`${PUBLIC}/galerie`) });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(true);
    const [file, ...more] = kept();
    expect(more).toEqual([]);
    expect(r.output).toBe(`Picture saved as ${file}. Pass it to analyze_image to see what it shows.`);
    expect(readFileSync(join(workspace, file!)).toString("base64")).toBe(IMAGE);
    expect(r.metadata).toMatchObject({ server: "playwright", tool: "browser_screenshot", artifacts: [{ outputPath: file, contentType: "image/png", screenshot: true }] });
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate"]);
  });

  it("leaves the page's address and title in a screenshot's answer", async () => {
    const about = `### Page\n- Page URL: ${PUBLIC}/galerie\n- Page Title: Galerie`;
    browser({ browser_screenshot: [{ type: "text", text: `${screenshot[0]!.text}\n${about}` }, screenshot[1]!], browser_evaluate: tabAt(`${PUBLIC}/galerie`) });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.output).toBe(`${about}\nPicture saved as ${kept()[0]}. Pass it to analyze_image to see what it shows.`);
  });

  it("leaves an answer without a picture as it is, with the code the browser ran", async () => {
    const clicked = "### Ran Playwright code\n```js\nawait page.getByRole('button', { name: 'Weiter' }).click();\n```";
    browser({ browser_click: clicked });

    expect((await (await tool("browser_click")).execute({ element: "Weiter", ref: "e2" }, ctx)).output).toContain(clicked);
    expect(kept()).toEqual([]);
  });

  it("asks nothing more for an answer that carries nothing of the page", async () => {
    const callTool = browser({ browser_click: "clicked" });

    const r = await (await tool("browser_click")).execute({ element: "OK", ref: "e2" }, ctx);
    expect(r).toMatchObject({ success: true, output: "clicked" });
    expect(calls(callTool)).toEqual(["browser_click"]);
  });

  // A public page can embed a private one in an iframe: the Page URL stays public, and the
  // snapshot carries the frame's content as part of the page.
  /** A snapshot of a public portal that embeds a frame showing `frameText`. */
  const framed = (frameText: string) => [
    "### Page", `- Page URL: ${PUBLIC}/portal`, "- Page Title: Portal", "### Snapshot", "```yaml",
    "- heading \"Portal\" [level=1] [ref=e1]",
    "- iframe [ref=e2]:",
    `  - text: ${frameText} [ref=f1e1]`,
    "```",
  ].join("\n");

  it("refuses a snapshot that shows a frame on a private host, and sends the tab to about:blank", async () => {
    const callTool = browser({ browser_snapshot: framed(INTERNAL), browser_evaluate: tabAt(`${PUBLIC}/portal`, [`${PUBLIC}/widget`, "http://10.0.0.5/admin"]) });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to show the page the browser is on: a frame on it: requesting private/internal network addresses is not allowed. The browser was sent to about:blank.");
    expect(JSON.stringify(r)).not.toContain(INTERNAL);
    expect(calls(callTool)).toEqual(["browser_snapshot", "browser_evaluate", "navigate about:blank"]);
  });

  it("refuses a snapshot when a frame's address cannot be read, or the frames cannot be listed", async () => {
    for (const [frames, reason] of [
      [[""], "the address of one of its frames could not be read"],
      [null, "the addresses of its frames could not be read"],
    ] as const) {
      const callTool = browser({ browser_snapshot: framed(INTERNAL), browser_evaluate: tabAt(`${PUBLIC}/portal`, frames === null ? null : [...frames]) });

      const r = await (await tool("browser_snapshot")).execute({}, ctx);
      expect(r.error).toBe(`Refusing to show the page the browser is on: ${reason}. The browser was sent to about:blank.`);
      expect(calls(callTool)).toEqual(["browser_snapshot", "browser_evaluate", "navigate about:blank"]);
    }
  });

  it("shows a snapshot whose frames are all public, after one read of them", async () => {
    const answer = framed("Video: Akkuschrauber im Test");
    const callTool = browser({ browser_snapshot: answer, browser_evaluate: tabAt(`${PUBLIC}/portal`, ["https://93.184.215.15/embed/akku", "about:blank"]) });

    const r = await (await tool("browser_snapshot")).execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toBe(answer);
    expect(calls(callTool)).toEqual(["browser_snapshot", "browser_evaluate"]);
  });

  it("checks the frames of a screenshot that reports its page, since the image shows them", async () => {
    const reporting: ContentPart[] = [{ type: "text", text: `### Page\n- Page URL: ${PUBLIC}/portal\n### Result\nTook the viewport screenshot` }, screenshot[1]!];
    const callTool = browser({ browser_screenshot: reporting, browser_evaluate: tabAt(`${PUBLIC}/portal`, ["http://10.0.0.5/admin"]) });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain(IMAGE);
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate", "navigate about:blank"]);
  });

  it("checks the frames of a screenshot too, since the image shows them", async () => {
    const callTool = browser({ browser_screenshot: screenshot, browser_evaluate: tabAt(`${PUBLIC}/portal`, ["http://192.168.1.1/status"]) });

    const r = await (await tool("browser_screenshot")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain(IMAGE);
    expect(calls(callTool)).toEqual(["browser_screenshot", "browser_evaluate", "navigate about:blank"]);
  });

  /** browser_evaluate's answer for the axe audit, run on the page at `url` (with the frames it lists, when given). */
  const axeResult = (url: string, frames?: string[]) => `### Result\n${JSON.stringify({
    url,
    testEngine: { name: "axe-core", version: "4.10.2" },
    violations: [{
      id: "label", impact: "critical", help: "Form elements must have labels", helpUrl: "https://dequeuniversity.com/rules/axe/4.10/label",
      tags: ["wcag2a"], nodes: [{ target: ["#deploy-key-field"] }], nodeCount: 1,
    }],
    incomplete: [],
    ...(frames ? { frames } : {}),
  })}`;

  it("browser_axe_audit refuses to report on a page that frames a private host", async () => {
    const callTool = browser({ browser_evaluate: axeResult(`${PUBLIC}/formular`, ["http://10.0.0.5/admin"]) });

    const r = await (await tool("browser_axe_audit")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to audit the page the browser is on: a frame on it: requesting private/internal network addresses is not allowed. The browser was sent to about:blank.");
    expect(JSON.stringify(r)).not.toContain("#deploy-key-field");
    expect(calls(callTool)).toEqual(["browser_evaluate", "navigate about:blank"]);
  });

  it("browser_axe_audit refuses a navigation that ended on a private host, before auditing it", async () => {
    const callTool = browser({ browser_navigate: page("http://10.0.0.5/") });

    const r = await (await tool("browser_axe_audit")).execute({ url: `${PUBLIC}/formular` }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toBe("Refusing to audit the page the browser is on: requesting private/internal network addresses is not allowed. The browser was sent to about:blank.");
    expect(calls(callTool)).toEqual([`navigate ${PUBLIC}/formular`, "navigate about:blank"]);
  });

  it("browser_axe_audit refuses to report on the private page the browser was on", async () => {
    const callTool = browser({ browser_evaluate: axeResult("http://10.0.0.5/admin") });

    const r = await (await tool("browser_axe_audit")).execute({}, ctx);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain("#deploy-key-field");
    expect(calls(callTool)).toEqual(["browser_evaluate", "navigate about:blank"]);
  });

  it("browser_axe_audit still reports on a public page", async () => {
    const callTool = browser({ browser_evaluate: axeResult(`${PUBLIC}/formular`) });

    const r = await (await tool("browser_axe_audit")).execute({}, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain(`URL: ${PUBLIC}/formular`);
    expect(r.output).toContain("#deploy-key-field");
    expect(calls(callTool)).toEqual(["browser_evaluate"]);
  });
});
