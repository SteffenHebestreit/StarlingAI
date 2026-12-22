import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Words picked up while the assistant speaks or works (agent/spoken-interjection.ts). The model says
 * what they were; these pin what it is asked, how its answer is read, and that everything unsure is
 * a message.
 */
const seen = vi.hoisted(() => ({ resolved: 0, tier: undefined as unknown }));
vi.mock("../agent/routing-tier-provider.js", () => ({ resolveRoutingTierProvider: () => { seen.resolved += 1; return seen.tier; } }));

const {
  classifyInterjection, interjectionUser, INTERJECTION_SYSTEM, INTERJECTION_TIMEOUT_MS, parseVerdict, TALKING_SYSTEM,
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

const KINDS = ["backchannel", "stop", "message"] as const;

describe("words said over work", () => {
  /** A judge that gives `kind` to the first question and `about` to the second. */
  const judging = (kind: string, about: string | Error, asked: string[] = []) => providerOf(async (messages) => {
    const [system, user] = [messages[0]!.content, messages[1]!.content];
    asked.push(system);
    expect(user).toContain("Sei ruhig, mach weiter");
    if (system === INTERJECTION_SYSTEM) return { content: kind };
    if (about instanceof Error) throw about;
    return { content: about };
  });
  const said = { text: "Sei ruhig, mach weiter", during: "work" } as const;

  it("that ask for silence are neither a halt to the work nor handed to it", async () => {
    for (const kind of ["STOP", "MESSAGE", "BACKCHANNEL"]) {
      expect(await classifyInterjection(said, judging(kind, "TALK"))).toBe("quiet");
      expect(await classifyInterjection(said, judging(kind, "WORK"))).toBe(kind.toLowerCase());
    }
  });

  it("are what the first question says when the second gives no clear answer", async () => {
    for (const about of ["", "TALK or WORK", "I cannot tell", new Error("connection refused")]) {
      expect(await classifyInterjection(said, judging("STOP", about))).toBe("stop");
    }
  });

  it("get both questions, words over an answer only the first: there is no work to go on with", async () => {
    const asked: string[] = [];
    await classifyInterjection(said, judging("STOP", "TALK", asked));
    expect(asked).toEqual([INTERJECTION_SYSTEM, TALKING_SYSTEM]);
    asked.length = 0;
    expect(await classifyInterjection({ ...said, during: "reply" }, judging("STOP", "TALK", asked))).toBe("stop");
    expect(asked).toEqual([INTERJECTION_SYSTEM]);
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
