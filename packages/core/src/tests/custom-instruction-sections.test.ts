/**
 * agents.mainAssistant.customInstructionSections: the main assistant's custom instructions in
 * sections keyed by id. Shards merge an object key by key and replace a list or a string whole, so
 * a fork's shard adds a section next to upstream's (or replaces one by its id, or drops one with
 * configRemovals) where setting customInstructions would replace upstream's whole text.
 *
 * Rendered under the existing "## Main Assistant Custom Instructions" heading, after
 * customInstructions, a blank line between, in code point order of the ids. With no section on,
 * the prompt is byte for byte what it was.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCT } from "../product/index.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HEADING = "## Main Assistant Custom Instructions";
const ENV_KEYS = ["SAI_CONFIG_PATH", "SAI_WORKSPACE_CONFIG_PATH", "SAI_MUTABLE_CONFIG_PATH", "SAI_HARNESS_LAB_PROCESS"] as const;

let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const roots: string[] = [];

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  // The managed prompt ends with today's date: hold the clock so two renders compare byte for byte.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-02T09:00:00Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  (await import("../config/loader.js")).resetConfigForTests();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sai-instruction-sections-"));
  roots.push(root);
  return root;
}

/** A two-zone layout under a fresh root: each key a path below it, each value that shard. */
function layout(shards: Record<string, unknown>): { root: string; config: string; workspace: string } {
  const root = tempRoot();
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "workspace"), { recursive: true });
  for (const [path, shard] of Object.entries(shards)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `${JSON.stringify(shard, null, 2)}\n`, "utf8");
  }
  return { root, config: join(root, "config"), workspace: join(root, "workspace") };
}

/** One config file under a fresh root, which is also its workspace. */
function configFile(content: Record<string, unknown>): string {
  const root = tempRoot();
  const path = join(root, "starlingai.json");
  writeFileSync(path, JSON.stringify({ workspacePath: root, ...content }), "utf8");
  return path;
}

function rewrite(path: string, content: Record<string, unknown>): void {
  writeFileSync(path, JSON.stringify({ workspacePath: dirname(path), ...content }), "utf8");
}

/** The loader and the prompt builder, fresh, reading `config` (and the workspace tree on top). */
async function loadFrom(config: string, workspace?: string) {
  process.env["SAI_CONFIG_PATH"] = config;
  if (workspace) process.env["SAI_WORKSPACE_CONFIG_PATH"] = workspace;
  else delete process.env["SAI_WORKSPACE_CONFIG_PATH"];
  delete process.env["SAI_MUTABLE_CONFIG_PATH"];
  vi.resetModules();
  const loader = await import("../config/loader.js");
  loader.resetConfigForTests();
  const session = await import("../agent/session.js");
  /** The prompt as the config on disk renders it now. */
  const render = () => {
    loader.resetConfigForTests();
    return session.defaultSystemPrompt();
  };
  return { loader, render, splitOrchestrationModule: session.splitOrchestrationModule };
}

/** What the prompt holds under the custom-instructions heading; null without the heading. */
function instructionsOf(prompt: string): string | null {
  const start = prompt.indexOf(`${HEADING}\n`);
  if (start < 0) return null;
  const from = start + HEADING.length + 1;
  return prompt.slice(from, prompt.indexOf("\n\n## ", from));
}

function mainAssistant(value: Record<string, unknown>): Record<string, unknown> {
  return { agents: { mainAssistant: value } };
}

function sections(entries: Record<string, string>): { customInstructionSections: Record<string, { text: string }> } {
  return { customInstructionSections: Object.fromEntries(Object.entries(entries).map(([id, text]) => [id, { text }])) };
}

/**
 * `sai config build` itself (scripts/config-layout.mjs) on a copy of its scripts in `repo`: the
 * harness of config-build-output.test.ts. Its output is the file a Docker gateway reads.
 */
