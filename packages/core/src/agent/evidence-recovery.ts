/**
 * Shared-facts / evidence / recovery-backstop cluster (god-file seam).
 *
 * Extracted verbatim from runtime.ts to shrink the hot file. These functions
 * format the swarm's curated shared findings for final synthesis, choose the
 * best available recovery evidence when a delegation fails or times out, and
 * build the honest user-facing backstop messages that present whatever grounded
 * evidence WAS gathered (never raw tool dumps). They are the "never ship a blank
 * or fabricated answer when the run collected real facts" safety net.
 *
 * The pure low-level helpers used here (countStructuredItems,
 * looksLikeOrchestrationOnlyEvidence, looksLikeDelegationTaskEcho,
 * stripPresentationFormatting) now live in the leaf module ./runtime-utils.ts, so
 * importing them no longer creates a cycle. Only forceSynthesis (which drives a
 * model call) still comes from runtime.ts; that import is call-time only (no
 * top-level use), so the one remaining runtime.ts ↔ evidence-recovery.ts edge is
 * safe under ESM.
 */
import { childLogger } from "../logger.js";
import { currentTurnFactKeys, readAllFacts } from "../swarm/memory.js";
import {
  isJunkEvidenceValue,
  looksLikeRawSharedFactsDump,
  looksLikeRawToolEvidenceDump,
  looksLikeRawWorkspaceToolDump,
  trimSharedFactDisplayTail,
} from "./runtime-evidence-dump.js";
import { looksEvidenceAnchored, sharesEvidenceVocabulary } from "./evidence-anchoring.js";
import {
  countStructuredItems,
  looksLikeOrchestrationOnlyEvidence,
  looksLikeDelegationTaskEcho,
  stripPresentationFormatting,
} from "./runtime-utils.js";
// `forceSynthesis` is NOT a pure leaf (it drives a model call + formats facts) so it
// stays in runtime.ts. This single call-time-only import is the remaining
// runtime.ts ↔ evidence-recovery.ts edge; the pure helpers above moved to the leaf.
import { forceSynthesis } from "./runtime.js";
import type { AgentSession } from "./session.js";
import type { ChatProvider } from "../providers/lmstudio.js";
import { IN_REPLY_LANGUAGE, localizedFixedText } from "./reply-language.js";
import { sanitizeUserFacingAssistantResponse } from "./response-finalization.js";
import { besideStage, inPlaceOfAnswer } from "./stage.js";

const log = childLogger("agent:runtime");

/** Negative when `left` is on the current turn and `right` is not; positive the other way; 0 when alike. */
function rankCurrentTurnFirst(thisTurn: ReadonlySet<string>, left: string, right: string): number {
  return (thisTurn.has(left) ? 0 : 1) - (thisTurn.has(right) ? 0 : 1);
}

export async function formatSharedFactsForFinalSynthesis(sessionId: string, maxChars = 4_000): Promise<string> {
  const findings = await sharedFindingsByTurn(sessionId, maxChars);
  const lines = [...findings.thisTurn, ...findings.earlier];
  if (lines.length === 0) return "";
  return [
    "[SHARED FINDINGS AVAILABLE] Use these shared findings when producing the final answer. Do not duplicate work or answer from training data when a shared finding covers the fact.",
    ...lines,
  ].join("\n");
}

/** The shared findings an answer is written from, one "- key: value" line each, by the question they came from. */
export interface SharedFindingsByTurn {
  /** Written while this question was worked on. */
  thisTurn: string[];
  /** Left by the conversation's earlier questions. */
  earlier: string[];
}

/**
 * The shared findings an answer is written from, exactly the lines the final synthesis gets
 * (formatSharedFactsForFinalSynthesis); none when there are none or they cannot be read. The QA
 * verdict is shown the same lines: in session 04d6ccd2 the answer's payload figure came from a
 * finding the reviewer never saw, which called it invented. Where the user asks for another value it
 * is told which of them are from earlier questions (qa-source-block.ts QA_EARLIER_LABEL).
 */
