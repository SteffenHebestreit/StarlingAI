import { describe, expect, it, vi } from "vitest";
import { NO_ANSWER_OUTPUT, unattendedInputCallback } from "../tools/ask-user.js";
import { getTool } from "../tools/registry.js";
import { DELEGATION_WAIT_TOOL_NAMES, STATE_DEPENDENT_TOOL_NAMES } from "../agent/turn-tool-contribution.js";
import { trackHumanWaits } from "../agent/user-input-broker.js";
import { longRunningGenerationManager } from "../agent/long-running-generation.js";

describe("ask_user — a question is not a pure function of its arguments", () => {
  it("names the no-answer condition instead of returning an empty output", async () => {
    // The gateway resolves a timed-out prompt with "".
    const result = await getTool("ask_user")!.execute({ question: "Which region?" }, { sessionId: "sess-ask", inputCallback: async () => "" } as never);
    expect(result.success).toBe(true);
    expect(result.output).toBe(NO_ANSWER_OUTPUT);
    expect(result.output.length).toBeGreaterThan(40);
  });

  it("returns the user's answer untouched when one arrives", async () => {
    const result = await getTool("ask_user")!.execute({ question: "Which region?" }, { sessionId: "sess-ask", inputCallback: async () => "Bavaria" } as never);
    expect(result.output).toBe("Bavaria");
  });

  it("answers itself when the run is unattended", async () => {
    expect((await unattendedInputCallback()).length).toBeGreaterThan(40);
  });

  it("holds the model's wait between 10 s and 15 min, and holds the run clocks while the person answers", async () => {
    const tracker = trackHumanWaits("sess-ask");
    const seen: Array<{ timeoutMs?: number; waiting: boolean }> = [];
    const inputCallback = async (_question: string, _choices?: string[], timeoutMs?: number) => {
      seen.push({ timeoutMs, waiting: tracker.isWaiting() });
      return "yes";
    };
    await getTool("ask_user")!.execute({ question: "Go?", timeoutMs: 5 }, { sessionId: "sess-ask", inputCallback } as never);
    await getTool("ask_user")!.execute({ question: "Go?", timeoutMs: 7_200_000 }, { sessionId: "sess-ask", inputCallback } as never);
    expect(seen).toEqual([{ timeoutMs: 10_000, waiting: true }, { timeoutMs: 900_000, waiting: true }]);
    expect(tracker.isWaiting()).toBe(false);
    tracker.dispose();
  });

  it.each(["turn is stopped", "chat is stopped gracefully", "caller asks it to wrap up"])("stops holding the run clocks the moment its %s, though the question may linger", async (how) => {
    // Review #17: a question left open by a stopped turn held — and was then credited to — the
    // clocks of the next turn on the same chat.
    const run = "sub:sess-ask-stop:mail_agent:1";
    const tracker = trackHumanWaits(run);
    const [stop, wrapUp] = [new AbortController(), new AbortController()];
    let answer!: (text: string) => void;
    const inputCallback = vi.fn((_question: string, _choices?: string[], _timeoutMs?: number, _signal?: AbortSignal) => new Promise<string>((resolve) => { answer = resolve; }));
    const asked = getTool("ask_user")!.execute({ question: "Go?" }, { sessionId: run, inputCallback, signal: stop.signal, windDownSignal: wrapUp.signal } as never);
    expect(tracker.isWaiting()).toBe(true);
    // The surface that shows the question is told of the stop, to take it down.
    const stopped = inputCallback.mock.calls[0]![3]!;
    expect(stopped.aborted).toBe(false);
    if (how === "turn is stopped") stop.abort();
    else if (how === "caller asks it to wrap up") wrapUp.abort();
    else longRunningGenerationManager.requestStop("sess-ask-stop", "user_cancel:mira", "mira");
    expect(stopped.aborted).toBe(true);
    expect(tracker.isWaiting()).toBe(false);
    answer("");
    await asked;
    tracker.dispose();
    longRunningGenerationManager.resetForTests();
  });

  it("holds request_human_assist's model-chosen wait to the same bounds, since every clock holds for it", async () => {
    // Review #29: any positive number went through, and a page the browser agent read could ask
    // for days of held clocks.
    await import("../tools/browser-assist.js");
    const { browserSessionManager } = await import("../agent/browser-session.js");
    const seen: Array<number | undefined> = [];
    const enabled = vi.spyOn(browserSessionManager, "isEnabled").mockReturnValue(true);
    const assist = vi.spyOn(browserSessionManager, "requestAssist").mockImplementation(async (_id, _reason, opts) => {
      seen.push(opts?.timeoutMs);
      return "resolved";
    });
    try {
      for (const timeoutMs of [2_000_000_000, 5, undefined]) {
        await getTool("request_human_assist")!.execute(
          { reason: "Solve the reCAPTCHA on the login form.", ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
          { sessionId: "sub:sess-assist:browser_agent:1" } as never,
        );
      }
    } finally {
      assist.mockRestore();
      enabled.mockRestore();
    }
    expect(seen).toEqual([900_000, 10_000, 900_000]);
  });

  it("tells whoever has none of the dashboard's pages before them that a browser needs a hand, and later that nobody came", async () => {
    await import("../tools/browser-assist.js");
    const { browserSessionManager } = await import("../agent/browser-session.js");
    const { listRecentNotifications, publishNotification, resetNotificationsForTests } = await import("../runtime/notifications.js");
    resetNotificationsForTests();
    const enabled = vi.spyOn(browserSessionManager, "isEnabled").mockReturnValue(true);
    const told = (): unknown[] => listRecentNotifications().map(({ id, title, message, sessionId, targetPath, owner }) => ({ id, title, message, sessionId, targetPath, owner }));
    let whileItWaits: unknown[] = [];
    let waits = "";
    let ends: "resolved" | "timeout" | "stopped" = "resolved";
    const assist = vi.spyOn(browserSessionManager, "requestAssist").mockImplementation(async (id) => { waits = id; whileItWaits = told(); return ends; });
    const owner = { userId: "mira", account: "acc-1" };
    const ask = (args: Record<string, unknown>, more: Record<string, unknown> = {}) => getTool("request_human_assist")!.execute(args, { sessionId: "sub:workflow:sess-hand:apply:1:browser_agent:2", ...more } as never);
    try {
      await ask({ reason: "Solve the captcha.", page: "https://example.org/login" }, { userId: "mira", identity: owner });
      // No page of its own: the figure opens the stage for it (packages/web/src/companion/useCompanion.ts).
      // By its session the page knows it as well (packages/web/src/companion/told.ts).
      const first = { id: `browser-assist:${waits}`, title: "The browser needs you", message: "https://example.org/login: Solve the captcha.", sessionId: "sess-hand", targetPath: undefined, owner };
      expect(whileItWaits).toEqual([first]);
      expect(told(), "helped: whoever comes now is told nothing any more").toEqual([]);

      // Whatever else there is to tell stays.
      const other = publishNotification({ title: "Done", message: "The report is ready." });
      ends = "stopped";
      await ask({ reason: "Sign in." });
      expect(whileItWaits).toEqual([expect.objectContaining({ message: "Sign in.", owner: undefined }), expect.objectContaining({ id: other.id })]);
      expect(told()).toEqual([expect.objectContaining({ id: other.id })]);

      resetNotificationsForTests();
      ends = "timeout";
      expect(await ask({ reason: "Solve the captcha." }, { userId: "mira", identity: owner })).toMatchObject({ success: false });
      // One word about it, and the page puts it in the place of the first.
      expect(told()).toEqual([{ ...first, id: `browser-assist:${waits}`, title: "The browser no longer waits for you", message: "Nobody came in time. Solve the captcha." }]);
    } finally {
      assist.mockRestore();
      enabled.mockRestore();
      resetNotificationsForTests();
    }
  });

  it("is exempt from the identical-arguments cache and from the turn budget while it waits", () => {
    expect(STATE_DEPENDENT_TOOL_NAMES.has("ask_user")).toBe(true);
    expect(DELEGATION_WAIT_TOOL_NAMES.has("ask_user")).toBe(true);
    expect(STATE_DEPENDENT_TOOL_NAMES.has("request_human_assist")).toBe(true);
    expect(DELEGATION_WAIT_TOOL_NAMES.has("request_human_assist")).toBe(true);
  });
});
