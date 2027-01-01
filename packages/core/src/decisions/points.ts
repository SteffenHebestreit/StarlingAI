/**
 * The decision points Laya may answer: what each one asks and which answers it has.
 *
 * Laya reads the question, each option's description and a JSON "state" (the facts of the case)
 * in one window — the checkpoint's own, 1024 tokens, unless the point names a wider one (`maxLen`) —
 * and scores every option. Each option is cut to 48 tokens, so
 * the options stay short and the detail goes into the question. The wording follows the prompt of
 * the incumbent — the LLM call or rule the point replaces — so both are asked the same thing and
 * their agreement means something. The option keys are what the ledger and the statistics record:
 * renaming one starts that point's measurement over.
 */

export interface DecisionPointDefinition {
  readonly id: DecisionPointId;
  /** What is decided, in plain English, as Laya reads it. */
  readonly question: string;
  /** Each answer's key and what it means. */
  readonly options: Readonly<Record<string, string>>;
  /**
   * The answer whose misses cost quality — research skipped, a conflict hidden, gathering stopped too
   * early. Laya's other answers are taken only once it has shown it does not miss this one
   * (decisions/gate.ts). Absent where a miss costs only time.
   */
  readonly protect?: string;
  /**
   * The window Laya reads this point's case with, in tokens, where the checkpoint's own (1024) would
   * cut what the incumbent reads; the sidecar allows up to 4096 (docker/laya/app/generic.py). Part of
   * the version the gate's evidence is kept under (laya-client.ts layaModelVersion): a point read
   * through another window earns its handover again.
   */
  readonly maxLen?: number;
  /**
   * The answers Laya may give on its own; absent, all of them. The others still go to the incumbent —
   * for an answer only the incumbent can act on, such as the receptionist's "small talk", whose reply
   * only the LLM can write. Laya is asked either way, so every answer keeps being measured; an answer
   * left out here is never handed over, however well it agrees (decisions:report says so).
   */
  readonly layaMayTake?: readonly string[];
}

export type DecisionPointId =
  | "fast_lane"
  | "source_sensitive"
  | "ungrounded_draft"
  | "calculated_draft"
  | "slices_disagree"
  | "goal_met"
  | "finding_relevant"
  | "run_drifting"
  | "corrects_previous";

function point(
  id: DecisionPointId,
  question: string,
  options: Record<string, string>,
  extra: { protect?: string; maxLen?: number; layaMayTake?: readonly string[] } = {},
): DecisionPointDefinition {
  return Object.freeze({
    id,
    question,
    options: Object.freeze(options),
    ...(extra.protect ? { protect: extra.protect } : {}),
    ...(extra.maxLen !== undefined ? { maxLen: extra.maxLen } : {}),
    ...(extra.layaMayTake ? { layaMayTake: Object.freeze([...extra.layaMayTake]) } : {}),
  });
}

/** Receptionist: small talk it can answer itself, or a task for the full assistant (agent/receptionist.ts). */
export const FAST_LANE = point(
  "fast_lane",
  "An AI assistant has a quick front desk for small talk; everything else goes to the full assistant with its tools and specialists. "
  + "Decide whether the user's message is small talk the front desk can answer in one or two short sentences from what it knows about itself, "
  + "or a task. Anything that asks to do, find, create, check, compute or look up something is a task, however short.",
  {
    small_talk: "Small talk: greeting, thanks, goodbye, how are you, what is your name, what can you do.",
    task: "A task or real question: do, find, create, check, compute, explain or look up something.",
  },
  // Small talk is answered by the receptionist's model, so only "task" (hand it on) can be Laya's.
  { layaMayTake: ["task"] },
);

/** Up-front source-sensitivity judge: research before drafting? (agent/ungrounded-claim-judge.ts). */
export const SOURCE_SENSITIVE = point(
  "source_sensitive",
  "Before any answer is written, decide whether answering this message well requires specific, checkable real-world facts that "
  + "must be looked up rather than recalled: a named organisation, company, product or brand; a price, fee, rate or statistic; a law "
  + "or rule; a date or current event; how a particular real system, scheme, service or place works; or which real product or version "
  + "is best, latest or recommended. Judge the subject, not the phrasing: a general concept that works the same everywhere does not count.",
  {
    yes: "Yes: it depends on specific real-world facts that must be verified or may have changed.",
    no: "No: general knowledge, a concept in principle, reasoning, writing, code, small talk, or the user's own content.",
  },
  { protect: "yes" },
);

/** Post-draft judge: does a tool-free draft lean on unsourced external facts? (agent/ungrounded-claim-judge.ts). */
export const UNGROUNDED_DRAFT = point(
  "ungrounded_draft",
  "The assistant wrote this draft answer from memory, without any search or lookup this turn. Decide whether the draft states specific, "
  + "checkable claims about the external world as established fact: a named real organisation, company, product or brand, a price or "
  + "amount, a rate or statistic, a law or regulation, a date, or how a particular real system or place works. When genuinely unsure, "
  + "answer no.",
  {
    yes: "Yes: it relies on specific external facts that would need a source.",
    no: "No: general knowledge, a definition, reasoning, advice, a calculation, code, small talk, the user's own content, or the assistant itself.",
  },
  { protect: "yes" },
);

/**
 * An answer states figures nothing gave it: did the model work one out itself? (agent/calculation-guard.ts).
 * "yes" sends the calculation to the calculator, which writes a function and runs it.
 */