export async function sharedFindingsByTurn(sessionId: string, maxChars = 4_000): Promise<SharedFindingsByTurn> {
  try {
    const facts = await readAllFacts(sessionId);
    const thisTurn = currentTurnFactKeys(sessionId);
    const entries = Object.entries(facts)
      .filter(([, value]) => value.trim().length > 0)
      // THIS TURN'S FINDINGS FIRST. The list is the evidence for the answer to THIS question, and
      // a prior turn's facts sorted ahead of it by key alone — the facts-side twin of audit
      // 2f4f5fe6, where an old deliverable became the answer to an unrelated later question.
      .sort(([left], [right]) => rankCurrentTurnFirst(thisTurn, left, right) || left.localeCompare(right));

    const findings: SharedFindingsByTurn = { thisTurn: [], earlier: [] };
    let count = 0;
    let usedChars = 0;
    for (const [key, value] of entries) {
      const line = `- ${key}: ${value.replace(/\s+/g, " ").trim()}`;
      if (usedChars + line.length > maxChars && count > 0) break;
      (thisTurn.has(key) ? findings.thisTurn : findings.earlier).push(line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line);
      usedChars += line.length;
      count += 1;
      if (count >= 20) break;
    }
    return findings;
  } catch (err) {
    log.debug({ err, sessionId }, "Failed to load shared findings for final synthesis");
    return { thisTurn: [], earlier: [] };
  }
}

// True when most non-empty lines of an evidence blob are raw-tool junk — used to
// reject a long raw dump in favour of concise curated findings.
export function evidenceIsMostlyJunk(evidence: string): boolean {
  const lines = evidence.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const junk = lines.filter((l) => isJunkEvidenceValue(l)).length;
  return junk / lines.length >= 0.5;
}

export async function getSharedFactsEvidenceForFinalSynthesis(
  sessionId: string,
  maxChars = 4_000,
): Promise<{ evidence: string; itemCount: number } | null> {
  try {
    const facts = await readAllFacts(sessionId);
    const thisTurn = currentTurnFactKeys(sessionId);
    const entries = Object.entries(facts)
      .filter(([, value]) => value.trim().length > 0)
      // Raw tool dumps (PDF bytes, bare HTTP probes) are not user-facing evidence
      // and would otherwise fill the budget ahead of curated findings.
      .filter(([, value]) => !isJunkEvidenceValue(value))
      // Curated share_finding entries (claims/specs, e.g. im73a135v01_verified_specs)
      // first; auto_<agent>_<tool>_<hash> raw shares last. The old plain
      // alphabetical sort let auto_* junk crowd out the verified findings.
      .sort(([left], [right]) => {
        // This turn's findings before any prior turn's (see formatSharedFactsForFinalSynthesis).
        const turn = rankCurrentTurnFirst(thisTurn, left, right);
        if (turn !== 0) return turn;
        const lj = left.startsWith("auto_") ? 1 : 0;
        const rj = right.startsWith("auto_") ? 1 : 0;
        if (lj !== rj) return lj - rj;
        return left.localeCompare(right);
      });
    if (entries.length === 0) return null;

    const lines: string[] = [];
    let usedChars = 0;
    for (const [key, value] of entries) {
      const line = `- ${key}: ${value.replace(/\s+/g, " ").trim()}`;
      if (usedChars + line.length > maxChars && lines.length > 0) break;
      lines.push(line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line);
      usedChars += line.length;
      if (lines.length >= 20) break;
    }

    const evidence = lines.join("\n").trim();
    if (!evidence) return null;

    const itemCount = countStructuredItems(evidence);
    if (itemCount < 1 && evidence.length < 80) return null;

    return { evidence, itemCount };
  } catch (err) {
    log.debug({ err, sessionId }, "Failed to build shared-findings evidence for final synthesis");
    return null;
  }
}

