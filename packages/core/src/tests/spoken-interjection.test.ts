import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Words picked up while the assistant speaks or works, or after its wake word (agent/spoken-interjection.ts). The model says
 * what they were; these pin what it is asked, how its answer is read, and that everything unsure is
 * a message.
 */
const seen = vi.hoisted(() => ({ resolved: 0, tier: undefined as unknown }));
vi.mock("../agent/routing-tier-provider.js", () => ({ resolveRoutingTierProvider: () => { seen.resolved += 1; return seen.tier; } }));

const {
  APPROVAL_SYSTEM, approvalUser, CALL_SYSTEM, callUser, classifyInterjection, interjectionUser, INTERJECTION_SYSTEM, INTERJECTION_TIMEOUT_MS, parseVerdict, SCOPE_SYSTEM,
  TALKING_SYSTEM, WORK_INTERJECTION_SYSTEM,
} = await import("../agent/spoken-interjection.js");
const { currentRequestContext, runWithRequestContext } = await import("../runtime/request-context.js");

type Complete = (messages: Array<{ role: string; content: string }>, tools: unknown[], signal: AbortSignal, options: Record<string, unknown>) => Promise<{ content: string | null }>;
const providerOf = (complete: Complete) => (() => ({ complete })) as never;
const answering = (content: string | null) => providerOf(async () => ({ content }));

afterEach(() => {
  vi.useRealTimers();
  seen.resolved = 0;
});

describe("the question", () => {
  it("names what the assistant was doing and the words, as data", () => {
    expect(interjectionUser({ text: " Nein,\nam Dienstag ", during: "reply", saying: "Soll ich Montag eintragen?" })).toBe([
      "The assistant was speaking its answer.",
      'The assistant\'s last words: "Soll ich Montag eintragen?"',
      'Picked up: "Nein, am Dienstag"',
    ].join("\n"));
    expect(interjectionUser({ text: 'er sagt "stopp"', during: "work" })).toBe([
      "The assistant was working on their request, not speaking.",
      'Picked up: "er sagt \\"stopp\\""',
    ].join("\n"));
  });

  it("names what the person had said a moment before, of which the words may be the rest", () => {
    expect(interjectionUser({ text: "Mehr brauche ich nicht", during: "work", before: "Such mir ein\nZelt." })).toBe([
      "The assistant was working on their request, not speaking.",
      'A moment before, the person had said: "Such mir ein Zelt."',
      'Picked up: "Mehr brauche ich nicht"',
    ].join("\n"));
    expect(interjectionUser({ text: "Ja", during: "work", before: `${"Und dann. ".repeat(100)}Such mir ein Zelt.` }).length).toBeLessThan(600);
  });

  it("names what they had asked for, without which leaving out a part of it sounds like a halt", () => {
    const request = "Such mir einen Flug,\n ein Hotel und einen Mietwagen.";
    expect(interjectionUser({ text: "Lass das mit dem Hotel weg", during: "work", request })).toBe([
      "The assistant was working on their request, not speaking.",
      'Their request: "Such mir einen Flug, ein Hotel und einen Mietwagen."',
      'Picked up: "Lass das mit dem Hotel weg"',
    ].join("\n"));
    expect(interjectionUser({ text: "Ja", during: "work", request: "Lies das. ".repeat(500) }).length).toBeLessThan(800);
    // What they added by voice since stands at its end.
    const long = interjectionUser({ text: "Lass das Hotel weg", during: "work", request: `Plan die Reise. ${"Lies das. ".repeat(500)}Such auch ein Hotel.` });
    expect(long).toContain('Their request: "Plan die Reise. ');
    expect(long).toContain('Such auch ein Hotel."');
    // Over an answer the work is done, and what is asked there was measured without it.
    expect(interjectionUser({ text: "Ja", during: "reply", request })).not.toContain("request");
  });

  it("whether they answer an approval names what was read out, or that it stands on the screen", () => {
    expect(approvalUser({ text: "ja\nmach", approval: "Ich möchte etwas einplanen. Darf ich?", before: "Warte kurz." })).toBe([
      'The assistant asked: "Ich möchte etwas einplanen. Darf ich?"',
      'A moment before, the person had said: "Warte kurz."',
      'Picked up: "ja mach"',
    ].join("\n"));
    expect(approvalUser({ text: "nein", approval: "" })).toBe('The assistant did not ask aloud; its question and the two buttons are on the screen in front of the person.\nPicked up: "nein"');
  });

  it("keeps the end of a long answer, where a question to the person stands", () => {
    const asked = interjectionUser({ text: "Ja, gern", during: "reply", saying: `${"Der Bus fährt. ".repeat(100)}Soll ich buchen?` });
    expect(asked).toContain('Soll ich buchen?"');
    expect(asked.length).toBeLessThan(600);
  });

  it("goes to the routing tier with thinking off, a few tokens, and the session it belongs to", async () => {
    const calls: Array<{ messages: unknown; tools: unknown; options: Record<string, unknown>; context: unknown }> = [];
    seen.tier = {
      complete: async (...[messages, tools, , options]: Parameters<Complete>) => {
        calls.push({ messages, tools, options, context: currentRequestContext() });
        return { content: "STOP" };
      },
    };
    await runWithRequestContext({ identity: { userId: "mira" } }, () => classifyInterjection({ text: "halt, warte", during: "reply", sessionId: "chat-1" }));
    expect(seen.resolved).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      messages: [{ role: "system", content: INTERJECTION_SYSTEM }, { role: "user", content: expect.stringContaining("halt, warte") }],
      tools: [],
      options: { maxTokens: 8, temperature: 0, controls: { enableThinking: false, reasoningEffort: "none" } },
      context: { identity: { userId: "mira" }, callSite: "routing_tier", agentName: "spoken_interjection", sessionId: "chat-1" },
    });
  });
});

