import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertRequiredExtensions,
  loadCoreExtensions,
  requiredExtensionProblems,
  runExtensionBoot,
  setExtensionImporterForTests,
  startCoreExtensions,
  _resetExtensionLoaderForTests,
} from "../extension/loader.js";
import { _resetExtensionsForTests, type CoreExtensionContext } from "../extension/index.js";
import { _resetToolGroupsForTests } from "../tools/groups.js";
import { INVALID_REQUIRED_EXTENSIONS, PRODUCT, reloadProduct } from "../product/index.js";

/**
 * EVERY PROCESS THAT RUNS AGENTS LOADS THE CORE EXTENSIONS, AND A PRODUCT'S REQUIRED EXTENSIONS MUST BE THERE.
 *
 * The standalone scene worker claims jobs from the same queue as the gateway (Postgres) and runs them as agent turns,
 * and the stdio MCP server runs the tools it exposes; neither loaded the extensions, so a fork's tools, guardrails,
 * LLM boundary (a medical fork's pseudonymization) and policies did not hold there. And the gateway, when an extension
 * failed to load, logged it and served without it. Pinned here: the host reaches the extension, product.json
 * `requiredExtensions` is read fail-closed, every way a required extension can be missing refuses the start, and the
 * three entry points check before they serve, claim a job, open a channel or connect a client.
 */

const SRC = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];

function extensionsDir(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "sai-ext-hosts-"));
  dirs.push(dir);
  for (const name of names) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "index.mjs"), "// discovery marker — importer is injected in tests\n");
  }
  process.env["SAI_EXTENSIONS_DIR"] = dir;
  return dir;
}

