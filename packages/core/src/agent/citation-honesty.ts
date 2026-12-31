import { IN_REPLY_LANGUAGE, defaultReplyLanguage } from "./reply-language.js";
import { detectTextLanguage } from "./text-language.js";
import { UNOBSERVED_FIGURE_MARKER } from "./figure-provenance.js";
import { besideStage } from "./stage.js";

// isBroadSourceSensitiveAdvisoryRequest (a bilingual product/BOM/wiring/quality keyword scorer)
// was DELETED in the de-lexicalization: it was a per-language keyword table and its only caller
// (hasRecentSparseSourceSensitiveMemoryReuse) sat behind the always-false sourceSensitive gate.

export function looksLikeTransparentIncompleteReport(text: string): boolean {
  const normalized = text.toLowerCase();
  return /\b(partial|incomplete|failed|failure|blocked|timed out|timeout|could not|unable|unverified|missing evidence|attempted)\b/.test(normalized);
}

/**
 * Build the `[SYNTHESIS REQUIRED]` directive injected after orchestration. Three
 * shapes, pure so the selection is unit-testable:
 *  - artifacts attached → any question the request asked, answered with the evidence's facts, and
 *    each file listed, not pasted; only the list when the files are what was asked for. It was a
 *    SHORT summary of what was completed: a job's report held the error codes the user had asked
 *    for, and nothing asked the reply to give them (E2E core-ix-workflow-job-sourced-report);
 *  - partial/thin evidence on a source-sensitive turn → an HONESTY directive that
 *    forbids asserting any unverified specific (audit 0dc158ad: the normal "copy the
 *    exact names and numbers" wording oversold ~500 chars of off-topic evidence and
 *    the model fabricated an analog mic's interface as I2S). This is the central
 *    "never made-up facts" rule applied at the exact point that induced the fabrication;
 *  - otherwise → the standard "synthesise from the grounded evidence" directive.
 *
 * A delegated run that masked figures no tool had returned (`unobservedRuns`, from its run record)
 * outranks all three. Its script is usually attached, so the artifact shape told the orchestrator
 * "The orchestration is COMPLETE … state what was completed" over a computation that never ran
 * (E2E 2026-10-07: primes.js written, seven sandbox runs failed or printed nothing). Only the
 * files those runs wrote are named as written but not run; the turn's other files are still its
 * deliverables. In review, a report content_writer had finished was named as the coder's unrun
 * output, and nothing said it was attached.
 */
/** A delegated run whose account stated figures no tool returned: its run-record line and the files
 *  it wrote, as its delegation recorded them. */
export interface UnobservedRun {
  agent: string;
  line: string;
  files?: readonly string[];
}

function describeUnobservedRuns(unobservedRuns: readonly UnobservedRun[]): { agents: string; lines: string; runFiles: string[]; filesClause: string } {
  const agents = [...new Set(unobservedRuns.map((run) => run.agent))].join(", ");
  const lines = unobservedRuns.length === 1
    ? unobservedRuns[0]!.line
    : unobservedRuns.map((run) => `${run.agent}: ${run.line}`).join("; ");
  const runFiles = [...new Set(unobservedRuns.flatMap((run) => run.files ?? []))].filter(Boolean);
  const filesClause = runFiles.length > 0
    ? `name the files it wrote (${runFiles.slice(0, 12).join(", ")}) as written but not run successfully, `
    : "";
  return { agents, lines, runFiles, filesClause };
}

