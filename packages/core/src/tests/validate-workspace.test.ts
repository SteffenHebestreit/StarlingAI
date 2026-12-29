import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateWorkspaceConfig, resolveConfigRoot } from "../config/validate-workspace.js";

/**
 * Builds a minimal two-zone repo (config/ + workspace/) under a temp dir and
 * returns the workspace path an agent would run with (the workspace/ subdir).
 */
function buildRepo(shards: {
  providers?: unknown;
  subAgents?: Record<string, unknown>;
  scenes?: Record<string, unknown>;
  jobs?: Record<string, unknown>;
  extraConfig?: Record<string, unknown>;
}): { repoRoot: string; workspacePath: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), "starlingai-validate-"));
  mkdirSync(join(repoRoot, "config", "providers"), { recursive: true });
  mkdirSync(join(repoRoot, "workspace", "agents"), { recursive: true });
  mkdirSync(join(repoRoot, "workspace", "scenes"), { recursive: true });
  mkdirSync(join(repoRoot, "workspace", "jobs"), { recursive: true });

  // A minimal provider block so the schema has its required-ish surface satisfied.
  writeFileSync(
    join(repoRoot, "config", "providers", "10-providers.jsonc"),
    JSON.stringify({ providers: shards.providers ?? { lmstudio: { baseUrl: "http://x/v1" } } }),
  );
  if (shards.extraConfig) {
    writeFileSync(join(repoRoot, "config", "providers", "20-extra.jsonc"), JSON.stringify(shards.extraConfig));
  }
  if (shards.subAgents) {
    writeFileSync(join(repoRoot, "workspace", "agents", "20-subagents.jsonc"), JSON.stringify({ subAgents: shards.subAgents }));
  }
  if (shards.scenes) {
    writeFileSync(join(repoRoot, "workspace", "scenes", "10-scenes.jsonc"), JSON.stringify({ scenes: shards.scenes }));
  }
  if (shards.jobs) {
    writeFileSync(join(repoRoot, "workspace", "jobs", "10-jobs.jsonc"), JSON.stringify({ jobs: shards.jobs }));
  }
  return { repoRoot, workspacePath: join(repoRoot, "workspace") };
}

const AGENT = { description: "x", systemPrompt: "y", tools: ["read_file"] };
const KNOWN_TOOLS = new Set(["read_file", "write_file"]);

