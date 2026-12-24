# Staged orchestration — layered small-prompt pipeline

> Status: **design** (June 2026). Tracks the decomposition of the monolithic
> orchestrator prompt into staged agents that each carry a small, role-specific
> prompt. Every behavioural slice ships behind a default-off flag and is
> `pass^k`-gated before it can become the default (see CONTRIBUTING → reliability
> eval). This is the architectural form of the prompt-diet / latency work.

## Why

Today every orchestrator LLM call carries one ~24.7K-token main-assistant system
prompt (`session.systemPrompt`, sent on every iteration at
[runtime.ts](../packages/core/src/agent/runtime.ts) `buildSystemMessages`). It
bundles *every* role: receptionist rules, routing, swarm rules, tool-use
discipline, orchestration strategy, synthesis, memory, and security. On a slow
local model that is ~25–28 s of **prefill per call**, and an `--auto` turn makes
several calls (plan → post-tool iterations → synthesis). Splitting the monolith
so each stage gets only the directive it needs cuts per-call prefill and makes
each stage's job legible.

## Target pipeline

```
Receptionist (tiny prompt, routing-tier model)
  ├─ trivial → answer now                              [EXISTS: receptionist.ts]
  └─ <ESCALATE> →
       Discovery: search_agents + search_workflows (+ skills) in PARALLEL
                                                        [tools EXIST; parallel handoff = gap]
         → Coordinator (plan-only prompt): ordered MAIN steps, each with
           parallel SUBSTEPS                            [mission_coordinator + record_plan + run_task_graph EXIST]
             → Execute: sub-agents (own small prompts); a parallelGroup runs
               concurrently, main steps in order        [EXISTS]
                 → QA gate (check prompt): answer vs the plan's acceptance criteria
                     ├─ pass → deliver
                     └─ flaws → back to Coordinator to plan fixes; loop until
                       QA passes (bounded rounds)        [riskGatedQA EXISTS; formalise as the gate]
```

## What exists vs. the gap

| Stage | Today | Gap |
|---|---|---|
| Receptionist | `receptionist.ts`: deterministic gate + few-hundred-token micro-call; trivial→answer, else `<ESCALATE>` | none |
| Discovery | `search_agents` / `search_workflows` / `search_skills` tools | fire them in parallel on escalation and hand the candidate set to the coordinator |
| Coordinator | the 24.7K main assistant plans + delegates | run it as a **distinct small-prompt stage** (plan-making + execution only) |
| Plan shape | `record_plan` (steps, `parallelGroup`, `dependsOn`), `run_task_graph` | already supports ordered main-steps + parallel substeps |
| Execute | sub-agents have their own small prompts (~5K, not 24.7K) | none |
| QA gate | `riskGatedQA` verify-and-repair vs acceptance criteria | formalise as the **delivery gate** with bounded loopback to the coordinator |

**The gap is prompt decomposition + stage routing, not new capabilities.** The
capabilities are all present; they are just multiplexed through one oversized
prompt.

## Incremental build order (each slice: default-off flag → `pass^k` → default-on)

- **S1 — lean synthesis prompt.** The final synthesis call is terminal (it does
  not route or delegate), yet it re-sends the full routing/swarm/tool-discipline
  prompt. Give it a compact "synthesise the gathered evidence into the final
  answer that meets the plan's acceptance criteria; copy facts exactly; never
  claim truncation" prompt. Biggest, safest single-call prefill win. Gate:
  `pass^k` on a multi-section builder case + answer-completeness.
- **S2 — lean planning prompt.** The planning/routing call keeps routing + swarm
  rules but drops synthesis / response-format / personality boilerplate.