/**
 * Reformat a raw shared-facts dump into a user-readable list. Strips the
 * `auto_<agent>_<tool>_<hash>:` keys and the `[agent/tool]` provenance tag
 * (still useful for the LLM context but noisy for end users), and rewrites
 * mid-word "..." truncations to clean ellipses at sentence/word boundaries.
 *
 * Handles both the bullet-line shape (`- auto_xxx: <value>`) and the
 * `read_shared_facts` heading shape (`## Shared Session Facts (N) **auto_xxx**:
 * <value> **auto_yyy**: <value>`), splitting on whichever marker is present.
 *
 * Non-shared-facts evidence (e.g. delegation evidence with structured
 * markdown) is returned unchanged so we don't accidentally damage real
 * dossiers that happen to land on this code path.
 */
function formatSharedFactsRecoveryForUserDisplay(evidence: string): string {
  if (!looksLikeRawSharedFactsDump(evidence)) return evidence;
  // Strip shared-facts framing that would otherwise leak into the output:
  //   `- read_shared_facts:` prefix the coordinator added when the
  //   tool result was harvested as a recovery evidence snippet, and the
  //   `## Shared Session Facts (N)` heading from `read_shared_facts`.
  const stripped = evidence
    .replace(/^[ \t]*-\s+read_shared_facts:\s*/im, "")
    .replace(/##\s+Shared\s+Session\s+Facts\s+\(\d+\)\s*/i, "")
    // Defense-in-depth: our own injected agent hint must never reach the user, even
    // for facts stored before result-shaping started stripping it (audit 65f46046).
    .replace(/💡?\s*If this content is useful for your task,?\s*call share_finding now[\s\S]*?(?:runs out\.?|(?=\n)|$)/gi, "")
    .trim();
  // Split on whichever auto-key marker is present:
  //   `- auto_xxx_yyy:` (bullet-line shape) — preserve the leading split
  //   `**auto_xxx_yyy**:` (heading shape) — preserve same
  const splitRe = /(?=(?:^|[\s])[ \t]*-?\s*(?:\*\*)?auto_[a-z0-9_]+(?:\*\*)?:)/gim;
  const blocks = stripped
    .split(splitRe)
    .map((block) => block.trim())
    .filter(Boolean);
  const cleanedBlocks: string[] = [];
  for (const rawBlock of blocks) {
    // A dash alone is a piece of its own: the split also cuts between a bullet's "-" and its key,
    // and the lone "-" became an empty "- -" bullet (session fe2d1c29).
    const cleaned = rawBlock
      .replace(/^[ \t]*-(?:\s+|$)/, "")
      .replace(/^\*\*auto_[a-z0-9_]+\*\*:\s*/i, "")
      .replace(/^auto_[a-z0-9_]+:\s*/i, "")
      .replace(/^\[[^\]]+\]\s*/, "")
      .trim();
    if (!cleaned) continue;
    cleanedBlocks.push(`- ${trimSharedFactDisplayTail(cleaned)}`);
  }
  if (cleanedBlocks.length === 0) return evidence;
  return cleanedBlocks.join("\n\n");
}

export function buildRecoveryEvidenceUserMessage(evidence: string): string {
  const formatted = formatSharedFactsRecoveryForUserDisplay(evidence);
  // No model writes this message, so it is written in the language the person wrote in (German
  // or English; the preamble used to be German for everyone). The evidence is the bulk of it.
  // Task-neutral, preamble and footer alike: shared facts are any agent's findings, and a mail
  // task that stopped read "the research was interrupted before a complete dossier" above the
  // mails it had read (session fe2d1c29). NEVER name a kind of task or domain-specific sections
  // here (an earlier footer named "(Produkt-Empfehlungen, Verdrahtung, BOM, Verbesserungen)",
  // audit 65f46046 surfaced it verbatim on a Dresden architecture deck).
  return [
    localizedFixedText({
      de: "Der Lauf wurde abgebrochen, bevor die Aufgabe fertig war. Was bis dahin vorlag:",
      en: "The run stopped before the task was finished. What it had gathered so far:",
    }),
    formatted,
    localizedFixedText({
      de: "Falls etwas fehlt, frag bei Bedarf noch einmal, gern enger gefasst, damit ein Spezialist den offenen Rest erledigen kann.",
      en: "If anything is missing, ask again, perhaps more narrowly, so a specialist can finish what is still open.",
    }),
  ].join("\n\n");
}