describe("validateWorkspaceConfig", () => {
  let cleanup: string[] = [];
  beforeEach(() => { cleanup = []; });
  afterEach(() => { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); });

  it("passes a coherent scene/job/agent set", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { daily: { description: "d", task: "t", allowedAgents: ["researcher"] } },
      jobs: { nightly: { description: "d", steps: [{ scene: "daily" }] } },
    });
    cleanup.push(repoRoot);

    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(true);
    expect(result.summary).toEqual({ subAgents: 1, scenes: 1, jobs: 1 });
    expect(result.referenceErrors).toEqual([]);
  });

  it("flags a scene that references an unknown agent", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { daily: { description: "d", task: "t", allowedAgents: ["ghost_agent"] } },
    });
    cleanup.push(repoRoot);

    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(false);
    expect(result.referenceErrors.some((e) => e.includes("ghost_agent") && e.includes("daily"))).toBe(true);
  });

  it("flags a job step that references an unknown scene", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { daily: { description: "d", task: "t", allowedAgents: ["researcher"] } },
      jobs: { nightly: { description: "d", steps: [{ scene: "missing_scene" }] } },
    });
    cleanup.push(repoRoot);

    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(false);
    expect(result.referenceErrors.some((e) => e.includes("missing_scene") && e.includes("nightly"))).toBe(true);
  });

  it("warns (does not fail) on an unregistered tool grant", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: { description: "x", systemPrompt: "y", tools: ["selfdev__future_tool"] } },
    });
    cleanup.push(repoRoot);

    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes("selfdev__future_tool"))).toBe(true);
  });

  it("reports a JSON syntax error in a shard", () => {
    const { repoRoot, workspacePath } = buildRepo({ subAgents: { researcher: AGENT } });
    cleanup.push(repoRoot);
    writeFileSync(join(repoRoot, "workspace", "scenes", "10-scenes.jsonc"), "{ \"scenes\": { broken ");

    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(false);
    expect(result.parseErrors.length).toBeGreaterThan(0);
    expect(result.parseErrors[0]).toContain("scenes/10-scenes.jsonc");
  });

  it("resolves the repo root from a workspace/ subdir path", () => {
    const { repoRoot, workspacePath } = buildRepo({ subAgents: { researcher: AGENT } });
    cleanup.push(repoRoot);
    expect(resolveConfigRoot(workspacePath)).toBe(repoRoot);
  });

  it("validates a container-style mount (workspace contents at the path root, no config/)", () => {
    // Mirrors agent/container-runner.ts: only the workspace dir is mounted, so
    // agents/scenes/jobs sit directly under workspacePath with no sibling config/.
    const dir = mkdtempSync(join(tmpdir(), "starlingai-validate-ctr-"));
    cleanup.push(dir);
    mkdirSync(join(dir, "agents"), { recursive: true });
    mkdirSync(join(dir, "scenes"), { recursive: true });
    mkdirSync(join(dir, "jobs"), { recursive: true });
    writeFileSync(join(dir, "agents", "20-subagents.jsonc"), JSON.stringify({ subAgents: { researcher: AGENT } }));
    writeFileSync(join(dir, "scenes", "10-scenes.jsonc"), JSON.stringify({ scenes: { daily: { description: "d", task: "t", allowedAgents: ["ghost"] } } }));
    writeFileSync(join(dir, "jobs", "10-jobs.jsonc"), JSON.stringify({ jobs: { nightly: { description: "d", steps: [{ scene: "daily" }] } } }));

    const result = validateWorkspaceConfig(dir, KNOWN_TOOLS);
    // Found the shards despite the flat mount, and caught the bad agent ref.
    expect(result.summary).toEqual({ subAgents: 1, scenes: 1, jobs: 1 });
    expect(result.ok).toBe(false);
    expect(result.referenceErrors.some((e) => e.includes("ghost"))).toBe(true);
  });

  it("fails loud (not a silent empty pass) when no shards are found", () => {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-validate-empty-"));
    cleanup.push(dir);

    const result = validateWorkspaceConfig(dir, KNOWN_TOOLS);
    expect(result.ok).toBe(false);
    expect(result.summary).toEqual({ subAgents: 0, scenes: 0, jobs: 0 });
    expect(result.referenceErrors.some((e) => e.includes("No agent, scene, or job definitions"))).toBe(true);
  });
});