export function buildSynthesisRequiredDirective(opts: {
  artifactPaths?: readonly string[];
  partialEvidence?: boolean;
  /** Delegated runs whose account stated figures no tool returned: each with its run-record line
   *  and the files that run wrote, as its delegation recorded them. */
  unobservedRuns?: readonly UnobservedRun[];
  /** The evidence is whole, and the file it was wanted for is still to be made from it. `there`: files of this turn that stand here;
   *  `declined`: those the person said no to, or nobody approved. Told of neither, the next agent wrote over the one and made the other. */
  fileToBeMade?: { there: readonly string[]; declined: readonly string[] };
}): string {
  const artifactPaths = (opts.artifactPaths ?? []).filter(Boolean);
  const unobservedRuns = opts.unobservedRuns ?? [];
  if (unobservedRuns.length > 0) {
    const { agents, lines, runFiles, filesClause } = describeUnobservedRuns(unobservedRuns);
    const otherFiles = artifactPaths.filter((path) => !runFiles.includes(path));
    const deliverables = otherFiles.length > 0
      ? ` The turn's other deliverables are attached to this message as files (${otherFiles.slice(0, 12).join(", ")}): list each with a one-line description.`
      : "";
    return `[SYNTHESIS REQUIRED] The delegated run of ${agents} stated figures that no tool returned; they are masked as ${UNOBSERVED_FIGURE_MARKER} (${lines}). `
      + `Write the final answer ${IN_REPLY_LANGUAGE}: say what was run and how it failed (from the run record above, in plain words), `
      + `${filesClause}and say plainly that the masked values were not computed.${deliverables} `
      + "Do NOT state, estimate or round any value that only running the code could produce. Do NOT delegate again.";
  }
  if (artifactPaths.length > 0) {
    return "[SYNTHESIS REQUIRED] The orchestration is COMPLETE and its deliverables are attached to this message as files ("
      + artifactPaths.slice(0, 12).join(", ")
      + `). Write the final answer ${IN_REPLY_LANGUAGE}: answer any question the request asked, with the specific facts from the evidence above; list each attached file with a one-line description; when the files themselves are what was asked for, keep the reply to that list; note anything marked incomplete. Do NOT paste the files' contents into the chat and do NOT delegate again.`;
  }
  if (opts.partialEvidence) {
    return "[SYNTHESIS REQUIRED] The research for this turn did NOT complete — the evidence above is PARTIAL and is probably missing the specifics the request needs. "
      + `Write the most useful answer you honestly can ${IN_REPLY_LANGUAGE}, but follow the quality rule strictly: state a concrete fact — a spec, interface, rating, dimension, price, part number, model name, URL, or figure — as confirmed ONLY if it appears verbatim in the evidence above. `
      + "For anything NOT in that evidence, including details you believe you already know, do NOT present it as verified: either omit it, or clearly mark it as UNVERIFIED and say it must be checked against the official datasheet/source. "
      + "Never invent a value to fill a gap. A shorter answer that cleanly separates confirmed facts from unverified suggestions is BETTER than a complete-looking one that fabricates specifics. Do NOT delegate again.";
  }
  return "[SYNTHESIS REQUIRED] The orchestration results above contain grounded evidence blocks. "
    + "You MUST now write your final answer using ONLY the details from those Observed evidence blocks. "
    + "Do NOT delegate again for the same information — the evidence is already collected. "
    + "Copy the exact names, numbers, values, task states, and statuses from the evidence into your answer."
    + (opts.fileToBeMade
      ? ` One exception: ${opts.fileToBeMade.there.length > 0 || opts.fileToBeMade.declined.length > 0 ? "a" : "the"} file the request asks for does not exist yet. Where it is still wanted, first have it made, with ONE delegate_to_agent call to content_writer that carries the content above, and then answer.`
        + opts.fileToBeMade.there.slice(0, 12).map((file) => ` ${file} is there already: leave it as it is.`).join("")
        + opts.fileToBeMade.declined.map((file) => ` ${file} was not approved: do not have that one made.`).join("")
      : "");
}

/**
 * The same account of the runs that masked figures, for a turn in which another delegation failed
 * as well (agent/runtime.ts). That failure keeps the turn on its failure path, which may still try
 * another strategy, so this note neither ends the orchestration nor forbids delegating: it rides on
 * the failure directive and says what the masked runs did not compute, whatever the turn writes
 * next.
 */
export function buildUnobservedRunsNote(unobservedRuns: readonly UnobservedRun[]): string {
  const { agents, lines, filesClause } = describeUnobservedRuns(unobservedRuns);
  return `The delegated run of ${agents} also stated figures that no tool returned; they are masked as ${UNOBSERVED_FIGURE_MARKER} (${lines}). `
    + `Whatever you write next: ${filesClause}say plainly that the masked values were not computed, `
    + "and do NOT state, estimate or round any value that only running the code could produce.";
}

/**
 * Should a banner on this answer lead with German? The ANSWER decides, because it is written in
 * the reply language, which is not always the language the user wrote in: a German request for
 * an English answer gets an English answer, and its banner must lead in English too. The user's
 * message is consulted only when the answer itself cannot be called.
 *
 * This replaced a list of German words that also matched English ("it was", "the die"), so an
 * ordinary English answer got a German-first banner. text-language.ts explains the detector. When
 * neither text can be called (or the detector is not loaded yet), the configured default decides.
 */
export function bannerLeadsInGerman(answer: string, userMessage = ""): boolean {
  const detected = detectTextLanguage(answer) ?? detectTextLanguage(userMessage);
  if (detected) return detected.code === "de";
  return defaultReplyLanguage().trim().toLowerCase() === "german";
}

/** Whether an answer went out with one of the notes below that say nothing was looked up for it, or was cut off
 *  before anything checked it (runtime.ts, buildTimeoutDeliveryMessage). Each note has one of these in either
 *  language, and the notes themselves are not added twice by them. */
export function carriesUnverifiedCaveat(answer: string): boolean {
  return /NICHT mit aktuellen Online-Quellen|NOT verified against live web sources|did not finish normally|Dieser Durchlauf wurde nicht vollständig abgeschlossen|NICHT abgerufen|NOT fetched this turn|This turn (?:hit|was stopped at) its .{1,12} time budget/.test(answer);
}

/**
 * A note on an answer, above it, in the answer's language with the other one beneath for a reader of
 * neither. On a stage (agent/stage.ts) the answer is one caption, and what stands first is what the
 * person reads or hears: there the answer keeps its place and the note follows it, once and in one
 * language. `beside` is the note as it is said there (noteAfter).
 */
