import { describe, expect, it } from "vitest";
import { buildFactsFirstSynthesisMessages } from "../agent/sub-agent.js";

/**
 * Facts-first synthesis (audit 1dc806bf): the forced-synthesis passes used to
 * feed the model the full ~20K-token raw history, which the slow 35B failed to
 * synthesize ("produced no final response" even unbounded). The fix builds the
 * synthesis prompt from the compact CURATED FINDINGS instead. This locks the
 * prompt shape: task + findings as the source material, with anti-fabrication
 * and no-tools instructions.
 */
describe("buildFactsFirstSynthesisMessages", () => {
  const task = "Design a portable ESP32 audio recorder with the IM73A135V01 mic and give a BOM.";
  const findings = "- IM73A135V01: Infineon analog MEMS mic, 73 dB(A) SNR, IP57 (Source: infineon.com)\n- ESP32-S3 has two I2S peripherals (Source: docs.espressif.com)";

  it("puts the task and curated findings into the prompt as the source material", () => {
    const msgs = buildFactsFirstSynthesisMessages(task, findings);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[1]!.role).toBe("user");
    const user = String(msgs[1]!.content);
    expect(user).toContain(task);
    expect(user).toContain("IM73A135V01: Infineon analog MEMS mic");
    expect(user).toContain("docs.espressif.com");
    expect(user).toMatch(/CURATED FINDINGS/i);
  });

  it("instructs the model to write the answer, not call tools, and not fabricate", () => {
    const sys = String(buildFactsFirstSynthesisMessages(task, findings)[0]!.content);
    expect(sys).toMatch(/final answer/i);
    expect(sys).toMatch(/do NOT call any tools/i);
    expect(sys).toMatch(/never invent|unverified/i);
    // Anti-conflation: don't transfer a spec from one component to another.
    expect(sys).toMatch(/never carry a spec from one component/i);
  });

  it("does NOT carry raw conversation history (the input the 35B chokes on)", () => {
    // The whole point: the synthesis input is task + findings only.
    const msgs = buildFactsFirstSynthesisMessages(task, findings);
    const joined = msgs.map((m) => String(m.content)).join("\n");
    expect(joined).not.toContain("Web Search Results for:");
    expect(joined).not.toContain("Page state");
  });
});

// Session 16e82a27: a plan step's synthesis, without the rest of the plan, built the next step's web app.
describe("buildFactsFirstSynthesisMessages with the run's context", () => {
  const task = "STEP s1 — research\n\n[USER'S OWN WORDS] Recherchiere die Fragen und baue dann die App.";
  const findings = "- Die Prüfung hat 39 Fragen (Source: example.test)";
  const context = "THE REST OF THE PLAN — Do only your STEP.\n- s2 (content_writer): build the app";
  const CLOSING = "Write the complete final answer now.";

  it("puts the context after the findings, right before the closing line, and says to answer only the own step", () => {
    const [system, user] = buildFactsFirstSynthesisMessages(task, findings, context).map((m) => String(m.content));
    expect(user!.startsWith(`TASK:\n${task}\n\nCURATED FINDINGS`)).toBe(true);
    expect(user!.endsWith(`${findings}\n\nContext:\n${context}\n\n${CLOSING}`)).toBe(true);
    expect(system).toContain("answer only your own step: do not do their part");
  });

  it("is the prompt it always was when the run had no context", () => {
    const without = buildFactsFirstSynthesisMessages(task, findings);
    expect(buildFactsFirstSynthesisMessages(task, findings, "  \n ")).toEqual(without);
    expect(String(without[0]!.content)).not.toContain("own step");
    expect(String(without[1]!.content)).toBe(`TASK:\n${task}\n\nCURATED FINDINGS (already gathered + verified this run — your source material):\n${findings}\n\n${CLOSING}`);
  });

  it("keeps the head of a long context and says it was clipped", () => {
    const head = "THE REST OF THE PLAN — Do only your STEP.";
    const user = String(buildFactsFirstSynthesisMessages("t", findings, `${head}${"x".repeat(5_000)}`)[1]!.content);
    const block = user.slice(user.indexOf("Context:\n"));
    expect(block.startsWith(`Context:\n${head}`)).toBe(true);
    expect(block).toContain("…(context clipped)");
    expect(block.length).toBeLessThan(2_600);
    expect(block.endsWith(CLOSING)).toBe(true);
  });
});
