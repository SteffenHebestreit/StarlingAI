/**
 * Sub-Agent Prompt Guidance
 *
 * Pure prompt-section builders and task-text helpers used to assemble a
 * sub-agent's system prompt. Each function turns the run's static facts
 * (agent name, effective tool list, model id, allowed delegate targets) into a
 * guidance string, or normalizes the incoming task text. They depend only on
 * the loaded config — never on the sub-agent runner loop or its singletons —
 * so they are extracted here to keep the runner module focused on execution.
 */

import { getConfig } from "../config/loader.js";
import { resolveModelProfile } from "../providers/model-profiles.js";
import { withoutPlanStepTurnContext } from "./plan-step-task.js";
import type { TurnUserWords } from "./delegation-user-words.js";
import { CALCULATION_TOOL, CALCULATOR_AGENT, WEB_TABLE_FIRST } from "./calculator.js";

export const ORCHESTRATION_DISCOVERY_TOOL_NAMES = new Set<string>([
  "list_agents",
  "search_agents",
  "search_tools",
  "search_workflows",
  "delegate_to_agent",
  "swarm_delegate",
  "run_workflow",
  "parallel_delegate",
  "run_task_graph",
]);

export function getEffectiveToolNames(agentName: string, configuredTools: string[] | undefined, _task: string): string[] | undefined {
  // The task-keyword-gated tool-list narrowing (computer observation-only,
  // mail read-only) was removed: routing/capability must not be decided from
  // topic words in the task text. The agent keeps its full configured tool set
  // and its own system prompt governs read-only discipline.
  return configuredTools;
}

/**
 * Tools a staged artifact build actually needs. BOTH halves are required, and the
 * pair is what makes this a capability test rather than a role guess: write_file
 * creates the skeleton, edit_file fills one stub per later pass. An agent holding
 * only one of them cannot stage anything, so the directive would be noise. This is
 * deliberately NOT ARTIFACT_PRODUCING_TOOLS (which also holds shell_exec, create_dir
 * and the one-shot generate_* emitters — none of which build in passes).
 */
export const STAGED_BUILD_REQUIRED_TOOLS = ["write_file", "edit_file"] as const;

/**
 * Task size (characters) above which a whole-artifact build must be staged.
 *
 * The live probe against the serving model bracketed the failure but did not locate
 * its knee: a 46-char task ("Write a file hello.txt containing exactly: hi") reasoned
 * 109 chars and called its tool in ~4 s, while a 2,400-char spec with 8 numbered
 * requirement groups produced 60,385 reasoning chars, ZERO tool calls, and was killed
 * at the 20-minute stream cap (run f08195d2). So the knee is somewhere in (46, 2400].
 *
 * It is NOT in the middle. The reasoning-to-task ratio over that bracket grew from
 * ~2.4x (109/46) to ~25x (60385/2400) — a 10x blow-up — so the transition sits much
 * nearer the small end than the large one. The geometric midpoint of the bracket,
 * sqrt(46 * 2400) ~= 332, is the honest centre of a multiplicative range; we round UP
 * to 600 to buy margin against false positives. 600 chars is ~150 tokens, roughly three
 * sentences: below it a delegation is an INSTRUCTION (which lands in seconds), above it
 * it is a SPECIFICATION. Staging a task that did not need it costs one extra tool call;
 * not staging one that did costs the entire run, so the asymmetry still favours firing.
 */
export const STAGED_BUILD_TASK_CHAR_THRESHOLD = 600;

/**
 * The iterations a staged build needs room for: the skeleton, a pass per subsystem and the
 * answer. A run with fewer writes its file directly. In the E2E run of 2026-10-22 summarizer
 * (maxIterations 6) was staged for a four-part brief inside a scene: skeleton, three fills, and
 * the answer was due with the fourth marker still in the file; the marker correction only sends a
 * run back while an iteration is left, and the builder that could repair it was outside the scene.
 */
export const STAGED_BUILD_MIN_ITERATIONS = 8;

/**
 * A line that opens a fenced block: a run of three or more backticks or tildes, then at
 * most one info word ("javascript") and the end of the line. A longer info string
 * (```js title="a.js") is not read as an opener, and the task is then measured whole.
 */
const FENCE_OPENER_LINE = /^\s*(`{3,}|~{3,})[ \t]*[^\s`]*\s*$/;
/**
 * The same run after text on its line ("Analyse this fragment: ```js"): a delegating model
 * writes it there as often as at the start of a line. Here it must follow whitespace and
 * touch its info word, so neither the closing run of an inline ```span``` nor a run named
 * in prose ("wrap it in ``` fences") opens a block.
 */
const FENCE_OPENER_TRAILING = /\s(`{3,}|~{3,})[^\s`]*\s*$/;
/**
 * A line that starts with a fence run standing alone: nothing after it, or whitespace and
 * then the task's own words again ("``` Then name the cause."). It closes a block opened
 * by the same character with a run no longer than its own. A run touching a word
 * ("```js") opens a nested block in the material and closes nothing.
 */
