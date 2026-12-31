/**
 * A reply that names, as saved, a file this turn tried to write and did not.
 *
 * Harness-lab validation 2026-10-19: diagram_designer asked generate_mermaid_diagram for
 * diagramme/abhaengigkeiten.md, the tool refused the name, the agent did not retry, and its report,
 * relayed to the user, said the diagram was "erfolgreich erstellt und unter
 * diagramme/abhaengigkeiten.md gespeichert". The run had recorded the failure, with the file it was
 * meant to write (SubAgentToolFailure.target); the answer named exactly that file as done.
 *
 * The signal is structural and narrow: a write the turn itself attempted and that failed, a file
 * that does not exist, and a completion claim in the same answer. A file changed on another host
 * (no failed local write) or one an earlier turn made (it exists) is never flagged.
 */
import { statSync } from "node:fs";
import { DELIVERABLE_EMITTING_TOOLS } from "../tools/delegation-artifact-classification.js";
import { downloadedFile, GENERATED_SUBDIR, resolveLiteralWorkspacePath } from "../tools/workspace-path.js";
import { claimsArtifactWrittenButUnproduced, namesOnlyAsNotDone } from "./deliverable-intent.js";
import { startsTurn, type TurnBoundaryMessage } from "./turn-boundary.js";

/** Tools whose argument of this name is the file they write (every artifact emitter names it `output_file`). */
const PATH_ARGS = ["path", "file_path"];
const WRITTEN_FILE_ARGS: Readonly<Record<string, readonly string[]>> = {
  write_file: PATH_ARGS, edit_file: PATH_ARGS, append_file: PATH_ARGS, create_file: PATH_ARGS, ssh_download: ["destinationPath"],
};

/**
 * The workspace file a call meant to write, from its own arguments: a failure's `target`. With `workspacePath`, by its place in there:
 * an agent whose edit of /workspace/notes.md had failed wrote notes.md next, and its true answer went out under "not saved".
 */
export function failedWriteTarget(tool: string, args: Record<string, unknown> | undefined, workspacePath?: string): string | undefined {
  if (!args) return undefined;
  const pick = (key: string) => {
    const value = args[key];
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : undefined;
  };
  const given = ["output_file", ...(WRITTEN_FILE_ARGS[tool] ?? [])].map(pick).find(Boolean);
  if (!given || !workspacePath) return given;
  const inWorkspace = (path: string) => resolveLiteralWorkspacePath(path, workspacePath);
  // Most agents have their files under generated/.
  const isFolder = (path: string): boolean => [path, `${GENERATED_SUBDIR}/${inWorkspace(path).relativePath}`]
    .some((at) => statSync(inWorkspace(at).resolved, { throwIfNoEntry: false })?.isDirectory() === true);
  try {
    return inWorkspace(tool === "ssh_download" ? downloadedFile(args, isFolder) ?? given : given).relativePath;
  } catch {
    return given; // It leads out of the workspace, as the tool said.
  }
}

type HistoryMessage = TurnBoundaryMessage & {
  role: string;
  content?: unknown;
  metadata?: Record<string, unknown>;
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }>;
};

function parseArgs(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function thisTurn(history: readonly HistoryMessage[]): readonly HistoryMessage[] {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (startsTurn(history[i]!)) return history.slice(i);
  }
  return history;
}

/** The calls that failed or were declined in a turn's delegations, as their runs recorded them (SubAgentToolFailure). */
function specialistFailures(turn: readonly HistoryMessage[]): Array<Record<string, unknown>> {
  return turn.flatMap(({ role, metadata }) => (role === "tool" && Array.isArray(metadata?.["specialistToolFailures"]) ? metadata["specialistToolFailures"] as unknown[] : []))
    .filter((failure): failure is Record<string, unknown> => typeof failure === "object" && failure !== null);
}

/**
 * The person did not want the file itself: the call they declined named it, or is one whose result is the file. A no to a command
 * on the way to it is none: the report on a server's disks was left unwritten because they did not want a service restarted.
 */
export function declinedTheFile({ declinedByUser, target, tool }: { declinedByUser?: unknown; target?: unknown; tool?: unknown }): boolean {
  return declinedByUser === true && (target !== undefined || (typeof tool === "string" && DELIVERABLE_EMITTING_TOOLS.has(tool)));
}

/** Those they declined in this turn: the file each call was to make, or the tool of one that named none. */
export function turnDeclinedFiles(history: readonly HistoryMessage[]): string[] {
  return [...new Set(specialistFailures(thisTurn(history)).filter(declinedTheFile).map(({ target, tool }) => String(target ?? tool)))];
}

/**
 * The files this turn's calls meant to write and did not: the delegations' recorded failures
 * (specialistToolFailures, with their target) and the orchestrator's own failed write calls. A write
 * the person declined, or nobody approved, left nothing behind either.
 */
