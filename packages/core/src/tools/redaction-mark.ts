/**
 * THE MARK OF A CUT-OUT SECRET IN WHAT AN AGENT WRITES BACK.
 *
 * What a tool returns reaches a model with every secret the gateway knows replaced by a mark
 * (guardrails/output.ts). An agent that reads a file with a key in it and hands the whole text back
 * with one line changed therefore hands back the mark where the key was, and written as it is, the key
 * is lost. A tool that writes such a text over a file or an entry of the configuration asks here first.
 */
import { statSync } from "node:fs";
import { extname } from "node:path";
import { holdsRedactionMark } from "../config/credential-fields.js";
import { scanOutput } from "../guardrails/output.js";
import { OFFICE_TEXT_EXTENSIONS, officeDocumentText } from "./office-document-text.js";
import type { ToolHandler } from "./registry.js";
import { withContainedWorkspaceFile } from "./workspace-containment.js";
import { resolvePathWithinWorkspace } from "./workspace-path.js";

/** A text of a file or of the configuration, as a model is shown it. */
export const shownText = (text: string): string => scanOutput(text, { surface: "tool_output" }).redacted ?? text;

/**
 * Would `content`, written over `existing`, put the mark where the file holds the secret itself? A
 * file that holds no secret may be given a text with a mark in it, such as a report that quotes a log.
 */
export function replacesSecretByMark(existing: string, content: string): boolean {
  if (!holdsRedactionMark(content)) return false;
  const marks = (text: string): number => text.split("[REDACTED:").length - 1;
  return marks(shownText(existing)) > marks(existing);
}

/** The refusal of such a write. `otherWay`: how to change the file without the mark. */
export function secretReplacedRefusal(
  relativePath: string,
  otherWay = "Change only the parts you mean to change with edit_file: it leaves the rest of the file, the secret included, as it is.",
): string {
  return `Not written: '${relativePath}' holds a secret, or a text that looks like one, which you were shown as [REDACTED:…]. Your text has that mark in it, `
    + `and written over the file it would destroy what stands there. ${otherWay} `
    + "If what stands there is meant to go, write the new text in the mark's place, such as (removed).";
}

/**
 * The refusal of a file made anew, where that would put the mark over a secret in the file it replaces; null where it
 * may be written. `given`: what the agent wrote for that file, as it wrote it, since a mark in a page or a document
 * can come out of the rendering in pieces. Of a Word or PowerPoint file the text counts that read_file shows.
 */
export function refuseMarkOverSecret(file: { resolved: string; relativePath: string }, workspacePath: string, given: string): string | null {
  if (!holdsRedactionMark(given)) return null;
  const extension = extname(file.resolved).toLowerCase();
  const office = OFFICE_TEXT_EXTENSIONS.has(extension);
  let existing: string;
  try {
    const bytes = withContainedWorkspaceFile(file.resolved, workspacePath, { mode: "read" }, (open) => open.read());
    existing = office ? officeDocumentText(bytes, extension) : bytes.toString("utf8");
  } catch {
    return null; // there is no such file, or none an agent could have read
  }
  if (!replacesSecretByMark(existing, given)) return null;
  return office
    ? secretReplacedRefusal(file.relativePath, "Write the document to a new file instead, and tell the user which places in it lack their secret.")
    : secretReplacedRefusal(file.relativePath);
}

/** Larger files are no text somebody wrote by hand: they go out unread. */
const MOST_BYTES_READ = 2 * 1024 * 1024;

function workspaceFileHoldsMark(path: string, workspacePath: string): boolean {
  try {
    const { resolved } = resolvePathWithinWorkspace(path, workspacePath);
    const found = statSync(resolved);
    if (!found.isFile() || found.size > MOST_BYTES_READ) return false;
    return holdsRedactionMark(withContainedWorkspaceFile(resolved, workspacePath, { mode: "read" }, (open) => open.read()).toString("utf8"));
  } catch {
    return false; // no such file, or none the call may use: the tool says so itself
  }
}

/**
 * `refuse` of a tool that puts what it is given onto a system of its own: a cluster, a server, a dashboard. What stood
 * there cannot be compared, as a file of the workspace can, so a text with the mark in it is not handed on at all.
 * `files`: the workspace files the call names, whose text goes out with it.
 */
export function refuseMarkSentOut(files: (args: Record<string, unknown>) => unknown[] = () => []): NonNullable<ToolHandler["refuse"]> {
  return (args, context) => {
    const wayOut = "Where the secret belongs, name where it is kept (an environment variable, a secret of the target system, a file on it), or change only the part you mean "
      + "to change. If you cannot, tell the user which secret is missing. A place that is meant to hold no secret gets a text of its own, such as (removed).";
    if (holdsRedactionMark(JSON.stringify(args ?? {}))) {
      return `Not carried out: what you wrote holds [REDACTED:…], which stands where a secret was cut out of what you read. Over there it would take the secret's place. ${wayOut}`;
    }
    const file = files(args).find((path) => typeof path === "string" && path.trim() !== "" && workspaceFileHoldsMark(path.trim(), context.workspacePath));
    if (file === undefined) return undefined;
    return `Not carried out: the file '${String(file).trim()}' holds [REDACTED:…], which stands where a secret was cut out of what was read. Over there it would take the secret's place. ${wayOut}`;
  };
}

/** What an answer adds when a text with the mark in it was written: nobody will find the secret in that file. */
export function markWrittenNote(content: string): string {
  return holdsRedactionMark(content)
    ? "\nNOTE: the text you wrote holds [REDACTED:…], which stood where a secret was cut out of what you read. The secret itself is not in this file: keep the file you read it from, and tell the user where it is missing."
    : "";
}

/**
 * `definition` with every text that was handed back just as it was shown put back as `stored` holds it.
 * A text that reads like two different stored ones stays as it is: nothing says which one is meant, as
 * with two webhook keys of one job.
 */
export function withStoredSecrets(definition: object, stored: unknown): object {
  if (!holdsRedactionMark(JSON.stringify(definition))) return definition;
  const storedAs = new Map<string, string | null>();
  JSON.stringify(stored ?? null, (_field, value: unknown) => {
    if (typeof value === "string") {
      const shown = shownText(value);
      if (shown !== value) storedAs.set(shown, storedAs.has(shown) && storedAs.get(shown) !== value ? null : value);
    }
    return value;
  });
  return JSON.parse(JSON.stringify(definition, (_field, value: unknown) =>
    (typeof value === "string" ? storedAs.get(value) ?? value : value))) as object;
}