function noted(answer: string, german: boolean, note: { de: string; en: string }, beside: { de: string; en: string }): string {
  if (besideStage()) return noteAfter(answer, german ? beside.de : beside.en);
  const [first, second] = german ? [note.de, note.en] : [note.en, note.de];
  return `${first}\n> _(${second.replace(/^> /, "")})_\n\n${answer.trim()}`;
}

/** `said` begins "⚠️ **A whole sentence.**": the caption and the voice add that one to the answer's opening
 *  (web/src/speech/speechText.ts spokenOpening), and the rest of the note is a click away. */
function noteAfter(answer: string, said: string): string {
  const lead = /\*\*.+?\*\*/.exec(said)?.[0];
  return lead && answer.includes(lead) ? answer : `${answer.trim()}\n\n${said}`;
}

/** The answer with a note as it is said beside a stage; undefined in a chat, where the caller words its own. */
export function notedBeside(answer: string, beside: { de: string; en: string }, userMessage = ""): string | undefined {
  return besideStage() ? noteAfter(answer, bannerLeadsInGerman(answer, userMessage) ? beside.de : beside.en) : undefined;
}

/**
 * Prepend a clear "unverified" banner to a source-sensitive answer that was
 * produced WITHOUT any research evidence (the model declined to delegate after
 * the research nudge, so no web/tool evidence backs it). This keeps the useful
 * general guidance but stops the swarm from presenting pre-assumptions — part
 * numbers, specs, prices, manufacturers — as confirmed facts. Regression:
 * session f59f85f5 (2026-05-29) shipped a wall of invented part numbers.
 */
export function prependUnverifiedSourceCaveat(answer: string, userMessage: string): string {
  if (answer.includes("NICHT mit aktuellen Online-Quellen") || answer.includes("NOT verified against live web sources")) {
    return answer;
  }
  const german = bannerLeadsInGerman(answer, userMessage);
  const caveat = german
    ? "> ⚠️ **Ungeprüft:** Diese Antwort beruht auf allgemeinem Wissen und wurde NICHT mit aktuellen Online-Quellen verifiziert. Behandle konkrete Teilenummern, Spezifikationen, Preise und Herstellerangaben als unbestätigte Annahmen, die vor dem Verlass darauf noch zu prüfen sind."
    : "> ⚠️ **Unverified:** This answer is based on general knowledge and was NOT verified against live web sources. Treat specific part numbers, specifications, prices, and manufacturer claims as unconfirmed assumptions to verify before relying on them.";
  return notedBeside(answer, {
    de: "⚠️ **Das wurde NICHT mit aktuellen Online-Quellen verifiziert.** Es beruht auf allgemeinem Wissen. Prüfe konkrete Angaben, bevor du dich auf sie verlässt.",
    en: "⚠️ **This was NOT verified against live web sources.** It rests on general knowledge. Check specific claims before you rely on them.",
  }, userMessage) ?? `${caveat}\n\n${answer}`;
}

/**
 * Honest correction for a turn that DID NOT FINISH NORMALLY — a forced synthesis emitted from an
 * early-return path that bypasses the terminal honesty guards. Two such paths exist: the internal
 * TIMEOUT cut-off, and the max-effort OVERSIGHT FLOOR (a stuck turn force-delivered). Those guards
 * never run there, and are fooled anyway by a partial run's thin shared findings, so a from-memory
 * partial can ship fabricated specifics dressed up as "verified against sources" (session e3cf6c22: a
 * full "Verifiziert gegen [URLs]" paper written after a cancelled task graph). The abnormal finish IS
 * proof the work is incomplete/unverified, so prepend a prominent bilingual banner unconditionally —
 * the model claiming partial-then-fabricating is exactly why a prompt instruction alone ("be explicit
 * about what was completed") is not enough. NEVER empties the answer. Sentinel-deduped so it never
 * stacks. Cause-neutral wording (fits timeout + oversight). Structural — no phrase matching. Pure.
 */
export function prependTurnIncompleteCaveat(text: string): string {
  // Dedup ONLY on the distinctive English sentinel (always emitted alongside the German half).
  // The German banner fragment "nicht vollständig abgeschlossen" is an ordinary German collocation —
  // an honest German partial admitting incompleteness ("Die Recherche wurde nicht vollständig
  // abgeschlossen") would otherwise trip it and SKIP this mandatory honesty banner on exactly the
  // guard-bypassing early-return path it protects. "did not finish normally" is robotic/distinctive.
  if (text.includes("did not finish normally")) {
    return text;
  }
  const german = bannerLeadsInGerman(text);
  const de =
    "> ⚠️ **Dieser Durchlauf wurde nicht vollständig abgeschlossen** — der Inhalt unten ist ein "
    + "UNVOLLSTÄNDIGER Entwurf aus nicht abgeschlossener Arbeit und wurde NICHT gegen Quellen verifiziert. "
    + "Behandle alle konkreten Angaben (Daten, Zahlen, Maße, Quellen- und „verifiziert“-Aussagen) als unbestätigt. "
    + "Für das vollständige, geprüfte Ergebnis bitte mit höherer Effort-Stufe (medium/high) oder längerem Timeout erneut ausführen.";
  const en =
    "> ⚠️ **This run did not finish normally** — the content below is an INCOMPLETE draft from unfinished "
    + "work and was NOT verified against sources. Treat every specific (dates, figures, dimensions, and any "
    + "source or \"verified\" claims) as unconfirmed. Re-run at a higher effort tier (medium/high) or with a "
    + "longer timeout for the full, verified result.";
  return noted(text, german, { de, en }, {
    de: "⚠️ **Dieser Durchlauf wurde nicht vollständig abgeschlossen.** Nichts davon ist gegen Quellen geprüft.",
    en: "⚠️ **This run did not finish normally.** Nothing of this was checked against sources.",
  });
}