export function turnUnwrittenTargets(history: readonly HistoryMessage[]): string[] {
  const turn = thisTurn(history);
  const targets = new Set<string>();
  const failedCallIds = new Set<string>();
  for (const { target } of specialistFailures(turn)) {
    if (typeof target === "string" && target.trim()) targets.add(target.trim());
  }
  for (const message of turn) {
    if (message.role !== "tool") continue;
    if (message.tool_call_id && typeof message.content === "string" && /^Error:/.test(message.content.trim())) failedCallIds.add(message.tool_call_id);
  }
  for (const message of turn) {
    for (const call of message.tool_calls ?? []) {
      if (!call.id || !failedCallIds.has(call.id)) continue;
      const target = failedWriteTarget(call.function?.name ?? "", parseArgs(call.function?.arguments));
      if (target) targets.add(target);
    }
  }
  return [...targets];
}

/**
 * What this turn's delegations reported as failed tool calls, "tool: error", each once and oldest
 * first: the reason a requested change did not happen, when one was given. In the E2E run of
 * 2026-10-22 web_coder's read_file answered "File not found: generated/e2e-guards/sommeraktion.html",
 * and the reply the false-completion guard wrote instead of the model's said only that nothing was
 * changed. A call the user declined is a reason too, and told as that: its own error text speaks to
 * the specialist ("tell the user it was not done").
 */
export function turnToolFailureLines(history: readonly HistoryMessage[], max = 4): string[] {
  const lines = new Set<string>();
  for (const { tool, error, declinedByUser } of specialistFailures(thisTurn(history))) {
    if (typeof tool !== "string" || typeof error !== "string") continue;
    const why = declinedByUser === true ? "declined or not approved, so not done" : error.trim();
    if (why) lines.add(`${tool}: ${why}`);
  }
  return [...lines].slice(0, max);
}

/** What the file tools put behind an `output_file` without an ending (tools/output-extension.ts). */
const ENDINGS = ["pdf", "docx", "pptx", "xlsx", "csv", "html", "md", "mmd", "svg", "json", "zip"];

/**
 * The unwritten targets the answer names that do not exist (as given, or under generated/). A
 * target the answer only names as not done ("konnte nicht gespeichert werden") is left out.
 */
export function namedUnwrittenFiles(answer: string, targets: readonly string[], fileExists: (ref: string) => boolean): string[] {
  const text = answer.toLowerCase();
  return targets.filter((target) => {
    const path = target.replace(/^\.?\//, "");
    const asMade = /\.\w{1,8}$/.test(path) ? [path] : [path, ...ENDINGS.map((ending) => `${path}.${ending}`)];
    if (asMade.some((file) => fileExists(file) || fileExists(`generated/${file}`))) return false;
    const base = path.split("/").pop() ?? path;
    const named = text.includes(path.toLowerCase())
      ? path
      : /\.\w{2,5}$/.test(base) && base.length >= 5 && text.includes(base.toLowerCase()) ? base : undefined;
    return named !== undefined && !namesOnlyAsNotDone(answer, named);
  });
}

/** The files an answer says were saved, of those this turn's calls were to write and did not. */
export function unwrittenFilesClaimed(answer: string, history: readonly HistoryMessage[], fileExists: (ref: string) => boolean): string[] {
  const unwritten = namedUnwrittenFiles(answer, turnUnwrittenTargets(history), fileExists);
  // Without the files that are there: one of them in the same sentence does not make this one true.
  return unwritten.length > 0 && claimsArtifactWrittenButUnproduced(answer, { fileExists }) ? unwritten : [];
}

/** Files as a caption and a voice say them: by their names, and by their paths where two have the same one. As
 *  code, so that "__init__.py" keeps its marks, up to the length that is said (web/src/speech/speechText.ts). */
export function filesSaid(files: readonly string[]): string[] {
  const names = files.map((file) => file.split("/").pop() || file);
  return names.map((name, at) => (names.indexOf(name) === names.lastIndexOf(name) ? name : files[at]!)).map((said) => (said.length <= 40 ? `\`${said}\`` : said));
}

/** The same beside a stage (citation-honesty.ts notedBeside). */
export function unwrittenFilesBeside(files: readonly string[]): { de: string; en: string } {
  const list = filesSaid(files).join(", ");
  return {
    de: `⚠️ **Nicht gespeichert: ${list}.** Das wurde nicht geschrieben und existiert nicht.`,
    en: `⚠️ **Not saved: ${list}.** This was not written and does not exist.`,
  };
}

/** The fixed banner for an answer that names unwritten files as saved (both languages, as its siblings). */
export function unwrittenFilesBanner(files: readonly string[]): string {
  const list = files.map((file) => `\`${file}\``).join(", ");
  return `> ⚠️ **Nicht gespeichert:** ${list}. Das wurde in diesem Schritt nicht geschrieben und existiert nicht; was unten darüber steht, ist nicht erledigt.\n`
    + `> _Not saved: ${list}. This was not written this turn and does not exist; what is said about it below is not done._\n\n`;
}
