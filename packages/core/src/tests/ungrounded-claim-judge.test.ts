import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  buildUngroundedClaimJudgeMessages,
  buildSourceSensitiveQuestionJudgeMessages,
  parseUngroundedClaimVerdict,
  UNGROUNDED_JUDGE_MIN_CHARS,
} from "../agent/ungrounded-claim-judge.js";
import { UNGROUNDED_DRAFT } from "../decisions/points.js";

describe("buildUngroundedClaimJudgeMessages", () => {
  it("puts the question and draft in the user turn and asks for a one-line VERDICT", () => {
    const msgs = buildUngroundedClaimJudgeMessages("wie funktioniert das Pfand-System in Dänemark", "Das System läuft über FDB …");
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[1]!.role).toBe("user");
    expect(msgs[0]!.content).toMatch(/VERDICT: yes/);
    expect(msgs[0]!.content).toMatch(/VERDICT: no/);
    // The judge must know the draft ran WITHOUT retrieval — that is the whole premise.
    expect(String(msgs[0]!.content).toLowerCase()).toContain("without any web search");
    expect(msgs[1]!.content).toContain("wie funktioniert das Pfand-System in Dänemark");
    expect(msgs[1]!.content).toContain("Das System läuft über FDB");
  });

  it("carries no topic/language keyword table — same prompt shape regardless of subject", () => {
    const a = buildUngroundedClaimJudgeMessages("q1", "draft one");
    const b = buildUngroundedClaimJudgeMessages("q2", "draft two");
    expect(a[0]!.content).toBe(b[0]!.content); // system prompt is subject-independent
  });

  it("clips an oversized draft so the routing-tier prompt stays cheap", () => {
    const huge = "x".repeat(10_000);
    const msgs = buildUngroundedClaimJudgeMessages("q", huge);
    expect(msgs[1]!.content).toContain("…[truncated]");
    expect(String(msgs[1]!.content).length).toBeLessThan(6_000);
  });

  it("weighs the SUBJECT (concept in principle vs specific real-world scheme), not the phrasing", () => {
    const content = String(buildUngroundedClaimJudgeMessages("q", "d")[0]!.content).toLowerCase();
    expect(content).toContain("judge the subject");
    expect(content).toContain("in principle");        // concept side → no
    expect(content).toContain("specific real-world");  // real-world scheme side → yes
  });
});

