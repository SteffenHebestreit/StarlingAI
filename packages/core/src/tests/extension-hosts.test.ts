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
import { INVALID_REQUIRED_EXTENSIONS, PRODUCT, UNREADABLE_PRODUCT_FILE, reloadProduct } from "../product/index.js";
import { callSites, callsOf, onlyCall, type CallSite } from "./source-calls.js";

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
const productFileBefore = process.env["SAI_PRODUCT_FILE"];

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
  if (productFileBefore === undefined) delete process.env["SAI_PRODUCT_FILE"];
  else process.env["SAI_PRODUCT_FILE"] = productFileBefore;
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
    await expect(assertRequiredExtensions()).resolves.toBeUndefined();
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
    await expect(assertRequiredExtensions(["mfa"])).rejects.toThrow(/does not start without its required core extensions.*mfa: not found/);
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

describe("the entry points (read from the syntax tree: comments, try/catch and nesting count)", () => {
  const sitesOf = (file: string) => callSites(readFileSync(join(SRC, file), "utf8"), file);
  /** `name` is called once in `fn`, awaited, as a direct statement of its body, outside any try. */
  const guardIn = (sites: readonly CallSite[], name: string, fn: string, arg?: string): CallSite => {
    const call = onlyCall(sites.filter((s) => s.fn === fn), name, arg);
    expect(call.awaited, `${name} is awaited`).toBe(true);
    expect(call.direct, `${name} is a direct statement of ${fn}`).toBe(true);
    expect(call.insideTry, `${name} is outside any try (a catch would swallow the refusal)`).toBe(false);
    return call;
  };
  const firstOf = (sites: readonly CallSite[], callee: string, fn: string): CallSite => {
    const calls = callsOf(sites, callee, fn);
    expect(calls.length, `${callee} in ${fn}`).toBeGreaterThan(0);
    return calls[0]!;
  };

  it("the gateway registers before the providers, boots later, and refuses before it serves or runs a job", () => {
    const sites = sitesOf("index.ts");
    const load = firstOf(sites, "loadCoreExtensions", "main");
    const providers = firstOf(sites, "initProviders", "main");
    const boot = firstOf(sites, "runExtensionBoot", "main");
    const check = guardIn(sites, "assertRequiredExtensions", "main");
    expect(load.pos).toBeLessThan(providers.pos);
    expect(providers.pos).toBeLessThan(boot.pos);
    expect(boot.pos).toBeLessThan(check.pos);
    expect(check.pos).toBeLessThan(firstOf(sites, "gateway.start", "main").pos);
    expect(check.pos).toBeLessThan(firstOf(sites, "startSceneJobWorker", "main").pos);
  });

  it("the standalone scene worker loads, boots and refuses before any job or MCP bridge, and starts no channel", () => {
    const sites = sitesOf("scene-worker-main.ts");
    const load = firstOf(sites, "loadCoreExtensions", "main");
    const boot = firstOf(sites, "runExtensionBoot", "main");
    const check = guardIn(sites, "assertRequiredExtensions", "main");
    expect(load.pos).toBeLessThan(firstOf(sites, "initProviders", "main").pos);
    expect(boot.pos).toBeLessThan(check.pos);
    for (const later of ["initMcpServers", "startSceneJobWorker"]) {
      expect(check.pos, later).toBeLessThan(firstOf(sites, later, "main").pos);
    }
    // The gateway listens on them. With a worker beside it that did so too, each mail got two answers.
    expect(sites.filter((site) => /Channel|TelegramBot/.test(site.name))).toEqual([]);
  });

  it("the stdio MCP server loads and checks them before it connects a client", () => {
    const sites = sitesOf("mcp-stdio.ts");
    const start = guardIn(sites, "startCoreExtensions", "main", "mcp-stdio");
    expect(start.pos).toBeLessThan(firstOf(sites, "server.connect", "main").pos);
  });

  // Every developer script that calls models in its own process. A script that should be here and is not still calls
  // no model in a product with required extensions (the gate refuses it); this list keeps the shipped ones working.
  const CLI_SCRIPTS = [
    "agent/evaluation-cli.ts",
    "agent/scene-evaluation-cli.ts",
    "agent/routing-canary-cli.ts",
    "agent/routing-eval-cli.ts",
    "harness-lab/bootstrap.ts",
    "scripts/image-agent-live-eval.ts",
    "scripts/decisions-bench.ts",
    "scripts/decisions-bootstrap.ts",
    "scripts/decisions-readout.ts",
    "scripts/corrections-bench.ts",
    "scripts/pre-router-bench.ts",
    "scripts/qa-verdict-eval.ts",
    "scripts/intent-bench.ts",
    "scripts/latency-probe.ts",
  ];
  /** Calls that build, reach or run a model provider. */
  const MODEL_CALLS = new Set([
    "getChatProvider", "getChatProviderWithOverride", "getChatProviderForTier", "getEmbeddingProvider", "initProviders",
    "createChatProvider", "resolveRoutingTierProvider", "runSubAgentWithStats", "runSubAgent", "evaluateLearningAbPlan",
    "buildAgentIndex", "runAttempt", "runProbeCall", "judgedModelFetch", "checkHealth", "resolveProviderEndpoint",
    "modelEndpointRefusal",
  ]);

  it.each(CLI_SCRIPTS)("%s loads them (host \"cli\"), awaited and outside any try, before any model call in that function", (file) => {
    const sites = sitesOf(file);
    const load = onlyCall(sites, "startCoreExtensions", "cli");
    expect(load.awaited, "awaited").toBe(true);
    expect(load.insideTry, "outside any try").toBe(false);
    const earlier = sites.filter((s) => s.fn === load.fn && MODEL_CALLS.has(s.name) && s.pos < load.pos);
    expect(earlier.map((s) => s.callee), `model calls before the load in ${load.fn}`).toEqual([]);
    const later = sites.filter((s) => s.fn === load.fn && MODEL_CALLS.has(s.name) && s.pos > load.pos);
    expect(later.length, `${file}: a model call after the load in ${load.fn}`).toBeGreaterThan(0);
  });

  it("only the loader marks an extension registered, and only the test setup stands in for one", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) files.push(path);
      }
    };
    walk(SRC);
    const callers = (name: string) => files.filter((f) => callSites(readFileSync(f, "utf8"), f).some((s) => s.name === name))
      .map((f) => f.slice(SRC.length).replace(/\\/g, "/").replace(/^\//, ""));
    // endpoint-policy.ts defines both, and the stand-in calls markExtensionRegistered there.
    expect(callers("markExtensionRegistered").sort()).toEqual(["extension/loader.ts", "providers/endpoint-policy.ts"]);
    expect(callers("_standInForRequiredExtensionsForTests")).toEqual(["tests/vitest.setup.ts"]);
  });
});