export const CALCULATED_DRAFT = point(
  "calculated_draft",
  "An AI assistant drafted this answer without running any calculation. Decide whether the draft states a result that depends on the "
  + "values of this question, so that it had to be worked out: a sum, difference, product, quotient, percentage, average, scaled or "
  + "converted amount, duration, age, date difference, area, interest, payment, probability or total, however easy it is. Recalled "
  + "values, and amounts the assistant only chose for a recipe, a plan or an agenda, do not count.",
  {
    yes: "Yes: at least one figure is the result of a calculation with this question's values.",
    no: "No: the figures are recalled, chosen, or part of a name, a version, a code or a list.",
  },
  { protect: "yes" },
);

/** Parallel slices: do independent results for one task contradict each other? (agent/sub-agent-disagreement.ts). */
export const SLICES_DISAGREE = point(
  "slices_disagree",
  "Several sub-agents answered the same task independently. Decide whether their answers materially conflict: contradictory facts, "
  + "figures, conclusions or recommendations, as opposed to merely differing in wording, detail or coverage.",
  {
    agree: "Consistent: no contradiction, only differences in wording, detail or coverage.",
    disagree: "Conflicting: they contradict each other on a fact, figure, conclusion or recommendation.",
  },
  { protect: "disagree" },
);

/** Sub-agent oversight: is the evidence already enough to answer? (agent/sub-agent.ts assessOversightGoalMet). */
export const GOAL_MET = point(
  "goal_met",
  "A worker agent is gathering evidence for a task. Given the task's acceptance criteria and the evidence gathered so far, decide whether "
  + "the goal is already met well enough to write the final answer now, so the worker should stop gathering.",
  {
    done: "Done: the evidence already covers every acceptance criterion.",
    continue: "Continue: at least one criterion is clearly not covered yet.",
  },
  { protect: "continue" },
);

/**
 * Shared-fact distillation: does fetched content hold anything relevant to the research objective?
 * (agent/sub-agent.ts distillFindingForSharedFacts). Only "irrelevant" can be Laya's alone — relevant
 * content still needs the model, the only one that can extract it. Laya reads the 6,000 characters
 * the extraction reads (about 1,500–2,000 tokens with the objective), so a relevant fact near the end
 * is read, not cut away: the window is the sidecar's cap, 4096, about twice what a case needs. The
 * call runs beside the work, and no turn waits for it (E1), so the longer read costs no turn time.
 */
export const FINDING_RELEVANT = point(
  "finding_relevant",
  "A research step fetched this content for an objective. Decide whether it contains anything relevant to the objective: concrete "
  + "facts, figures, dates, names, prices, specifications or source links about it. Navigation menus, cookie or login banners, site "
  + "chrome, errors and content about other subjects do not count.",
  {
    relevant: "Relevant: it holds at least one fact, figure, name, date, price or source that serves the objective.",
    irrelevant: "Nothing relevant: only page chrome, banners, errors or content about something else.",
  },
  { protect: "relevant", maxLen: 4096, layaMayTake: ["irrelevant"] },
);

/**
 * Sub-agent semantic progress judge: is a long run still moving toward its objective?
 * (agent/progress-verifier.ts). Only "on_track" can be Laya's alone — "drifting" winds a run down.
 */
export const RUN_DRIFTING = point(
  "run_drifting",
  "A long-running agent works toward an objective. Given the objective and a digest of its recent activity, decide whether the "
  + "activity is still moving toward the objective — not whether it is finished, polished or fast. Only clearly working on the wrong "
  + "thing, being stuck repeating itself or contradicting the objective counts as drifting; when in doubt it is on track.",
  {
    on_track: "On track: the recent activity serves the objective, even if slowly or indirectly.",
    drifting: "Drifting: clearly working on the wrong thing, stuck repeating itself, or contradicting the objective.",
  },
  { protect: "drifting", layaMayTake: ["on_track"] },
);

/**
 * The person's next message as feedback on the turn before it: does it say that answer was wrong, missed
 * the request or did not work? (agent/user-correction.ts). Asked beside the new turn, which never waits for
 * it; a "corrects" turns that earlier turn's recorded skill success into a failure. "corrects" is
 * protected: a missed correction leaves a wrong success in the skill statistics. Only "continues" can be
 * Laya's alone: a correction changes what the statistics hold.
 */
export const CORRECTS_PREVIOUS = point(
  "corrects_previous",
  "An AI assistant answered the user, and the user sent the next message. Decide whether the new message says that the previous "
  + "answer was wrong, incomplete, missed what was asked or did not work: a correction or complaint about it, however politely put. "
  + "A follow-up that builds on the answer, a new variant asked for on purpose, an answer to a question the assistant asked, a new "
  + "topic and thanks are not corrections.",
  {
    corrects: "Corrects: the message says the previous answer was wrong, missed the request or did not work.",
    continues: "Something else: a follow-up, a new variant on purpose, an answer to the assistant's question, a new topic, thanks.",
  },
  { protect: "corrects", layaMayTake: ["continues"] },
);

export const DECISION_POINTS: Readonly<Record<DecisionPointId, DecisionPointDefinition>> = Object.freeze({
  fast_lane: FAST_LANE,
  source_sensitive: SOURCE_SENSITIVE,
  ungrounded_draft: UNGROUNDED_DRAFT,
  calculated_draft: CALCULATED_DRAFT,
  slices_disagree: SLICES_DISAGREE,
  goal_met: GOAL_MET,
  finding_relevant: FINDING_RELEVANT,
  run_drifting: RUN_DRIFTING,
  corrects_previous: CORRECTS_PREVIOUS,
});
