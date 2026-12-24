import { describe, expect, it } from "vitest";
import { addPrompt, nextExpiry, promptId, readPrompt, syncPrompts, withoutExpired, type TurnPrompt } from "./turnPrompts";

const CHAT = "chat-1";
const put = (approvalId: string, seenAt = 0, sessionId = CHAT): TurnPrompt =>
  readPrompt({ type: "agent.approval_needed", data: { requestId: "t1", sessionId, approvalId, toolName: "mail_send_draft", args: {}, timeoutMs: 60_000 } }, seenAt)!;
const ids = (prompts: TurnPrompt[]) => prompts.map(promptId);

describe("readPrompt", () => {
  it("reads nothing it could not show or answer", () => {
    const data = { requestId: "t1", sessionId: CHAT, approvalId: "a1", toolName: "mail_send_draft" };
    for (const event of [
      null, "x", {}, { type: "agent.approval_needed" }, { type: "agent.approval_resolved", data },
      { type: "agent.approval_needed", data: { ...data, sessionId: undefined } },
      { type: "agent.approval_needed", data: { ...data, requestId: "" } },
      { type: "agent.approval_needed", data: { ...data, approvalId: 7 } },
      { type: "agent.input_needed", data },
    ]) expect(readPrompt(event, 0), JSON.stringify(event)).toBeNull();
  });

  it("takes one that says nothing of its time as open until it is said to have ended", () => {
    const prompt = readPrompt({ type: "agent.input_needed", data: { requestId: "t1", sessionId: CHAT, inputId: "q1", question: "Welcher Raum?" } }, 0)!;
    expect(prompt).not.toHaveProperty("deadline");
    expect(withoutExpired([prompt], Number.MAX_SAFE_INTEGER)).toEqual([prompt]);
    expect(nextExpiry([prompt])).toBe(Infinity);
    expect(nextExpiry([])).toBe(Infinity);
  });

  it("leaves out a spoken approval it cannot read aloud, and keeps the card", () => {
    const prompt = readPrompt({ type: "agent.approval_needed", data: { requestId: "t1", sessionId: CHAT, approvalId: "a1", toolName: "schedule_task", args: {}, spokenApproval: { kind: "unheard of" } } }, 0);
    expect(prompt).toMatchObject({ kind: "approval", approvalId: "a1" });
    expect(prompt).not.toHaveProperty("spokenApproval");
  });
});

describe("the list", () => {
  it("does not ask twice for what it holds already", () => {
    const [first] = addPrompt([], put("a1"));
    expect(addPrompt([first!], put("a1", 50))).toEqual([first]);
  });

  it("takes over what the gateway lists for a chat, and leaves the other chats alone", () => {
    const [known, other] = [put("a1"), put("b1", 0, "chat-2")];
    const next = syncPrompts([known, put("gone"), other], [put("a1", 90), put("a2", 90)], 80, CHAT);
    expect(ids(next)).toEqual(["b1", "a1", "a2"]);
    expect(next[1]).toBe(known);
  });

  it("for all chats when it is the list of all", () => {
    expect(ids(syncPrompts([put("a1"), put("b1", 0, "chat-2")], [put("a1", 90)], 80))).toEqual(["a1"]);
  });

  it("keeps one that was put after the list was asked for: the list is too old to know it", () => {
    expect(ids(syncPrompts([put("old", 10), put("new", 85)], [], 80, CHAT))).toEqual(["new"]);
  });
});