describe("the syntax-tree reader the entry-point tests rely on", () => {
  const sites = (body: string) => callSites(`export async function main() {\n${body}\n}\n`);

  it("does not count a call in a comment", () => {
    expect(sites("  // await assertRequiredExtensions();\n  await gateway.start();").map((s) => s.name)).toEqual(["start"]);
  });

  it("flags a call a try statement encloses, and one nested in a block", () => {
    const [wrapped] = sites("  try { await assertRequiredExtensions(); } catch (err) { log.warn(err); }").filter((s) => s.name === "assertRequiredExtensions");
    expect(wrapped).toMatchObject({ insideTry: true, direct: false, awaited: true });
    const [nested] = sites("  if (ok) { await assertRequiredExtensions(); }").filter((s) => s.name === "assertRequiredExtensions");
    expect(nested).toMatchObject({ insideTry: false, direct: false });
    const [plain] = sites("  await assertRequiredExtensions();").filter((s) => s.name === "assertRequiredExtensions");
    expect(plain).toMatchObject({ insideTry: false, direct: true, awaited: true, fn: "main" });
  });

  it("names an unawaited call, and the function a call sits in", () => {
    const found = sites("  assertRequiredExtensions();\n  const later = async () => { await initProviders(); };");
    expect(found.find((s) => s.name === "assertRequiredExtensions")).toMatchObject({ awaited: false, fn: "main" });
    expect(found.find((s) => s.name === "initProviders")).toMatchObject({ fn: "later" });
  });

  it("reads (await import(...)).startCoreExtensions(\"cli\") as a call of startCoreExtensions", () => {
    const [load] = sites('  await (await import("../extension/loader.js")).startCoreExtensions("cli");').filter((s) => s.name === "startCoreExtensions");
    expect(load).toMatchObject({ firstStringArg: "cli", awaited: true, direct: true });
  });
});