function runBuild(repo: string): { status: number | null; stderr: string } {
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const script of ["config-layout.mjs", "config-shards.mjs", "config-zones.mjs", "product.mjs"]) {
    copyFileSync(join(REPO_ROOT, "scripts", script), join(repo, "scripts", script));
  }
  if (existsSync(join(REPO_ROOT, "product.json"))) copyFileSync(join(REPO_ROOT, "product.json"), join(repo, "product.json"));
  const json5 = dirname(createRequire(join(REPO_ROOT, "scripts", "config-layout.mjs")).resolve("json5/package.json"));
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  symlinkSync(json5, join(repo, "node_modules", "json5"), process.platform === "win32" ? "junction" : "dir");
  const run = spawnSync(process.execPath, [join(repo, "scripts", "config-layout.mjs"), "build"], { cwd: repo, encoding: "utf8" });
  return { status: run.status, stderr: run.stderr };
}

describe("custom instruction sections in the main assistant's prompt", () => {
  it("follow customInstructions under the same heading, in code point order of their ids", async () => {
    const file = configFile(mainAssistant({
      customInstructions: "Answer in short paragraphs.",
      customInstructionSections: {
        "60-acme-tone": { text: "Use the client's own terms." },
        "10-sources": { text: "Name the source of every figure." },
        "60-acme_glossary": { text: "Define each abbreviation once." },
        "60-acme-citations": { text: "  Cite the file and the page.  " },
      },
    }));
    const { render } = await loadFrom(file);

    // "-" sorts before "_" by code point; a locale order that ignores punctuation would not.
    expect(instructionsOf(render())).toBe([
      "Answer in short paragraphs.",
      "Name the source of every figure.",
      "Cite the file and the page.",
      "Use the client's own terms.",
      "Define each abbreviation once.",
    ].join("\n\n"));
  });

  it("are listed sorted and trimmed, whatever order the keys come in, and none without the key", async () => {
    const { customInstructionSectionList, mainAssistantInstructionsBlock } = await import("../agent/custom-instruction-sections.js");
    // Integer-like keys come first in an object's own key order; the list still sorts by code point.
    const config = { agents: { mainAssistant: { customInstructionSections: {
      b: { text: "B" }, "9": { text: "nine" }, "10": { text: "ten" }, a_1: { text: "a underscore" }, "a-2": { text: " a dash " }, off: { text: "  " },
    } } } };
    expect(customInstructionSectionList(config)).toEqual([
      { id: "10", text: "ten" },
      { id: "9", text: "nine" },
      { id: "a-2", text: "a dash" },
      { id: "a_1", text: "a underscore" },
      { id: "b", text: "B" },
    ]);
    // A test double of the loader hands over a mainAssistant without the key.
    expect(customInstructionSectionList({ agents: { mainAssistant: {} } })).toEqual([]);
    expect(mainAssistantInstructionsBlock({ agents: { mainAssistant: {} } })).toBe("");
    expect(mainAssistantInstructionsBlock({ agents: { mainAssistant: { customInstructions: " Base. " } } })).toBe("Base.");
    expect(mainAssistantInstructionsBlock(config)).toBe("ten\n\nnine\n\na dash\n\na underscore\n\nB");
  });

  it("leave the prompt byte for byte as it was while no section is on", async () => {
    const base = { customInstructions: "Answer in short paragraphs." };
    const file = configFile(mainAssistant(base));
    const { render } = await loadFrom(file);
    const without = render();
    expect(without).toContain(`${HEADING}\nAnswer in short paragraphs.\n\n## `);

    rewrite(file, mainAssistant({ ...base, customInstructionSections: {} }));
    expect(render()).toBe(without);
    rewrite(file, mainAssistant({ ...base, ...sections({ "10-off": "", "20-off": "  \n\t " }) }));
    expect(render()).toBe(without);

    // One section on: its text after customInstructions, a blank line between, is the only change.
    rewrite(file, mainAssistant({ ...base, ...sections({ "10-on": "Cite the file." }) }));
    expect(render()).toBe(without.replace(`${HEADING}\nAnswer in short paragraphs.\n`, `${HEADING}\nAnswer in short paragraphs.\n\nCite the file.\n`));

    // Without customInstructions: no heading while no section is on; a section alone renders as
    // that text in customInstructions would.
    rewrite(file, mainAssistant({}));
    const bare = render();
    expect(bare).not.toContain(HEADING);
    rewrite(file, mainAssistant(sections({ "10-off": " " })));
    expect(render()).toBe(bare);
    rewrite(file, mainAssistant({ customInstructions: "Cite the file." }));
    const asInstructions = render();
    rewrite(file, mainAssistant(sections({ "10-on": "Cite the file." })));
    expect(render()).toBe(asInstructions);
  });

  it("stay in the lean base when the orchestration module is split off, and survive compaction", async () => {
    const file = configFile(mainAssistant({ customInstructions: "Answer in short paragraphs.", ...sections({ "60-acme-tone": "Use the client's own terms." }) }));
    const { render, splitOrchestrationModule } = await loadFrom(file);
    const prompt = render();
    const { leanBase, orchestrationModule } = splitOrchestrationModule(prompt);

    expect(orchestrationModule).toContain("## Swarm Rules");
    expect(leanBase).toContain(`${HEADING}\nAnswer in short paragraphs.\n\nUse the client's own terms.\n`);
    expect(orchestrationModule).not.toContain("Use the client's own terms.");
    const { compactBasePromptUnderPressure } = await import("../agent/turn-metrics.js");
    expect(instructionsOf(compactBasePromptUnderPressure(prompt))).toBe("Answer in short paragraphs.\n\nUse the client's own terms.");
  });
});

