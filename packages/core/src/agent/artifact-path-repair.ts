/**
 * Repairs file paths the model mis-copied into its final answer.
 *
 * Long generated names (image-1790107355849_realistic.png) are copied by the model, not by the
 * runtime, and a local model drops or doubles a digit often enough to matter: session f4ebf47b
 * embedded image-179010735849_realistic.png in the answer while the tool had written
 * image-1790107355849_realistic.png. The runtime already knows every path a tool wrote, so a
 * reference that is a near copy of exactly one of them is put back to the real name.
 *
 * The rules are deliberately narrow, because a repair silently rewrites what the model said:
 * - a token is left alone when its path or filename is already known, or the file exists;
 * - the two filenames may differ only by dropped or duplicated characters, never a changed one,
 *   so report-2024.pdf is never "repaired" to report-2025.pdf;
 * - at most min(2, length / 12) such characters, so names under 12 characters are never touched;
 * - the extension must be the same and the folders must be compatible;
 * - exactly one known filename may match, otherwise the reference is ambiguous and kept.
 * Only the filename is replaced; the token's own folder prefix stays. A second pass changes nothing.
 *
 * INVARIANT: a leaf module. It imports nothing from runtime.ts, so any stage can call it.
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { resolveLiteralWorkspacePath } from "../tools/workspace-path.js";
import { GENERATED_SUBDIR, UPLOADS_SUBDIR } from "../tools/workspace-zones.js";
import { collectArtifactRecords } from "./artifact-metadata.js";

export interface ArtifactPathRepair {
  readonly from: string;
  readonly to: string;
}

/**
 * A path-shaped token: slash-separated segments ending in an extension. It cannot start inside a
 * word, a URL or an absolute path, and cannot end inside a longer name, so a URL's path is never a
 * candidate. Also read by sibling-write-ownership.ts for the files a task names (global: use it
 * with matchAll, which does not share its lastIndex).
 */
export const PATH_TOKEN = /(?<![\w./:-])([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]{1,5})(?![\w/-])/g;

/** At most this many dropped or duplicated characters, and one per 12 characters of name. */
const MAX_EDITS = 2;
const CHARS_PER_EDIT = 12;

type HistoryEntry = { readonly role: string; readonly metadata?: Record<string, unknown> };

/**
 * Every file path this session's tools recorded, across all turns, so a path mis-copied from an
 * earlier turn is also recognised. Tool results carry the paths in their metadata (top level and
 * nested `artifacts`); final answers carry the same paths as `attachments`, which outlive the tool
 * messages when history is trimmed.
 */
export function collectSessionArtifactPaths(history: ReadonlyArray<HistoryEntry>): string[] {
  const paths = new Set<string>();
  for (const message of history) {
    const metadata = message.metadata;
    if (!metadata || typeof metadata !== "object") continue;
    if (message.role === "tool") {
      // Wrapping the result as a one-entry list lets the shared walker read its top-level
      // outputPath as well as the nested lists that delegations pass up.
      for (const record of collectArtifactRecords({ artifacts: [metadata] })) paths.add(record.ref);
    } else if (message.role === "assistant" && Array.isArray(metadata["attachments"])) {
      for (const attachment of metadata["attachments"] as unknown[]) {
        if (!attachment || typeof attachment !== "object") continue;
        const entry = attachment as Record<string, unknown>;
        const ref = [entry["relativePath"], entry["filename"]].find((value) => typeof value === "string" && value.trim());
        if (typeof ref === "string") paths.add(ref.trim());
      }
    }
  }
  return [...paths];
}

/** `token` as a path inside the workspace; undefined when it leads out of it. */
function withinWorkspace(workspacePath: string, token: string): string | undefined {
  const target = resolve(workspacePath, token);
  const rel = relative(workspacePath, target);
  return !rel || rel.startsWith("..") || isAbsolute(rel) ? undefined : target;
}

/** True when `token`, read as a workspace-relative path, names an existing file inside the workspace. */
export function workspaceFileExists(workspacePath: string | undefined): (token: string) => boolean {
  return (token) => {
    if (!workspacePath) return false;
    try {
      const target = withinWorkspace(workspacePath, token);
      return target !== undefined && existsSync(target);
    } catch {
      return false;
    }
  };
}