/**
 * Caveat for a QA-gate PASS that carried no verifiable evidence (orchestration.qaEvidenceRequired).
 * Unlike prependTurnIncompleteCaveat, the run DID finish normally — the honest gap is only that the
 * reviewer could not ground its PASS in a concrete tool-result/artifact fact, so the answer must not
 * be presented as QA-confirmed. Same structural bilingual shape (language chosen by bannerLeadsInGerman,
 * both languages emitted so a third-language reader still gets it) and sentinel-phrase dedup. Pure.
 */
export function prependUnverifiedQaCaveat(text: string): string {
  // Dedup on a distinctive English phrase that EXACTLY matches the emitted banner (always present,
  // since both languages are emitted). The prior sentinels matched neither the emitted text
  // ("not confirmed" vs emitted "did NOT confirm") nor its case ("nicht" vs emitted "NICHT"), so
  // dedup never fired and a second call double-stamped.
  if (text.includes("did NOT confirm this answer against concrete evidence")) {
    return text;
  }
  const german = bannerLeadsInGerman(text);
  const de =
    "> ⚠️ **Nicht verifiziert** — die Qualitätsprüfung hat diese Antwort NICHT gegen konkrete Nachweise "
    + "(Tool-Ergebnisse, Artefakte) bestätigt. Behandle konkrete Angaben (Daten, Zahlen, Quellen) als unbestätigt.";
  const en =
    "> ⚠️ **Unverified** — the QA check did NOT confirm this answer against concrete evidence "
    + "(tool results, artifacts). Treat specific claims (dates, figures, sources) as unconfirmed.";
  return noted(text, german, { de, en }, {
    de: "⚠️ **Die Prüfung konnte diese Antwort nicht an Ergebnissen bestätigen.** Behandle Daten, Zahlen und Quellen darin als unbestätigt.",
    en: "⚠️ **The check could not confirm this answer against results.** Treat dates, figures and sources in it as unconfirmed.",
  });
}

const PLAN_STEPS_NOT_RUN_LISTED = 4;
const PLAN_STEP_LABEL_MAX_CHARS = 120;

/**
 * Caveat for an answer the QA gate failed while steps the turn's plan meant to run did not run
 * (tools/plan-executor.ts planStepsNotRunThisTurn), so no repair was tried: a rewrite cannot do
 * the missing work. It names the steps (as the plan described them) and says that what the answer
 * calls checked is not backed by them. Session 7afef123 shipped "verifiziert" with neither the
 * consistency check nor the web check it had planned having run, and no word about it. Same
 * bilingual shape and sentinel dedup as prependUnverifiedQaCaveat. Pure.
 */