export function formatRecoveryEvidenceForFinalUser(
  evidence: string,
  options?: { sourceSensitive?: boolean },
): string {
  if (looksLikeRawSharedFactsDump(evidence)) return inPlaceOfAnswer(buildRecoveryEvidenceUserMessage(evidence));
  if (options?.sourceSensitive) return formatSourceSensitiveEvidenceBackstop(evidence);
  return inPlaceOfAnswer(evidence);
}

/** What a specialist wrote, where it would be sent as the answer. Beside a stage the assistant writes its own sentence from it, once it is in the history. */
export async function answerFromSpecialist(session: AgentSession, provider: ChatProvider, signal: AbortSignal, words: string): Promise<string> {
  if (!besideStage()) return words;
  const written = await forceSynthesis(session, provider, signal, "A specialist has worked on the user's request, and its result above ends this turn. Write the final answer from it.");
  return sanitizeUserFacingAssistantResponse(written ?? "", 0) || inPlaceOfAnswer(words);
}

/**
 * Honest user-facing message for an answer the terminal guards would not ship: the last-resort guard
 * withheld a raw tool dump, or the inline-artifact guard a fabricated document. Surfaces the curated,
 * sourced findings (so the gathered work isn't lost) under a could-not-finish preamble — never the
 * raw dump. With no curated findings it claims none: it used to announce "Here are the researched,
 * sourced facts" above nothing (E2E guards-list-files-on-a-file). No model writes it, so it is in
 * the language the person wrote in (localizedFixedText); it used to be German and English at once.
 */
export function buildResearchGatheredFallback(curatedEvidence: string | null, isArtifactRequest = true): string {
  // The preamble must match what the user actually asked for. An artifact-creation turn
  // that couldn't finish the file gets the "build pending" framing; a plain research /
  // advice request never asked for a file, so apologizing about an unbuilt "HTML file" is
  // wrong and confusing (audit 49372c7a: a hardware-BOM Q&A is not an artifact build).
  // There the curated, sourced facts ARE the deliverable — present them as the answer.
  const curated = curatedEvidence?.trim();
  if (!curated) {
    return localizedFixedText(isArtifactRequest
      ? {
          de: "Ich konnte das angeforderte Artefakt in diesem Lauf nicht fertigstellen, und der Lauf hat nur rohe Werkzeugausgaben geliefert, keine Antwort, die ich dir zeigen kann — frag noch einmal, dann lasse ich es vom passenden Spezialisten erstellen.",
          en: "I couldn't finish the requested artifact this turn, and the run returned only raw tool output, not an answer I can show you — ask again and I'll have the right specialist build it.",
        }
      : {
          de: "Dieser Lauf hat nur rohe Werkzeugausgaben geliefert, keine Antwort, die ich dir zeigen kann — frag noch einmal, dann gebe ich die Anfrage an den passenden Spezialisten weiter.",
          en: "This run returned only raw tool output, not an answer I can show you — ask again and I'll pass it to the right specialist.",
        });
  }
  const head = localizedFixedText(isArtifactRequest
    ? {
        de: "Ich konnte das angeforderte Artefakt (z. B. die HTML-Datei) in diesem Lauf nicht fertigstellen. "
          + "Die Inhalte wurden jedoch recherchiert und mit Quellen belegt — bestätige bitte, dann lasse ich die Datei vom zuständigen Spezialisten erstellen.",
        en: "I couldn't finish the requested artifact (e.g. the HTML file) this turn, but the content was researched and sourced — confirm and I'll have the content specialist build the file.",
      }
    : {
        de: "Hier sind die recherchierten, mit Quellen belegten Fakten zu deiner Anfrage.",
        en: "Here are the researched, sourced facts for your request.",
      });
  const heading = localizedFixedText({ de: "## Recherchierte Fakten & Quellen", en: "## Researched facts & sources" });
  const facts = `${head}\n\n${heading}\n\n${formatSharedFactsRecoveryForUserDisplay(curated)}`;
  // About a file the head alone says it all: that it is not there, and what to do.
  return isArtifactRequest && besideStage() ? head : inPlaceOfAnswer(facts);
}