/** A name ends here: "die notes.md-Datei" is notes.md, and "june.csv-1" is another file than june.csv. */
const NAME_ENDS = String.raw`(?![\p{L}\d_/]|-(?!(?:datei|dokument|file|document)(?![\p{L}\d])))`;
const NAME_ENDS_RE = new RegExp(String.raw`^${NAME_ENDS}(?!\.[\p{L}\d])`, "iu");
// A file's name as a sentence gives it. One behind a slash ends an absolute path or an address: no file of this workspace.
const NAMED_FILE_RE = new RegExp(String.raw`(?<![\p{L}\d_./:\\-])(?:[\p{L}\d_.-]+\/)*[\p{L}\d_-][\p{L}\d_.-]*\.\p{L}[\p{L}\d]{0,7}${NAME_ENDS}`, "giu");
/** A name in quotes or as code: it can hold spaces. */
const QUOTED_FILE_RE = /["'`„“”«»‚‘’]([^"'`„“”«»‚‘’\r\n]{1,200}\.\p{L}[\p{L}\d]{0,7})["'`„“”«»‚‘’]/gu;
/** The workspace as the tools and the sandbox name it, and as it lies on the gateway's own disk, which every specialist is told: the
 *  path behind it is one of this workspace. "~/workspace/" is a folder on some server. */
function workspaceRootRe(workspacePath: string): RegExp {
  const ownRoot = workspacePath.replaceAll("\\", "/").replace(/^[A-Za-z]:|\/+$/g, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const roots = [...(ownRoot ? [`(?:[A-Za-z]:)?${ownRoot}`] : []), "/workspace"];
  return new RegExp(String.raw`(?<![\p{L}\d_./:\\~-])(?:${roots.join("|")})/`, "giu");
}

/** The workspace can lie on another machine's disk, which stamps files by its own clock: 0.9 s apart in Docker on Windows. */
const CLOCK_SLACK_MS = 2_000;

/** The text names this path, whole or from one of its folders on. With another folder in front, it speaks of the file in that one. */
function namesPath(text: string, path: string): boolean {
  const said = text.toLowerCase(), parts = path.toLowerCase().split("/");
  return parts.some((_, from) => {
    const wanted = parts.slice(from).join("/");
    for (let at = said.indexOf(wanted); at >= 0; at = said.indexOf(wanted, at + 1)) {
      const end = at + wanted.length;
      if (!/[\p{L}\d_./:\\-]$/u.test(said.slice(Math.max(0, at - 2), at)) && NAME_ENDS_RE.test(said.slice(end, end + 12))) return true;
    }
    return false;
  });
}

/**
 * The files a text names that were written since `sinceMs`, by their paths in the workspace: as it names them, or under generated/,
 * where the write tools put them. One that was fetched from another machine, edited, or written by a command is recorded nowhere, and
 * what an agent under a coordinator did does not reach the coordinator. The disk shows all of them, and also what the person sent
 * along with the message: under uploads/ only a file that is `known` counts. `notThese`: pictures a run took of its browser, by path
 * or name: they are there, and are not the file somebody asked for. `known`: what this conversation's agents wrote, by its path
 * (artifact-writers.ts filesWrittenIn): of exports/june.csv a sentence says "june.csv", or "june.csv in the folder exports", and only
 * a name that is known can have a space in it and no quotes around it.
 */
export function filesNamedAndWrittenSince(
  workspacePath: string | undefined, sinceMs: number, notThese: readonly string[] = [], known: readonly string[] = [],
): (text: string) => string[] {
  if (!workspacePath) return () => [];
  const left = new Set(notThese.map((path) => splitPath(path).name)), onRecord = new Set(known.map((path) => path.toLowerCase()));
  const workspaceRoot = workspaceRootRe(workspacePath);
  const writtenAt = (name: string): string | undefined => {
    for (const path of [name, `${GENERATED_SUBDIR}/${name}`]) {
      try {
        const { resolved, relativePath } = resolveLiteralWorkspacePath(path, workspacePath);
        if (relativePath.startsWith(`${UPLOADS_SUBDIR}/`) && !onRecord.has(relativePath.toLowerCase())) continue;
        if (statSync(resolved).mtimeMs >= sinceMs - CLOCK_SLACK_MS) return relativePath;
      } catch {
        // It is not there, or leads out of the workspace.
      }
    }
    return undefined;
  };
  return (text) => {
    const said = text.replace(workspaceRoot, "");
    const names = [
      ...[...said.matchAll(NAMED_FILE_RE)].map(([name]) => name),
      ...[...said.matchAll(QUOTED_FILE_RE)].map((quoted) => quoted[1]!),
      ...known.filter((path) => splitPath(path).name.includes(".") && namesPath(said, path)),
    ];
    const files = new Map<string, string>();
    for (const name of new Set(names)) {
      const path = writtenAt(name);
      if (path && !left.has(splitPath(path).name) && !files.has(path.toLowerCase())) files.set(path.toLowerCase(), path);
    }
    return [...files.values()];
  };
}

/** Whether a text names one. */
export function namesFileWrittenSince(...where: Parameters<typeof filesNamedAndWrittenSince>): (text: string) => boolean {
  const written = filesNamedAndWrittenSince(...where);
  return (text) => written(text).length > 0;
}

function splitPath(path: string): { folder: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? { folder: "", name: path } : { folder: path.slice(0, slash), name: path.slice(slash + 1) };
}

function extensionOf(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1).toLowerCase();
}

/** No folder on either side, the same folder, or one folder is a trailing part of the other. */
function foldersCompatible(a: string, b: string): boolean {
  return !a || !b || a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function isSubsequence(shorter: string, longer: string): boolean {
  let i = 0;
  for (let j = 0; j < longer.length && i < shorter.length; j += 1) {
    if (shorter[i] === longer[j]) i += 1;
  }
  return i === shorter.length;
}

/** Whether removing `count` characters that each repeat their neighbour turns `longer` into `target`. */
function isDuplicationOf(longer: string, target: string, count: number): boolean {
  if (count === 0) return longer === target;
  for (let i = 1; i < longer.length; i += 1) {
    if (longer[i] !== longer[i - 1]) continue;
    if (isDuplicationOf(longer.slice(0, i) + longer.slice(i + 1), target, count - 1)) return true;
  }
  return false;
}

/** Digit runs shorter than this are numbers a name means (a year, a version, a page); longer ones are ids. */
const MIN_ID_DIGITS = 6;

/**
 * The numbers in the two names agree, except inside long digit runs. A dropped digit in a 13-digit
 * timestamp is a copying slip; report-2024-1 against report-2024-11 is a different report, and a
 * dropped or doubled character there changes the number just as much as a changed one would.
 */
function numbersAgree(written: string, real: string): boolean {
  const a = written.match(/\d+/g) ?? [];
  const b = real.match(/\d+/g) ?? [];
  if (a.length !== b.length) return false;
  return a.every((run, i) => run === b[i] || (run.length >= MIN_ID_DIGITS && b[i]!.length >= MIN_ID_DIGITS));
}

/** The written name differs from the real one only by dropped or duplicated characters, within the limit. */
function isDropOrDuplicationCopy(written: string, real: string): boolean {
  const edits = Math.abs(written.length - real.length);
  const limit = Math.min(MAX_EDITS, Math.floor(Math.min(written.length, real.length) / CHARS_PER_EDIT));
  if (edits < 1 || edits > limit) return false;
  if (!numbersAgree(written, real)) return false;
  return written.length < real.length
    ? isSubsequence(written, real)
    : isDuplicationOf(written, real, edits);
}

/**
 * Puts mis-copied artifact references in `text` back to the real path. `knownPaths` are the paths
 * the runtime recorded; `exists` is consulted only when a repair is about to happen. Returns the
 * text unchanged, and no repairs, when nothing qualifies.
 */
export function repairArtifactPathReferences(
  text: string,
  knownPaths: readonly string[],
  exists?: (token: string) => boolean,
): { text: string; repairs: ArtifactPathRepair[] } {
  if (!text || knownPaths.length === 0) return { text, repairs: [] };
  const known = knownPaths.map((path) => ({ path, ...splitPath(path) }));
  const knownPathSet = new Set(knownPaths);
  const knownNames = new Set(known.map((entry) => entry.name));
  const repairs = new Map<string, ArtifactPathRepair>();

  const repaired = text.replace(PATH_TOKEN, (token: string) => {
    const { folder, name } = splitPath(token);
    if (knownPathSet.has(token) || knownNames.has(name)) return token;
    const extension = extensionOf(name);
    const matches = new Set(
      known
        .filter((entry) => extensionOf(entry.name) === extension
          && foldersCompatible(folder, entry.folder)
          && isDropOrDuplicationCopy(name, entry.name))
        .map((entry) => entry.name),
    );
    if (matches.size !== 1) return token;
    if (exists?.(token)) return token;
    const [realName] = [...matches];
    const fixed = folder ? `${folder}/${realName}` : realName!;
    repairs.set(`${token}\n${fixed}`, { from: token, to: fixed });
    return fixed;
  });

  return { text: repaired, repairs: [...repairs.values()] };
}