export function prependPlanStepsNotRunCaveat(text: string, stepDescriptions: readonly string[]): string {
  if (text.includes("planned steps did not run")) return text;
  const labels = stepDescriptions
    .map((description) => description.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((description) => (description.length > PLAN_STEP_LABEL_MAX_CHARS ? `${description.slice(0, PLAN_STEP_LABEL_MAX_CHARS - 1).trimEnd()}…` : description));
  const shown = labels.slice(0, PLAN_STEPS_NOT_RUN_LISTED);
  const more = labels.length - shown.length;
  const deList = shown.length > 0 ? `: ${shown.map((label) => `„${label}“`).join("; ")}${more > 0 ? ` und ${more} weitere` : ""}` : "";
  const enList = shown.length > 0 ? `: ${shown.map((label) => `“${label}”`).join("; ")}${more > 0 ? ` and ${more} more` : ""}` : "";
  const de = `> ⚠️ **Nicht alles geprüft** — geplante Schritte wurden nicht ausgeführt${deList}. `
    + "Was diese Antwort als geprüft, verifiziert oder bestätigt bezeichnet, ist durch diese Schritte NICHT belegt.";
  const en = `> ⚠️ **Not everything was checked** — planned steps did not run${enList}. `
    + "Anything this answer calls checked, verified or confirmed is NOT backed by those steps.";
  return noted(text, bannerLeadsInGerman(text), { de, en }, {
    de: `⚠️ **Nicht alles ist geprüft.** Geplante Schritte wurden nicht ausgeführt${deList}.`,
    en: `⚠️ **Not everything was checked.** Planned steps did not run${enList}.`,
  });
}

const QA_FLAWS_SHOWN_MAX_CHARS = 400;

/**
 * Caveat for an answer a QA verdict failed and nothing repaired: the text that ships is the very
 * text the verdict judged (QaDeliveryResult.shippedFlaws), so the user reads the objection before
 * the claims it is about. Session 2e243cb6 shipped "signed and sent" over an unsigned attachment:
 * the verdict had named it, the rewrite was withheld, and the answer said nothing.
 *
 * It reports the objection, it does not endorse it: the verdict also fails correct answers (with
 * the sources it failed 3 of 30 in qa:verdict-eval, 2026-12-09; E2E 2026-10-12 failed a correct
 * total on the reviewer's own sum). So the verdict's words are quoted, one line, cut at a
 * word, and the user is asked to check, not told the answer is wrong. Same bilingual shape and
 * sentinel dedup as prependUnverifiedQaCaveat. Pure.
 */
export function prependQaFailedCaveat(text: string, flaws: string): string {
  if (text.includes("the quality check objected to this answer")) return text;
  const oneLine = flaws.replace(/\s+/g, " ").trim();
  const head = oneLine.slice(0, QA_FLAWS_SHOWN_MAX_CHARS);
  const lastBreak = head.search(/\s\S*$/);
  const named = oneLine.length <= QA_FLAWS_SHOWN_MAX_CHARS ? oneLine : `${lastBreak > 0 ? head.slice(0, lastBreak) : head}…`;
  const de = `> ⚠️ **Prüfung nicht bestanden** — die Qualitätsprüfung hat diese Antwort beanstandet, und die Beanstandung wurde nicht ausgeräumt${named ? `: „${named}“` : ""}. `
    + "Prüfe die betroffenen Angaben, bevor du dich auf sie verlässt.";
  const en = `> ⚠️ **Check failed** — the quality check objected to this answer, and the objection was not resolved${named ? `: “${named}”` : ""}. `
    + "Check the affected statements before you rely on them.";
  return noted(text, bannerLeadsInGerman(text), { de, en }, {
    de: `⚠️ **Die Prüfung hat diese Antwort beanstandet.**${named ? ` „${named}“` : ""}`,
    en: `⚠️ **The check objected to this answer.**${named ? ` “${named}”` : ""}`,
  });
}

/**
 * STRUCTURAL, language-free detection of source citations in an answer: a markdown link to an
 * http(s) URL, or a bare http(s) URL. The citation-honesty guard uses this to catch an answer
 * that presents URL citations without any real retrieval having run this turn (the audited
 * "7 fabricated 404 URLs" case, session 1303e254). NO language/phrase matching: a fabricated
 * link is a fabricated link in any language, and an honest answer that merely says "laut den
 * Datenblättern" / "según las fuentes" with no URL is NOT flagged (it has no clickable 404 to
 * strip). The false "verified" framing is corrected by the prepended caveat, not by hunting
 * verification phrases. Pure/exported.
 */
export function answerPresentsSourceCitations(text: string): boolean {
  return /\[[^\]]+\]\(\s*https?:\/\//i.test(text)
    || /\bhttps?:\/\/\S+/i.test(text);
}

/**
 * Remove fabricated URL citations from an answer that ran NO real retrieval: a markdown link
 * to a URL becomes its plain label (drops the clickable 404) and bare URLs are removed. NEVER
 * empties the answer — only the offending links are stripped; the body's substance survives,
 * and the honest unverified caveat (prependUnverifiedSourceCaveat) is prepended separately to
 * correct any "verified" framing. STRUCTURAL/language-free — no phrase neutralization. Pure.
 */
export function stripFabricatedCitations(text: string): string {
  // /i on BOTH URL passes so they cover every scheme casing answerPresentsSourceCitations accepts
  // (also /i): a mixed-case "HTTPS://"/"Http://" (LLMs emit these at sentence start) otherwise
  // TRIGGERED the guard but SURVIVED the strip — a fabricated clickable 404 shipped while the audit
  // recorded a successful strip.
  return text
    .replace(/\[([^\]]+)\]\(\s*https?:\/\/[^)]*\)/gi, "$1")           // [label](404url) → label
    .replace(/\bhttps?:\/\/[^\s)\]]+/gi, "")                          // bare URLs removed
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * One form for a cited URL and a URL a tool returned, so the two can be compared: the punctuation
 * and markdown emphasis an answer puts after a bare URL are dropped, and so are the fragment and a
 * trailing slash; scheme and host case and percent-encoding are those of the URL parser. A scheme,
 * host, path or query that differs is a different URL. Pure.
 */