describe("custom instruction sections across shards", () => {
  it("add a fork's section next to upstream's, from a shard in either zone", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": mainAssistant({
        customInstructions: "Upstream rules.",
        ...sections({ "20-tone": "Upstream tone.", "10-sources": "Upstream sources." }),
      }),
      "config/gateway/60-acme-instructions.jsonc": mainAssistant(sections({ "60-acme-citations": "Fork citations." })),
      "workspace/agents/60-acme-instructions.jsonc": mainAssistant(sections({ "60-acme-glossary": "Fork glossary." })),
    });
    const { render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBe("Upstream rules.\n\nUpstream sources.\n\nUpstream tone.\n\nFork citations.\n\nFork glossary.");
  });

  it("take the text a later shard of the same zone gives an id", async () => {
    const paths = layout({
      "config/gateway/10-instructions.jsonc": mainAssistant(sections({ "30-format": "Earlier format." })),
      "config/gateway/60-acme-instructions.jsonc": mainAssistant(sections({ "30-format": "Fork format." })),
      "workspace/agents/00-platform.jsonc": mainAssistant(sections({ "10-tone": "Upstream tone.", "20-sources": "Upstream sources." })),
      "workspace/agents/60-acme-instructions.jsonc": mainAssistant(sections({ "10-tone": "Fork tone." })),
    });
    const { render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBe("Fork tone.\n\nUpstream sources.\n\nFork format.");
  });

  it("keep a workspace/ section's text against a config/ shard that gives its id, since workspace/ merges last", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": mainAssistant(sections({ "10-tone": "Upstream tone." })),
      // Numbered above upstream's range, and still merged before every workspace/ shard.
      "config/gateway/60-acme-instructions.jsonc": mainAssistant(sections({ "10-tone": "Fork tone." })),
    });
    const { render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBe("Upstream tone.");
  });

  it("drop one section by its path in configRemovals, which a fork replaces under its own id", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": mainAssistant(sections({ "10-tone": "Upstream tone.", "20-sources": "Upstream sources." })),
      "config/tooling/60-acme-tools.jsonc": {
        configRemovals: ["agents.mainAssistant.customInstructionSections.10-tone"],
        ...mainAssistant(sections({ "60-acme-tone": "Fork tone." })),
      },
    });
    const { render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBe("Upstream sources.\n\nFork tone.");
  });

  it("are removed only through the fork's one configRemovals list: a second list replaces the first", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": {
        subAgents: { pentest_coordinator: { description: "Runs sweeps." }, researcher: { description: "Gathers sources." } },
        ...mainAssistant(sections({ "10-tone": "Upstream tone." })),
      },
      "config/tooling/60-acme-tools.jsonc": { configRemovals: ["subAgents.pentest_coordinator"] },
      "workspace/agents/60-acme-instructions.jsonc": { configRemovals: ["agents.mainAssistant.customInstructionSections.10-tone"] },
    });
    const { loader, render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBeNull();
    // The workspace list merged last and replaced the tooling list: the agent it removed is back.
    expect(loader.getConfig().subAgents["pentest_coordinator"]?.description).toBe("Runs sweeps.");
  });

  it("are off with an empty text, which validates", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": mainAssistant(sections({ "10-tone": "Upstream tone.", "20-sources": "Upstream sources." })),
      "workspace/agents/60-acme-instructions.jsonc": mainAssistant(sections({ "10-tone": "   " })),
    });
    const { loader, render } = await loadFrom(paths.config, paths.workspace);

    expect(instructionsOf(render())).toBe("Upstream sources.");
    expect(loader.getConfig().agents.mainAssistant.customInstructionSections["10-tone"]).toEqual({ text: "" });
  });

  it("reach the file `sai config build` writes for a Docker gateway the same way", async () => {
    const paths = layout({
      "workspace/agents/00-platform.jsonc": mainAssistant({
        customInstructions: "Upstream rules.",
        ...sections({ "10-tone": "Upstream tone.", "20-sources": "Upstream sources." }),
      }),
      "config/tooling/60-acme-tools.jsonc": {
        configRemovals: ["agents.mainAssistant.customInstructionSections.10-tone"],
        ...mainAssistant(sections({ "60-acme-tone": "Fork tone.", "20-sources": "Loses to workspace/." })),
      },
    });
    // The built file is read on its own, so it names its workspace as a deployment's does.
    writeFileSync(join(paths.config, "10-workspace.jsonc"), JSON.stringify({ workspacePath: paths.workspace }), "utf8");
    const fromShards = instructionsOf((await loadFrom(paths.config, paths.workspace)).render());
    expect(fromShards).toBe("Upstream rules.\n\nUpstream sources.\n\nFork tone.");

    const build = runBuild(paths.root);
    expect(build.stderr).toBe("");
    expect(build.status).toBe(0);
    expect(instructionsOf((await loadFrom(join(paths.root, PRODUCT.configFileName))).render())).toBe(fromShards);
  });
});