describe("product identity that cannot be read", () => {
  const productFileBefore2 = process.env["SAI_PRODUCT_FILE"];
  afterEach(() => {
    if (productFileBefore2 === undefined) delete process.env["SAI_PRODUCT_FILE"];
    else process.env["SAI_PRODUCT_FILE"] = productFileBefore2;
    reloadProduct();
  });

  it("an explicit SAI_PRODUCT_FILE that does not exist becomes a requirement nothing meets", () => {
    process.env["SAI_PRODUCT_FILE"] = join(tmpdir(), "sai-no-such-product", "product.json");
    reloadProduct();
    expect(PRODUCT.requiredExtensions).toEqual([UNREADABLE_PRODUCT_FILE]);
    expect(requiredExtensionProblems()).toEqual([expect.stringContaining("could not be read")]);
  });

  it("a product file that does not parse becomes a requirement nothing meets", () => {
    const dir = mkdtempSync(join(tmpdir(), "sai-product-"));
    dirs.push(dir);
    writeFileSync(join(dir, "product.json"), "{ not json");
    process.env["SAI_PRODUCT_FILE"] = join(dir, "product.json");
    reloadProduct();
    expect(PRODUCT.requiredExtensions).toEqual([UNREADABLE_PRODUCT_FILE]);
  });
});

describe("an extension whose registration fails half way", () => {
  it("is not active, is not booted and does not pass the start check", async () => {
    extensionsDir(["first", "second"]);
    const provider = { verifyCredentials: async () => null, getUserById: () => null };
    const booted: string[] = [];
    setExtensionImporterForTests(async (entry) => {
      const name = /[\\/]first[\\/]/.test(entry) ? "first" : "second";
      return { default: { name, version: "1", authProvider: provider, boot: () => { booted.push(name); } } };
    });
    const result = await loadCoreExtensions();
    expect(result).toMatchObject({ loaded: 1, failed: 1 });
    await runExtensionBoot();
    expect(requiredExtensionProblems(["second"])).toEqual([expect.stringContaining("second: failed to load")]);
    await expect(assertRequiredExtensions(["second"])).rejects.toThrow(/second: failed to load/);
    expect(booted).toEqual(["first"]);
  });
});

describe("the loader and the required-extension gate", () => {
  it("marks a registered extension, so the gate lets this process call models", async () => {
    const { unregisteredRequiredExtensions, _resetModelEndpointPoliciesForTests } = await import("../providers/endpoint-policy.js");
    _resetModelEndpointPoliciesForTests();
    try {
      expect(unregisteredRequiredExtensions(["fork"])).toEqual(["fork"]);
      extensionsDir(["fork"]);
      setExtensionImporterForTests(async () => ({ default: { name: "fork", version: "1.0.0" } }));
      await loadCoreExtensions();
      expect(unregisteredRequiredExtensions(["fork"])).toEqual([]);
    } finally {
      _resetModelEndpointPoliciesForTests();
    }
  });

  it("does not mark an extension that failed to load", async () => {
    const { unregisteredRequiredExtensions, _resetModelEndpointPoliciesForTests } = await import("../providers/endpoint-policy.js");
    _resetModelEndpointPoliciesForTests();
    extensionsDir(["fork"]);
    setExtensionImporterForTests(async () => ({ default: { name: "fork" } }));
    await loadCoreExtensions();
    expect(unregisteredRequiredExtensions(["fork"])).toEqual(["fork"]);
  });
});
