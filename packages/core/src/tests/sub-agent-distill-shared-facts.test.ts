import { describe, expect, it, vi } from "vitest";
import { distillFindingForSharedFacts } from "../agent/sub-agent.js";
import type { ChatProvider, LLMMessage } from "../providers/lmstudio.js";

/**
 * Auto-share distillation (user request, May 2026). Instead of storing the heuristic
 * extract of a large tool result verbatim, hand the agent's OBJECTIVE plus the raw
 * found content to a one-shot model pass that keeps only the objective-relevant
 * facts/URLs. This minimizes noise in shared facts and shrinks the context the final
 * synthesis must read. The pass must surface what it found, signal "" when nothing was
 * relevant (so the caller skips the share), and return null on failure (so the caller
 * keeps the heuristic extract — never drops evidence).
 */
const fakeProvider = (impl: () => Promise<{ content: string }> | { content: string }): ChatProvider => ({
  complete: vi.fn(async (_messages: LLMMessage[]) => {
    const r = await impl();
    return { content: r.content, tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  }),
} as unknown as ChatProvider);

describe("distillFindingForSharedFacts", () => {
  it("returns the distilled, objective-relevant bullets", async () => {
    const provider = fakeProvider(() => ({
      content: "- Zwinger built 1709–1728 by Matthäus Daniel Pöppelmann\n- Source: https://en.wikipedia.org/wiki/Zwinger",
    }));
    const out = await distillFindingForSharedFacts({
      objective: "Baugeschichte des Dresdner Zwinger mit Quellen",
      toolName: "web_fetch",
      rawEvidence: "Zwinger - Wikipedia Jump to content Main menu ... The Zwinger was built between 1709 and 1728 ...",
      provider,
    });
    expect(out).toContain("Pöppelmann");
    expect(out).toContain("https://en.wikipedia.org/wiki/Zwinger");
  });

  it("returns \"\" when the model reports nothing relevant (NONE)", async () => {
    const provider = fakeProvider(() => ({ content: "NONE" }));
    const out = await distillFindingForSharedFacts({
      objective: "MEMS microphone pricing",
      toolName: "web_fetch",
      rawEvidence: "Cookie settings Privacy policy Newsletter subscribe Skip to content Log in Home About",
      provider,
    });
    expect(out).toBe("");
  });

  it("returns null on provider failure (caller keeps the heuristic extract)", async () => {
    const provider = fakeProvider(() => { throw new Error("model timeout"); });
    const out = await distillFindingForSharedFacts({
      objective: "anything",
      toolName: "web_search",
      rawEvidence: "x".repeat(400),
      provider,
    });
    expect(out).toBeNull();
  });

  it("passes the objective and raw content to the model", async () => {
    const complete = vi.fn(async () => ({ content: "- fact", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }));
    const provider = { complete } as unknown as ChatProvider;
    await distillFindingForSharedFacts({
      objective: "find the SNR spec",
      toolName: "web_fetch",
      rawEvidence: "The SNR is 73 dB(A).",
      provider,
    });
    const firstCall = complete.mock.calls[0] as unknown as [LLMMessage[]];
    const messages = firstCall[0];
    const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
    expect(userMsg).toContain("find the SNR spec");
    expect(userMsg).toContain("73 dB(A)");
  });

  it("instructs the model not to add its own notes/commentary (anti-editorializing)", async () => {
    const complete = vi.fn(async () => ({ content: "- fact", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }));
    const provider = { complete } as unknown as ChatProvider;
    await distillFindingForSharedFacts({
      objective: "manufacturer of the part",
      toolName: "web_search",
      rawEvidence: "Infineon Technologies AG — IM73A135V01 XENSIV MEMS microphone.",
      provider,
    });
    const firstCall = complete.mock.calls[0] as unknown as [LLMMessage[]];
    const sysMsg = firstCall[0].find((m) => m.role === "system")?.content ?? "";
    expect(sysMsg).toMatch(/Do NOT add your own notes, caveats, corrections/i);
    expect(sysMsg).toMatch(/Copy each value exactly as the source states it/i);
  });
  it("abandons a distillation that outlives its own deadline — the caller keeps the heuristic extract", async () => {
    // The call runs inside the researcher's tool loop with the run deadline deliberately excluded,
    // so without a clock of its own the only ceiling was the provider's 905 s hard timeout. A token
    // cap is the wrong bound (measured: it returns empty content, which reads as "nothing relevant"
    // and DELETES the finding); a time bound degrades to the heuristic extract.
    const provider = {
      complete: vi.fn((_messages: LLMMessage[], _tools: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })),
    } as unknown as ChatProvider;
    const started = Date.now();
    const out = await distillFindingForSharedFacts({
      objective: "opening hours",
      toolName: "web_fetch",
      rawEvidence: "x".repeat(500),
      provider,
      deadlineMs: 25,
    });
    expect(out).toBeNull();
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  describe("streamed, so that a call given up frees its slot on the server", () => {
    const finding = { objective: "opening hours", toolName: "web_fetch", rawEvidence: "Open from 9 to 17. ".repeat(20) };
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

    it("asks over the streaming call where the provider has one, with the signal that ends it", async () => {
      const complete = vi.fn();
      let signal: AbortSignal | undefined;
      const completeViaStream = vi.fn(async (_messages: LLMMessage[], _tools: unknown, given?: AbortSignal) => {
        signal = given;
        return new Promise((_resolve, reject) => given?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      });
      const stop = new AbortController();
      const run = distillFindingForSharedFacts({ ...finding, provider: { complete, completeViaStream } as unknown as ChatProvider, signal: stop.signal });
      await vi.waitFor(() => expect(completeViaStream).toHaveBeenCalledTimes(1));
      stop.abort();
      expect(await run).toBeNull();
      expect(signal?.aborted).toBe(true);
      expect(complete).not.toHaveBeenCalled();
    });

    it.each([
      ["nothing but reasoning", null],
      ["half a list", "- Open 9 to"],
    ])("keeps the heuristic extract when the stream was cut after %s", async (_name, content) => {
      const completeViaStream = vi.fn(async () => ({ content, tool_calls: [], usage, finishReason: "length", truncatedBy: "transport" }));
      expect(await distillFindingForSharedFacts({ ...finding, provider: { complete: vi.fn(), completeViaStream } as unknown as ChatProvider })).toBeNull();
    });
  });

  describe("distillations in flight at once", () => {
    const finding = { objective: "opening hours", toolName: "web_fetch", rawEvidence: "Open from 9 to 17. ".repeat(20) };
    const answer = { content: "- Open 9 to 17", tool_calls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    /** A provider whose calls are answered by hand, in the order they came, and fail when aborted. */
    function byHand() {
      const calls: Array<() => void> = [];
      const provider = {
        complete: (_messages: LLMMessage[], _tools: unknown, signal?: AbortSignal) => new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          calls.push(() => resolve(answer));
        }),
      } as unknown as ChatProvider;
      return { provider, calls };
    }
    const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

    it("starts no more than the limit, and the next one when one is done", async () => {
      const { provider, calls } = byHand();
      const runs = Array.from({ length: 3 }, () => distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 2 }));
      await tick();
      expect(calls).toHaveLength(2);
      calls[0]!();
      await tick();
      expect(calls).toHaveLength(3);
      calls[1]!();
      calls[2]!();
      expect(await Promise.all(runs)).toEqual([answer.content, answer.content, answer.content]);
    });

    it("starts a call's clock with the call, not with its place in the queue", async () => {
      // The first takes 250 ms of its 400, the second waits those and then takes 250 itself.
      const { provider, calls } = byHand();
      const runs = Array.from({ length: 2 }, () => distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 1, deadlineMs: 400 }));
      await tick(250);
      calls[0]!();
      await tick(250);
      expect(calls).toHaveLength(2);
      calls[1]!();
      expect(await Promise.all(runs)).toEqual([answer.content, answer.content]);
    });

    it("gives up a call whose turn does not come within the deadline, without making it", async () => {
      const { provider, calls } = byHand();
      const hung = distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 1, deadlineMs: 2_000 });
      await tick();
      expect(await distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 1, deadlineMs: 50 })).toBeNull();
      calls[0]!();
      expect(await hung).toBe(answer.content);
      await tick();
      expect(calls).toHaveLength(1);
    });

    it("lets a stopped run's queued calls go at once", async () => {
      const { provider, calls } = byHand();
      const stop = new AbortController();
      const running = distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 1 });
      const queued = distillFindingForSharedFacts({ ...finding, provider, maxConcurrent: 1, signal: stop.signal });
      await tick();
      stop.abort();
      expect(await Promise.race([queued, tick(1_000).then(() => "still queued")])).toBeNull();
      calls[0]!();
      expect(await running).toBe(answer.content);
      await tick();
      expect(calls).toHaveLength(1);
    });
  });
});