describe("validateWorkspaceConfig: approval gates and workflow wiring", () => {
  let cleanup: string[] = [];
  beforeEach(() => { cleanup = []; });
  afterEach(() => { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); });

  it("warns about a humanInLoopSteps entry that names no registered tool, and refuses nothing over it", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { brief: { description: "d", task: "t", allowedAgents: ["researcher"], humanInLoopSteps: ["write_file", "approve_letter"] } },
    });
    cleanup.push(repoRoot);
    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    // No error: a save of any other entry would be refused, and the tool's MCP server may only be down.
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      'scene "brief".humanInLoopSteps names "approve_letter", which is no registered tool: unless a tool of that name is added later, this approval gate never fires',
    ]);
  });

  it("only warns about a gate on a tool that config disables", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { brief: { description: "d", task: "t", allowedAgents: ["researcher"], humanInLoopSteps: ["serve_app"] } },
      extraConfig: { tools: { disabledTools: ["serve_app"] } },
    });
    cleanup.push(repoRoot);
    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.referenceErrors).toEqual([]);
    expect(result.warnings.some((w) => w.includes('"serve_app", which config disables'))).toBe(true);
  });

  it("warns about an approvalChannel that approvalChannels does not define, and passes a defined one", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: {
        brief: { description: "d", task: "t", allowedAgents: ["researcher"], humanInLoopSteps: ["write_file"], approvalChannel: "reviewers" },
        memo: { description: "d", task: "t", allowedAgents: ["researcher"], humanInLoopSteps: ["write_file"], approvalChannel: "nobody" },
      },
      extraConfig: { approvalChannels: { reviewers: { type: "sync_webhook", url: "https://approvals.example.org/ask" } } },
    });
    cleanup.push(repoRoot);
    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      'scene "memo".approvalChannel names "nobody", which approvalChannels does not define: the calls it gates are refused',
    ]);
  });

  it("warns about a cron trigger without a time zone, and about placeholders a job run cannot fill", () => {
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: {
        digest: { description: "d", task: "Digest for {{team}} in {{language|German}} since {{since}}, titled like {{example}}", allowedAgents: ["researcher"], params: { team: { description: "t" }, since: { description: "s", default: "yesterday" } } },
      },
      jobs: {
        morning: {
          description: "d",
          params: { office: { description: "o", default: "Berlin" }, room: { description: "given by each run" } },
          steps: [{ scene: "digest", params: { team: "{{office}} {{room}} {{floor}}" } }],
          triggers: [{ type: "cron", expression: "0 7 * * 1-5" }, { type: "cron", expression: "0 9 * * 6", timeZone: "Europe/Berlin" }],
        },
        evening: { description: "d", steps: [{ scene: "digest" }] },
      },
    });
    cleanup.push(repoRoot);
    const result = validateWorkspaceConfig(workspacePath, KNOWN_TOOLS);
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('job "morning": cron trigger "0 7 * * 1-5" has no timeZone, so it runs on UTC');
    expect(result.warnings.some((w) => w.includes('"0 9 * * 6"'))).toBe(false);
    // {{floor}} in a step param: no job param, no trigger param. {{room}} is one the run brings.
    expect(result.warnings.filter((w) => w.includes(".params.team"))).toEqual([
      'job "morning".steps[0].params.team uses {{floor}}, which the job neither declares as a param nor gets from a trigger: it stays literal',
    ]);
    // evening's step gives no {{team}}; {{language}} has an inline default, {{since}} a scene default, and
    // {{example}} is no param of the scene: its task writes about it.
    expect(result.warnings).toContain('job "evening".steps[0] runs scene "digest", whose task uses {{team}}, which neither the scene\'s param defaults nor the step\'s params fill: it stays literal');
    expect(result.warnings.filter((w) => /\{\{(?:language|since|example)\}\}/.test(w))).toEqual([]);
    expect(result.warnings.filter((w) => w.startsWith('job "morning".steps[0] runs scene'))).toEqual([]);
  });

  it("knows what a channel message fills, and leaves a cron trigger that is switched off alone", () => {
    const job = (trigger: Record<string, unknown>) => ({
      description: "d",
      steps: [{ scene: "digest", params: { team: "{{subject}} {{message}} {{sender_id}} {{floor}}" } }],
      triggers: [{ type: "channel", pattern: "/digest", captureRemainderAs: "subject", ...trigger }, { type: "cron", expression: "0 7 * * *", enabled: false }],
    });
    const { repoRoot, workspacePath } = buildRepo({
      subAgents: { researcher: AGENT },
      scenes: { digest: { description: "d", task: "Digest for {{team}}", allowedAgents: ["researcher"], params: { team: { description: "t" } } } },
      jobs: { strict: job({ parseParams: false }), open: job({}) },
    });
    cleanup.push(repoRoot);
    // `open` takes name=value from its sender, so nobody can say {{floor}} stays empty.
    expect(validateWorkspaceConfig(workspacePath, KNOWN_TOOLS).warnings.filter((w) => w.startsWith("job "))).toEqual([
      'job "strict".steps[0].params.team uses {{floor}}, which the job neither declares as a param nor gets from a trigger: it stays literal',
    ]);
  });
});
