import { describe, expect, it, vi } from "vitest";
import {
  buildCalculatedDraftMessages,
  buildCalculationDelegation,
  CALCULATION_NUDGE,
  CALCULATION_TOOL,
  calculationsOfTurn,
  calculatorDelivered,
  figuresOfUnknownOrigin,
  judgeCalculatedDraft,
  resultsOfTurn,
  withEstimatedNote,
  withUncalculatedNote,
} from "../agent/calculation-guard.js";
import { WEB_TABLE_FIRST } from "../agent/calculator.js";
import { buildSubAgentToolInventory, OUT_OF_REACH_GUIDANCE } from "../agent/sub-agent-prompt-guidance.js";
import { getToolTier, requiresSandbox } from "../guardrails/tool-tiers.js";
import { frameUntrusted } from "../guardrails/untrusted-content.js";
import type { ChatProvider } from "../providers/index.js";

const today = new Date(2026, 11, 22);

describe("the note under figures no calculation backs", () => {
  const note = (wrong: Array<{ figure: string; value: number }>, left = wrong.map(({ figure }) => figure)) => withEstimatedNote("Antwort.", { wrong, left });

  it("names a wrong figure once, with its value to the cent, and says nothing of others when there are none", () => {
    const text = note([{ figure: "69.248", value: 67286.6666 }, { figure: "69.248", value: 67286.6666 }, { figure: "24,7", value: 24.030952 }]);
    expect(text).toMatch(/^Antwort\.\n\n\*(Hinweis|Note):/);
    expect(text).toMatch(/67\.286,67 \(im Text: 69\.248\); 24,031 \(im Text: 24,7\)\.|67,286\.67 \(in the text: 69\.248\); 24\.031 \(in the text: 24,7\)\./);
    expect(text).not.toMatch(/überschlagen|estimates/);
  });

  it("writes a year without a separator, and names figures that stay open beside a wrong one", () => {
    const text = note([{ figure: "2040", value: 2044 }], ["2040", "840"]);
    expect(text).toMatch(/2044 \((im Text|in the text): 2040\)/);
    expect(text).toMatch(/überschlagen|estimates/);
    expect(withEstimatedNote("Antwort.")).toMatch(/überschlagen|estimates/);
  });
});

describe("whether the calculator has calculated in this turn", () => {
  const ran = { attempted: 1, failed: 0, succeededWithOutput: 1 };
  const turn = (metadata: Record<string, unknown>, content = "result: 4.8") => calculatorDelivered([{ role: "user", content: "Wie lange?" }, { role: "tool", content, metadata }]);
  const nestedCalls = [{ agentName: "calculator" }, { agentName: "coder" }];

  it("its own delegation says so by its record, a fan-out by the record of whose code ran", () => {
    expect(turn({ agentName: "calculator", specialistExecutions: ran })).toBe(true);
    expect(turn({ agentName: "calculator" })).toBe(false);
    expect(turn({ nestedCalls, specialistExecutions: ran, calculatorRan: true })).toBe(true);
    // the coder's code beside a calculator that had no interest rate
    expect(turn({ nestedCalls, specialistExecutions: ran })).toBe(false);
    expect(turn({ agentName: "calculator", specialistExecutions: ran }, "Error: timed out")).toBe(false);
  });
});

describe("what the turn's tools returned", () => {
  const calculator = { agentName: "calculator", specialistExecutions: { attempted: 1, failed: 0, succeededWithOutput: 1 } };
  const history = [
    { role: "user", content: "Rate bei 3,65 %?" },
    { role: "tool", content: "1.153,54 €", metadata: calculator },
    { role: "assistant", content: "1.153,54 €." },
    { role: "user", content: "Und bei 4,1 %?" },
    { role: "tool", content: "Delegated result from calculator — TASK COMPLETED.\nIMPORTANT: Relay ALL specific details.\nObserved evidence:\n[calculator]: 1.245,42 €", metadata: calculator },
    { role: "tool", content: "Error: timed out", metadata: calculator },
    { role: "tool", content: "Der Leitzins steht bei 2 %.", metadata: { agentName: "researcher" } },
    { role: "tool", content: "91,88 € mehr", metadata: { nestedCalls: [calculator] } },
  ];

  it("the calculator's results alone and bare, or after everything else; those of earlier turns and failures not", () => {
    expect(calculationsOfTurn(history)).toBe("1.245,42 €\n\n---\n\n91,88 € mehr");
    expect(resultsOfTurn(history)).toMatch(/^Der Leitzins steht bei 2 %\.\n\n---\n\nDelegated result[^]+1\.245,42 €\n\n---\n\n91,88 € mehr$/);
    expect(calculationsOfTurn(history.slice(0, 4))).toBe("");
  });

  it("a failed call on another machine is no result either, inside its block of outside text", () => {
    const turn = (content: string) => resultsOfTurn([{ role: "user", content: "Wie voll ist die Platte?" }, { role: "tool", content: frameUntrusted("another machine", content) }]);

    expect(turn("Error: exit code 255, port 22 refused")).toBe("");
    expect(turn("/dev/sda1 81%")).toContain("/dev/sda1 81%");
  });

  it("a calculator that failed returned no result, however long its report is", () => {
    const failed = { role: "tool", content: "Delegated task to calculator — TASK FAILED.\nObserved evidence:\n[calculator]: Timed out after 120 s, 1.245,42 € not confirmed.", metadata: { agentName: "calculator", specialistExecutions: { attempted: 1, failed: 1, succeededWithOutput: 0 } } };
    expect(calculationsOfTurn([{ role: "user", content: "Und bei 4,1 %?" }, failed])).toBe("");
  });
});

