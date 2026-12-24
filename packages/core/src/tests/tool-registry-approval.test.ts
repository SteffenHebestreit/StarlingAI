import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../tools/registry.js";

describe("tool registry approval enforcement", () => {
  beforeAll(async () => {
    await import("../tools/http-request.js");
    await import("../tools/git.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("fails closed when a per-call approval tool has no approval channel", async () => {
    const { executeTool } = await import("../tools/registry.js");

    const result = await executeTool("http_request", {
      url: "https://example.com/healthz",
    }, {
      sessionId: "approval-none",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Tool 'http_request' requires human approval but no approval channel is available");
  });

  it("returns a denial error when the approval callback rejects a privileged tool", async () => {
    const approvalCallback = vi.fn(async () => false);
    const { executeTool } = await import("../tools/registry.js");

    const result = await executeTool("http_request", {
      url: "https://example.com/healthz",
    }, {
      sessionId: "approval-denied",
      workspacePath: "/workspace",
      approvalCallback,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Tool 'http_request' execution denied by user\. /);
    expect(approvalCallback).toHaveBeenCalledWith("http_request", { url: "https://example.com/healthz" }, { humanInLoopStep: false, signal: expect.any(AbortSignal) });
  });

  // A declined switch_model was asked for again in 3 lab runs of 32 (a second approval card, then the
  // loop brake), and 7 replies told the user it cannot switch models at all; 0 and 0 with the text.
  // It has to come on both paths: the web chat rejects with "explicitly denied", others answer false.
  it.each([
    ["answers false", async () => false],
    ["rejects, as the web chat does", () => Promise.reject(new Error("Tool approval explicitly denied by user"))],
  ])("tells the model not to ask again when the approval %s", async (_how, decide) => {
    const { executeTool } = await import("../tools/registry.js");
    const result = await executeTool("http_request", { url: "https://example.com/healthz" }, {
      sessionId: "approval-declined-final",
      workspacePath: "/workspace",
      approvalCallback: vi.fn(decide),
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("denied by user");
    expect(result.error).toContain("Do not ask for it again in this turn or look for another way to do it: tell the user it was not done.");
  });

  it("enforces scene human-in-the-loop approval even for a read-only tool", async () => {
    const approvalCallback = vi.fn(async () => false);
    const { executeTool } = await import("../tools/registry.js");

    const result = await executeTool("git_status", {
      path: "packages/core",
    }, {
      sessionId: "approval-scene-gate",
      workspacePath: "/workspace",
      approvalCallback,
      humanInLoopSteps: ["git_status"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Tool 'git_status' execution denied by user\. /);
    expect(approvalCallback).toHaveBeenCalledWith("git_status", { path: "packages/core" }, { humanInLoopStep: true, signal: expect.any(AbortSignal) });
  });

  it("propagates a rejection from the approval callback (e.g. timeout) as the tool error", async () => {
    // rpc.ts rejects the approval promise on timeout rather than resolving false,
    // so the error message says "timed out" instead of "denied by user".
    // The try-catch in registry.ts must propagate the rejection message directly.
    const approvalCallback = vi.fn(() =>
      Promise.reject(new Error("Tool 'http_request' approval timed out (no response within 60 s)")),
    );
    const { executeTool } = await import("../tools/registry.js");

    const result = await executeTool("http_request", {
      url: "https://example.com/healthz",
    }, {
      sessionId: "approval-timeout",
      workspacePath: "/workspace",
      approvalCallback,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    expect(result.error).not.toContain("denied by user");
    // Nobody said no, so nothing says not to ask again.
    expect(result.error).not.toContain("Do not ask for it again");
  });

  // Session 2cb4f4db: a specialist waited five minutes for an approval nobody saw while its clocks ran
  // on, and the page asked whether to go on, as it "has been generating for 318s".
  it("holds the run's clocks while a person decides, and lets go when they have or the run stops", async () => {
    const { userInputBroker } = await import("../agent/user-input-broker.js");
    const { autoApprovingCallback, executeTool } = await import("../tools/registry.js");
    const held = () => userInputBroker.openHumanWaits().map((wait) => `${wait.reason}: ${wait.requesterSessionId}`);
    let decide!: (approved: boolean) => void;
    const asked = () => new Promise<boolean>((resolve) => { decide = resolve; });
    const run = (sessionId: string, extra: Record<string, unknown> = {}) => executeTool("http_request", { url: "https://example.com/healthz" }, {
      sessionId, workspacePath: "/workspace", approvalCallback: asked, ...extra,
    });

    const answered = run("sub:chat-1:document_editor:1");
    await vi.waitFor(() => expect(held()).toEqual(["person: sub:chat-1:document_editor:1"]));
    decide(false);
    expect((await answered).error).toContain("denied by user");
    expect(held()).toEqual([]);

    // An approval channel may answer long after the run that asked was stopped; the hold ends with the run.
    const stop = new AbortController();
    const stopped = run("sub:chat-1:document_editor:2", { signal: stop.signal });
    await vi.waitFor(() => expect(held()).toHaveLength(1));
    stop.abort();
    expect(held()).toEqual([]);
    decide(false);
    await stopped;

    // Nobody is waited for by a turn that approves its own calls.
    const waits = vi.fn();
    const off = userInputBroker.onHumanWait(waits);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    await run("chat-1", { approvalCallback: autoApprovingCallback() });
    off();
    expect(waits).not.toHaveBeenCalled();
  });

  // A yes from an approval channel can come long after the run was stopped, in whichever way it was.
  it.each([
    ["at once", { signal: true }],
    ["by its caller's request to wrap up", { windDownSignal: true }],
    ["gracefully, with its chat", {}],
  ])("tells the approval channel when the run is stopped %s, and runs nothing on an answer that comes after it", async (_how, by: { signal?: boolean; windDownSignal?: boolean }) => {
    const { autoApprovingCallback, executeTool } = await import("../tools/registry.js");
    const { longRunningGenerationManager } = await import("../agent/long-running-generation.js");
    const fetched = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetched);
    const stop = new AbortController();
    const told: Array<ApprovalRequest | undefined> = [];
    let decide!: (approved: boolean) => void;
    const card = (_tool: string, _args: Record<string, unknown>, request?: ApprovalRequest) => {
      told.push(request);
      return new Promise<boolean>((resolve) => { decide = resolve; });
    };
    const answeredAfterIt = async (approved: boolean) => {
      told.length = 0;
      longRunningGenerationManager.resetForTests();
      const run = new AbortController();
      const call = executeTool("http_request", { url: "https://example.com/healthz" }, {
        sessionId: "sub:approval-late:mail_agent:1", workspacePath: "/workspace", approvalCallback: card,
        ...(by.signal ? { signal: run.signal } : {}), ...(by.windDownSignal ? { windDownSignal: run.signal } : {}),
      });
      await vi.waitFor(() => expect(told).toEqual([{ humanInLoopStep: false, signal: expect.any(AbortSignal) as unknown }]));
      expect(told[0]!.signal!.aborted).toBe(false);
      if (by.signal || by.windDownSignal) run.abort();
      else longRunningGenerationManager.requestStop("approval-late", "user_cancel:mira", "mira");
      expect(told[0]!.signal!.aborted).toBe(true);
      decide(approved);
      return call;
    };
    // A channel that withdraws its request says no, which nobody did.
    for (const approved of [true, false]) {
      expect(await answeredAfterIt(approved)).toEqual({ success: false, output: "", error: "Tool 'http_request' approval was withdrawn: its run was stopped or had ended before the person decided" });
    }
    expect(fetched).not.toHaveBeenCalled();
    longRunningGenerationManager.resetForTests();
    told.length = 0;

    // A turn that approves by itself hands the person what a scene's step asks, and the stop with it.
    void autoApprovingCallback(card)("http_request", {}, { humanInLoopStep: true, signal: stop.signal });
    expect(told).toEqual([{ humanInLoopStep: true, signal: stop.signal }]);
  });

  it("says that an approval was withdrawn, not that anybody declined it, when the run was stopped", async () => {
    const { executeTool } = await import("../tools/registry.js");
    const error = "Tool 'http_request' approval was withdrawn: its run was stopped or had ended before the person decided";
    const result = await executeTool("http_request", { url: "https://example.com/healthz" }, {
      sessionId: "approval-withdrawn", workspacePath: "/workspace", approvalCallback: () => Promise.reject(new Error(error)),
    });
    expect(result).toEqual({ success: false, output: "", error });
  });

  // Regression: audit session 5b7a67ba (May 2026).  run_workflow called
  // resolveJobSteps which threw "Job step references unknown scene: X" when
  // the scene was missing.  executeTool didn't catch handler exceptions —
  // the throw propagated out of the tool dispatcher in agent/runtime.ts,
  // the turn died silently, and the audit pipeline never logged
  // tool_call_failed (only the leading tool_call_requested).  Now the
  // executor catches all handler throws and returns a normal failure
  // ToolResult so the runtime can react and the audit can record it.
  it("catches handler exceptions and returns a failure ToolResult", async () => {
    const { executeTool, registerTool, unregisterTool, getTool } = await import("../tools/registry.js");

    // Use an allow-listed tool name so registerTool's tier check passes.
    // share_finding is tier 0 and safe to overwrite for the duration of
    // this test — the original handler is restored in finally.
    const toolName = "share_finding";
    const original = getTool(toolName);
    registerTool({
      name: toolName,
      description: "Test override that throws synchronously to verify executeTool catches it.",
      parameters: {},
      async execute() {
        throw new Error("simulated handler failure");
      },
    });
    try {
      const result = await executeTool(toolName, {}, {
        sessionId: "exec-catch",
        workspacePath: "/workspace",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("threw an exception");
      expect(result.error).toContain("simulated handler failure");
    } finally {
      if (original) {
        registerTool(original);
      } else {
        unregisterTool(toolName);
      }
    }
  });
});