export function normalizeCitationUrl(raw: string): string {
  const trimmed = raw.trim().replace(/[>.,;:!?'"*_]+$/, "");
  try {
    const url = new URL(trimmed);
    url.hash = "";
    return url.href.replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}

/**
 * stripFabricatedCitations for a turn that did retrieve some pages, but not by any of the means the
 * citation guard counts as research: a knowledge-base read. Each cited URL that is one of
 * `sourceUrls` (compared by normalizeCitationUrl) is kept as written; every other one is stripped
 * as stripFabricatedCitations strips it. With nothing stripped the text comes back unchanged, so
 * the caller can tell an answer that cites only its sources from one that also invents a link.
 * Pure.
 */
export function stripCitationsOutside(text: string, sourceUrls: Iterable<string>): { text: string; stripped: number } {
  const sources = new Set([...sourceUrls].map(normalizeCitationUrl));
  const isSource = (url: string) => sources.has(normalizeCitationUrl(url));
  let stripped = 0;
  // The same two passes as stripFabricatedCitations. The bare pass also meets the URL inside a link
  // the first pass kept, and keeps it for the same reason.
  const out = text
    .replace(/\[([^\]]+)\]\(\s*(https?:\/\/[^)]*)\)/gi, (link: string, label: string, target: string) => {
      if (isSource(target.trim().split(/\s/)[0] ?? "")) return link;
      stripped += 1;
      return label;
    })
    .replace(/\bhttps?:\/\/[^\s)\]]+/gi, (url: string) => {
      if (isSource(url)) return url;
      stripped += 1;
      return "";
    });
  if (stripped === 0) return { text, stripped };
  return {
    text: out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim(),
    stripped,
  };
}

/**
 * The user's message this turn carried an actionable http(s) URL — they handed the assistant a
 * page to READ. Structural / language-free (same regex family as intent-classifier's
 * containsActionableUrl). Used by the URL-not-fetched honesty guard below.
 */
export function userMessageCarriesActionableUrl(userMessage: string): boolean {
  return /\bhttps?:\/\/[^\s<>"'`)\]]+/i.test(userMessage ?? "");
}

/**
 * STRUCTURAL, language-free detector: a SUBSTANTIAL answer that asserts a DENSE, DIVERSE cluster of
 * hard, externally-verifiable specifics — numbers with units, currencies, percentages, calendar
 * years, dates, and part/version-code tokens (e.g. "IM73A135V01", "3,75 %", "0.95 mA", "3.3 V",
 * "2026"). On an orchestration_only turn that ran ZERO research, such a draft is the model reciting
 * current/external state from training memory and presenting it as fact — the general, no-URL sibling
 * of the URL-fabrication case (audit fe496ec5: a fabricated "news von heute" bulletin — DAX / EZB %
 * figures, zero delegations; bdbace34: fabricated mic specs "0.95 mA at 3.3 V"). NOT a topic/language
 * keyword table — it counts fact-SHAPE tokens (digits + universal units + code shapes), identical in
 * any language.
 *
 * TWO gates keep it off ordinary prose (both were needed — a prior version over-fired on a company-
 * history or WW2 answer that merely mentioned a couple of years): (1) ≥4 distinct tokens over a
 * 400-char floor; (2) tokens must span ≥2 distinct CATEGORIES — a data bulletin / spec sheet mixes
 * percentages + currencies + units + codes, whereas a historical narrative carries only years (one
 * category) and never trips. The code regex requires a CONTIGUOUS alphanumeric token containing both
 * a letter and a digit ("IM73A135V01"), so a prose "word number" pair ("in 1998", "by 2015") no
 * longer matches and no longer double-counts against the year regex. Consumed by the
 * ungroundedFactualAnswerGuard force-research gate. Pure/exported.
 */
// The currency/unit vocabularies are deliberately INTERNATIONAL: the detector claims to be
// language-independent ("identical in any language"), so it must not privilege $/€/abbreviated-
// metric over the rest of the world. A prior $-and-metric-only vocabulary counted a Danish-krone,
// spelled-out-"Liter" answer as a single token ("90 %") and let it slip the ungrounded-answer guard
// (a fabricated DK deposit-system explanation shipped with zero research). These are fact-SHAPE
// tokens, not topic keywords — no subject/language term is encoded.
const CURRENCY_SYMBOLS = "€$£¥₹₩₽₺₪₴฿₫₦₱";
// Inline currency codes/abbreviations that appear on EITHER side of the amount ("kr. 2,50" / "82 USD").
// Curated to distinctive currency tokens to avoid colliding with common words / unit abbreviations
// (e.g. "ft" is left to the imperial UNIT category, not Hungarian forint).
const CURRENCY_CODES = "kr|dkk|sek|nok|isk|øre|zł|pln|kč|czk|huf|bgn|uah|rub|eur|usd|gbp|jpy|chf|cny|aud|nzd|mxn|brl|zar|krw|sgd|hkd|inr|ils";
// ISO codes that are ALSO common English words: "TRY" (Turkish lira vs "try N"), "CAD" (Canadian
// dollar vs computer-aided design), "RON" (Romanian leu vs a name). Matched ONLY in their uppercase
// currency-code form — via a SEPARATE case-sensitive regex (no `i` flag) below — so lowercase prose
// ("try 2 threads", "ron said 3 times") isn't counted as a monetary token, the same case-sensitive
// discipline the voltage [VW] branch uses.
const CURRENCY_CODES_UPPER = "TRY|CAD|RON";
// Abbreviated metric/tech PLUS spelled-out volume/mass/imperial units (common in prose and in
// non-English answers, e.g. "1,5 Liter"). Multi-char only — bare single letters (l/g/t/m/w) are
// omitted to avoid prose false positives; the ≥2-category / ≥4-token gate is the real filter.
const UNIT_TOKENS = "mm|cm|km|kg|mg|ghz|mhz|khz|hz|mah|ma|kw|kwh|wh|nm|px|mb|gb|tb|fps|rpm|°c|°f"
  + "|liter|litre|liters|litres|ml|cl|dl|hl|oz|lb|lbs|gal|gallon|gallons|inch|inches|mile|miles"
  + "|meter|metre|meters|metres|gram|grams|tonne|tonnes";

// A category maps to one regex, or SEVERAL that all contribute to the same category/token
// set (used by `currency` to mix a case-insensitive pass with a case-sensitive one).
const SPECIFICITY_CATEGORIES: Record<string, RegExp | RegExp[]> = {
  percent: /\d[\d.,]*\s?%/g,                                                       // 3,75 %
  currency: [
    new RegExp(
      `[${CURRENCY_SYMBOLS}]\\s?\\d[\\d.,]*`                                       // €5 / $ 1,200
      + `|\\b(?:${CURRENCY_CODES})\\.?\\s?\\d[\\d.,]*`                             // kr. 2,50 / USD 5
      + `|\\d[\\d.,]*\\s?(?:${CURRENCY_CODES})\\b`,                                // 2,50 kr / 82 USD
      "gi",
    ),
    // Ambiguous English-word codes (TRY/CAD/RON): case-SENSITIVE uppercase-only (no `i`
    // flag), so lowercase prose ("try 2 threads") isn't counted as a monetary token.
    new RegExp(
      `\\b(?:${CURRENCY_CODES_UPPER})\\.?\\s?\\d[\\d.,]*`                          // TRY 5 (not "try 5")
      + `|\\d[\\d.,]*\\s?(?:${CURRENCY_CODES_UPPER})\\b`,                          // 82 TRY
      "g",
    ),
  ],
  unit: new RegExp(`\\b\\d[\\d.,]*\\s?(?:${UNIT_TOKENS})\\b`, "gi"),               // 1,5 Liter / 20 kHz
  voltage: /\b\d[\d.,]*\s?[VW]\b/g,                                                // volts/watts (case-sensitive)
  year: /\b(?:19|20)\d{2}\b/g,                                                     // calendar years
  date: /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g,                                    // dd.mm.yyyy
  code: /\b(?=[a-z0-9-]*[a-z])(?=[a-z0-9-]*\d)[a-z0-9]+(?:-[a-z0-9]+)*\b/gi,       // contiguous alnum w/ letter+digit: IM73A135V01
};

/** The numbers in a token or a text ("38,5" in "38,5 °C", "07.12.2026"), the decimal comma read as a point. */
const NUMBER_CORE = /\d+(?:[.,]\d+)*/g;
const normalizeNumber = (n: string): string => n.replace(/,/g, ".");
const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** `needle` occurs in `haystack` with no letter or digit right before or after it. Both lower case. */
function containsStandalone(haystack: string, needle: string): boolean {
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) {
    if (!isWordChar(haystack[i - 1]) && !isWordChar(haystack[i + needle.length])) return true;
  }
  return false;
}