function compactSourceSensitiveEvidenceForDisplay(evidence: string): string {
  const lines = evidence
    .split("\n")
    .map((rawLine) => rawLine.trim())
    .filter(Boolean)
    .map((rawLine) => {
      let line = rawLine
        .replace(/^-\s+auto_[a-z0-9_]+:\s*/i, "- ")
        .replace(/\s*###\s*Page state\b[\s\S]*$/i, "")
        .replace(/\s*Page Snapshot:\s*[\s\S]*$/i, "")
        // Playwright MCP 1.61 headers: the page tree, the code it ran, the page header.
        .replace(/\s*###\s*(?:Snapshot|Ran Playwright code|Page)\s*$/i, "")
        .replace(/\s*-\s*\[Snapshot\]\([^)]*\)/i, "")
        .replace(/```[\s\S]*?```/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (line.length > 900) line = `${line.slice(0, 897)}...`;
      return line;
    })
    .filter((line) => !looksLikeOrchestrationOnlyEvidence(line))
    // Drop raw PDF bytes / bare HTTP-probe lines — never show binary or
    // header-only junk to the user as "evidence".
    .filter((line) => !isJunkEvidenceValue(line))
    .filter((line) => line.length > 0);
  return lines.join("\n").trim() || localizedFixedText({
    de: "In diesem Lauf wurde keine verwertbare fachliche Evidenz erzeugt.",
    en: "This run produced no usable evidence on the subject.",
  });
}

export function formatSourceSensitiveEvidenceBackstop(evidence: string): string {
  const compactEvidence = compactSourceSensitiveEvidenceForDisplay(evidence);
  return inPlaceOfAnswer([
    localizedFixedText({
      de: "Die bisher belastbare Evidenz aus diesem Lauf:",
      en: "The evidence this run could establish so far:",
    }),
    compactEvidence,
    localizedFixedText({
      de: "Alle übrigen angefragten Aussagen bleiben unverifiziert oder unvollständig, bis eine erfolgreiche Quellenrecherche vorliegt.",
      en: "Everything else you asked about stays unverified or incomplete until a source search succeeds.",
    }),
  ].join("\n\n"));
}

/**
 * QA evidence-anchoring decision (gated by orchestration.qaEvidenceAnchoring).
 * True when a source-sensitive answer that shipped on the SUCCESS path (the
 * failure-path backstop never fired) should be re-grounded: there ARE usable
 * curated findings, the answer is substantial, yet it references none of the
 * verified tokens — i.e. the model likely answered from training data while the
 * run's verified facts sit unused in shared findings. Pure + exported for tests.
 */
export function answerNeedsEvidenceAnchoringRepair(
  finalResponse: string,
  evidence: string | null | undefined,
  lengthScaled = false,
): boolean {
  if (!evidence) return false;
  if (looksLikeWeakRecoveryEvidence(evidence)) return false;
  const draft = stripPresentationFormatting(finalResponse).trim();
  if (draft.length <= 200) return false;
  return !looksEvidenceAnchored(draft, evidence, lengthScaled);
}

export async function synthesizeSourceSensitiveEvidenceBackstop(
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
  evidence: string,
): Promise<string | null> {
  // This used to say "Answer the user in German", and named its sections in German, whatever
  // language the user wrote in.
  const instruction = [
    "SOURCE-SENSITIVE RECOVERY SYNTHESIS:",
    `The prior delegation failed or timed out, but the evidence below was recovered. Answer the user ${IN_REPLY_LANGUAGE}, using ONLY this recovered evidence and shared findings.`,
    "Do not invent missing manufacturer, interface, protocol, pricing, layout, BOM, or product claims. If a requested section is not supported by the evidence, mark it as unverified/incomplete.",
    "Do not dump raw page snapshots or tool traces. Convert supported evidence into a concise useful partial answer with three parts, headed in the answer's language: 1) verified, 2) not yet supported, 3) the next sensible research step.",
    "Recovered evidence:",
    evidence.trim(),
  ].join("\n");
  const synthesized = await forceSynthesis(session, provider, signal, instruction);
  if (!synthesized) return null;
  const cleaned = stripPresentationFormatting(synthesized).trim();
  // Lighter gate than the model's free draft: this pass is prompt-constrained to
  // evidence-only with explicit unverified-marking, so accept it as long as it
  // demonstrably USED the evidence. Requiring the full per-spec anchoring here just
  // discards a usable hedged partial for the raw-dump fallback (audit f7928f57). A caption is too
  // short to show it.
  if (!besideStage() && !sharesEvidenceVocabulary(cleaned, evidence)) return null;
  return cleaned || null;
}

export function looksLikeWeakRecoveryEvidence(evidence: string): boolean {
  const trimmed = evidence.trim();
  if (!trimmed) return true;
  if (looksLikeRawWorkspaceToolDump(trimmed)) return true;
  if (/^Sub-agent '[^']+' timed out/i.test(trimmed)) return true;
  if (/Partial progress before interruption:/i.test(trimmed)) return true;
  if (/^Recovered evidence snippets from completed tools:/im.test(trimmed)) return true;
  if (/^(?:-\s*)?(?:search_agents|search_workflows)\s+\[partial\]/im.test(trimmed)) return true;
  if (/No (?:agents|workflows) matched/i.test(trimmed)) return true;
  if (looksLikeDelegationTaskEcho(trimmed)) return true;
  return false;
}

export function chooseBetterRecoveryEvidence(
  delegateEvidence: { evidence: string; itemCount: number } | null,
  sharedFactsEvidence: { evidence: string; itemCount: number } | null,
  options?: { preferHigherScore?: boolean },
): { evidence: string; itemCount: number } | null {
  if (!delegateEvidence) return sharedFactsEvidence;
  if (looksLikeWeakRecoveryEvidence(delegateEvidence.evidence)) {
    return sharedFactsEvidence;
  }
  // A delegate "evidence" blob that is mostly raw tool junk (PDF bytes, HTTP
  // probes) must not win on length over concise curated findings — that is what
  // shipped %PDF garbage instead of the verified specs the swarm had gathered.
  // Nor may a raw tool dump: an interrupted browser run's page results stood in for
  // the total the same run had shared as a finding (E2E 2026-10-12).
  if (sharedFactsEvidence && (evidenceIsMostlyJunk(delegateEvidence.evidence) || looksLikeRawToolEvidenceDump(delegateEvidence.evidence))) {
    return sharedFactsEvidence;
  }
  if (!sharedFactsEvidence) return delegateEvidence;

  if (options?.preferHigherScore === false) {
    return delegateEvidence;
  }

  const delegateScore = delegateEvidence.evidence.length + (delegateEvidence.itemCount * 200);
  const sharedScore = sharedFactsEvidence.evidence.length + (sharedFactsEvidence.itemCount * 200);
  return sharedScore > delegateScore ? sharedFactsEvidence : delegateEvidence;
}
