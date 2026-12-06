import { describe, expect, it } from "vitest";
import type { LLMMessage, LLMResponse } from "../providers/lmstudio.js";
import {
  CONTINUE_CUT_ANSWER_INSTRUCTION,
  appendNonDuplicatedContinuation,
  continueCutAnswer,
  cutByOutputCap,
} from "../agent/answer-continuation.js";

const usage = (completionTokens: number) => ({ promptTokens: 100, completionTokens, totalTokens: 100 + completionTokens });

function answer(content: string | null, finishReason = "stop", truncatedBy?: LLMResponse["truncatedBy"]): LLMResponse {
  return { content, tool_calls: [], usage: usage(10), finishReason, ...(truncatedBy ? { truncatedBy } : {}) };
}

function scripted(responses: Array<LLMResponse | Error>) {
  const seen: LLMMessage[][] = [];
  let index = 0;
  return {
    seen,
    call: async (messages: LLMMessage[]): Promise<LLMResponse> => {
      seen.push(messages);
      const next = responses[Math.min(index++, responses.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const messagesFor = (partial: string): LLMMessage[] => [
  { role: "system", content: "Du bist die Anamnese-Assistenz." },
  { role: "assistant", content: partial },
  { role: "system", content: CONTINUE_CUT_ANSWER_INSTRUCTION },
];

describe("cutByOutputCap", () => {
  it("is a text answer the output cap cut, not a deadline, transport or reasoning-burn cut", () => {
    expect(cutByOutputCap(answer("Text", "length"))).toBe(true);
    expect(cutByOutputCap(answer("Text", "length", "output_budget"))).toBe(true);
    expect(cutByOutputCap(answer("Text", "length", "deadline"))).toBe(false);
    expect(cutByOutputCap(answer("Text", "length", "transport"))).toBe(false);
    expect(cutByOutputCap(answer("Text", "length", "reasoning_burn"))).toBe(false);
    expect(cutByOutputCap(answer("Text", "stop"))).toBe(false);
    expect(cutByOutputCap({ ...answer(null, "length"), tool_calls: [{ id: "c1", name: "read_file", arguments: {} }] })).toBe(false);
  });
});

describe("appendNonDuplicatedContinuation", () => {
  it("drops a restart of the last words", () => {
    expect(appendNonDuplicatedContinuation("Vorstellung beim Arzt auf W", "auf Wunsch noch heute.")).toBe("Vorstellung beim Arzt auf Wunsch noch heute.");
    expect(appendNonDuplicatedContinuation("Ende.", "Ende.")).toBe("Ende.");
    expect(appendNonDuplicatedContinuation("Satz eins.", " Satz zwei.")).toBe("Satz eins. Satz zwei.");
    expect(appendNonDuplicatedContinuation("", "Neu")).toBe("Neu");
    expect(appendNonDuplicatedContinuation("Alt", "")).toBe("Alt");
  });
});

describe("continueCutAnswer", () => {
  it("continues a cut answer until it is complete and adds up what the calls cost", async () => {
    const provider = scripted([answer("auf Wunsch noch heute.", "stop")]);
    const result = await continueCutAnswer({
      response: answer("Empfehlung: Vorstellung beim Arzt auf W", "length"),
      messagesFor,
      call: provider.call,
      maxAttempts: 2,
      stopped: () => false,
    });
    expect(result.end).toBe("complete");
    expect(result.calls).toBe(1);
    expect(result.response.content).toBe("Empfehlung: Vorstellung beim Arzt auf Wunsch noch heute.");
    expect(result.response.finishReason).toBe("stop");
    expect(result.response.truncatedBy).toBeUndefined();
    expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 10, totalTokens: 110 });
    expect(result.response.usage.completionTokens).toBe(20);
    // The call sees the text so far as its own answer, then the instruction.
    expect(provider.seen[0]!.at(-2)).toEqual({ role: "assistant", content: "Empfehlung: Vorstellung beim Arzt auf W" });
    expect(provider.seen[0]!.at(-1)!.content).toBe(CONTINUE_CUT_ANSWER_INSTRUCTION);
  });

  it("stops after maxAttempts when every continuation is cut again", async () => {
    const provider = scripted([answer(" Teil zwei", "length"), answer(" Teil drei", "length")]);
    const result = await continueCutAnswer({ response: answer("Teil eins", "length"), messagesFor, call: provider.call, maxAttempts: 2, stopped: () => false });
    expect(result.end).toBe("attempts");
    expect(result.calls).toBe(2);
    expect(result.response.content).toBe("Teil eins Teil zwei Teil drei");
    // The second call continues from the stitched text.
    expect(provider.seen[1]!.at(-2)!.content).toBe("Teil eins Teil zwei");
  });

  it("makes no call for an answer that was not cut by the output cap, or has no text", async () => {
    for (const response of [answer("Fertig.", "stop"), answer("Halb", "length", "deadline"), answer("   ", "length"), answer(null, "length")]) {
      const provider = scripted([answer("nie", "stop")]);
      const result = await continueCutAnswer({ response, messagesFor, call: provider.call, maxAttempts: 2, stopped: () => false });
      expect(result.end).toBe("not_cut");
      expect(result.calls).toBe(0);
      expect(result.response).toBe(response);
    }
  });

  it("makes no call once the run is stopped", async () => {
    const provider = scripted([answer("nie", "stop")]);
    const result = await continueCutAnswer({ response: answer("Halb", "length"), messagesFor, call: provider.call, maxAttempts: 2, stopped: () => true });
    expect(result).toMatchObject({ end: "stopped", calls: 0 });
    expect(provider.seen).toHaveLength(0);
  });

  it("keeps the text so far when a call fails or returns nothing", async () => {
    const failing = await continueCutAnswer({ response: answer("Halb", "length"), messagesFor, call: scripted([new Error("503")]).call, maxAttempts: 2, stopped: () => false });
    expect(failing).toMatchObject({ end: "failed", calls: 0 });
    expect(failing.response.content).toBe("Halb");

    const empty = await continueCutAnswer({ response: answer("Halb", "length"), messagesFor, call: scripted([answer("", "stop")]).call, maxAttempts: 2, stopped: () => false });
    expect(empty).toMatchObject({ end: "no_progress", calls: 1 });
    expect(empty.response.content).toBe("Halb");
    expect(empty.usage.totalTokens).toBe(110);
  });

  it("reports a continuation the deadline cut as stopped, not complete", async () => {
    const provider = scripted([answer(" und weiter", "length", "deadline")]);
    const result = await continueCutAnswer({ response: answer("Anfang", "length"), messagesFor, call: provider.call, maxAttempts: 2, stopped: () => false });
    expect(result.end).toBe("stopped");
    expect(result.calls).toBe(1);
    expect(result.response.content).toBe("Anfang und weiter");
    expect(result.response.truncatedBy).toBe("deadline");
  });

  it("ignores tool calls in a continuation", async () => {
    const provider = scripted([{ ...answer(" Rest.", "stop"), tool_calls: [{ id: "c1", name: "write_file", arguments: {} }] }]);
    const result = await continueCutAnswer({ response: answer("Anfang", "length"), messagesFor, call: provider.call, maxAttempts: 2, stopped: () => false });
    expect(result.response.tool_calls).toEqual([]);
    expect(result.response.content).toBe("Anfang Rest.");
  });
});
