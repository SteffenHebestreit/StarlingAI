import { isAbsolute, relative, resolve, sep } from "node:path";
import { rootSessionOf } from "./session-ids.js";

/**
 * WHO WROTE AN ARTIFACT LAST, per conversation: the provenance ownsResumeEvidence reads
 * (sub-agent-prompt-guidance.ts), and the files an answer can name without their folder (filesWrittenIn).
 *
 * Recorded where the sub-agent loop already notices a successful file mutation, keyed by the
 * conversation's ROOT session (a coordinator's specialists, a scene's and the orchestrator's
 * share one zone: artifactConversationOf) and the resolved absolute path the write reported — a
 * file, or for a directory emitter its output directory (artifactLastWriter reads both) — the same
 * paths the resume scanners walk. Bounded like sessionArtifactEpochMs (sub-agent.ts); an evicted or
 * never-recorded file simply has no writer, which ownsResumeEvidence treats as everybody's (the
 * behaviour before this existed).
 */
const artifactLastWriters = new Map<string, Map<string, string>>();
const MAX_TRACKED_WRITER_CONVERSATIONS = 512;
const MAX_TRACKED_WRITERS_PER_CONVERSATION = 256;

/**
 * The conversation a run belongs to, for the writer record: through `sub:` AND `workflow:`
 * nesting (tools/workflow-catalog.ts names a scene's session workflow:<parent>:<scene>:<uuid>),
 * the rule agent/session-ids.ts owningChatSessionId and latency-attribution.ts rootSessionId use.
 * deriveRootSessionId stops at a workflow — right for the shared facts it scopes, wrong here: in
 * c297c5ea the deck was built inside the sourced_presentation scene and the researcher of
 * 1581bae5 ran under mission_coordinator, so their records sat in two maps and it saw no writer.
 */
export function artifactConversationOf(sessionId: string): string {
  return rootSessionOf(sessionId, ["sub:", "workflow:"]);
}

function artifactPathKey(absPath: string): string {
  const resolved = resolve(absPath);
  // NTFS is case-insensitive: the model's "Deck.html" and the scanner's "deck.html" are one file.
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function noteArtifactWriter(conversationId: string, absPath: string, agentName: string): void {
  let writers = artifactLastWriters.get(conversationId);
  if (!writers) {
    if (artifactLastWriters.size >= MAX_TRACKED_WRITER_CONVERSATIONS) {
      const oldest = artifactLastWriters.keys().next();
      if (!oldest.done) artifactLastWriters.delete(oldest.value);
    }
    writers = new Map();
    artifactLastWriters.set(conversationId, writers);
  }
  const key = artifactPathKey(absPath);
  // Re-inserted so the map's order is recency, and the oldest entry is the one evicted.
  writers.delete(key);
  if (writers.size >= MAX_TRACKED_WRITERS_PER_CONVERSATION) {
    const oldest = writers.keys().next();
    if (!oldest.done) writers.delete(oldest.value);
  }
  writers.set(key, agentName);
}

/** The files the agents of this conversation wrote, edited or fetched into this workspace, by their paths in it. */
export function filesWrittenIn(sessionId: string, workspacePath: string | undefined): string[] {
  if (!workspacePath) return [];
  return [...(artifactLastWriters.get(artifactConversationOf(sessionId))?.keys() ?? [])]
    .map((path) => relative(workspacePath, path).replaceAll("\\", "/"))
    .filter((path) => path !== "" && !path.startsWith("../") && !isAbsolute(path));
}

/**
 * The agent whose write last COVERED this file: a record of the file itself, or of a directory it
 * sits in. The directory case is not an edge: generate_presentation and generate_website report
 * their output DIRECTORY as outputPath, so their pages are only ever recorded that way — and in
 * c297c5ea the page the researcher was sent to fix (the deck's index.html) was generate_presentation's
 * and never edit_file'd by content_writer. Keyed by the exact file alone, it had no writer and
 * stayed everybody's, so the scoping would not have kept the researcher off it. The map is in
 * recency order, so the last covering entry is the most recent write.
 */
export function artifactLastWriter(conversationId: string, absPath: string): string | undefined {
  const writers = artifactLastWriters.get(conversationId);
  if (!writers) return undefined;
  const key = artifactPathKey(absPath);
  let writer: string | undefined;
  for (const [recorded, agentName] of writers) {
    if (key === recorded || key.startsWith(recorded.endsWith(sep) ? recorded : `${recorded}${sep}`)) writer = agentName;
  }
  return writer;
}