describe("the first words after a wake word", () => {
  const call = { text: "Hey Sterling, wie wird das Wetter?", during: "call", saying: "Hey Starling" } as const;

  it("are judged by one question only: whether they were said to the assistant", async () => {
    const asked: string[][] = [];
    const judge = (content: string) => providerOf(async (messages) => { asked.push(messages.map((message) => message.content)); return { content }; });
    expect(await classifyInterjection({ ...call, approval: "Darf ich?" }, judge("OTHERS"))).toBe("backchannel");
    expect(await classifyInterjection(call, judge("ASSISTANT"))).toBe("message");
    expect(asked).toEqual([
      [CALL_SYSTEM, 'The wake word: "Hey Starling"\nThe assistant was waiting for an answer to: "Darf ich?"\nPicked up: "Hey Sterling, wie wird das Wetter?"'],
      [CALL_SYSTEM, 'The wake word: "Hey Starling"\nPicked up: "Hey Sterling, wie wird das Wetter?"'],
    ]);
  });

  it("are for the assistant whenever that is not clear", async () => {
    for (const content of ["", null, "I cannot tell", "OTHERS or ASSISTANT"]) expect(await classifyInterjection(call, answering(content))).toBe("message");
    expect(await classifyInterjection(call, providerOf(async () => { throw new Error("down"); }))).toBe("message");
  });

  it("are judged by their beginning when they go on for long, as a television does", async () => {
    let user = "";
    const text = `Und nun das Wetter. ${"Am Freitag regnet es. ".repeat(200)}`;
    expect(await classifyInterjection({ ...call, text }, providerOf(async (messages) => { user = messages[1]!.content; return { content: "OTHERS" }; }))).toBe("backchannel");
    expect(user).toContain('Picked up: "Und nun das Wetter. Am Freitag');
    expect(user.length).toBeLessThan(700);
    // Said over its work, words that long are something to act on.
    expect(await classifyInterjection({ text, during: "work" }, answering("BACKCHANNEL"))).toBe("message");
  });

  it("may answer what stands on the screen", () => {
    expect(callUser({ text: "ja\nfreigeben", approval: "" })).toBe('The assistant was waiting for an answer to a question on the screen, with the buttons "Approve" or "Freigeben" and "Deny" or "Ablehnen".\nPicked up: "ja freigeben"');
  });
});

const KINDS = ["backchannel", "stop", "message"] as const;

