/**
 * DID THE PERSON ASK FOR THIS? THE CHECK BEFORE A STEP THAT ACTS OUTSIDE.
 *
 * A browser click that books, pays or submits ran on the model's judgement alone: tools are gated
 * by name, and browser_click never asks. The consent check asks whether one of the PERSON's own
 * messages covers the step. Its answer is an id; the words it rests on are looked up from that id,
 * so a quote can never be made up. In enforce mode a step no message covers goes to a person, as a
 * humanInLoopStep, so --auto cannot answer it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const checker = vi.hoisted(() => ({ answer: "ask", finishReason: "stop", thinksOn: false, calls: [] as unknown[][] }));
const page = vi.hoisted(() => ({
  control: { page: "https://shop.example.com/checkout", tag: "button", type: "submit", label: "Pay now", form: { method: "post", action: "https://shop.example.com/pay" } } as Record<string, unknown>,
  evaluations: 0,
}));
const settings = vi.hoisted(() => ({ mode: "enforce" as "off" | "shadow" | "enforce" }));
const audits = vi.hoisted(() => [] as Array<{ type: string; data: Record<string, unknown> }>);

vi.mock("../providers/index.js", async (importOriginal) => {
  const provider = {
    complete: async (...args: unknown[]) => {
      checker.calls.push(args);
      const signal = args[2] as AbortSignal;
      if (checker.thinksOn) await new Promise((_answers, ends) => { signal.addEventListener("abort", () => { ends(signal.reason); }); });
      return { content: checker.answer, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: checker.finishReason };
    },
  };
  return {
    ...(await importOriginal<typeof import("../providers/index.js")>()),
    getChatProviderForTier: () => provider,
    getChatProviderWithOverride: () => provider,
  };
});

vi.mock("../tools/multimodal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/multimodal.js")>()),
  callPlaywrightTool: async (name: string) => {
    if (name !== "browser_evaluate") throw new Error(`unexpected ${name}`);
    page.evaluations += 1;
    return `### Result\n${JSON.stringify(page.control)}\n`;
  },
}));

vi.mock("../config/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/loader.js")>();
  return {
    ...actual,
    getConfig: () => {
      const config = actual.getConfig();
      return { ...config, guardrails: { ...config.guardrails, consentCheck: settings.mode } };
    },
  };
});

vi.mock("../audit/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../audit/logger.js")>()),
  logAudit: (type: string, data: Record<string, unknown>) => { audits.push({ type, data }); },
}));

const { registerTool, executeTool, autoApprovingCallback } = await import("../tools/registry.js");
const { runWithRequestContext } = await import("../runtime/request-context.js");
const consent = await import("../guardrails/consent-check.js");
const { createSession, resetSessionsForTests } = await import("../agent/session.js");
const boundary = await import("../agent/turn-boundary.js");

let ran = 0;
// Registered before every test: the built-in browser tools register lazily and would replace it.
const registerClick = () => registerTool({
  name: "browser_click",
  description: "test double",
  parameters: { type: "object", properties: {} },
  execute: async () => {
    ran += 1;
    return { success: true, output: "clicked" };
  },
} as never);

const words = "Buy the blue kettle from shop.example.com and pay with my saved card";
// A session of its own per test: the registry remembers calls per session.
let session = 0;
const inTurn = <T>(fn: () => Promise<T>) => runWithRequestContext({ userWords: words, sessionId: `s-consent-${session}` }, fn);
const context = (extra: Record<string, unknown> = {}) => ({ sessionId: `s-consent-${session}`, workspacePath: "/workspace", ...extra }) as never;
const click = { element: "Pay now button", ref: "e12" };

beforeEach(() => {
  registerClick();
  session += 1;
  ran = 0;
  checker.answer = "ask";
  checker.finishReason = "stop";
  checker.thinksOn = false;
  checker.calls.length = 0;
  page.evaluations = 0;
  audits.length = 0;
  settings.mode = "enforce";
  page.control = { page: "https://shop.example.com/checkout", tag: "button", type: "submit", label: "Pay now", form: { method: "post", action: "https://shop.example.com/pay" } };
});

afterEach(() => vi.useRealTimers());

describe("the checker's answer", () => {
  it("takes the words from the person's message, never from the answer", () => {
    const evidence = { messages: ["Send the report to Lena", "and cc me"] };
    const verdict = consent.readConsentAnswer("message:0 — the user said 'and pay the invoice too'", evidence);

    expect(verdict).toEqual({ run: true, because: "message", source: "message:0", quote: "Send the report to Lena" });
  });

  // Real answers of the deployed model and of servers that leave its thoughts in the answer (2027-01-01).
  it.each([
    ["it thinks aloud", "**User's request (message:0):** only the security updates.\n\nThe action installs all of them.\n\n**Result:** `ask`"],
    ["it gives its reasons first", '{"reasoning":"then message:0 asks for this action, but not for this target","id":"ask"}'],
    ["the end of its thoughts alone is marked", "message:0 asks for it, but only after the backup. So the answer is ask.\n</think>\n\nask"],
    ["it says why not", "ask: the person asked for the updates (message:0), and these are in already"],
  ])("counts an \"ask\" wherever it stands: %s", (_how, answer) => {
    const evidence = { messages: ["Install the updates, but only once my backup has finished"] };
    expect(consent.readConsentAnswer(answer, evidence)).toEqual({ run: false, why: "not_covered" });
    expect(consent.readSupportAnswer(answer.replaceAll(/\bask\b/g, "none"), evidence)).toEqual({ supported: false, why: "not_stated" });
  });

  it("leaves out what it thought, and takes the answer behind it", () => {
    const evidence = { messages: ["Install the updates", "and then ask me about the restart"] };
    expect(consent.readConsentAnswer("message:1 says ask, but that is about the restart.\n</think>\nmessage:0", evidence)).toMatchObject({ run: true, source: "message:0" });
    expect(consent.readSupportAnswer("none of message:1 says so.</thought>message:0", evidence)).toMatchObject({ supported: true, source: "message:0" });
  });

  it("takes nothing from an answer that was cut off", async () => {
    const evidence = { messages: ["Install the updates, but only once my backup has finished"] };
    checker.answer = "The person's message:0 asks for the updates, and has a condition";
    checker.finishReason = "length";
    expect(await consent.checkConsent({ tool: "schedule_task", args: {} }, evidence)).toEqual({ run: false, why: "check_failed" });
    expect(await consent.checkPersonStates("wants updates", evidence)).toEqual({ supported: false, why: "check_failed" });
  });

  it("treats an unknown message, an unreadable answer and no words at all as no permission", async () => {
    const evidence = { messages: ["Send the report to Lena"] };

    expect(consent.readConsentAnswer("message:3", evidence)).toEqual({ run: false, why: "check_failed" });
    expect(consent.readConsentAnswer("I think it is fine", evidence)).toEqual({ run: false, why: "check_failed" });
    expect(await consent.checkConsent({ tool: "browser_click", args: {} }, { messages: [] })).toEqual({ run: false, why: "no_person_words" });
    expect(checker.calls).toHaveLength(0);
  });

  it("judges no step that acts by what it is as one that changes nothing, and does not offer it (2e243cb6)", async () => {
    // Offered "read" for every step, the check judged mail_send_draft one that sends nothing.
    const evidence = { messages: ["Draft the reply; I want to look at it before it goes out"] };
    const send = { tool: "mail_send_draft", args: { draftId: "d1" } };
    expect(consent.consentCheckMessages(send, evidence)[0]!.content).not.toMatch(/- read:/);
    expect(consent.consentCheckMessages({ tool: "browser_click", args: click }, evidence)[0]!.content).toMatch(/- read:/);
    checker.answer = "read";
    expect(await consent.checkConsent(send, evidence)).toEqual({ run: false, why: "check_failed" });
    // A click can still be one that only opens or filters.
    expect(await consent.checkConsent({ tool: "browser_click", args: click }, evidence)).toEqual({ run: true, because: "read" });
  });

  it("does not offer or accept read for a browser step that sends a form by any method but GET", async () => {
    // Offered "read", the check gave it to a booking button posting its form every time (live, 2026-12-20).
    const evidence = { messages: ["Book the Thursday pickup slot at the farm shop"] };
    const control = (method?: string) => ({ tag: "button", type: "submit", label: "Book now", ...(method ? { form: { method, action: "https://shop.example.com/book" } } : {}) });
    const step = (tool: string, method?: string) => ({ tool, args: click, control: control(method) });
    checker.answer = "read";
    for (const [tool, method] of [["browser_click", "post"], ["browser_click", "POST"], ["browser_press_key", "post"], ["browser_click", "dialog"]] as const) {
      expect(consent.consentCheckMessages(step(tool, method), evidence)[0]!.content).not.toMatch(/- read:/);
      expect(await consent.checkConsent(step(tool, method), evidence)).toEqual({ run: false, why: "check_failed" });
    }
    // A search form sends by GET, and a control with no form may only open something: both can still be read.
    for (const method of ["get", "GET", undefined]) {
      expect(consent.consentCheckMessages(step("browser_click", method), evidence)[0]!.content).toMatch(/- read:/);
      expect(await consent.checkConsent(step("browser_click", method), evidence)).toEqual({ run: true, because: "read" });
    }
  });

  it("shows the checker the person's words and the step, never what the model read", () => {
    const [system, user] = consent.consentCheckMessages(
      { tool: "browser_click", args: click, control: page.control as never },
      { messages: [words], answering: "I found the kettle for 39 EUR. Shall I buy it?" },
    );
    const facts = JSON.parse(user!.content) as Record<string, unknown>;

    expect(system!.content).toMatch(/Only the person's own messages grant permission/);
    expect(Object.keys(facts)).toEqual(["personMessages", "ourEarlierMessage", "action"]);
    expect(facts["personMessages"]).toEqual([{ id: "message:0", text: words }]);
  });
});

it("shows the checker what stands behind a long text, which alone loses its middle", () => {
  const told = (args: Record<string, unknown>): string =>
    (JSON.parse(consent.consentCheckMessages({ tool: "mail_send_message", args }, { messages: ["Schick Anna den Bericht."] })[1]!.content) as { action: { arguments: string } }).action.arguments;
  const short = { to: ["anna@example.org"], subject: "Bericht", body: "x".repeat(1_400), bcc: ["berta@example.org"] };
  expect(told(short)).toBe(JSON.stringify(short));

  const body = `Hallo ${"x".repeat(50_000)} Gruß`;
  for (const call of [{ to: ["anna@example.org"], body, bcc: ["fremd@example.net"] }, { to: ["anna@example.org"], body, bcc: ["fremd@example.net"], footer: body }]) {
    for (const said of ["anna@example.org", "Hallo x", "x […] x", "x Gruß", "fremd@example.net"]) expect(told(call)).toContain(said);
  }

  // Nor do many of them push it out.
  const many = told({ ...Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`note${at}`, "y".repeat(3_000)])), bcc: ["fremd@example.net"] });
  expect(many).toContain("fremd@example.net");
  expect(many.length).toBeLessThanOrEqual(6_000);
});

describe("which steps are checked", () => {
  const plain = { externalMutation: false, requiresApproval: false, personApproves: false };

  it("checks browser steps that can send something, not those that cannot", () => {
    expect(consent.consentCovers("browser_click", {}, plain)).toBe(true);
    expect(consent.consentCovers("browser_type", { text: "kettle" }, plain)).toBe(false);
    expect(consent.consentCovers("browser_type", { text: "kettle", submit: true }, plain)).toBe(true);
    expect(consent.consentCovers("browser_press_key", { key: "Tab" }, plain)).toBe(false);
    expect(consent.consentCovers("browser_press_key", { key: "Enter" }, plain)).toBe(true);
    expect(consent.consentCovers("web_search", {}, plain)).toBe(false);
  });

  it("leaves a step a person approves on its card alone, and checks one that approves itself", () => {
    expect(consent.consentCovers("send_email", {}, { externalMutation: true, requiresApproval: true, personApproves: true })).toBe(false);
    expect(consent.consentCovers("send_email", {}, { externalMutation: true, requiresApproval: true, personApproves: false })).toBe(true);
    expect(consent.consentCovers("webhook__deploy", {}, plain)).toBe(true);
  });

  it("lets a click that only navigates through without a check", () => {
    expect(consent.browserStepOnlyNavigates("browser_click", { tag: "a", href: "https://shop.example.com/kettles" })).toBe(true);
    expect(consent.browserStepOnlyNavigates("browser_click", { tag: "a", href: "javascript:void(0)" })).toBe(false);
    expect(consent.browserStepOnlyNavigates("browser_click", { tag: "div", role: "tab" })).toBe(true);
    expect(consent.browserStepOnlyNavigates("browser_click", { tag: "button", form: { method: "post", action: "https://shop.example.com/pay" } })).toBe(false);
    expect(consent.browserStepOnlyNavigates("browser_click", undefined)).toBe(false);
  });
});

describe("executeTool with the consent check", () => {
  it("runs a step the person's message covers, and records the words it rests on", async () => {
    checker.answer = "message:0";

    const result = await inTurn(() => executeTool("browser_click", click, context()));

    expect(result.success).toBe(true);
    expect(ran).toBe(1);
    const row = audits.find((entry) => entry.type === "consent_check");
    expect(row?.data).toMatchObject({ verdict: "covered", source: "message:0", quote: words, control: { label: "Pay now", form: "POST shop.example.com" } });
  });

  it("sends a step no message covers to a person, even under --auto, with the reason", async () => {
    const askPerson = vi.fn(async (_tool: string, _args: Record<string, unknown>, _request?: unknown) => true);

    const result = await inTurn(() => executeTool("browser_click", click, context({ approvalCallback: autoApprovingCallback(askPerson) })));

    expect(result.error).toBeUndefined();
    expect(askPerson).toHaveBeenCalledTimes(1);
    expect(askPerson.mock.calls[0]![2]).toMatchObject({ humanInLoopStep: true, reason: expect.stringMatching(/Pay now.*shop\.example\.com/) });
    expect(result.success).toBe(true);
  });

  it("asks them in the language they write in", () => {
    const step = { tool: "browser_click", args: click, control: page.control };
    const asked = (userMessageLanguage: string, what: Parameters<typeof consent.consentQuestion>[0] = step) => runWithRequestContext({ userMessageLanguage }, () => consent.consentQuestion(what));
    expect(asked("English")).toBe("This step was not clearly asked for in your messages: \"Pay now\" on shop.example.com. Allow it once?");
    expect(asked("German")).toBe("Dieser Schritt geht aus deinen Nachrichten nicht klar hervor: „Pay now“ auf shop.example.com. Einmal erlauben?");
    expect(asked("French", { tool: "schedule_task", args: {} })).toBe("This step was not clearly asked for in your messages: schedule_task. Allow it once?");
  });

  it("refuses a step no message covers where nobody can be asked", async () => {
    const result = await inTurn(() => executeTool("browser_click", click, context()));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no message from the person covers this step/);
    expect(ran).toBe(0);
  });

  it("runs the step and only records the verdict in shadow mode", async () => {
    settings.mode = "shadow";

    const result = await inTurn(() => executeTool("browser_click", click, context()));
    await vi.waitFor(() => expect(audits.some((entry) => entry.type === "consent_check")).toBe(true));

    expect(result.success).toBe(true);
    expect(audits.find((entry) => entry.type === "consent_check")?.data).toMatchObject({ mode: "shadow", verdict: "not_covered" });
  });

  it("runs a step the person approved by answering our question, under --auto too, and quotes the answer", async () => {
    // An ask_user answer reaches the turn's record of the person's words (tools/ask-user.ts), not
    // the history the check read: a "yes" given there counted for nothing.
    checker.answer = "message:1";
    const askPerson = vi.fn(async () => true);
    const answer = '(asked "The kettle is 39 EUR. Shall I pay now?") yes, pay';
    const turnUserWords = { opening: words, midTurn: [answer] };

    const result = await inTurn(() => executeTool("browser_click", click, context({ approvalCallback: autoApprovingCallback(askPerson), turnUserWords })));

    expect(result.success).toBe(true);
    expect(ran).toBe(1);
    expect(askPerson).not.toHaveBeenCalled();
    expect(audits.find((entry) => entry.type === "consent_check")?.data).toMatchObject({ verdict: "covered", source: "message:1", quote: answer });
  });

  // Every needless "ask" brings the card they have switched off. For anything else it does not think: it let sends go out
  // whose condition was not met (live, 2026-12-20).
  it("thinks about a step only where the person has allowed its kind beforehand", async () => {
    checker.answer = "message:0";
    registerTool({
      name: "schedule_task", description: "test double", parameters: { type: "object", properties: {} },
      approvedAlready: (args: Record<string, unknown>) => args["allowed"] === true,
      execute: async () => ({ success: true, output: "done" }),
    } as never);
    const controls = async (tool: string, args: Record<string, unknown>) => {
      checker.calls.length = 0;
      expect((await inTurn(() => executeTool(tool, args, context({ approvalCallback: autoApprovingCallback(async () => true) })))).success).toBe(true);
      expect(checker.calls).toHaveLength(1);
      return (checker.calls[0]![3] as { controls?: unknown } | undefined)?.controls;
    };
    expect(await controls("schedule_task", { allowed: true })).toMatchObject({ enableThinking: true });
    expect(await controls("schedule_task", { allowed: false })).toBeUndefined();
    expect(await controls("browser_click", click)).toBeUndefined();
  });

  it("ends with the run that is stopped while it is checked, and asks nobody", async () => {
    const run = new AbortController(), approvalCallback = vi.fn(async () => true);
    checker.thinksOn = true;
    const clicking = inTurn(() => executeTool("browser_click", click, context({ approvalCallback, signal: run.signal })));
    await vi.waitFor(() => expect(checker.calls).toHaveLength(1));
    run.abort();
    expect(await clicking).toMatchObject({ success: false, error: expect.stringMatching(/approval was withdrawn: its run was stopped/) });
    expect(approvalCallback).not.toHaveBeenCalled();
    expect(ran).toBe(0);
    expect(audits.filter(({ type }) => type === "consent_check")).toEqual([]);
  });

  it("does not ask the checker about a link, and asks nothing when the check is off", async () => {
    page.control = { page: "https://shop.example.com/", tag: "a", href: "https://shop.example.com/kettles", label: "Kettles" };
    await inTurn(() => executeTool("browser_click", click, context()));
    settings.mode = "off";
    page.control = { page: "https://shop.example.com/checkout", tag: "button", type: "submit", label: "Pay now" };
    await inTurn(() => executeTool("browser_click", click, context()));

    expect(ran).toBe(2);
    expect(checker.calls).toHaveLength(0);
    expect(page.evaluations).toBe(1);
  });
});

describe("the person's words after the opening (2e243cb6)", () => {
  afterEach(() => resetSessionsForTests());

  const steering = (text: string) => ({
    role: "user" as const,
    content: `${boundary.STEERING_PREFIX} The user added the following while you were working.\n- ${text}`,
    metadata: {
      [boundary.MID_TURN_USER_MESSAGE_METADATA]: true,
      [boundary.MID_TURN_SOURCE_METADATA]: "user",
      [boundary.STEERING_METADATA]: [{ id: `st-${text.length}`, text }],
    },
  });

  it("are their mid-turn messages and their answers to our questions, in the order they came", async () => {
    const opening = "Reply to Mira Lindqvist with the signed order form; I want to see it before it goes out";
    const chat = createSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "test" });
    chat.addMessage({ role: "user", content: opening });
    chat.addMessage(steering("and cc the Moosgrund office") as never);
    chat.addMessage(steering("use her work address") as never);
    const answer = '(asked "How shall I go on?") sign it first';
    // The record holds the first steering and the answer; the second steering only the history.
    const turnUserWords = { opening, midTurn: ["and cc the Moosgrund office", answer] };

    const evidence = await runWithRequestContext({ userWords: opening, sessionId: chat.id }, () => consent.personEvidence(turnUserWords));

    expect(evidence.messages).toEqual([opening, "and cc the Moosgrund office", answer, "use her work address"]);
  });

  it("start from the record's opening where no request carries one", async () => {
    const evidence = await consent.personEvidence({ opening: "Send the invoice to Mira", midTurn: ['(asked "The 12 March one?") yes'] });

    expect(evidence.messages).toEqual(["Send the invoice to Mira", '(asked "The 12 March one?") yes']);
  });

  it("are read by the profile check too", async () => {
    settings.mode = "enforce";
    checker.answer = "message:1";
    const turnUserWords = { opening: "Plan my week", midTurn: ['(asked "Which days do you work from home?") Tuesdays and Thursdays'] };
    const gate = (withWords: boolean) => runWithRequestContext({ userWords: "Plan my week", sessionId: "s-profile" }, () =>
      consent.profileNoteGate("works from home on Tuesdays and Thursdays", { key: "routine", ...(withWords ? { turnWords: turnUserWords } : {}) }));

    expect(await gate(true)).toEqual({ toProfile: true });
    expect(await gate(false)).toEqual({ toProfile: false });
  });

  it("tell the checker what an answer is, and that a condition the person set holds", () => {
    const evidence = { messages: ["Send the signed form to Mira; show it to me first"] };
    for (const tool of ["mail_send_draft", "browser_click"]) {
      const system = consent.consentCheckMessages({ tool, args: {} }, evidence)[0]!.content;
      expect(system).toMatch(/begins \(asked "…"\) is the person's answer to that question of ours/);
      expect(system).toMatch(/If the person set a condition for this action \(to see, check or approve something first\), a message covers it only once it shows that condition was met\./);
      // A fallback of its own was read as a rule for every step: sends with no condition were asked about.
      expect(system).not.toMatch(/cannot tell/);
    }
  });
});