afterEach(() => {
  delete process.env["SAI_EXTENSIONS_DIR"];
  delete process.env["SAI_PRODUCT_FILE"];
  reloadProduct();
  setExtensionImporterForTests(null);
  _resetExtensionLoaderForTests();
  _resetExtensionsForTests();
  _resetToolGroupsForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("product.json requiredExtensions", () => {
  function productWith(fields: Record<string, unknown>): void {
    const dir = mkdtempSync(join(tmpdir(), "sai-product-"));
    dirs.push(dir);
    writeFileSync(join(dir, "product.json"), JSON.stringify({ name: "Fork", ...fields }));
    process.env["SAI_PRODUCT_FILE"] = join(dir, "product.json");
    reloadProduct();
  }

  it("is empty without the field (upstream)", () => {
    productWith({});
    expect(PRODUCT.requiredExtensions).toEqual([]);
  });

  it("reads a list of names", () => {
    productWith({ requiredExtensions: ["mfa"] });
    expect(PRODUCT.requiredExtensions).toEqual(["mfa"]);
  });

  it("turns a malformed field into a requirement no extension meets, never into no requirement", () => {
    productWith({ requiredExtensions: "mfa" });
    expect(PRODUCT.requiredExtensions).toEqual([INVALID_REQUIRED_EXTENSIONS]);
    expect(requiredExtensionProblems()).toEqual([expect.stringContaining("not a list of names")]);
  });
});

describe("the extension host", () => {
  it("reaches a boot hook as ctx.host (the gateway by default)", async () => {
    const seen: string[] = [];
    extensionsDir(["fork"]);
    setExtensionImporterForTests(async () => ({ default: { name: "fork", version: "1.0.0", boot: (ctx: CoreExtensionContext) => { seen.push(ctx.host); } } }));
    await loadCoreExtensions();
    await runExtensionBoot();
    _resetExtensionLoaderForTests();
    _resetExtensionsForTests();
    await loadCoreExtensions({ host: "scene-worker" });
    await runExtensionBoot();
    expect(seen).toEqual(["gateway", "scene-worker"]);
  });
});

describe("required extensions", () => {
  it("are satisfied when loaded and booted, and nothing is required upstream", async () => {
    // A product without the field (as upstream ships none), whatever product.json this checkout has.
    const product = mkdtempSync(join(tmpdir(), "sai-product-"));
    dirs.push(product);
    writeFileSync(join(product, "product.json"), JSON.stringify({ name: "Upstream" }));
    process.env["SAI_PRODUCT_FILE"] = join(product, "product.json");
    reloadProduct();
    expect(requiredExtensionProblems()).toEqual([]);
    expect(() => assertRequiredExtensions()).not.toThrow();
    extensionsDir(["fork"]);
    setExtensionImporterForTests(async () => ({ default: { name: "fork", version: "1.0.0" } }));
    await startCoreExtensions("scene-worker");
    expect(requiredExtensionProblems(["fork"])).toEqual([]);
  });

  it("refuse the start when one is not there", async () => {
    const dir = extensionsDir([]);
    await loadCoreExtensions();
    await runExtensionBoot();
    expect(requiredExtensionProblems(["mfa"])).toEqual([`mfa: not found in ${dir}`]);
    expect(() => assertRequiredExtensions(["mfa"])).toThrow(/does not start without its required core extensions.*mfa: not found/);
  });

  it("refuse the start when one failed to load", async () => {
    extensionsDir(["mfa"]);
    setExtensionImporterForTests(async () => { throw new Error("SyntaxError in index"); });
    const result = await loadCoreExtensions();
    expect(result.failed).toBe(1);
    expect(requiredExtensionProblems(["mfa"])).toEqual(["mfa: failed to load (Error: SyntaxError in index)"]);
  });

  it("refuse the start when its boot hook failed, its config is invalid, or it was not booted", async () => {
    extensionsDir(["broken", "badconfig", "fine"]);
    setExtensionImporterForTests(async (entry) => {
      if (/[\\/]broken[\\/]/.test(entry)) return { default: { name: "broken", version: "1", boot: () => { throw new Error("db down"); } } };
      if (/[\\/]badconfig[\\/]/.test(entry)) return { default: { name: "badconfig", version: "1", configSchema: { parse: () => { throw new Error("bad"); } } } };
      return { default: { name: "fine", version: "1" } };
    });
    await loadCoreExtensions();
    expect(requiredExtensionProblems(["fine"])).toEqual(["fine: not booted"]);
    await runExtensionBoot();
    expect(requiredExtensionProblems(["broken", "badconfig", "fine"])).toEqual([
      "broken: boot hook failed (Error: db down)",
      "badconfig: config extensions.badconfig is invalid (Error: bad)",
    ]);
  });

  it("startCoreExtensions throws for a missing required extension", async () => {
    extensionsDir([]);
    const dir = mkdtempSync(join(tmpdir(), "sai-product-"));
    dirs.push(dir);
    writeFileSync(join(dir, "product.json"), JSON.stringify({ name: "Fork", requiredExtensions: ["mfa"] }));
    process.env["SAI_PRODUCT_FILE"] = join(dir, "product.json");
    reloadProduct();
    await expect(startCoreExtensions("mcp-stdio")).rejects.toThrow(/Fork does not start without its required core extensions/);
  });
});

describe("the entry points", () => {
  const source = (file: string) => readFileSync(join(SRC, file), "utf8");
  const before = (text: string, first: string, then: string) => {
    expect(text.indexOf(first), first).toBeGreaterThan(-1);
    expect(text.indexOf(then), then).toBeGreaterThan(-1);
    expect(text.indexOf(first), `${first} before ${then}`).toBeLessThan(text.indexOf(then));
  };

  it("the gateway checks its required extensions before it serves or runs a job", () => {
    const text = source("index.ts");
    before(text, "await runExtensionBoot();", "assertRequiredExtensions();");
    before(text, "assertRequiredExtensions();", "await gateway.start();");
    before(text, "assertRequiredExtensions();", "await startSceneJobWorker();");
  });

  it("the standalone scene worker loads, boots and checks them before any job, channel or MCP bridge", () => {
    const text = source("scene-worker-main.ts");
    before(text, 'await loadCoreExtensions({ host: "scene-worker" });', "await initProviders();");
    before(text, "await runExtensionBoot();", "assertRequiredExtensions();");
    for (const later of ["await initMcpServers();", "await syncAllChannels();", "await startSceneJobWorker();"]) {
      before(text, "assertRequiredExtensions();", later);
    }
  });

  it("the stdio MCP server loads them before it connects a client", () => {
    const text = source("mcp-stdio.ts");
    before(text, 'await startCoreExtensions("mcp-stdio");', "await server.connect(transport);");
  });
});
