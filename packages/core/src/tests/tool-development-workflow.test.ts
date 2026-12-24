import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "../tools/registry.js";

async function flushAsyncPersistence(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("tool development workflow", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-tooldev-"));
    process.env["SAI_DATA_DIR"] = tempDir;
    process.env["HOME"] = tempDir;
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    writeFileSync(process.env["SAI_CONFIG_PATH"], JSON.stringify({
      // Point the workspace at the writable temp dir. The default "/workspace"
      // is creatable on Windows (C:\workspace) but NOT on Linux CI (root-owned
      // /), so deployApprovedTool's mkdir under workspacePath/tools threw EACCES
      // and the deploy test failed only in CI.
      workspacePath: tempDir,
      toolDevelopment: {
        enabled: true,
        requireApproval: true,
      },
    }), "utf-8");
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env["SAI_DATA_DIR"];
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("deploys an approved tool immediately without rebuild", async () => {
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();
    await import("../tools/tool-develop.js");

    const { executeTool, getTool } = await import("../tools/registry.js");
    const { createToolDevSession, updateCode, recordTestResults, getToolDevSession } = await import("../agent/tool-dev-session.js");

    const session = createToolDevSession({
      toolName: "csv_to_json",
      description: "Convert CSV text into JSON rows",
      parametersSchema: {
        type: "object",
        properties: {
          input: { type: "string" },
        },
        required: ["input"],
      },
      sessionId: "sess-approve",
    });

    updateCode(session.id, "async function execute(args) { return JSON.stringify({ ok: true, input: args.input ?? null }); }");
    recordTestResults(session.id, [
      {
        input: { input: "a,b" },
        actualOutput: '{"ok":true}',
        passed: true,
        durationMs: 5,
      },
    ]);

    const approvalCallback = vi.fn(async () => true);
    const result = await executeTool("tool_dev_submit", { sessionId: session.id }, {
      sessionId: "sess-approve",
      workspacePath: tempDir,
      approvalCallback,
    });

    expect(result.success).toBe(true);
    expect(result.metadata?.["status"]).toBe("approved");
    expect(approvalCallback).toHaveBeenCalledWith(
      "tool_dev_submit",
      expect.objectContaining({
        sessionId: session.id,
        dynamicToolName: "selfdev__csv_to_json",
        toolName: "csv_to_json",
      }),
      { humanInLoopStep: false, signal: expect.any(AbortSignal) },
    );
    expect(getTool("selfdev__csv_to_json")).toBeDefined();
    expect(getToolDevSession(session.id)?.status).toBe("approved");
  });

  it("marks denied submissions as rejected and keeps the tool out of the registry", async () => {
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();
    await import("../tools/tool-develop.js");

    const { executeTool, getTool } = await import("../tools/registry.js");
    const { createToolDevSession, updateCode, recordTestResults, getToolDevSession } = await import("../agent/tool-dev-session.js");

    const session = createToolDevSession({
      toolName: "html_to_markdown",
      description: "Transform simple HTML into markdown",
      parametersSchema: {
        type: "object",
        properties: {
          html: { type: "string" },
        },
        required: ["html"],
      },
      sessionId: "sess-deny",
    });

    updateCode(session.id, "async function execute(args) { return String(args.html ?? ''); }");
    recordTestResults(session.id, [
      {
        input: { html: "<b>x</b>" },
        actualOutput: "x",
        passed: true,
        durationMs: 4,
      },
    ]);

    const approvalCallback = vi.fn(async () => false);
    const result = await executeTool("tool_dev_submit", { sessionId: session.id }, {
      sessionId: "sess-deny",
      workspacePath: tempDir,
      approvalCallback,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("denied");
    expect(getTool("selfdev__html_to_markdown")).toBeUndefined();
    expect(getToolDevSession(session.id)?.status).toBe("rejected");
  });

  /** A tested tool of its own dev session, driven by a recorded gap. */
  async function testedTool(toolName: string) {
    writeFileSync(process.env["SAI_CONFIG_PATH"]!, JSON.stringify({
      workspacePath: tempDir,
      toolDevelopment: { enabled: true, requireApproval: true },
      selfImprovement: { enabled: true, minFailuresBeforeProposal: 20 },
    }), "utf-8");
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();
    await import("../tools/tool-develop.js");
    const { executeTool, getTool } = await import("../tools/registry.js");
    const { createToolDevSession, updateCode, recordTestResults, getToolDevSession } = await import("../agent/tool-dev-session.js");
    const { recordCapabilityGap } = await import("../agent/self-improve.js");
    const session = createToolDevSession({ toolName, description: "Reverse a text", parametersSchema: { type: "object", properties: {} }, sessionId: "sess-open-again" });
    updateCode(session.id, "async function execute(args) { return String(args.text ?? ''); }");
    recordTestResults(session.id, [{ input: { text: "ab" }, actualOutput: "ba", passed: true, durationMs: 3 }]);
    const gap = await recordCapabilityGap({ description: "reverse a text", sessionId: "sess-open-again" });
    gap.devSessionId = session.id;
    const submit = (approvalCallback: (...asked: unknown[]) => Promise<boolean>, signal?: AbortSignal) => executeTool("tool_dev_submit", { sessionId: session.id }, {
      sessionId: "sess-open-again", workspacePath: tempDir, approvalCallback, ...(signal ? { signal } : {}),
    });
    return { submit, gap, status: () => getToolDevSession(session.id)?.status, deployed: () => getTool(`selfdev__${toolName}`) !== undefined };
  }

  // Left as submitted, the session read "waiting for human review" from then on, with nothing to review.
  it.each([
    ["ran out", "Tool 'tool_dev_submit' approval timed out (no response within 5 min)"],
    ["was withdrawn with its run", "Tool 'tool_dev_submit' approval was withdrawn: its run was stopped or had ended before the person decided"],
  ])("opens the session again when its approval %s, and takes it anew", async (_how, message) => {
    const { submit, gap, status, deployed } = await testedTool("text_reverse");
    const stop = new AbortController();
    const asked = vi.fn((...[, , request]: unknown[]) => {
      stop.abort();
      return Promise.reject(new Error((request as ApprovalRequest).signal!.aborted ? message : "not told of the stop"));
    });
    const result = await submit(asked, stop.signal);
    expect(asked).toHaveBeenCalledWith("tool_dev_submit", expect.anything(), { humanInLoopStep: false, signal: expect.any(AbortSignal) });
    expect(result).toMatchObject({
      success: false,
      error: `${message}. selfdev__text_reverse is not deployed. Its dev session is open again: it can be changed, tested and submitted anew.`,
      metadata: { toolName: "text_reverse", status: "testing" },
    });
    expect([status(), gap.status, deployed()]).toEqual(["testing", "developing", false]);

    expect((await submit(async () => true)).success).toBe(true);
    expect([status(), deployed()]).toEqual(["approved", true]);
  });

  it("opens it again when the person wants the tool changed first, and does not count that as a failure", async () => {
    const { submit, status, deployed } = await testedTool("text_reverse");
    const { WANTED_DIFFERENTLY_METADATA, WantedDifferently } = await import("../guardrails/spoken-approval.js");
    const result = await submit(() => Promise.reject(new WantedDifferently()));
    expect(result.success).toBe(false);
    expect(result.metadata).toMatchObject({ status: "testing", ...WANTED_DIFFERENTLY_METADATA });
    expect([status(), deployed()]).toEqual(["testing", false]);
  });

  it("rejects it when the person declines on the web's card, which says so with an error", async () => {
    const { submit, gap, status, deployed } = await testedTool("text_reverse");
    const result = await submit(() => Promise.reject(new Error("Tool approval explicitly denied by user")));
    expect(result.success).toBe(false);
    expect(result.error).toContain("denied");
    expect([status(), gap.status, deployed()]).toEqual(["rejected", "rejected", false]);
  });

  it("persists tool dev sessions via in-memory fallback when Redis is unavailable", async () => {
    delete process.env["REDIS_URL"];

    const { createToolDevSession } = await import("../agent/tool-dev-session.js");
    const { ephemeralQuery, ephemeralGet } = await import("../runtime/ephemeral-store/index.js");

    const session = createToolDevSession({
      toolName: "fallback_probe",
      description: "Check fallback persistence",
      parametersSchema: { type: "object", properties: {} },
      sessionId: "sess-fallback",
    });

    await flushAsyncPersistence();

    const queried = await ephemeralQuery({ namespace: "dev-session-lease", sessionId: "sess-fallback", limit: 10 });
    expect(queried.some((entry) => entry.key === session.id)).toBe(true);

    const loaded = await ephemeralGet("dev-session-lease", session.id);
    expect(loaded?.sessionId).toBe("sess-fallback");
    expect(loaded?.agentName).toBeUndefined();
  });
});

describe("tool-dev warden", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-tooldev-warden-"));
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    writeFileSync(process.env["SAI_CONFIG_PATH"], JSON.stringify({
      toolDevelopment: {
        enabled: true,
      },
    }), "utf-8");
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("does not terminate a dev session solely because iteration count is high", async () => {
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();

    const { createToolDevSession, updateCode, recordActivity, getToolDevSession } = await import("../agent/tool-dev-session.js");
    const { checkSession } = await import("../agent/tool-dev-warden.js");

    const session = createToolDevSession({
      toolName: "deep_refactor",
      description: "Long-running refactor helper",
      parametersSchema: { type: "object", properties: {} },
      sessionId: "sess-warden",
    });

    updateCode(session.id, "async function execute() { return 'ok'; }");
    for (let i = 0; i < 150; i++) {
      recordActivity(session.id);
    }

    checkSession(session.id);

    expect(getToolDevSession(session.id)?.status).toBe("developing");
  });
});