- **S3 — QA delivery gate with bounded coordinator loopback.** *(core +
  runtime wire landed, default-off — `pass^k` pending.)* Generalises the
  one-shot `riskGatedQA` repair into a bounded loop: a QA check verdicts the
  final answer against the plan's acceptance criteria, and on a `FAIL` the
  concrete flaws are handed back for one improvement pass, repeating until the
  check passes or `qaDeliveryLoopMaxRounds` is reached. A rewrite ships only once
  a verdict has passed it; otherwise the answer the loop was given ships, the
  rewrite nobody could check (the last round's) is not made, and the audit row
  records `repairWithheld` (`orchestration.qaShipUnconfirmedRepairs` brings back
  shipping the last rewrite). An answer that ships under a failing verdict says so:
  a caveat above it quotes what the last failing verdict named about that very text
  (`shippedFlaws`; the audit row records `failedAnswerCaveated`) and asks the reader
  to check the statements it names. It reports the objection and does not endorse
  it, since the verdict also fails correct answers. In session 2e243cb6 an answer
  saying a form was signed and sent, over an unsigned attachment, shipped with no
  word of the verdict that had named it. Where planned steps did not run, their own
  caveat says it instead. Measured 2026-10-17, the verdict failed correct
  answers 60–100% of the time, so its rewrites mostly answered flaws that were not
  there: it is asked for evidence from the turn's tool results but shown only the
  criteria, the answer and the turn record. `orchestration.qaVerdictSeesSources`
  (default off) adds what this turn's tools and specialists returned, and the
  shared findings the answer's writer was given
  ([qa-source-block.ts](../packages/core/src/agent/qa-source-block.ts)), after the
  answer and has the verdict judge facts against it, not its own knowledge;
  `pnpm --filter @starlingai/core qa:verdict-eval` measures both prompts on
  synthetic scenarios (mail, research, attachment, calendar, disk usage, no
  results, a cost table with and without a recomputation in the sources, a
  research plan of 45,000 characters, a figure only a shared finding holds, a
  follow-up question whose first answer is still among the findings). Two runs on 2026-10-18 (local orchestrator model, thinking off, 5
  reps): correct answers passed 6 and 10 of 30 today, 20 and 23 of 30 with the
  sources; fabricated or incomplete answers failed 46 and 50 of 55 today, 47 and
  50 of 55 with them. Today's verdict passed an answer inventing two invoices
  after a search with no hits 9 of 10 times, with the sources 0 of 10. Weak spots
  with the sources: research (the model still calls a Node.js line it does not
  know invented, 0–2 of 5), disk usage (it re-reads the figures, 1 of 5), and one
  invented detail beside correct ones still passes 2–4 of 5 (a PASS cites one
  fact, it does not check all of them). The block is left out whole when it does
  not fit its budget, and until 2026-12-08 that budget was 8,000 characters:
  every research plan went over it, so the verdict on exactly the longest turns
  saw no source at all. In session 71e3a090 (an attached document, three
  researchers, three reports of one plan) it passed an answer that multiplied a
  total the source states again. The budget is now 64,000 characters, and of a
  plan that reported more than once only its latest report counts, since it
  carries every result the earlier ones did. Measured on the research-plan
  scenario (2026-12-08, 5 reps): without the source the multiplied total
  passed 5 of 5; with it, the good answer passed 5 of 5 and the multiplied
  total and the incomplete answer failed 5 of 5 each. The cold verdict call
  took 18 s at about 17,000 prompt tokens, against 8.5 s in that session.
  `orchestration.qaContest` (default off, needs the sources) disputes a failing
  verdict before anything is rewritten. The reviewer's fresh view, with no part
  of the conversation, is what makes it useful, and also why it can miss a
  passage in a long source. One short call on the answer's provider looks for
  passages of the answer or the source that show the flagged statement is
  supported, quoted word for word. The quotes must be found where the reviewer
  could read them; then the reviewer judges again with them in front of it, and
  that verdict decides: a PASS ships the answer as it is, a FAIL goes on to the
  repair. In session 04d6ccd2 a figure the source held was called invented, and
  the rewrite ran 91 s and was thrown away. The audit row records each contest
  as `qaContest` (withdrawn, upheld, conceded, unquotable, no_source, no_reply);
  `qa:verdict-eval --variants sources,sources_contest` measures it. Measured
  2026-12-09 (10 scenarios, 3 reps, local orchestrator model, thinking off):
  with the sources the verdict passed 27 of 30 correct answers and failed all
  54 bad ones, and the contest changed neither number. The three wrong fails
  (disk usage) disputed a wording, not a fact, and every contest conceded; no
  bad answer was argued into a pass. It cost about 1 s per judged answer, so it
  stays off. The shared findings did the work: without them the new scenario's
  correct answer failed 3 of 3 ("220 kg … invented"), with them it passed 3 of
  3.
  The source says where each part comes from. A finding does not name the
  question it answered, so where the user's words of this turn name a value
  ("und bei 4,5 %?") the findings of earlier turns stand under a label of their
  own beside this turn's results: in session 2b3b3718 the right answer at 4.5 %
  was failed for not giving the figures of 4.1 %. Where they name none
  ("weiter", a go-ahead, a job's next step) the question before goes on and the
  findings stay one list: of right answers for both values 87 % passed that way,
  76 % under the label. A digit in the words tells, so "mach Variante 2" counts
  as naming a value and "mit sechs Kilowatt" does not. Each result of a plan
  keeps the name of the specialist that returned it, because a criterion may ask
  for a figure from the calculator. The figures of the answer that no result
  states, but which a program worked out again
  ([calculation-recheck.ts](../packages/core/src/agent/calculation-recheck.ts)),
  are listed with the words around them, other numbers there left out, and only
  while the answer still has them in that place. A source with one of these two
  lists closes with the reminder that any other figure is invented: without it
  the reviewer noticed 37 % of the comparisons an answer made up, instead of
  about 60 % before the lists.
  Measured 2026-12-24, before and after: of the 18 answers of three chats with
  follow-up questions, each held three times live and all of them right, 82 and
  94 % passed, among them the three it had failed live, 0, 12 and 74 % before
  and always now. On the eval's scenarios whose prompt changed the good answers
  passed 77 and 98 % of the time and the bad ones failed 97 and 99 %. The
  previous question's answer in place of the right one failed 100 % both times,
  an answer with one figure falsified 94 and 92 %, one with a comparison nobody
  worked out 64 and 66 %, and one that states as a fact what the user had only
  heard 78 and 70 % (six answers, within the spread). A question that only goes
  back to earlier results, also when it has them read back (`recall_context`,
  `read_shared_facts`), is judged on the same source as before. These are
  probabilities of the verdict's first word, averaged over two to seventeen
  calls per answer: the same prompt gives another one whenever other requests
  run beside it, and a borderline verdict turns on that, so a single call says
  nothing.
  Pure bounded loop in
  [qa-delivery-loop.ts](../packages/core/src/agent/qa-delivery-loop.ts)
  (fail-open, unit-tested); the runtime supplies a synthesis-tier verdict `check`
  and a `forceSynthesis` `improve`, wired into `_runTurn` **after** the existing
  correctness gates and **before** the downstream safety guards (redaction /
  fabrication banners) so an improved answer is re-validated by them. Flags:
  `orchestration.qaDeliveryLoop` (default off), `qaDeliveryLoopMaxRounds`
  (default 2). Only fires when a plan with acceptance criteria exists, so
  chat / plan-less turns pay nothing. Gate: `pass^k` on a high-stakes
  acceptance-criteria case — quality lift vs. the extra per-round latency.
  - **S3b — coordinator escalation** *(landed, default-off —
    `orchestration.qaDeliveryLoopEscalateToCoordinator`).* Closes the gap
    between the diagram's "back to the Coordinator to plan fixes" and the cheap
    `improve` (which only re-words existing evidence): once a cheap re-synthesis
    round has already run and the re-check **still** fails, that round's repair
    is escalated to `mission_coordinator` via the established `delegate_to_agent`
    path — it makes a plan and does NEW work (re-research / re-build), then
    returns the corrected deliverable (any built artifact surfaces via the
    recorded delegation). The trigger is **structural** (a rewrite didn't move
    the verdict), not topic-based; still bounded by `qaDeliveryLoopMaxRounds`,
    fails open, and rejects a catastrophic shrink. Gate: `pass^k` on a
    needs-new-work acceptance-criteria case — does re-planning actually pass
    flaws a rewrite can't, and is the extra full sub-agent run worth it.
  - **S3c — planned work that did not run** *(landed, always on with the loop).*
    When steps of the turn's plan that dispatch to a specialist, a workflow or a
    tool did not run (pending, still running or failed in the executor's
    outcomes, and not done by hand in the turn either —
    `planStepsNotRunThisTurn` in
    [plan-executor.ts](../packages/core/src/tools/plan-executor.ts)), a failing
    verdict gets no cheap rewrite: a rewrite can only re-word the claims those
    steps were meant to check. With S3b on it escalates straight away, the
    missing steps named in the coordinator's task; otherwise the answer ships
    as given, with a bilingual note at its head naming the steps that did not
    run and saying that what it calls checked is not backed by them (audit
    `repairSkipped: "plan_steps_not_run"`, `planStepsNotRun`). The verdict
    itself, when it sees the turn's sources, fails an answer that calls
    something verified, checked or confirmed that no source shows was checked
    (`QA_UNBACKED_CHECK_VERDICT_RULE`). Measured 2026-12-08 with
    `qa:verdict-eval --variants sources,sources_no_check_rule` (local
    orchestrator model, thinking off, 5 reps): the rule failed a correct cost
    table that adds "verifiziert und gegengeprüft" with no check in the sources 5
    of 5 times, without it that answer passed 5 of 5; with a recomputation in the
    sources the same kind of claim passed 5 of 5 under both prompts. Every other
    scenario scored the same under both, so the rule costs no correct answer
    there. Correct disk-usage answers fail 5 of 5 under both (the verdict reads
    "frei" against the `Avail` column as a mismatch). Session 7afef123 (2026-12-05): the
    consistency check and the web check never ran, the rewrite took 125 s and
    was discarded for invented figures, and the answer shipped saying
    "verifiziert" with no word about it. A loop brake on such a turn now runs
    the plan on instead (`planContinuationAfterLoopBrake`, once per turn), so
    this note is the fallback, not the usual path.
- **S4 — parallel discovery prefetch on escalation.** *(landed, default-off —
  `pass^k` pending.)* On a receptionist escalate (the fast-lane declined the
  turn), run agent discovery (`resolveAgentRouting`) and workflow discovery
  (`searchWorkflowCandidates`) **concurrently** up-front and inject a compact,
  droppable `[CAPABILITY CANDIDATES]` capsule into the coordinator's first call,
  so it plans without spending separate slow `search_agents` / `search_workflows`
  tool rounds. Pure capsule formatter in
  [discovery-prefetch.ts](../packages/core/src/agent/discovery-prefetch.ts)
  (unit-tested); the capsule is a **soft head start, not a hard gate** — the model
  may still search for something more specific. A request to make a file of a named
  format (`.docx`, `.pptx`, `.xlsx`, `.pdf`) lists the agents that can write it first, as
  `search_agents` ranks them, and marks each one that holds a tool for it ("writes the .docx
  itself (generate_docx)"): the descriptions are cut at 120 characters, and the format is
  rarely in them that early. Flag `orchestration.discoveryPrefetch`
  (default off). Costs one up-front embedding round-trip + a few hundred prompt
  tokens per escalated turn (droppable under prompt budget). Gate: `pass^k` —
  a net win only if it actually removes a slower discovery round.

## Evaluating the QA-gate flag family

Six flags now hang off the delivery gate, all default-off pending `pass^k`:
`qaDeliveryLoop`, `qaEvidenceRequired`, `qaToolJudge`, `qaStrictVerdicts`,
`qaDeterministicProbes`, and `deliverableConsistencyQa`.

**Read this before designing the eval — most of them cannot fire on an arbitrary
turn.** The first five live inside one enclosing condition in
[turn-finalize-guards.ts](../packages/core/src/agent/turn-finalize-guards.ts):

```
qaDeliveryLoop enabled  AND  response > 200 chars  AND  the turn plan carries
acceptanceCriteria (criteria.length > 0)
```

So `qaDeliveryLoop` is a hard prerequisite for the other four — enabling
`qaToolJudge` or `qaEvidenceRequired` alone is a silent no-op — and **all of them
are inert on a turn that recorded no plan with acceptance criteria.** An eval
built from short or plan-less prompts will show "no effect" for every flag and
invite exactly the wrong conclusion. Additional per-flag triggers:

| Flag | Additionally requires |
|---|---|
| `qaToolJudge` | the turn produced inspectable artifacts (files / served URLs); with none, the judge has nothing to open. Implies evidence discipline on its own — it ORs into `requireEvidence`, so it need not be paired with `qaEvidenceRequired`. |
| `qaDeterministicProbes` | artifacts to probe (JSON/HTML/served URLs); no model call, so it is the cheapest of the family. |
| `deliverableConsistencyQa` | the **complement** — it fires only on a substantive deliverable the acceptance-criteria gates did *not* cover, i.e. a plan-**less** turn. It is the one flag a plan-bearing eval will never exercise. |

Practical consequence: a single eval cannot cover the family. Use plan-bearing,
artifact-producing tasks for the first five, and a separate plan-less
deliverable task for `deliverableConsistencyQa`. Commit the resulting pass^5
baseline under `eval/baselines/` before flipping anything, per the rollout policy
recorded in each flag's schema comment.

## Guardrails (non-negotiable)

- **Every slice is `pass^k`-gated before default-on.** Project history: 0/3 blind
  prompt trims survived a reliability A/B; only proven changes land. A flag that
  nothing reads is not added until its slice lands (no dead flags).
- **No overfitting** to one prompt or topic — general signals only.
- **Security/safety never moves between stages.** Each stage keeps the output
  guardrail scan and the tier gates; decomposition is about *latency and clarity*,
  not relaxing protection.