describe("custom instruction section validation", () => {
  async function problemsOf(value: Record<string, unknown>): Promise<string[]> {
    const { ConfigSchema } = await import("../config/schema.js");
    const result = ConfigSchema.safeParse(mainAssistant(value));
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
  const rules = (count: number, text = "Rule.", prefix = "60-acme-") =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${String(index).padStart(2, "0")}`, text]));

  it("accepts sections up to the limits, and counts no section that is off", async () => {
    expect(await problemsOf(sections({ "60-acme-long": `  ${"x".repeat(8000)}\n` }))).toEqual([]);
    expect(await problemsOf(sections(rules(32)))).toEqual([]);
    expect(await problemsOf(sections({ "60-acme-a": "x".repeat(8000), "60-acme-b": "x".repeat(8000), "60-acme-c": "x".repeat(8000) }))).toEqual([]);
    expect(await problemsOf(sections({ ...rules(32), ...rules(3, "  ", "60-acme-off-"), "60-acme-off-big": " ".repeat(9000) }))).toEqual([]);
    // Not headings: a "#" inside a line, one not followed by a space or another "#", or indented.
    expect(await problemsOf(sections({ "60-acme-tags": "Tag it #urgent.\n#1 rule: ask first.\nUse C# for scripts.\n  ## indented is no heading line" }))).toEqual([]);
    // The id pattern's edges.
    expect(await problemsOf(sections({ "0": "Rule.", [`a${"b".repeat(63)}`]: "Rule.", "a-_9": "Rule." }))).toEqual([]);
  });

  it("refuses a section over 8000 characters, more than 32 sections, and more than 24000 characters in all", async () => {
    expect(await problemsOf(sections({ "60-acme-long": "x".repeat(8001) }))).toEqual([
      "agents.mainAssistant.customInstructionSections.60-acme-long.text: customInstructionSections.60-acme-long: the text has 8001 characters, more than the 8000 a section may hold",
    ]);
    expect(await problemsOf(sections({ ...rules(33), "60-acme-off": "" }))).toEqual([
      "agents.mainAssistant.customInstructionSections: customInstructionSections: 33 sections are on, more than the 32 allowed",
    ]);
    expect(await problemsOf(sections({ "60-acme-a": "x".repeat(8000), "60-acme-b": "x".repeat(8000), "60-acme-c": "x".repeat(8000), "60-acme-d": "y" }))).toEqual([
      "agents.mainAssistant.customInstructionSections: customInstructionSections: the sections that are on have 24001 characters together, more than the 24000 allowed",
    ]);
  });

  it("refuses a Markdown heading line and the markers the prompt is split at, naming the section and the line", async () => {
    expect(await problemsOf(sections({ "60-acme-tone": "Intro.\n## Tone\nBe brief." }))).toEqual([
      'agents.mainAssistant.customInstructionSections.60-acme-tone.text: customInstructionSections.60-acme-tone: line 2 is a Markdown heading ("## Tone"). A section may hold none: the system prompt is cut at its headings',
    ]);
    expect(await problemsOf(sections({ "60-acme-facts": "# Facts\r\nOne.\r\n###Detail\n#\tTabbed" }))).toEqual([
      'agents.mainAssistant.customInstructionSections.60-acme-facts.text: customInstructionSections.60-acme-facts: lines 1, 3, 4 are Markdown headings (the first: "# Facts"). A section may hold none: the system prompt is cut at its headings',
    ]);
    expect(await problemsOf(sections({ "60-acme-swarm": "Keep the ## Swarm Rules in mind." }))).toEqual([
      'agents.mainAssistant.customInstructionSections.60-acme-swarm.text: customInstructionSections.60-acme-swarm: holds "## Swarm Rules", a marker the system prompt is split at; write it without the "##"',
    ]);
    // Indented, so no heading line (the text is trimmed first, which would make a first line one).
    expect(await problemsOf(sections({ "60-acme-memory": "Rule one.\n  ## Proactive Memory" }))).toEqual([
      'agents.mainAssistant.customInstructionSections.60-acme-memory.text: customInstructionSections.60-acme-memory: holds "## Proactive Memory", a marker the system prompt is split at; write it without the "##"',
    ]);
  });

  it("refuses an id outside the pattern, and reports every problem at once", async () => {
    const tooLong = `a${"b".repeat(64)}`;
    expect(await problemsOf(sections({ Upper: "Rule.", "has.dot": "Rule.", "-lead": "Rule.", "has space": "", [tooLong]: "Rule.", "60-acme-tone": "## Tone" }))).toEqual([
      'agents.mainAssistant.customInstructionSections.Upper: customInstructionSections: "Upper" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)',
      'agents.mainAssistant.customInstructionSections.has.dot: customInstructionSections: "has.dot" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)',
      'agents.mainAssistant.customInstructionSections.-lead: customInstructionSections: "-lead" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)',
      'agents.mainAssistant.customInstructionSections.has space: customInstructionSections: "has space" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)',
      `agents.mainAssistant.customInstructionSections.${tooLong}: customInstructionSections: "${tooLong}" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)`,
      'agents.mainAssistant.customInstructionSections.60-acme-tone.text: customInstructionSections.60-acme-tone: line 1 is a Markdown heading ("## Tone"). A section may hold none: the system prompt is cut at its headings',
    ]);
  });

  it("fails the load with a message that names the section", async () => {
    const file = configFile(mainAssistant(sections({ "60-acme-tone": "Intro.\n## Tone\nBe brief." })));
    const { loader } = await loadFrom(file);

    expect(() => loader.loadConfig()).toThrow(/customInstructionSections\.60-acme-tone: line 2 is a Markdown heading/);
  });

  it("gives swarm_validate the same verdict, sections of both zones and a removal included", async () => {
    const agents = { subAgents: { researcher: { description: "Gathers sources.", systemPrompt: "Research.", tools: [] } } };
    const shards = {
      "workspace/agents/00-platform.jsonc": { ...agents, ...mainAssistant(sections({ "10-tone": "Upstream tone." })) },
      "config/tooling/60-acme-tools.jsonc": {
        configRemovals: ["agents.mainAssistant.customInstructionSections.10-tone"],
        ...mainAssistant(sections({ "60-acme-tone": "Fork tone." })),
      },
    };
    const { validateWorkspaceConfig } = await import("../config/validate-workspace.js");
    const fine = validateWorkspaceConfig(layout(shards).workspace, new Set());
    expect(fine.schemaErrors).toEqual([]);
    expect(fine.warnings.filter((warning) => warning.includes("configRemovals"))).toEqual([]);
    expect(fine.ok).toBe(true);

    const broken = validateWorkspaceConfig(layout({
      ...shards,
      "workspace/agents/60-acme-instructions.jsonc": mainAssistant(sections({ "60-acme-facts": "# Facts", "Bad.Id": "Rule." })),
    }).workspace, new Set());
    expect(broken.ok).toBe(false);
    expect(broken.schemaErrors).toEqual([
      'agents.mainAssistant.customInstructionSections.60-acme-facts.text: customInstructionSections.60-acme-facts: line 1 is a Markdown heading ("# Facts"). A section may hold none: the system prompt is cut at its headings',
      'agents.mainAssistant.customInstructionSections.Bad.Id: customInstructionSections: "Bad.Id" is not a valid section id (1 to 64 lowercase letters, digits, "-" or "_", the first a letter or digit)',
    ]);
  });
});

describe("custom instruction sections in the harness lab", () => {
  it("stay in a candidate arm, which replaces customInstructions only", async () => {
    process.env["SAI_HARNESS_LAB_PROCESS"] = "1";
    const file = configFile(mainAssistant({ customInstructions: "Base rule.", ...sections({ "60-acme-tone": "Section rule." }) }));
    const { loader } = await loadFrom(file);
    const { defaultSystemPrompt } = await import("../agent/session.js");
    expect(instructionsOf(defaultSystemPrompt())).toBe("Base rule.\n\nSection rule.");

    const restore = loader.applyLabPromptOverlay({ mainAssistantInstructions: "Candidate rule." });
    expect(instructionsOf(defaultSystemPrompt())).toBe("Candidate rule.\n\nSection rule.");
    restore();
    expect(instructionsOf(defaultSystemPrompt())).toBe("Base rule.\n\nSection rule.");
  });

  it("are part of a run's fingerprint, so a run going on after a section changed replays nothing", async () => {
    const { harnessFingerprint } = await import("../harness-lab/replay.js");
    const prompts = { main_assistant: "Base rule.", "@core": "1.0.0" };
    const withSection = harnessFingerprint(prompts, [{ id: "60-acme-tone", text: "Section rule." }]);

    // Without a section: the fingerprint of a run recorded before sections existed.
    expect(harnessFingerprint(prompts, [])).toBe(harnessFingerprint(prompts));
    expect(withSection).not.toBe(harnessFingerprint(prompts));
    expect(harnessFingerprint(prompts, [{ id: "60-acme-tone", text: "Section rule, edited." }])).not.toBe(withSection);
    expect(harnessFingerprint(prompts, [{ id: "60-acme-tone", text: "Section rule." }])).toBe(withSection);
  });
});
