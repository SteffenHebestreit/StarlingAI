import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { effectScope, ref, shallowRef } from "vue";
import { useAnswerDraft, useCardAnswer, type AskedQuestion } from "./cardAnswer";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function onPage(first?: string | null) {
  const id = ref(first);
  const notSent = vi.fn();
  const page = effectScope();
  const card = page.run(() => useCardAnswer(() => id.value, notSent))!;
  return { id, notSent, ...card, leave: () => { page.stop(); } };
}

describe("a card that asks", () => {
  it("does not take the second click of a double click for the one that comes next", async () => {
    const { id, answer, ready } = onPage("a1");
    await vi.advanceTimersByTimeAsync(5_000);
    const given: Array<string | null | undefined> = [];
    const click = () => answer(async () => { given.push(id.value); return true; });
    expect(await click()).toBe(true);
    id.value = "a2";
    expect(ready.value).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await click()).toBeUndefined();
    expect(given).toEqual(["a1"]);
    await vi.advanceTimersByTimeAsync(400);
    expect(ready.value).toBe(true);
    expect(await click()).toBe(true);
    expect(given).toEqual(["a1", "a2"]);
  });

  it("takes one answer at a time", async () => {
    const { answer, ready } = onPage("a1");
    await vi.advanceTimersByTimeAsync(5_000);
    let reply = (_taken: boolean): void => {};
    const send = vi.fn(() => new Promise<boolean>((resolve) => { reply = resolve; }));
    const first = answer(send);
    expect(ready.value).toBe(false);
    expect(await answer(send)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    reply(false);
    expect(await first).toBe(false);
    expect(ready.value).toBe(true);
  });

  it("can be answered again when an answer did not get through, and says so", async () => {
    const { answer, notSent, ready } = onPage("a1");
    await vi.advanceTimersByTimeAsync(5_000);
    const failure = new Error("Forbidden: this account may only look");
    expect(await answer(() => Promise.reject(failure))).toBeUndefined();
    // With the reason: a refusal is no lost connection.
    expect(notSent.mock.calls).toEqual([[failure]]);
    expect(ready.value).toBe(true);
  });

  it("takes none while there is no card", async () => {
    const { id, ready, leave } = onPage();
    for (const none of [undefined, null]) {
      id.value = none;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ready.value).toBe(false);
    }
    id.value = "a1";
    leave();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ready.value).toBe(false);
  });

  it("is how the chat page answers approvals and questions", () => {
    const chat = readFileSync(new URL("../pages/Chat.vue", import.meta.url), "utf8");
    expect(chat.match(/gateway\.respondApproval\(/g)).toHaveLength(1);
    expect(chat).toMatch(/answerApproval\(\(\) => gateway\.respondApproval\(/);
    expect(chat.match(/gateway\.respondInput\(/g)).toHaveLength(1);
    expect(chat).toMatch(/answerQuestion\(\(\) => gateway\.respondInput\(/);
    // A refused answer is worded as one, not as a lost connection to try again over.
    expect(chat.match(/useCardAnswer\([^;]*, tellNotSent\);/g)).toHaveLength(3);
    expect(chat).toMatch(/function tellNotSent\(error: unknown\): void \{[^}]*message: failureNote\(chatText\.answerNotSentHint, error\),/);
  });
});

it("keeps the second click of a double click also from what was under the card, and moves into its place", () => {
  const [chat, stage] = ["../pages/Chat.vue", "../stage/useStage.ts"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8"));
  // The question under an approval: once that is answered it is as new as if it had just been asked.
  for (const page of [chat, stage]) {
    expect(page).toContain("useCardAnswer(() => gateway.pendingInputRequest && `${gateway.pendingInputRequest.inputId} ${gateway.pendingApproval?.approvalId}`, tellNotSent)");
  }
  // "Stop this run" stood where "Approve" had been.
  expect(chat).toContain("computed(() => (gateway.pendingApproval || gateway.pendingInputRequest ? null : gateway.pendingIntervention))");
  expect(chat).toContain("useCardAnswer(() => intervention.value?.summary, tellNotSent)");
  expect(chat).toMatch(/v-for="action in intervention\.actions"[^>]*:disabled="!interventionReady \|\| /);
});

describe("what is typed as an answer", () => {
  const first: AskedQuestion = { inputId: "q1", sessionId: "s1" };
  const second: AskedQuestion = { inputId: "q2", sessionId: "s1" };

  function onCard() {
    const shown = shallowRef<AskedQuestion | null>(first);
    const open = shallowRef<AskedQuestion[]>([first, second]);
    const chat = ref<string | null>("s1");
    const leftOver = vi.fn();
    const page = effectScope();
    const draft = page.run(() => useAnswerDraft(() => shown.value, () => open.value, () => chat.value, leftOver))!;
    /** The question ends, and the next one takes its card. */
    const end = (question: AskedQuestion) => {
      open.value = open.value.filter((asked) => asked !== question);
      shown.value = open.value[0] ?? null;
    };
    return { shown, chat, leftOver, end, ...draft };
  }

  it("belongs to its question, and is there again when that is back on the card", () => {
    const { shown, text, typed } = onCard();
    expect(typed.value).toBe(false);
    text.value = "Um acht im Saal";
    shown.value = second;
    // The next question's field is empty: Enter would have sent it the words for the one before.
    expect(text.value).toBe("");
    expect(typed.value).toBe(true);
    text.value = "Nein";
    shown.value = first;
    expect(text.value).toBe("Um acht im Saal");
  });

  it("is handed on when the question ends without it", () => {
    const { text, typed, leftOver, end } = onCard();
    text.value = "Um acht im Saal";
    end(second);
    expect(leftOver).not.toHaveBeenCalled();
    end(first);
    expect(leftOver.mock.calls).toEqual([["Um acht im Saal"]]);
    expect(typed.value).toBe(false);
  });

  it("waits for its chat when another one is on screen as the question ends", () => {
    const { chat, text, typed, take, leftOver, end } = onCard();
    text.value = "Um acht im Saal";
    chat.value = "s2";
    end(first);
    expect(leftOver).not.toHaveBeenCalled();
    // A reload would still lose it.
    expect(typed.value).toBe(true);
    // Sent, and the other chat opened before the gateway said that it came too late.
    text.value = "Nein";
    const putBack = take("q2");
    end(second);
    putBack();
    expect(leftOver).not.toHaveBeenCalled();
    chat.value = "s1";
    expect(leftOver.mock.calls).toEqual([["Um acht im Saal"], ["Nein"]]);
    expect(typed.value).toBe(false);
  });

  it("is nothing to hand on when it was sent, or holds no word", () => {
    const { text, take, leftOver, end } = onCard();
    text.value = "Um acht im Saal";
    take("q1");
    end(first);
    text.value = "  ";
    end(second);
    expect(leftOver).not.toHaveBeenCalled();
  });

  it("comes back to the card when the answer did not get through, unless more was typed there", () => {
    const { text, take } = onCard();
    text.value = "Um acht";
    const putBack = take("q1");
    expect(text.value).toBe("");
    putBack();
    expect(text.value).toBe("Um acht");
    const putBackAgain = take("q1");
    text.value = "Um neun";
    putBackAgain();
    expect(text.value).toBe("Um neun");
  });

  it("is handed on when the answer did not get through and the question has ended meanwhile", () => {
    const { text, typed, take, leftOver, end } = onCard();
    text.value = "Um acht im Saal";
    const putBack = take("q1");
    end(first);
    putBack();
    expect(leftOver.mock.calls).toEqual([["Um acht im Saal"]]);
    expect(typed.value).toBe(false);
  });

  it("goes back or into the message field on the chat page, below what stands there, and never into another chat", () => {
    const chat = readFileSync(new URL("../pages/Chat.vue", import.meta.url), "utf8");
    expect(chat).toMatch(/useAnswerDraft\(\s*\(\) => gateway\.pendingInputRequest,\s*\(\) => gateway\.openQuestions,\s*(?:\/\/[^\n]*\s*)?\(\) => \(gateway\.currentSessionTranscriptLoading \? null : gateway\.currentSessionId\),\s*appendToComposer,\s*\);/);
    expect(chat).toMatch(/const putBack = takeAnswer\(request\.inputId\);[^}]*if \(!heard\) putBack\(\);/);
    // Typing on while the next question takes the card would write the rest of the sentence under that one.
    expect(chat).toMatch(/<input\s+:key="gateway\.pendingInputRequest\.inputId"\s+v-model="inputRequestText"/);
  });
});

/** Reading a picture takes a moment, and the corner calls them to another chat in it. */
it("a message whose attachments were read goes into the chat it was written in, or back to who wrote it", () => {
  const page = readFileSync(new URL("../pages/Chat.vue", import.meta.url), "utf8");
  const start = page.indexOf("analysing.value = true;");
  const reading = page.slice(start, page.indexOf("async function", start));
  // One is opened for it before anything is read: a chat the page opens meanwhile is not another one.
  expect(reading).toMatch(/try \{\s*(?:\/\/[^\n]*\s*)*const chat = await gateway\.chatToWriteIn\(\);/);
  expect(reading.match(/persistAttachment\([^)]*\)/g)).toEqual(["persistAttachment(d.file, chat)", "persistAttachment(p.file, chat)"]);
  // Nothing is awaited between the look at the chat and the message.
  expect(reading).toMatch(/if \(gateway\.currentSessionId !== chat\) \{\s*(?:\/\/[^\n]*\s*)*await gateway\.sendIntoLeftChat\(chat, [^}]*return true;\s*\}\s*pendingUserMessageId = await gateway\.appendPendingUserMessage\(/);
  // It comes back with its files when it is in no chat on the page. In the chat it is offered again: the field could take its words only.
  expect(reading).toMatch(/const inChat = pendingUserMessageId !== undefined && gateway\.unsentInChat\(error\);\s*if \(!inChat\) \{\s*(?:\/\/[^\n]*\s*)*pendingImageContexts\.value = /);
  expect(reading).toMatch(/giveBackUnsentText\(trimmedText, error, inChat, displayContent\);/);
  expect(reading).toMatch(/if \(inChat && \(shown !== text \|\| inputText\.value\.trim\(\)\)\) gateway\.offerUnsent\(error\);\s*else if \(text\) appendToComposer\(text\);/);
  // Where the field is not on screen, the corner says that it did not go out.
  expect(reading).toMatch(/if \(!inChat && \(pageLeft \|\| gateway\.pendingInputRequest\)\) \{\s*useNotificationStore\(\)\.pushLocalNotification\(\{ title: why, message: shown, level: "error", sticky: true \}\);/);
  expect(page).toMatch(/onBeforeUnmount\(\(\) => \{ pageLeft = true; \}\);/);
  // Without files it is the same; and what is written for a new chat is not for the turn that goes on in the one before.
  expect(page).toMatch(/\} catch \(error\) \{\s*giveBackUnsentText\(trimmedText, error, gateway\.unsentInChat\(error\)\);/);
  expect(page).toMatch(/if \(gateway\.isLoading && !gateway\.startsAnew\(\)\) \{\s*if \(hasImages \|\| hasDocs\)/);
});