describe("which figures of a draft nothing the turn received contains", () => {
  const user = (content: string) => ({ role: "user", content });

  it("the question's own values and today's date are received, the worked-out result is not", () => {
    const draft = "19 % von 4.870 € sind 925,30 €. Stand 22.12.2026.";
    expect(figuresOfUnknownOrigin(draft, [user("Was sind 19 % von 4870 Euro?")], today)).toEqual(["925,30"]);
  });

  it("what a tool returned is received, in either notation, and so is an earlier answer", () => {
    const messages = [user("Und die Rate?"), { role: "assistant", content: "Die Restschuld beträgt 212.713,33 €." }, { role: "tool", content: "result: {\"rate_eur\": 1306.67}" }];
    expect(figuresOfUnknownOrigin("Die Rate ist 1.306,67 €, die Restschuld 212.713,33 €.", messages, today)).toEqual([]);
  });

  it("a figure of one digit proves nothing and is not reported, with or without cents", () => {
    expect(figuresOfUnknownOrigin("Das sind 8 Jahre für 5,00 €.", [user("Wie alt ist jemand von 2018?")], today)).toEqual([]);
  });

  it("what the calculator answered may be rounded to two digits, what a page says may not", () => {
    const returned = (agentName: string) => [user("Wie lange?"), { role: "tool", content: "4.843 Stunden, 290,7 Minuten", metadata: { agentName } }];
    expect(figuresOfUnknownOrigin("Rund 4,8 Stunden, etwa 290 Minuten.", returned("calculator"), today)).toEqual([]);
    expect(figuresOfUnknownOrigin("Rund 4,8 Stunden.", returned("researcher"), today)).toEqual(["4,8"]);
  });

  it("a date the turn holds in one notation is received in the others", () => {
    const messages = [user("Wann sind 90 Tage um?"), { role: "tool", content: "result: {\"end\": \"2027-03-22\"}" }];
    expect(figuresOfUnknownOrigin("Am 22.03.2027.", messages, today)).toEqual([]);
    expect(figuresOfUnknownOrigin("On 2027-05-14.", [user("Bis zum 14.05.2027?")], today)).toEqual([]);
    expect(figuresOfUnknownOrigin("Am 23.03.2027.", messages, today)).toEqual(["23.03.2027"]);
  });

  it("today's date does not explain a three-digit result as its rounding", () => {
    expect(figuresOfUnknownOrigin("Das sind 203.", [user("7 mal 29?")], today)).toEqual(["203"]);
    expect(figuresOfUnknownOrigin("Das sind 221.", [user("13 mal 17?")], today)).toEqual(["221"]);
  });
});