describe("words said over work", () => {
  /** A judge that gives `kind` to the first question and `about` to the second. */
  const judging = (kind: string, about: string | Error, asked: string[] = []) => providerOf(async (messages) => {
    const [system, user] = [messages[0]!.content, messages[1]!.content];
    asked.push(system);
    expect(user).toContain("Sei ruhig, mach weiter");
    if (system === INTERJECTION_SYSTEM || system === WORK_INTERJECTION_SYSTEM) return { content: kind };
    if (about instanceof Error) throw about;
    return { content: about };
  });
  const said = { text: "Sei ruhig, mach weiter", during: "work" } as const;

  it("that ask for silence are neither a halt to the work nor handed to it", async () => {
    for (const kind of ["STOP", "MESSAGE"]) {
      expect(await classifyInterjection(said, judging(kind, "TALK"))).toBe("quiet");
      expect(await classifyInterjection(said, judging(kind, "WORK"))).toBe(kind.toLowerCase());
    }
  });

  it("that ask for nothing ask for no silence: a listener's sound silences no one", async () => {
    for (const about of ["TALK", "WORK"]) expect(await classifyInterjection(said, judging("BACKCHANNEL", about))).toBe("backchannel");
  });

  it("are what the first question says when the second gives no clear answer", async () => {
    for (const about of ["", "TALK or WORK", "I cannot tell", new Error("connection refused")]) {
      expect(await classifyInterjection(said, judging("STOP", about))).toBe("stop");
    }
  });

  it("get both questions, words over an answer only the first: there is no work to go on with", async () => {
    const asked: string[] = [];
    await classifyInterjection(said, judging("STOP", "TALK", asked));
    expect(asked).toEqual([WORK_INTERJECTION_SYSTEM, TALKING_SYSTEM]);
    asked.length = 0;
    expect(await classifyInterjection({ ...said, during: "reply" }, judging("STOP", "TALK", asked))).toBe("stop");
    expect(asked).toEqual([INTERJECTION_SYSTEM]);
  });
});

describe("words said while an approval is waited for", () => {
  /** A judge that takes the words for `kind` and, asked about the approval, for `answer`. */
  const judging = (kind: string, answer: string | Error, asked: string[] = [], scope = "STEP") => providerOf(async (messages) => {
    asked.push(messages[0]!.content);
    if (messages[0]!.content === SCOPE_SYSTEM) return { content: scope };
    if (messages[0]!.content !== APPROVAL_SYSTEM) return { content: messages[0]!.content === TALKING_SYSTEM ? "WORK" : kind };
    expect(messages[1]!.content).toContain("Darf ich?");
    if (answer instanceof Error) throw answer;
    return { content: answer };
  });
  const said = { text: "ja, mach", during: "work", approval: "Ich möchte etwas einplanen. Darf ich?" } as const;

  it("answer it, whatever they would be without it", async () => {
    for (const kind of ["STOP", "MESSAGE", "BACKCHANNEL"]) {
      expect(await classifyInterjection(said, judging(kind, "APPROVE"))).toBe("approve");
      expect(await classifyInterjection(said, judging(kind, "REFUSE"))).toBe("refuse");
      expect(await classifyInterjection(said, judging(kind, "CHANGE"))).toBe("change");
      expect(await classifyInterjection(said, judging(kind, "OTHER"))).toBe(kind.toLowerCase());
    }
  });

  it("end the work when they are a halt that speaks of all of it, and no wait or yes", async () => {
    const verdict = (kind: string, answer: string | Error, scope = "ALL") => classifyInterjection(said, judging(kind, answer, [], scope));
    for (const answer of ["REFUSE", "CHANGE", "", new Error("connection refused")]) expect(await verdict("STOP", answer)).toBe("cancel");
    expect(await verdict("STOP", "REFUSE", "STEP")).toBe("refuse");
    expect(await verdict("MESSAGE", "REFUSE")).toBe("refuse");
    // "Wait a moment" and "yes" end nothing.
    expect(await verdict("STOP", "OTHER")).toBe("stop");
    expect(await verdict("STOP", "APPROVE")).toBe("approve");
  });

  it("may be the words on the buttons, which the judge is told as the page shows them", () => {
    const labels = readFileSync(new URL("../../../web/src/composables/chatText.ts", import.meta.url), "utf8");
    for (const [button, verdict] of [["approve", "APPROVE"], ["deny", "REFUSE"]] as const) {
      const [, english, german] = new RegExp(`^  ${button}: .*pick\\(l, "([^"]+)", "([^"]+)"\\)`, "m").exec(labels) ?? [];
      expect(english && german).toBeTruthy();
      expect(APPROVAL_SYSTEM).toContain(`"${english}" or "${german}" for ${verdict}`);
    }
  });

  it("answer nothing when the judge is unsure, fails or names two", async () => {
    for (const answer of ["", "Yes", "APPROVE or OTHER", "APPROVED", new Error("connection refused")]) {
      expect(await classifyInterjection(said, judging("MESSAGE", answer))).toBe("message");
    }
  });

  it("are not asked about without one, and are when it stands on the screen only", async () => {
    const asked: string[] = [];
    await classifyInterjection({ text: "ja, mach", during: "work" }, judging("MESSAGE", "APPROVE", asked));
    expect(asked).not.toContain(APPROVAL_SYSTEM);
    expect(asked).not.toContain(SCOPE_SYSTEM);
    let read = "";
    expect(await classifyInterjection({ ...said, approval: "" }, providerOf(async (messages) => {
      if (messages[0]!.content === APPROVAL_SYSTEM) read = messages[1]!.content;
      return { content: messages[0]!.content === APPROVAL_SYSTEM ? "REFUSE" : "MESSAGE" };
    }))).toBe("refuse");
    expect(read).toContain("did not ask aloud");
  });
});