describe("what the assistant says of itself", () => {
  const firstLines = (sources?: Parameters<typeof buildUngroundedClaimJudgeMessages>[2]) => String(buildUngroundedClaimJudgeMessages("q", "d", sources)[0]!.content).split("\n").slice(0, 2);

  it("is left aside before anything is decided, in a first question as in a conversation: it was sent to the web and shown with a warning", () => {
    const [, aside] = firstLines();
    expect(aside).toMatch(/^First leave aside every sentence of the draft about the assistant itself: what it can and cannot do here/);
    expect(aside).toContain("which of the user's computers and accounts it is connected with");
    expect(aside).toContain("when none is left, the answer is 'no'");
    expect(firstLines({ earlier: "User: x" })[1]).toBe(aside);
    expect(firstLines({ calculated: "51" })[1]).toBe(aside);
  });

  it("but not what it says is in an account, in a file or on a computer: mails and appointments it never looked up passed", () => {
    expect(firstLines()[1]).toContain("What is in an account or a file or on a computer is not among them: that it would have had to look up.");
  });

  it("is a 'no' for the small model that may answer in the judge's place as well", () => {
    expect(UNGROUNDED_DRAFT.options["no"]).toMatch(/the user's own content, or the assistant itself\.$/);
  });
});

describe("what already has a source, beside the draft", () => {
  const sources = { earlier: "User: 245.000 € zu 3,65 %?\n\nAssistant: 1.153,54 € im Monat.", calculated: "Rate: 1.245,42 €" };

  it("is shown before the question, and the judge is no longer told that nothing was called", () => {
    const [system, user] = buildUngroundedClaimJudgeMessages("Und bei 4,1 %?", "Dann sind es 1.245,42 €.", sources).map(({ content }) => String(content));
    const at = [sources.earlier, sources.calculated, "User question:\nUnd bei 4,1 %?", "Assistant draft answer:\nDann sind es"].map((part) => user!.indexOf(part));
    expect(at.every((position, i) => position > (at[i - 1] ?? -1))).toBe(true);
    expect(system).not.toContain("other tool call");
    expect(system).toContain("purely from the model's memory, like everything else the draft states that is not in the messages shown to you");
    expect(system).toContain("the earlier exchange already contains");
  });

  it("each part only where there is one, and the wording without any stays as it was", () => {
    const user = (given: Parameters<typeof buildUngroundedClaimJudgeMessages>[2]) => String(buildUngroundedClaimJudgeMessages("q", "d", given)[1]!.content);
    expect(user({ earlier: "User: x" })).not.toContain("calculator");
    expect(user({ calculated: "51" })).not.toContain("Earlier in this conversation");
    expect(buildUngroundedClaimJudgeMessages("q", "d", { earlier: "", calculated: "" })).toEqual(buildUngroundedClaimJudgeMessages("q", "d"));
    const [system, first] = buildUngroundedClaimJudgeMessages("q", "d").map(({ content }) => String(content));
    // The wording measured for first questions. Changed on purpose, it is to be measured again.
    expect(createHash("sha256").update(system!).digest("hex")).toBe("8395ced8f664efe5bf181a52d01877f126f9f947958a1e898fc924d2bd9a0f1f");
    expect(first).toBe("User question:\nq\n\nAssistant draft answer:\nd");
  });

  it("a value the assistant brought into the calculation itself is named under its result, and stays from memory", () => {
    const [system, user] = buildUngroundedClaimJudgeMessages("Was kostet mich das bei Ionity?", "d", { calculated: "1.884,31 €", ownInputs: ["0,79", "2,95"] }).map(({ content }) => String(content));
    expect(user).toContain("1.884,31 €\nGiven to the calculator by the assistant, not by the user: 0,79; 2,95\n\nUser question:");
    expect(system).toContain("the calculator looks nothing up");
    const remembered = String(buildUngroundedClaimJudgeMessages("q", "d", { calculated: "133,92 €", rememberedFacts: ["Tarif: 0,31 €/kWh", "Trockner: 2,4 kWh"] })[1]!.content);
    expect(remembered).toContain("133,92 €\nTaken from what the assistant has remembered about the user: Tarif: 0,31 €/kWh; Trockner: 2,4 kWh\n\nUser question:");
    const without = buildUngroundedClaimJudgeMessages("q", "d", { earlier: "User: x", ownInputs: ["0,79"] }).map(({ content }) => String(content)).join("\n");
    expect(without).not.toMatch(/0,79|looks nothing up/);
  });

  it("of a long result the end is shown: the last calculation is the one the draft is written from", () => {
    const user = String(buildUngroundedClaimJudgeMessages("q", "d", { calculated: `first${"x".repeat(20_000)}last` })[1]!.content);
    expect(user).toMatch(/…\[truncated\]\nx+last\n\nUser question/);
    expect(user).not.toContain("first");
    expect(user.length).toBeLessThan(12_300);
  });
});

describe("parseUngroundedClaimVerdict — fail-safe toward NOT triggering", () => {
  it("returns true only on an explicit affirmative verdict", () => {
    expect(parseUngroundedClaimVerdict("VERDICT: yes")).toBe(true);
    expect(parseUngroundedClaimVerdict("verdict:YES")).toBe(true);
    expect(parseUngroundedClaimVerdict("Reasoning …\nVERDICT: yes")).toBe(true);
  });

  it("returns false on a negative verdict", () => {
    expect(parseUngroundedClaimVerdict("VERDICT: no")).toBe(false);
    expect(parseUngroundedClaimVerdict("VERDICT:NO")).toBe(false);
  });

  it("returns false on a missing/garbled marker or empty reply (no over-trigger on parse miss)", () => {
    expect(parseUngroundedClaimVerdict("")).toBe(false);
    expect(parseUngroundedClaimVerdict("I think this answer looks mostly fine to me honestly")).toBe(false); // no yes/no token
    expect(parseUngroundedClaimVerdict("maybe?")).toBe(false);
  });

  it("honors a bare OR trailing yes/no even without the VERDICT label (verbose small-model replies)", () => {
    expect(parseUngroundedClaimVerdict("yes")).toBe(true);
    expect(parseUngroundedClaimVerdict("ja")).toBe(true);
    // A small routing model that drops the label but concludes with yes/no is honored via the LAST
    // token (models conclude at the end) — this is the reliability fix so the up-front classifier does
    // not silently fail to NO on a verbose reply (audit 0b86d025: it never engaged).
    expect(parseUngroundedClaimVerdict("This names a specific operator and prices, so yes")).toBe(true);
    expect(parseUngroundedClaimVerdict("This is general knowledge, so no")).toBe(false);
    expect(parseUngroundedClaimVerdict("There are no official sources cited, but it asserts an operator, therefore yes")).toBe(true);
  });
});

// End-to-end shape with an injected fake model: the judge messages carry the draft, so a model that
// keys on the draft content produces the expected verdict. This is the same seam runtime.ts uses
// (build messages → provider.complete → parse), without pulling in the full runtime.
describe("judge round-trip with an injected model", () => {
  const fakeModel = (draftAssertsSpecifics: (draft: string) => boolean) =>
    async (msgs: ReturnType<typeof buildUngroundedClaimJudgeMessages>) => {
      const draft = msgs[1]!.content ?? "";
      return `VERDICT: ${draftAssertsSpecifics(draft) ? "yes" : "no"}`;
    };

  it("triggers on a prose named-entity fabrication that carries NO numbers", async () => {
    // The exact shape the structural counter misses: a specific wrong operator, zero fact-shape tokens.
    const draft = "Das dänische Pfandsystem wird zentral über die Genossenschaft FDB und den Anbieter "
      + "Returpant betrieben, und jeder Händler ist gesetzlich verpflichtet, die Flaschen zurückzunehmen.";
    const complete = fakeModel((d) => /Returpant|FDB/.test(d));
    const verdict = parseUngroundedClaimVerdict(await complete(buildUngroundedClaimJudgeMessages("Pfand DK?", draft)));
    expect(verdict).toBe(true);
    expect(draft.length).toBeLessThan(UNGROUNDED_JUDGE_MIN_CHARS); // fixture is short; runtime floor is separate
  });

  it("does NOT trigger on a general-knowledge / reasoning answer", async () => {
    const draft = "A hash map stores key-value pairs and offers average constant-time lookup by hashing the "
      + "key into a bucket index; collisions are handled by chaining or open addressing.";
    const complete = fakeModel(() => false);
    const verdict = parseUngroundedClaimVerdict(await complete(buildUngroundedClaimJudgeMessages("how does a hash map work?", draft)));
    expect(verdict).toBe(false);
  });
});

// The UP-FRONT classifier reads the QUESTION (no draft) so the runtime can force research BEFORE the
// model drafts — fixing the "answer, then research" ordering (audit a75e1c26 follow-up).
describe("buildSourceSensitiveQuestionJudgeMessages", () => {
  it("classifies the question (no draft) and asks for a one-line VERDICT", () => {
    const msgs = buildSourceSensitiveQuestionJudgeMessages("Wie funktioniert das Pfandsystem in Dänemark?");
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[1]!.role).toBe("user");
    expect(msgs[1]!.content).toBe("Wie funktioniert das Pfandsystem in Dänemark?"); // question only, no draft
    expect(msgs[0]!.content).toMatch(/VERDICT: yes/);
    expect(msgs[0]!.content).toMatch(/VERDICT: no/);
    expect(String(msgs[0]!.content).toLowerCase()).toContain("before any answer is written");
  });

  it("is subject-independent (no topic keyword table)", () => {
    const a = buildSourceSensitiveQuestionJudgeMessages("q1");
    const b = buildSourceSensitiveQuestionJudgeMessages("q2");
    expect(a[0]!.content).toBe(b[0]!.content);
  });

  // Regression (audit c88851e8): the classifier returned upfront_source_sensitive_clear on
  // "wie funktioniert das pfand-system in dänemark?" — a false negative from the blanket "unsure → no"
  // treating a named country's scheme like a general "how does X work" concept. The prompt must now
  // discriminate on the SUBJECT (specific real-world scheme → yes; general concept → no), semantically,
  // with NO topic keyword table.
  it("discriminates the SUBJECT (specific real-world scheme vs general concept), not the phrasing", () => {
    const content = String(buildSourceSensitiveQuestionJudgeMessages("q")[0]!.content).toLowerCase();
    expect(content).toContain("judge the subject");
    expect(content).toContain("particular real thing"); // the 'yes' side: a named real scheme/institution
    expect(content).toContain("in principle");          // the 'no' side: a general concept
    // No topic/keyword table for the repro itself.
    expect(content).not.toContain("pfand");
    expect(content).not.toContain("denmark");
    expect(content).not.toContain("deposit");
  });

  it("round-trips: a model keying on 'how a specific real system works' says yes; a creative task says no", async () => {
    const model = (assertsSourceSensitive: (q: string) => boolean) =>
      (q: string) => `VERDICT: ${assertsSourceSensitive(q) ? "yes" : "no"}`;
    const srcSensitive = model((q) => /pfand|deposit|system/i.test(q));
    const creative = model(() => false);
    expect(parseUngroundedClaimVerdict(srcSensitive(String(buildSourceSensitiveQuestionJudgeMessages("how does the deposit system work?")[1]!.content)))).toBe(true);
    expect(parseUngroundedClaimVerdict(creative(String(buildSourceSensitiveQuestionJudgeMessages("write me a short poem")[1]!.content)))).toBe(false);
  });
});