describe("the judge", () => {
  const provider = (content: string) => {
    const complete = vi.fn(async () => ({ content, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" }));
    return { complete, provider: { complete } as unknown as ChatProvider };
  };
  const input = { request: "Was sind 19 % von 4870 Euro?", draft: "Das sind 925,30 €.", figures: ["925,30"] };

  it("reads the question, the draft and the figures", async () => {
    const { complete, provider: chat } = provider("VERDICT: yes");
    expect(await judgeCalculatedDraft(chat, input)).toBe(true);
    const [messages] = complete.mock.calls[0] as unknown as [Array<{ role: string; content: string }>];
    expect(messages[1]!.content).toContain("Was sind 19 % von 4870 Euro?");
    expect(messages[1]!.content).toContain("Das sind 925,30 €.");
    expect(messages[1]!.content).toMatch(/contains: 925,30$/);
  });

  it("\"no\" is no, and an answer without a verdict decides nothing", async () => {
    expect(await judgeCalculatedDraft(provider("VERDICT: no").provider, input)).toBe(false);
    expect(await judgeCalculatedDraft(provider("").provider, input)).toBeUndefined();
    expect(await judgeCalculatedDraft(null, input)).toBeUndefined();
  });

  it("the prompt stays bounded for a long draft with many figures", () => {
    const figures = Array.from({ length: 500 }, (_, i) => String(1000 + i));
    const chars = buildCalculatedDraftMessages("x".repeat(9_000), "y".repeat(50_000), figures).reduce((sum, message) => sum + String(message.content).length, 0);
    expect(chars).toBeLessThan(9_000);
  });
});

describe("the delegation in place of the draft", () => {
  const history = [
    { role: "user", content: "Was kostet der Akku?" },
    { role: "assistant", content: "Der Akku kostet 389 €." },
    { role: "user", content: "Und vier davon mit 3 % Skonto?" },
    { role: "system", content: "[DOCUMENT CONTEXT]\npreise.csv\nAkku;389" },
    { role: "tool", content: "Error: timed out after 30 s" },
    { role: "tool", content: "Versand laut Händler: 14,90 €" },
  ];

  it("hands the calculator the request, the exchange before it, and what the turn found", () => {
    const { arguments: args, documents } = buildCalculationDelegation("Und vier davon mit 3 % Skonto?", history, { priorUserRequest: "Was kostet der Akku?", priorAssistantAnswer: "Der Akku kostet 389 €." });
    expect(args.agentName).toBe("calculator");
    expect(args.task.startsWith("Und vier davon mit 3 % Skonto?")).toBe(true);
    expect(args.context).toContain("Der Akku kostet 389 €.");
    expect(documents).toContain("Akku;389");
    expect(documents).toContain("Versand laut Händler: 14,90 €");
    expect(documents).not.toContain("timed out");
  });

  it("keeps the turn's results out of the arguments, which the history keeps", () => {
    const { arguments: args } = buildCalculationDelegation("Und vier davon?", history, {});
    expect(JSON.stringify(args)).not.toContain("14,90");
  });

  it("carries no documents when the turn has read and found nothing", () => {
    expect(buildCalculationDelegation("17 mal 23?", [{ role: "user", content: "17 mal 23?" }], {})).not.toHaveProperty("documents");
  });

  it("keeps the latest results when there are too many", () => {
    const many = [{ role: "user", content: "Summe?" }, ...Array.from({ length: 12 }, (_, i) => ({ role: "tool", content: `Fund ${i} ${"z".repeat(5_000)}` }))];
    const { documents } = buildCalculationDelegation("Summe?", many, {});
    expect(documents!.length).toBeLessThan(21_000);
    expect(documents).toContain("Fund 11 ");
    expect(documents).not.toContain("Fund 0 ");
  });
});

describe("the tool", () => {
  it("runs a program: sandboxed, read-only, no approval", () => {
    expect(requiresSandbox(CALCULATION_TOOL)).toBe(true);
    expect(getToolTier(CALCULATION_TOOL)).toMatchObject({ tier: 0, requiresPerCallApproval: false });
  });

  it("the nudge names no figure, which the run would then count as received, and a file comes first", () => {
    expect(`${CALCULATION_NUDGE} ${WEB_TABLE_FIRST}`).not.toMatch(/\d/);
    expect(CALCULATION_NUDGE).toMatch(/correct the file before you answer/);
  });

  it("an agent with web_table is told what stays with it, and the calculator keeps its own word on missing values", () => {
    const both = buildSubAgentToolInventory(["web_table", "web_fetch", CALCULATION_TOOL], "researcher");
    expect(both).toContain("any other number");
    expect(both).toContain(WEB_TABLE_FIRST);
    const alone = buildSubAgentToolInventory([CALCULATION_TOOL, "share_finding"], "calculator");
    expect(alone).not.toContain("web_table");
    expect(alone).not.toContain(OUT_OF_REACH_GUIDANCE);
    expect(buildSubAgentToolInventory([CALCULATION_TOOL, "share_finding"], "evidence_analyst")).toContain(OUT_OF_REACH_GUIDANCE);
  });

  it("an agent without the tool is told what to do with a number instead, where there is a calculator", () => {
    const told = (tools: string[]) => buildSubAgentToolInventory(tools, "some_agent", { calculatorAvailable: true });
    expect(told(["mail_read", "share_finding"])).toContain("report each of the figures");
    expect(told(["search_agents", "delegate_to_agent"])).toContain("hand a total, difference, percentage or conversion to calculator with delegate_to_agent");
    expect(told(["shell_exec", "read_file", "delegate_to_agent"])).toContain("from a command or a short script you run");
    expect(told([CALCULATION_TOOL, "delegate_to_agent"])).not.toContain("to calculator with");
    // A builder has its figures in its task, and without the service nobody could work the number out.
    const plain = buildSubAgentToolInventory(["mail_read", "share_finding"], "mail_agent");
    expect(plain).not.toContain("work");
    expect(told(["generate_image"])).toBe(buildSubAgentToolInventory(["generate_image"], "some_agent"));
  });

  it("an answer whose calculation failed says so, and one that could not take up its result shows it", () => {
    expect(withUncalculatedNote("Das sind 42 €.\n")).toMatch(/^Das sind 42 €\.\n\n\*.+\*$/);
    expect(withUncalculatedNote("Das sind 42 €.", "43,50 €")).toMatch(/^Das sind 42 €\.\n\n\*.+\*\n\n43,50 €$/);
  });
});