describe("the answer", () => {
  it("is one of three words, however it is wrapped", async () => {
    expect(parseVerdict("BACKCHANNEL", KINDS)).toBe("backchannel");
    expect(parseVerdict(" **Stop**.\n", KINDS)).toBe("stop");
    expect(parseVerdict("message", KINDS)).toBe("message");
    expect(await classifyInterjection({ text: "mhm", during: "reply" }, answering("BACKCHANNEL"))).toBe("backchannel");
    expect(await classifyInterjection({ text: "das reicht", during: "reply" }, answering("STOP"))).toBe("stop");
    expect(await classifyInterjection({ text: "und für zwei", during: "reply" }, answering("MESSAGE"))).toBe("message");
  });

  it("naming none of them, or two, is none", () => {
    for (const content of ["", null, undefined, "I cannot tell", "BACKCHANNEL or STOP", "stopped", "messages"]) {
      expect(parseVerdict(content, KINDS)).toBeUndefined();
    }
  });
});

describe("whatever is unsure is a message", () => {
  it("words longer than the judge reads, whose request may stand at their end", async () => {
    const request = "So, Entschuldigung. Trag den Termin bitte auf Dienstag um neun ein.";
    const read: string[] = [];
    // A judge that answers by what it is shown.
    const judge = providerOf(async (messages) => {
      read.push(messages[1]!.content);
      return { content: messages[1]!.content.includes(request) ? "MESSAGE" : "BACKCHANNEL" };
    });
    const said = (chars: number) => `${"Nein, das ist für Jonas. ".repeat(40).slice(0, chars - request.length - 1)} ${request}`;
    expect(said(776)).toHaveLength(776);
    expect(await classifyInterjection({ text: said(776), during: "reply" }, judge)).toBe("message");
    expect(await classifyInterjection({ text: `mhm ${"hm ".repeat(400)}`, during: "reply" }, judge)).toBe("message");
    expect(read).toEqual([]);
    // Up to that length it is shown every word; line breaks and runs of spaces do not count.
    expect(await classifyInterjection({ text: said(600).replaceAll(". ", ".\n   "), during: "reply" }, judge)).toBe("message");
    expect(read).toEqual([expect.stringContaining(request)]);
  });

  it("an answer nobody can read, and an empty one", async () => {
    expect(await classifyInterjection({ text: "mhm", during: "reply" }, answering("BACKCHANNEL, maybe STOP"))).toBe("message");
    expect(await classifyInterjection({ text: "mhm", during: "reply" }, answering(null))).toBe("message");
  });

  it("a failed call, and a provider that cannot be made", async () => {
    expect(await classifyInterjection({ text: "stopp", during: "work" }, providerOf(async () => { throw new Error("connection refused"); }))).toBe("message");
    expect(await classifyInterjection({ text: "stopp", during: "work" }, () => { throw new Error("no model configured"); })).toBe("message");
  });

  it("a call that takes longer than the limit, also when the provider does not notice the abort", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = classifyInterjection({ text: "stopp", during: "work" }, providerOf((_messages, _tools, given) => {
      signal = given;
      return new Promise(() => {});
    }));
    let kind: string | undefined;
    void pending.then((value) => { kind = value; });
    await vi.advanceTimersByTimeAsync(INTERJECTION_TIMEOUT_MS - 1);
    expect(kind).toBeUndefined();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(kind).toBe("message");
    expect(signal?.aborted).toBe(true);
  });

  it("a caller that hung up, whose model call ends with it", async () => {
    const hangUp = new AbortController();
    let signal: AbortSignal | undefined;
    const pending = classifyInterjection({ text: "stopp", during: "work", signal: hangUp.signal }, providerOf((_messages, _tools, given) => {
      signal = given;
      return new Promise(() => {});
    }));
    hangUp.abort();
    // At once, not when the time limit would have ended the call anyway.
    const waited = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), INTERJECTION_TIMEOUT_MS / 5));
    expect(await Promise.race([pending, waited])).toBe("message");
    expect(signal?.aborted).toBe(true);
  });
});