const FENCE_CLOSER = /^\s*(`{3,}|~{3,})(?=\s|$)(.*)$/;
/** Any run of three or more backticks or tildes, wherever it sits on a line. */
const FENCE_RUN = /`{3,}|~{3,}/g;
/** A quoted line, as Markdown and mail both write it: `>` after at most three spaces. */
const QUOTED_LINE = /^ {0,3}>/;

/**
 * How long a task is in its delegator's OWN words: fenced blocks, quoted lines and the turn
 * context execute_plan appends to a step do not count. They are material the specialist works
 * from, or the plan's, not requirements of its own it has to plan.
 *
 * The turn context is set aside first (agent/plan-step-task.ts): the turn's objective, the
 * results the step depends on, the turn's acceptance criteria and its stop conditions, which
 * buildStepTask writes after the step's own line. In E2E core-build-site-company-facts (session
 * d20e3c0a, 2026-10-12) they carried a 124-char "read this website" step to 604 chars, past the
 * threshold. browser_agent holds write_file and edit_file, so it was told to write a file skeleton
 * first, and it answered in two characters without opening the page. The bounded fan-out before it
 * (session 62b04e8b) staged two lookup steps the same way, at 603 and 640 chars. Everything below
 * reads the text before that context.
 *
 * In the cart assessment the user pasted cart.js and asked why its total goes negative.
 * The orchestrator copied the code into the delegation, which made the task 681 chars,
 * about 420 of them code. That crossed the 600-char threshold, so code_analyst, which
 * holds write_file and edit_file, was told to build in passes. It wrote a report file
 * with four markers, and the progress verifier then sent it back to fill them. The
 * question itself was about 260 chars long.
 *
 * Material is set aside only when the text places every fence it holds: each block it
 * opens is closed, and no run of three backticks or tildes is left over, whether in
 * prose, glued to the word before it, under an info string this does not read, beside
 * another run on an opening or closing line, or inside a block where it could have been
 * that block's end. Any other text is measured whole, as it was before this. One fence
 * read wrongly pairs the next one wrongly, and what lies between two blocks is then set
 * aside as material, which in such a task is usually its instructions: a task with a
 * ```js title="a.js" block, twelve numbered requirements and a second block measured 57
 * of its 1,175 chars. A task with nothing fenced, quoted or appended by execute_plan is
 * measured exactly as before: its trimmed length. One pass over the lines, because a
 * delegation task has no length cap.
 */
export function taskOwnWordChars(task: string): number {
  const stepText = withoutPlanStepTurnContext(task);
  const whole = stepText.trim().length;
  const own: string[] = [];
  let open: { run: string; before: string } | null = null;
  for (const line of stepText.split("\n")) {
    const runs = line.match(FENCE_RUN) ?? [];
    if (open) {
      const openRun = open.run;
      const closer = FENCE_CLOSER.exec(line);
      const run = closer?.[1];
      if (run !== undefined && run[0] === openRun[0] && run.length >= openRun.length) {
        // A second run on the closing line is a fence this cannot place.
        if (runs.length > 1) return whole;
        // The words around the block on its opening and closing lines are the task's own.
        if (open.before.trim()) own.push(open.before.trimEnd());
        if (closer?.[2]?.trim()) own.push(closer[2].trimStart());
        open = null;
        continue;
      }
      // A run of the block's own character, at least as long as its opener, that does not
      // close it: the block's end written after code on its line, or the next block's start.
      // Shorter runs, and runs of the other character, are the material's own nested fences.
      if (runs.some((other) => other[0] === openRun[0] && other.length >= openRun.length)) return whole;
      continue;
    }
    if (QUOTED_LINE.test(line)) continue;
    if (runs.length === 0) {
      own.push(line);
      continue;
    }
    const opener = FENCE_OPENER_LINE.exec(line) ?? FENCE_OPENER_TRAILING.exec(line);
    if (!opener?.[1] || runs.length > 1) return whole;
    const runStart = opener.index + opener[0].indexOf(opener[1]);
    open = { run: opener[1], before: line.slice(0, runStart) };
  }
  // A block nothing closes: its intended end may have been read as an earlier block's.
  if (open) return whole;
  return own.join("\n").trim().length;
}

/**
 * The size isStagedArtifactBuildRun compares with the threshold, and the audit row reports.
 *
 * A run that holds a dedicated builder tool (ARTIFACT_BUILDER_TOOLS) is measured on the whole
 * task, fenced and quoted text included. What such a run is handed in a fence is often what it
 * builds: a requirement list the delegator fenced, or a Markdown body to turn into a page or a
 * deck. Not staging a build that needed it costs the whole run (f08195d2), so a builder keeps
 * the measure it was staged on before. That includes the turn context an execute_plan step
 * carries (agent/plan-step-task.ts): a build plan's objective and acceptance criteria are the
 * requirements of what its builder builds. Any other write-capable run (code_analyst, the
 * researcher, the summarizer, the coder, browser_agent) is measured on its own words
 * (taskOwnWordChars): what it is handed in a fence is input it reads, analyses or changes, and a
 * plan's turn context is the plan's. In the cart assessment a pasted cart.js made code_analyst's
 * "why" question 681 chars long, and it was told to build a report file; in d20e3c0a a plan's
 * context made browser_agent's one-line "read this website" step 604 chars long.
 */
export function stagedBuildTaskChars(toolNames: readonly string[] | undefined, task: string): number {
  return holdsArtifactBuilderTool(toolNames) ? task.trim().length : taskOwnWordChars(task);
}

/**
 * Structural classifier for "this run must build in passes": the agent can both
 * create and amend a file, and the task is a specification rather than an
 * instruction. Capability + size only — no topic words, no language tables.
 * Size is stagedBuildTaskChars: the whole task for a run holding a builder tool, the
 * task's own words (no fenced or quoted material, no plan turn context) for any other.
 */
export function isStagedArtifactBuildRun(toolNames: string[] | undefined, task: string): boolean {
  const available = new Set(toolNames ?? []);
  if (!STAGED_BUILD_REQUIRED_TOOLS.every((toolName) => available.has(toolName))) return false;
  return stagedBuildTaskChars(toolNames, task) > STAGED_BUILD_TASK_CHAR_THRESHOLD;
}

/**
 * Tools whose only job is to produce or check a BUILT artifact: the document/page/deck/image
 * emitters, and the page and app checkers. write_file and edit_file are deliberately absent —
 * they are how every note-taking specialist saves its work (the researcher, the summarizer and
 * the evidence analyst all hold both), so holding them says nothing about building a page.
 */
export const ARTIFACT_BUILDER_TOOLS: ReadonlySet<string> = new Set([
  "generate_document", "generate_website", "generate_presentation", "generate_docx", "generate_pptx", "generate_pdf",
  "render_pdf", "bundle_artifact_zip",
  "generate_image", "generate_video", "transform_image", "generate_svg", "generate_qr_code",
  "generate_chart_html", "generate_mermaid_diagram",
  "spreadsheet_write", "pdf_fill",
  "verify_page", "verify_app", "serve_app",
]);

export function holdsArtifactBuilderTool(toolNames: readonly string[] | undefined): boolean {
  return (toolNames ?? []).some((toolName) => ARTIFACT_BUILDER_TOOLS.has(toolName));
}

/**
 * One-shot assemblers: each turns compact authored content (slides, Markdown, a slide or block
 * list, a series list, Mermaid source, an image prompt) into the finished deck, Office file, PDF,
 * chart page, diagram or picture in one call. For a run that holds one, that call is the build, so
 * a FRESH staged build gets no skeleton directive (sub-agent.ts). In E2E
 * core-build-artifact-revealjs-deck (2026-10-09) the orchestrator's deck tasks grew to 817-1,349
 * chars, past the threshold. content_writer was told "SKELETON (first tool call): one write_file",
 * hand-wrote index.html with UNFINISHED_STUB markers, and never called generate_presentation. Its
 * deck runs used generate_presentation in 2 of 2 unstaged runs and 1 of 4 staged ones.
 *
 * chart_designer did the same in core-build-artifact-html-chart (session 59579f24, 2026-10-10): a
 * 750-char brief put the directive ahead of its own "Prefer generate_chart_html", and it wrote a
 * 708-char skeleton, filled it with edit_file and never called the tool. Since the inline-SVG
 * rewrite (276205a8) its chart attempts called generate_chart_html and passed in 7 of 7 unstaged
 * runs and 0 of 2 staged ones.
 * - generate_chart_html: labels and series in, the standalone inline-SVG page out. The tool draws
 *   the scales, axes and marks, so the input stays a few numbers however detailed the brief.
 * - generate_mermaid_diagram: the Mermaid source is the finished diagram the chat previews, and it
 *   stays a compact notation however long the brief that describes it. diagram_designer holds
 *   write_file and edit_file beside it, as chart_designer does.
 * - generate_image: a prompt in, the finished picture out, and no text skeleton can build it. A
 *   long brief to image_creator is the picture's prompt, and its own prompt makes this the first call.
 * - generate_video: the same for a clip: a prompt (and a picture to animate) in, the MP4 out.
 *
 * The rest of ARTIFACT_BUILDER_TOOLS stays out: holding one does not make a long brief a brief for
 * that tool's single artifact.
 * - generate_website: web_coder holds it beside the tools it hand-builds pages with, and its large
 *   builds are what the directive exists for (dfe964f3).
 * - generate_document, generate_svg: they save exactly the text or markup they are passed, so they
 *   are write_file in another form. Six specialists besides content_writer hold generate_document.
 * - generate_pdf: report_writer_agent, its one holder not already exempt, uses it for alternate
 *   formats of the Markdown report it writes.
 * - generate_qr_code, transform_image: one encodes a string and the other applies a list of
 *   operations to an existing picture, so a brief past the threshold is about something larger.
 * - spreadsheet_write, pdf_fill: export and form-fill steps of runs whose task is a query or a
 *   document intake (sql_specialist, document_intake).
 * - bundle_artifact_zip, verify_page, verify_app, serve_app: they package, check or serve files
 *   built by hand, so holding them marks a hand-builder.
 */
export const ONE_SHOT_ASSEMBLER_TOOLS: ReadonlySet<string> = new Set([
  "generate_presentation", "generate_docx", "generate_pptx", "render_pdf",
  "generate_chart_html", "generate_mermaid_diagram", "generate_image", "generate_video",
]);

export function holdsOneShotAssembler(toolNames: readonly string[] | undefined): boolean {
  return (toolNames ?? []).some((toolName) => ONE_SHOT_ASSEMBLER_TOOLS.has(toolName));
}

/**
 * IS THIS UNFINISHED ARTIFACT THIS RUN'S TO FINISH?
 *
 * Resume detection reads the conversation's artifact zone, and the staged-build classifier fires
 * on any write+edit holder with a long task — so in c297c5ea the researcher, dispatched at
 * 02:11:10 with an 839-character research task, was handed "FIX THE EXISTING BUILD — DO NOT START
 * OVER" about content_writer's broken reveal.js pages (row 1581bae5), and spent two edit_file
 * calls on a presentation it had no part in. A resume is the builder's job, so the evidence is
 * scoped to the runs that build it. Structural, per file:
 *
 * - a run holding a dedicated builder tool (ARTIFACT_BUILDER_TOOLS) may finish any artifact:
 *   content_writer resumed the researcher-made skeleton at 01:29 and that was the right hand-off;
 * - otherwise only an artifact this AGENT wrote last — a write/edit-only specialist resuming its
 *   own staged build keeps its resume;
 * - and an artifact nobody is recorded as having written (a gateway restart, a container run, a
 *   file from before this conversation) stays everybody's, which is the behaviour before this.
 *
 * Why last writer and not any writer: in c297c5ea the researcher HAD written the deck — the first
 * skeleton, at 01:23, because the fresh staged directive told it to — and content_writer had made
 * some thirty edits since. "Wrote it once" would have handed it the repair anyway.
 */
export function ownsResumeEvidence(params: {
  agentName: string;
  toolNames: readonly string[] | undefined;
  /** The agent recorded as the file's most recent writer in this conversation, if any. */
  lastWriter: string | undefined;
}): boolean {
  if (holdsArtifactBuilderTool(params.toolNames)) return true;
  return params.lastWriter === undefined || params.lastWriter === params.agentName;
}

/**
 * The token an unbuilt subsystem carries inside a staged build.
 *
 * The directive used to ask for a COMMENT anchor above a short stub, and session
 * a7b8fe3e is what that costs: content_writer's skeleton carried three block comments
 * named CSS_STUB, JS_PART1 and JS_PART2, filled the first, ran out of iterations, and
 * shipped a 2,684-byte index.html with a script block containing nothing but the two
 * remaining comments. Structurally perfect, completely dead, reported as complete —
 * because a comment is SILENT: it neither breaks the artifact nor names itself to any
 * checker. This marker is the opposite on both counts. It throws where it sits, so the
 * half-built artifact fails at the first attempt to use it, and it is one distinctive
 * greppable string that artifactFileLooksTruncated (sub-agent.ts) reads back off disk —
 * so the prompt half and the mechanical half agree on one literal instead of the prompt
 * asking for an anchor shape nothing downstream could recognise.
 */
export const UNFINISHED_STUB_MARKER = "UNFINISHED_STUB";

/**
 * How many times one run may burn its reasoning budget before the supervisor stops
 * trying to correct it and winds the run down.
 *
 * Two, meaning ONE correction. The first burn is a cold-start failure mode — the model
 * received a whole specification and tried to compose the answer in its head — and it is
 * worth exactly one turn to say so and demand a concrete action. A model that burns again
 * AFTER being told in plain language to stop planning is not going to be talked out of it,
 * and each burn costs ~15 minutes of GPU on the measured hardware, so the second one ends
 * the run. Raising this trades a bounded wait for a diminishing chance.
 */
export const REASONING_BURN_RETRY_LIMIT = 2;

/**
 * How many times a run may announce its next step without taking it before the loop lets it end.
 *
 * Two. Run db88fa5b returned "Now I'll fill the styles stub with the full CSS subsystem" as its
 * FINAL answer with six iterations unused, and the same session's predecessors ended on "Next
 * turn: start filling the first marker (core) via edit_file" and "I'm running out of budget — one
 * iteration remains". Three runs, three announcements, three deliveries of a scaffold. One
 * hand-back is usually enough to convert an intention into a call; a model still narrating after
 * two is narrating, and the run should end honestly rather than burn its cap being asked again.
 */
export const ANNOUNCEMENT_NUDGE_LIMIT = 2;

/**
 * The corrective turn pushed into a sub-agent's history after its FIRST reasoning burn.
 *
 * Why a correction rather than a death: run dfe964f3 measured what killing it costs.
 * web_coder burned 45,001 reasoning characters with zero tool calls, the run was wound
 * down at iteration 1 of 14, and the swarm re-dispatched the byte-identical 1,709-char
 * task to the next-ranked agent, which began burning the same way. Nothing in that loop
 * ever told the MODEL what it had done wrong. The run had thirteen unused iterations.
 *
 * The text names the measured number because a model that has just produced 45,000
 * characters of plan has no idea it did — reasoning is not in its own context on the next
 * turn, so "you have already planned this" is unfalsifiable to it unless we quote the size.
 *
 * It deliberately does NOT restate the task or suggest what to build: the specification is
 * already in the history above it, and repeating it is what invites another design pass.
 * The one thing it adds is permission to produce something incomplete, because the burn is
 * a model refusing to emit until it is sure, and "smallest thing that is real" is the only
 * instruction that dissolves that.
 */
export function buildReasoningBurnCorrection(reasoningChars: number, stagedBuild: boolean): string {
  return [
    "STOP PLANNING — YOU JUST SPENT " + reasoningChars.toLocaleString("en-US") + " CHARACTERS THINKING AND PRODUCED NOTHING.",
    "That generation was cut off. No file was written, no tool ran, and none of that thinking was kept — it is not in this conversation and you cannot recover it. Repeating it will fail the same way and end this run.",
    stagedBuild
      ? "Your next message must be exactly ONE " + STAGED_BUILD_REQUIRED_TOOLS[0] + " call creating the skeleton described in your instructions: a small, complete, closing file whose unbuilt parts are single " + UNFINISHED_STUB_MARKER + " lines that throw. Do not design those parts now. Naming them is the whole job of this turn."
      : "Your next message must be exactly ONE tool call that performs the smallest concrete step of this task. Not the whole task — the first real step.",
    "Emit that tool call immediately, before any further analysis. Something small and real beats something complete and imagined; you have more turns after this one to extend it.",
  ].join("\n");
}

/**
 * The staged-build directive itself. Every capability it names is real: write_file
 * (mode defaults to "overwrite", mode:"append" exists), edit_file (EXACT string
 * replacement that fails on an absent or ambiguous old_string — hence the unique
 * anchors), read_file and grep_files. There is no range/line-number patch tool, so
 * the directive never mentions one.
 *
 * THIS TEXT IS PART OF THE CACHE KEY, so it carries NO number derived from the run.
 * It used to interpolate the pass budget ("about 11 of them"), and the effort tier changes
 * maxIterations (14 configured, 200 under tier max in the audit log) — so every tier owned
 * its own cold head. The justification is the STATION PROBE, not an incident: a byte-identical
 * head restores from host RAM even after 8 evictions (16 tokens processed), while a head that
 * differs by one number is a full cold prefill. (The two parallel researchers of 2026-09-12
 * that were once cited here prove nothing about this: they ran CONCURRENTLY, and concurrent
 * requests never share the prefix cache on this backend, so both were cold whatever the head
 * said — and nothing established their tier differed from the run 26 minutes earlier.) The
 * pass count now rides in the USER turn (buildStagedBuildFirstStepInstruction), which is
 * per-run anyway, and the FILL step points the model there.
 *
 * The reserve of 3 that budget assumes (skeleton, verification read, tool-stripped final
 * synthesis) buys NO input reads, which is why the preamble spends a sentence on
 * reading. Session a7b8fe3e burned five of content_writer's ten iterations re-reading a
 * 16,091-char source file it had already read whole at iteration 1, in four chunked
 * read_file calls plus two re-reads of its own output — 54,586 bytes read against 141
 * bytes written. Passes are for writing; the raw material is already in the transcript.
 *
 * Step 3 deliberately does NOT hardcode "report the path" as the only valid finish.
 * This text is generic and is injected alongside agent prompts that end on a stricter
 * contract — backend_coder must serve_app + verify_app and return the live
 * /api/app/<id>/ URL, and a directive that closed on "report the path" would be
 * telling it the files on disk are enough. The runner keeps the agent's own prompt
 * LAST for the same reason (sub-agent.ts system-prompt assembly).
 */
export function buildStagedArtifactBuildGuidance(): string {
  return [
    "STAGED BUILD — THIS TASK IS TOO LARGE FOR ONE PASS.",
    "A whole artifact emitted in a single completion does not finish on this hardware: the model reasons for tens of thousands of characters and the call is killed before any tool runs. Build the artifact in passes, ONE tool call per iteration, smallest working version first. Read each source file ONCE, whole, then work from what you read — a pass spent re-reading is a pass not spent writing, and you have few.",
    `1. SKELETON (first tool call): one write_file, a few KB, holding a minimal whole artifact whose outer structure already CLOSES (for HTML: doctype, head, body and the closing </html>) and whose content is all FINAL. Never a placeholder comment, a TODO or an empty stub body — a commented-out gap is silent, so a run that stops there leaves a file that LOOKS finished and does nothing. Write each subsystem you have not built yet as ONE line carrying the exact token ${UNFINISHED_STUB_MARKER} and its name, throwing where that line sits in executable code: throw new Error("${UNFINISHED_STUB_MARKER}: physics"); That line is both your UNIQUE anchor and the loud signal — the harness greps for it and reports an artifact still holding one as INCOMPLETE instead of delivered.`,
    `2. FILL (one subsystem per iteration; the task states how many passes you have): replace exactly ONE ${UNFINISHED_STUB_MARKER} line per call with edit_file, that line as old_string and the subsystem's COMPLETE content as new_string — never a partial version, never a smaller placeholder. edit_file is an EXACT string replacement and FAILS unless old_string matches exactly one place, so keep every marker name distinct and add surrounding lines rather than falling back to write_file. Use grep_files to re-locate a marker if a replacement is rejected. Never re-emit the whole file to change part of it.`,
    `3. FINISH: read_file the artifact and confirm no ${UNFINISHED_STUB_MARKER} remains. If it is an HTML page and you hold verify_page, RUN IT — verify_page executes the page's scripts and reports what they throw. A page that serves a 200 and dies on its first line looks identical to a finished one from the outside, so reading the code is not evidence it works. FAIL means fix the named error and run it again; do not report a page as done while verify_page fails. verify_page also reports WHERE the page painted on each canvas — a page whose drawing lands outside its own canvas runs perfectly and shows the user nothing, so treat an off-canvas or never-drawn-on verdict as a real defect in your projection maths, not a warning. LOOK AT IT IF YOU CAN: if you hold browser_navigate and browser_screenshot, open the page, screenshot it, and inspect that image (analyze_image if you cannot see it directly) before reporting done — a check that the code runs is not a check that a human sees what you intended. Then carry out whatever final step your own instructions require (e.g. serving and verifying the app) and report the path or the live URL — not the contents.`,
    `Budget the subsystems to the passes you have and merge the small ones. If you run out of budget the partial is handed back with its remaining ${UNFINISHED_STUB_MARKER} markers named, so it is resumable and is never mistaken for a finished artifact.`,
  ].join("\n");
}

/**
 * The staged-build first-step instruction, appended to the USER turn.
 *
 * The directive above says "SKELETON (first tool call): one write_file" and run dfe964f3
 * logged `directiveInjected: true` — so the model was told, and burned 45,001 characters
 * anyway. Placement is why. The directive is assembled into the SYSTEM prompt while the
 * specification arrives as the user turn, and a model handed a 1,709-character spec of a
 * finished artifact answers the spec. The strategy was in the room; the instruction it was
 * actually responding to was not.
 *
 * So the narrowing is repeated where the ask lives, as the LAST thing in the user turn: the
 * spec is demoted to reference material in the same breath that the turn's actual job is
 * named. This duplicates the system directive by design — the point is position, not novelty.
 *
 * It is appended, never substituted. Dropping the specification from the first turn would
 * cost the model the vocabulary it needs to NAME the subsystems, and naming them is the
 * one thing this turn has to get right.
 *
 * The pass budget lives HERE, not in the system directive, because this turn is per-run
 * anyway while the directive is the KV-cache key (see buildStagedArtifactBuildGuidance).
 * It is the run's own maxIterations minus the skeleton, the verification read and the
 * tool-stripped final synthesis, clamped to the runner's per-path edit_file ceiling
 * (passed in — the constant lives in the runner, which imports this module) so the
 * turn can never promise more passes than the harness will allow.
 */
export function buildStagedBuildFirstStepInstruction(maxIterations: number, perPathEditCap: number): string {
  const fillPasses = Math.max(2, Math.min(maxIterations - 3, perPathEditCap));
  return [
    "",
    "",
    "THIS TURN: the specification above is REFERENCE MATERIAL for later passes, not the work of this turn.",
    "Right now, produce only the skeleton — one " + STAGED_BUILD_REQUIRED_TOOLS[0] + " call, a small complete file that closes, with every part you have not built yet written as a single " + UNFINISHED_STUB_MARKER + " line that throws. Decide only what the parts are CALLED, not how they work.",
    "You have about " + fillPasses + " fill passes after this turn, one part each — name no more parts than that, and merge the small ones.",
    "Do not attempt to satisfy the specification in this turn. You have further turns for that, one part at a time.",
  ].join("\n");
}

/**
 * The directive for a run whose skeleton ALREADY EXISTS on disk.
 *
 * Run 2dc5832c is the failure this replaces, and it is the worst one measured so far. The
 * staged-build classifier is size-and-tools only, so it fires identically on "build me X" and
 * on "the file exists, finish it" — and the directive it injects opens with "SKELETON (first
 * tool call): one write_file". All four delegations in that session logged
 * directiveInjected: true, and the fourth answered a finish-it task by writing a fresh
 * 4,037-byte skeleton over a file in which six of eight subsystems had just been filled by
 * thirteen iterations of edit_file. The instruction was followed exactly; it was the wrong
 * instruction.
 *
 * Detection is structural and needs no topic words: unfilled markers exist on disk, and the
 * harness is the only thing that ever writes that token. Given that, the correct first move is
 * the OPPOSITE of a skeleton, so this text inverts the two rules that matter — never write_file
 * the whole artifact, and start from what is already there.
 */
/**
 * How many consecutive READ-ONLY iterations a staged build may spend before it is told to
 * write. Three is enough for a genuine look-around (locate, read the surrounding code, check
 * one reference) and short of the pattern that has now cost two runs.
 */
export const STAGED_BUILD_READ_ONLY_STREAK_LIMIT = 3;

/**
 * The correction for a build that keeps LOOKING instead of writing.
 *
 * Distinct from the announced-without-acting nudge, which only fires when a turn returns
 * text and no tool call at all. Runs 6 and 7 never hit that: they called a tool every single
 * iteration — read_file, read_file, grep_files, read_file — so every existing guard saw a
 * busy, non-circling, tool-using agent and had nothing to object to. Run 6 spent seven of
 * fourteen iterations that way and never wrote the one marker it had left.
 *
 * Reading is not the failure; unbounded reading is. The marker's exact location and text are
 * already known, so this hands them back and asks for the call.
 */
export function buildReadOnlyStreakCorrection(params: {
  streak: number;
  markerCount: number;
  markerSites: readonly { file: string; line: number; text: string }[];
  iterationsLeft: number;
}): string {
  const target = params.markerSites[0];
  return [
    `${params.streak} ITERATIONS IN A ROW WITHOUT WRITING ANYTHING — and the artifact is still unfinished.`,
    `${params.markerCount} ${UNFINISHED_STUB_MARKER} marker(s) remain. You have already read this file; more reading will not tell you anything new about what to write.`,
    ...(target
      ? [`The next one is ${target.file} line ${target.line}, and this is the exact old_string:
   ${target.text}`]
      : []),
    `Your next message must be an edit_file call replacing that line with the subsystem's COMPLETE code. No preamble, no further reads.`,
    `If you need a detail you have not got, write the subsystem with your best reasonable implementation rather than reading again — a working version you can refine beats a marker that throws.`,
    `You have ${params.iterationsLeft} iteration(s) left.`,
  ].join("\n");
}

/**
 * The correction for a build whose own page check said the page is broken.
 *
 * Run 8 filled its last marker, called verify_page, was told the page throws on its first
 * inline script, made two edits, and finished reporting success — never asking again. Zero
 * markers is what a COMPLETE artifact looks like; it says nothing about a WORKING one, and
 * the run had already produced the evidence that it was not.
 *
 * `stale` distinguishes the two ways this goes wrong: a check that failed outright, and a
 * check that passed but has since been edited past, which verified different bytes.
 */
export function buildPageCheckCorrection(params: {
  stale: boolean;
  iterationsLeft: number;
}): string {
  return [
    params.stale
      ? "YOU EDITED THE PAGE AFTER ITS LAST SUCCESSFUL CHECK — that check no longer describes this file."
      : "YOUR OWN verify_page RUN SAID THIS PAGE DOES NOT RUN, and you have not re-checked it since.",
    "Every subsystem being written is not the same as the page working: an artifact with no unfinished markers can still throw on its first line and looks finished from the outside.",
    "Call verify_page now. If it fails, fix the FIRST error it names and call it again — the later errors are usually consequences of the first.",
    "Do not report this page as done while its check fails.",
    `You have ${params.iterationsLeft} iteration(s) left.`,
  ].join("\n");
}

/**
 * The read-without-writing correction for a REPAIR run, which has no markers to point at.
 *
 * Same failure, different mode: the agent circles the file gathering context and never edits.
 * In a fill there is always a marker to name; in a repair the work is named by the fault the
 * page itself reported, so that is what gets handed back.
 */
export function buildReadOnlyRepairCorrection(params: {
  streak: number;
  brokenPages: readonly string[];
  iterationsLeft: number;
}): string {
  return [
    `${params.streak} ITERATIONS IN A ROW WITHOUT CHANGING ANYTHING — and the page is still broken.`,
    "You have read this file. More reading will not tell you anything new about what to change.",
    "This is what running it reports:",
    ...params.brokenPages.slice(0, 2).map((p) => `   ${p}`),
    "Your next message must be an edit_file call that changes the code responsible. No preamble, no further reads.",
    "If you are not certain of the ideal fix, make the smallest change that could plausibly correct it and call verify_page — a wrong attempt you can measure beats another read.",
    `You have ${params.iterationsLeft} iteration(s) left.`,
  ].join("\n");
}

export function buildStagedBuildResumeGuidance(
  markerFiles: readonly string[],
  markerCount: number,
  markerSites: readonly { file: string; line: number; text: string }[] = [],
  /** Built pages that do not work, as their own scripts reported it. */
  brokenPages: readonly string[] = [],
): string {
  // REPAIR IS ALSO A RESUME. A build whose markers are gone but whose page throws on its
  // first line, or paints its content off the side of its own canvas, is not finished — and
  // told "resume", an agent with nothing left to fill would otherwise go looking for markers
  // that are not there. Naming the defect makes the work obvious.
  if (markerCount === 0 && brokenPages.length > 0) {
    return [
      "FIX THE EXISTING BUILD — DO NOT START OVER.",
      `Every ${UNFINISHED_STUB_MARKER} marker is filled, but the page does not work. This is what running it reports:`,
      ...brokenPages.slice(0, 3).map((p) => `   ${p}`),
      "The work already on disk is REAL. Read the code around the fault, fix THAT, and call verify_page again — do not rewrite the file.",
      "A drawing that lands outside its canvas is a projection/transform bug, not a missing feature: the page runs perfectly and shows the user nothing.",
      "NEVER call write_file on this artifact. Re-emitting the whole file destroys the passes that produced it, and the harness will reject the write.",
    ].join("\n");
  }
  const shown = markerFiles.slice(0, 4).join(", ");
  // The scan that produced this count already walked past every marker, so name them.
  // Without this the directive said "go locate them", and run 6 obeyed literally: seven of
  // fourteen iterations paging a 446-line file to find the one marker left in it. A located
  // marker is also the exact old_string edit_file needs, so this removes the search AND the
  // most common cause of a rejected replacement.
  const located = markerSites.slice(0, 12)
    .map(site => `   ${site.file}:${site.line}  ${site.text}`)
    .join("\n");
  return [
    "RESUME AN EXISTING BUILD — DO NOT START OVER.",
    `A previous pass already wrote this artifact and left ${markerCount} unfilled ${UNFINISHED_STUB_MARKER} marker(s) in: ${shown}. The work already on disk is REAL and is worth more than anything you can emit in one call.`,
    ...(located
      ? [`These are the markers, already located for you — each line below is the exact old_string to replace:\n${located}`]
      : []),
    located
      ? `1. You do NOT need to search for them. Read only the code AROUND a marker if you need its context (read_file with offset/limit), then fill it.`
      : `1. READ the file once (read_file), or ${"grep_files"} for ${UNFINISHED_STUB_MARKER} to locate the markers exactly.`,
    `2. Replace ONE ${UNFINISHED_STUB_MARKER} line per call with edit_file, that line as old_string and the subsystem's COMPLETE code as new_string. Several such calls in one turn is good and is the fastest way through.`,
    `3. FINISH: confirm no ${UNFINISHED_STUB_MARKER} remains, and if it is an HTML page and you hold verify_page, RUN IT and fix whatever it reports — including where it says the page painted, since drawing outside a canvas is invisible to the user but silent to the code. If you hold browser_navigate and browser_screenshot, open the page and look at the screenshot before saying you are done. Then carry out whatever final step your own instructions require.`,
    `NEVER call write_file on this artifact. Re-emitting the whole file replaces finished subsystems with placeholders and destroys the passes that produced them — the harness will reject such a write, and the attempt costs you an iteration.`,
  ].join("\n");
}

export function buildTaskModeGuidance(agentName: string, _task: string): string {
  // Task-text keyword branches (mail read-only, shell/ops remote-CLI, computer
  // observation-only) were removed — guidance must not be selected from topic
  // words in the task. The agent's own system prompt carries that discipline.
  // The remaining line is agent-identity-gated (computer_use_agent), not keyword-gated.
  if (agentName === "computer_use_agent") {
    return "CREDENTIAL LOOKUP: Before making http_request calls to a service, call get_site_credentials with the hostname or short name to retrieve the stored URL, port, and API key. Do NOT guess default ports or URLs from training data.";
  }
  return "";
}

export function isDirectRemoteCliTask(agentName: string, task: string): boolean {
  if (agentName !== "shell_agent") {
    return false;
  }
  return /\b(docker\s+ps|whoami|systemctl(?:\s+status)?|journalctl|df\s+-h|uname\s+-a|ps\s+aux)\b/i.test(task)
    && /\b(ssh|server|host|docker|container|containers|n8n-server)\b/i.test(task);
}

export function buildModelExecutionGuidance(modelId: string | undefined, enableThinking: boolean | undefined): string {
  // The model's profile names the block (built in for gemma-4-e4b-it, providers/model-profiles.ts).
  if (!modelId || resolveModelProfile(modelId).promptGuidance !== "compact-specialist") {
    return "";
  }

  return [
    "MODEL FIT — COMPACT SPECIALIST EXECUTION.",
    "Keep the plan short and implicit. Do not write long preambles before acting.",
    "Prefer one decisive tool call at a time unless the current agent is explicitly coordinating parallel work.",
    "After each tool result, either make the next needed tool call immediately or stop and summarize. Do not narrate future actions.",
    "Stop as soon as the task can be completed from the current evidence. Do not keep searching for marginal improvements.",
    "If two consecutive steps fail or return no materially new evidence, report the blocker instead of looping.",
    enableThinking
      ? "Use deeper reasoning only when reconciling conflicting evidence, extracting exact conclusions from dense output, or choosing between multiple plausible next steps."
      : "Keep reasoning lightweight. Favor direct evidence extraction and deterministic tool sequences over speculative exploration.",
  ].join("\n");
}

export function isOrchestrationCapableRun(toolNames: string[] | undefined): boolean {
  return toolNames?.some((toolName) => ORCHESTRATION_DISCOVERY_TOOL_NAMES.has(toolName)) ?? false;
}

/**
 * What a run that can neither read the web, nor hand the task on, nor build an artifact does with
 * a task that needs facts it would have to look up: a mailbox, calendar or desktop agent, a
 * reviewer. It hands the task back with the run's own verdict (parseFinalAnswerTag), so the
 * delegation fails with the sentence as its reason and the next agent gets the task.
 */
export const OUT_OF_REACH_GUIDANCE = "When the task needs current or external facts that have to be looked up, the task does not hand them to you, and none of your tools can reach them, do not answer from memory and do not estimate: "
  + "reply with exactly <final_answer status=\"failure\">one sentence naming the facts the task needs</final_answer> and nothing else, so it can go to an agent that can look them up. "
  + "This is only for missing facts. Work from what the task gives you or from general knowledge is yours, in whatever form it is asked for; and when a search of your own finds nothing, say what you looked for and that nothing was found.";

/**
 * What a run without the calculation tool does with a number it would have to work out, on a deployment
 * that has the calculator. mail_agent added up the invoices it had read to 225.53 where they came to
 * 215.53; nothing after it looks at a specialist's figures again, since they count as received there.
 * None for a run that builds artifacts, as for OUT_OF_REACH_GUIDANCE: its figures are in its task.
 */
function calculationGuidanceWithoutTool(availableTools: readonly string[]): string | undefined {
  if (availableTools.includes("shell_exec") || availableTools.includes("run_script")) {
    return "Take a total, difference, percentage or any other number you have to work out from a command or a short script you run, never from your head.";
  }
  if (availableTools.includes("delegate_to_agent")) {
    return `Never work out a number in your head: hand a total, difference, percentage or conversion to ${CALCULATOR_AGENT} with delegate_to_agent, with every value and its unit in the task.`;
  }
  if (holdsArtifactBuilderTool(availableTools)) return undefined;
  return "You have no tool that calculates. Where an answer needs a total, difference, percentage or average of figures you found, report each of the figures and say that it is still to be worked out from them; never work it out in your head.";
}

export function buildSubAgentToolInventory(
  toolNames: string[] | undefined,
  agentName?: string,
  opts: { calculatorAvailable?: boolean } = {},
): string {
  const availableTools = toolNames ?? [];
  if (availableTools.length === 0) {
    return [
      "TOOL INVENTORY",
      "No callable tools are available in this run.",
      "Do not claim to have used tools you do not have. If the task cannot be completed from the provided context alone, say so explicitly.",
    ].join("\n");
  }

  const guidance = [
    "TOOL INVENTORY",
    `You may use only these tools in this run: ${availableTools.join(", ")}`,
    "The runtime provides the real tool schemas separately. Use those exact tool definitions for names and parameters. Do not invent or paraphrase tool names.",
  ];

  const hasDirectWebResearch = availableTools.includes("web_search") || availableTools.includes("web_fetch");
  const canSearchForSpecialists = availableTools.includes("search_agents");
  const canDelegateToSpecialists = availableTools.includes("delegate_to_agent") || availableTools.includes("swarm_delegate");

  if (hasDirectWebResearch) {
    guidance.push("When the task depends on current, external, or source-sensitive facts, validate them with up-to-date web evidence whenever feasible instead of relying only on prior knowledge.");
  } else if (canSearchForSpecialists && canDelegateToSpecialists) {
    guidance.push("When the task depends on current, external, or source-sensitive facts that you cannot verify with your own tools, use search_agents and then delegate_to_agent to route the work to a research-capable specialist before answering.");
  } else if (canSearchForSpecialists) {
    guidance.push("When the task depends on current, external, or source-sensitive facts that you cannot verify with your own tools, use search_agents to identify a research-capable specialist instead of guessing.");
  } else if (canDelegateToSpecialists) {
    guidance.push("When the task depends on current, external, or source-sensitive facts that you cannot verify with your own tools, delegate to a research-capable specialist instead of guessing.");
  } else if (!holdsArtifactBuilderTool(availableTools) && agentName !== CALCULATOR_AGENT) {
    // pass^k-relevant. The fourth case had no line: a run that can neither read the web nor hand
    // the task on. In session 5b77edf9 mail_agent was handed a weather lookup, said it had no
    // internet access, and then estimated the forecast "from typical November data"; the estimate
    // carried figures, counted as a successful delegation and was shared as a finding.
    // Measured on the live model with mail_agent's real prompt and stubbed mail tools (3 tasks
    // of that kind x 3, 3 tasks of its own x 3): before, 0 of 9 were handed back and 6 of 9
    // carried an invented figure; with the line 9 of 9 were handed back with none invented, and
    // its own 9 (six with mail to report, three where the search found nothing) were answered as
    // before. Four other agents that get the line (code_analyst, evidence_analyst,
    // quality_supervisor, git_developer): 8 of 8 tasks of their own answered, 4 of 4 outside
    // their reach handed back.
    // NOT FOR A RUN THAT BUILDS ARTIFACTS. With the line, chart_designer and content_writer handed
    // back a chart of "today's closing prices" and a paragraph on "this afternoon's weather" (6 of
    // 6) — but content_writer also returned the tag for a product description it was asked to
    // give "as plain text, no file" (3 of 3, and 1 of 2 under an earlier wording): offered a way
    // to fail, it took it for a conflict with its own prompt. A builder is kept from tasks that
    // need gathering by the routing gates (tools/sub-agent.ts, the turn trigger); it gets no line.
    // NOR FOR THE CALCULATOR, whose own prompt has it name the value that is missing and work out
    // what it can without it: 5,840 kWh a year for the heater whose electricity price nobody gave.
    guidance.push(OUT_OF_REACH_GUIDANCE);
  }
  // pass^k-relevant. One line, in a run that holds web_table only: every holder, configured or
  // ephemeral, reads it once, a fork that drops the grant drops the line, and a run without the
  // tool gets the inventory it always had. Agents that added 18 cells in their heads answered
  // 609 and 740 for a stock of 596 (E2E 2026-10-09).
  if (availableTools.includes("web_table")) {
    guidance.push("Take a total, count, minimum or maximum over a web table's rows, or over a page's repeated items such as product cards, from web_table instead of adding up or counting them yourself; for a table or list spread over several pages, give it every page's URL.");
  }
  // The same rule for every other number, in a run that holds the calculation service
  // (agent/calculation-guard.ts sends an answer that skipped it back once).
  if (availableTools.includes(CALCULATION_TOOL)) {
    const holdsWebTable = availableTools.includes("web_table");
    guidance.push(`Never work out ${holdsWebTable ? "any other" : "a"} number in your head, however easy it is: a sum, difference, percentage, average, conversion, duration, date difference or total comes from ${CALCULATION_TOOL}, which runs the function you write for it. State the figures it returned.${holdsWebTable ? ` ${WEB_TABLE_FIRST}` : ""}`);
  } else if (opts.calculatorAvailable) {
    const without = calculationGuidanceWithoutTool(availableTools);
    if (without) guidance.push(without);
  }

  if (availableTools.includes("search_agents")) {
    guidance.push("If the right specialist is not obvious, call search_agents before delegating.");
  }
  if (availableTools.includes("search_workflows")) {
    guidance.push("If the request looks like a recurring packet, paper, review, or other reusable flow, call search_workflows before inventing a new plan.");
  }
  if (availableTools.includes("list_agents")) {
    guidance.push("Call list_agents(query) — not list_agents() — when you need to browse several agent candidates at once. It requires a task description and searches semantically, same as search_agents but returns up to 10 candidates.");
  }
  if (availableTools.includes("delegate_to_agent")) {
    guidance.push("Sub-agent names are not tools. Invoke another specialist only through delegate_to_agent or swarm_delegate.");
  } else if (availableTools.includes("swarm_delegate")) {
    guidance.push("Sub-agent names are not tools. Invoke specialists through swarm_delegate and let the swarm pick the right agent.");
  }
  if (availableTools.includes("parallel_delegate")) {
    guidance.push("Use parallel_delegate only for genuinely independent partitions of work.");
  }
  if (availableTools.includes("run_task_graph")) {
    guidance.push("Use run_task_graph when later steps depend on earlier findings.");
  }
  if (availableTools.includes("run_workflow")) {
    guidance.push("Use run_workflow when a scene or job already matches the task shape closely.");
  }

  return guidance.join("\n");
}

/**
 * Compact an agent description for the inline delegation catalog. Configured
 * descriptions are written for EMBEDDING search and carry long "Example queries:"
 * bags plus multi-sentence detail — inlining 24 of them put ~12KB of padding into
 * every orchestration-capable sub-agent prompt (mission_coordinator ran at 27KB
 * while researcher ran at 4.8KB; on the prefill-bound local model that is seconds
 * of pure overhead per iteration). The catalog only needs the at-a-glance lead:
 * first sentence, examples stripped, hard cap. Semantic discovery (search_agents)
 * still sees the FULL description — this trims only the inline prompt copy.
 */
export function compactAgentCatalogDescription(description: string | undefined): string {
  const d = (description ?? "").trim();
  if (!d) return "No description available.";
  const withoutExamples = d.replace(/\s*(?:Example queries|Beispielanfragen)\s*:[\s\S]*$/i, "").trim() || d;
  const firstSentence = withoutExamples.match(/^[\s\S]{20,}?[.!?](?=\s|$)/)?.[0]?.trim() ?? withoutExamples;
  return firstSentence.length > 180 ? `${firstSentence.slice(0, 177)}…` : firstSentence;
}

export function buildSubAgentAgentDiscoveryGuidance(agentName: string, allowedAgents: string[] | undefined): string {
  const config = getConfig();
  const catalogNames = Object.keys(config.subAgents)
    .filter((name) => name !== agentName)
    .filter((name) => !allowedAgents || allowedAgents.includes(name))
    .sort((left, right) => left.localeCompare(right));

  const header = [
    "AGENT DISCOVERY",
    allowedAgents && allowedAgents.length > 0
      ? `Delegation in this run is restricted to these agents: ${allowedAgents.join(", ")}`
      : "You may delegate only to configured specialist agents that are visible in this run.",
    "If the right specialist is not obvious, search first and delegate second.",
  ];

  if (catalogNames.length === 0) {
    header.push("No other delegate targets are available in this run.");
    return header.join("\n");
  }

  const catalogLines = catalogNames.slice(0, 24).map((name) => {
    return `- ${name}: ${compactAgentCatalogDescription(config.subAgents[name]?.description)}`;
  });

  if (catalogNames.length > 24) {
    catalogLines.push(`- ${catalogNames.length - 24} more configured agents are available; use list_agents(query) or search_agents(query) to discover them semantically.`);
  }

  return [...header, ...catalogLines].join("\n");
}

export function sanitizeSubAgentTask(configuredTools: string[] | undefined, task: string): string {
  let sanitizedTask = task;
  // Only for an agent that works with a mouse: in a command (shell_agent holds computer_run_command) these are its words.
  if (configuredTools?.includes("computer_click")) {
    sanitizedTask = sanitizedTask
      .replace(/(?:using|use|press|hit|with|via)\s+(?:keyboard\s+shortcut\s+)?(?:Ctrl|Alt|Shift|Cmd|Meta|Win)\+[A-Za-z+]+/gi, "using mouse clicks on visible UI elements")
      .replace(/(?:Ctrl|Alt|Cmd|Meta)\+(?:Shift|Alt)\+[A-Za-z]/gi, "(blocked shortcut — use mouse click)")
      .replace(/(?:command\s+palette|Ctrl\+Shift\+P)/gi, "visible UI elements")
      .replace(/(?:keyboard\s+shortcut|shortcut|key\s*(?:combo|combination))\s+(?:to\s+)?(?:open|toggle|show|launch)/gi, "mouse click to open");
  }
  return sanitizedTask;
}

/** The user's words ask for moving pictures: a video, a clip, an animation. */
const VIDEO_REQUEST = /\b(?:videos?|video\w+|\w+video|clips?|videoclips?|animation(?:en)?|animier\w*|animate[ds]?|animating|bewegtbild\w*)\b/i;
/** A way through ComfyUI as a coordinator words it: "per ComfyUI", "via ComfyUI", "with a ComfyUI workflow". */
const COMFYUI_ROUTE_WORDS =
  String.raw`\b(?:per|via|mit|über|ueber|in|using|with|through|on)\s+(?:(?:dem|den|der|einem|einen|einer|the|a|an)\s+)?(?:lokalen?\s+|local\s+)?ComfyUI(?:[- ]?(?:workflows?|server|pipelines?|vorlagen?|templates?))?\b`;
/** At the start of a line the route takes the space after it ("Per ComfyUI ein Video erzeugen"). */
const COMFYUI_ROUTE_LEADING = new RegExp(String.raw`^([ \t]*)${COMFYUI_ROUTE_WORDS}[ \t]*`, "gim");
/** Elsewhere the space before it ("das Video via ComfyUI erzeugen"). */
const COMFYUI_ROUTE = new RegExp(String.raw`[ \t]*${COMFYUI_ROUTE_WORDS}`, "gi");

/**
 * Drops the way through ComfyUI a coordinator wrote into a video task the user never asked to go
 * through ComfyUI. The agent then makes the clip with generate_video, its first call for a video.
 *
 * Live, 2026-12-21: the orchestrator planned "Video per ComfyUI generieren" and "Generate the
 * video via ComfyUI" in all 3 planned video turns, though image_creator's description says its own
 * tool makes videos. image_creator followed the task over its prompt, which says the same: it
 * looked up ComfyUI one to four times, once started a Wan template that could not run, then made
 * the clip with generate_video, and the reply told the user about a failed ComfyUI attempt.
 *
 * Only for a run that holds generate_video, only when the user's own words this turn ask for a
 * video and name neither ComfyUI nor a workflow, and only the route: a task that still names
 * ComfyUI after that gets a note behind it. Without the user's words (a scene, a job) the task is
 * left as it is.
 */
export function dropUnaskedComfyUiRouteFromVideoTask(
  configuredTools: readonly string[] | undefined,
  task: string,
  userWords: TurnUserWords | undefined,
): string {
  if (!configuredTools?.includes("generate_video") || !/comfy/i.test(task)) return task;
  const words = [userWords?.opening ?? "", ...(userWords?.midTurn ?? [])].join("\n");
  if (!words.trim() || /comfy|workflow/i.test(words) || !VIDEO_REQUEST.test(words)) return task;
  const dropped = task.replace(COMFYUI_ROUTE_LEADING, "$1").replace(COMFYUI_ROUTE, "");
  if (!/comfy/i.test(dropped)) return dropped;
  return `${dropped}\n\n(The user's own words do not ask for ComfyUI: make the video with generate_video, without a ComfyUI step.)`;
}