interface SuppliedSpecifics { lower: string; numbers: Set<string> }

/** A date's digits ("2026-12-07" → 2026, 12, 07) supply no values: a date matches only as a whole. */
const DATE_LIKE = /\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b/g;

function suppliedSpecifics(text: string): SuppliedSpecifics {
  const values = text.replace(DATE_LIKE, " ");
  return { lower: text.toLowerCase(), numbers: new Set([...values.matchAll(NUMBER_CORE)].map((m) => normalizeNumber(m[0]))) };
}

/** The token is already in the supplied text: as written, or (all but codes) by its numbers, each of two
 * or more characters. "38,5 °C" is supplied by "Fieber bis 38,5"; "3 mg" is not supplied by "3 Tage". */
function isSuppliedToken(token: string, category: string, supplied: SuppliedSpecifics): boolean {
  if (containsStandalone(supplied.lower, token)) return true;
  if (category === "code") return false;
  const numbers = [...token.matchAll(NUMBER_CORE)].map((m) => normalizeNumber(m[0]));
  return numbers.length > 0 && numbers.every((n) => n.length >= 2 && supplied.numbers.has(n));
}

/** How many distinct fact-SHAPE tokens the text carries, and across how many distinct categories.
 * Tokens the supplied text already holds are not counted.
 * String.matchAll works on a clone, so reusing the module-level global regexes across calls is safe. */
function specificityProfile(text: string, supplied?: SuppliedSpecifics): { tokens: number; categories: number } {
  const tokens = new Set<string>();
  const categoriesHit = new Set<string>();
  for (const [category, matcher] of Object.entries(SPECIFICITY_CATEGORIES)) {
    for (const re of Array.isArray(matcher) ? matcher : [matcher]) {
      for (const m of text.matchAll(re)) {
        const token = m[0].toLowerCase();
        if (supplied && isSuppliedToken(token, category, supplied)) continue;
        tokens.add(token);
        categoriesHit.add(category);
      }
    }
  }
  return { tokens: tokens.size, categories: categoriesHit.size };
}

/**
 * The text the user supplied in this conversation, for `looksLikeUnsourcedSpecificClaims`: their
 * messages, and today's date in its numeric forms (the prompt states today's date, so a draft that
 * dates itself recites nothing). A document written from the user's notes repeats their values
 * ("Fieber bis 38,5" → "38,5 °C") and is dated today; neither comes from training memory. Pure.
 */
export function suppliedSpecificsText(userTexts: readonly string[], now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  const d = now.getDate();
  const m = now.getMonth() + 1;
  const y = now.getFullYear();
  const dates = [
    `${p(d)}.${p(m)}.${y}`, `${d}.${m}.${y}`, `${p(d)}.${p(m)}.${String(y).slice(2)}`,
    `${y}-${p(m)}-${p(d)}`, `${p(m)}/${p(d)}/${y}`, `${p(d)}/${p(m)}/${y}`,
  ];
  return [...userTexts, dates.join(" ")].join("\n");
}

/**
 * A substantial draft dense with fact-shape tokens (≥ 4 over ≥ 2 categories). With `supplied`
 * (see suppliedSpecificsText), only the tokens the user did not supply count: a SOAP note written
 * from the user's notes ("Fieber bis 38,5, RR 135/85") and dated today states nothing from memory.
 */
export function looksLikeUnsourcedSpecificClaims(text: string, supplied?: string): boolean {
  const t = text ?? "";
  if (t.trim().length < 400) return false;
  const p = specificityProfile(t, supplied ? suppliedSpecifics(supplied) : undefined);
  return p.tokens >= 4 && p.categories >= 2;
}

/**
 * The answer ASSERTS concrete external specifics — ≥ `minTokens` fact-shape tokens (numbers with
 * units, currencies, percentages, years, dates, part codes). Used by the SHORT-answer branch of the
 * URL-not-fetched guard: a ~300-char fabricated page summary ("AI Engineer, 3+ Jahre, Remote, 90
 * EUR/h, Start 2026") slips under the 400-char floor, yet it plainly asserts the page's content. An
 * honest short "I couldn't fetch it — shall I?" carries no such specifics, so it is not flagged.
 * Structural / language-free — reuses the same fact-shape categories, no keyword table. Pure/exported.
 */
export function answerAssertsSpecifics(text: string, minTokens = 2): boolean {
  return specificityProfile(text ?? "").tokens >= minTokens;
}

/**
 * Honest correction for the case where the user supplied a URL to read, the turn ran NO web
 * fetch / delegation / research, yet the answer is substantial — i.e. it presented what the page
 * "says" from imagination (session 29796f86: a full fabricated job posting + the false claim "Ich
 * habe die Ausschreibung geladen", with zero web_fetch/delegate calls). Prepends a prominent
 * bilingual warning; NEVER empties the answer (a false-positive only adds an honest note).
 * Structural — no phrase matching. Pure.
 */
export function prependUrlNotFetchedCaveat(text: string, userMessage = ""): string {
  // Dedupe: if a sibling unverified banner (prependUnverifiedSourceCaveat) or a prior copy of THIS
  // banner already leads the answer, don't stack a second one — one honest caveat is enough. This
  // matters when the mid-loop unverified caveat and this terminal caveat can co-fire on the same
  // released-URL turn (both flags on). Sentinel-based, mirrors prependUnverifiedSourceCaveat.
  if (
    text.includes("NICHT abgerufen") || text.includes("NOT fetched this turn")
    || text.includes("NICHT mit aktuellen Online-Quellen") || text.includes("NOT verified against live web sources")
  ) {
    return text;
  }
  const german = bannerLeadsInGerman(text, userMessage);
  const de =
    "> ⚠️ **Die verlinkte Seite wurde in diesem Durchlauf NICHT abgerufen** — alle darauf bezogenen "
    + "Angaben sind daher ungeprüft und möglicherweise erfunden. Bitte lass mich die Seite tatsächlich "
    + "abrufen (Web-Recherche), bevor du dich auf den Inhalt verlässt.";
  const en =
    "> ⚠️ **The linked page was NOT fetched this turn** — any details attributed to it are unverified and "
    + "may be fabricated. Ask me to fetch it for a grounded answer.";
  // Bilingual, but lead with the answer's language; the secondary line is parenthesized+italic.
  return noted(text, german, { de, en }, {
    de: "⚠️ **Die verlinkte Seite wurde NICHT abgerufen.** Was hier über sie steht, ist ungeprüft und möglicherweise erfunden.",
    en: "⚠️ **The linked page was NOT fetched this turn.** What is said about it here is unverified and may be made up.",
  });
}
