import { readdirSync, statSync, lstatSync, existsSync } from "node:fs";
import { basename, dirname, resolve, extname, join, relative } from "node:path";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { childLogger } from "../logger.js";
import { logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import { holdsRedactionMark } from "../config/credential-fields.js";
import { markWrittenNote, replacesSecretByMark, secretReplacedRefusal, shownText } from "./redaction-mark.js";
import { PRODUCT, pathHasStateDirSegment } from "../product/index.js";
import { containedWorkspaceRealPath, generatedZoneDir, resolvePathWithinWorkspace, resolveWorkspaceWritePath } from "./workspace-path.js";
import {
  isWorkspaceContainmentError,
  makeContainedWorkspaceDir,
  openContainedWorkspaceFile,
  removeContainedWorkspaceFile,
  withContainedWorkspaceFile,
  type OpenContainedFile,
} from "./workspace-containment.js";
import { NON_CONFIG_WORKSPACE_ZONES, USERS_SUBDIR } from "./workspace-zones.js";
import { UNFINISHED_STUB_MARKER } from "../agent/sub-agent-prompt-guidance.js";
import { buildArtifactTextPreview } from "./artifact-preview.js";
import { OFFICE_TEXT_EXTENSIONS, officeDocumentText } from "./office-document-text.js";

const log = childLogger("tool:filesystem");
/**
 * Largest text file read_file, edit_file and a grep_files aimed at one file open. It was 1 MB, and the swarm's
 * own generators write past that: generate_presentation inlines a deck's local images as data: URIs so the deck
 * is self-contained, and ten photos made index.html 3.9 MB (run c297c5ea). The content_writer that had built the
 * deck could neither read nor edit it, grep_files skipped it and answered "No matches", and the agent spent 20
 * minutes and 300 iterations looking. Reading or rewriting 16 MB takes milliseconds; what a big file must not do
 * is flood the context, which the head+tail and windowed reads and clipLine prevent.
 */
export const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;

/** Longest line a read shows whole. One line of a generated file can be megabytes — an inlined image — which
 *  shown whole fills the context and tells the model nothing. */
export const MAX_SHOWN_LINE_CHARS = 2_000;

/** `line` whole when it is at most `max` long, else the `max` chars around `focus` with what was left out counted. */
export function clipLine(line: string, focus = 0, max = MAX_SHOWN_LINE_CHARS): string {
  if (line.length <= max) return line;
  const start = Math.max(0, Math.min(focus - Math.floor(max / 2), line.length - max));
  const end = start + max;
  return `${start > 0 ? `[${start} chars not shown]` : ""}${line.slice(start, end)}${end < line.length ? `[${line.length - end} chars not shown]` : ""}`;
}
/**
 * Bound on an UNWINDOWED read — `read_file(path)` with neither offset nor limit.
 *
 * The only cap a read result used to meet was MAX_TOOL_RESULT_CHARS (32_768, applied in
 * agent/sub-agent.ts), so anything under 32 KB entered the conversation whole and — the
 * history being re-sent every iteration — was re-prefilled on every subsequent one. Run
 * 3959f3ac paid that: a single 25_929-char read (≈8_643 tokens at 3.0 chars/token) slid
 * under the cap and then rode along for ~10 more iterations, ≈28% of the final prompt.
 *
 * 16 KB (≈5_400 tokens) returns the overwhelming majority of source, config and doc
 * files whole — this is not a behaviour change for the common read — while capping the
 * pathological one at roughly one third of what it used to cost per iteration. Above it
 * the caller gets head+tail, not head alone: the reason an agent re-reads a file it just
 * built is usually to confirm the END of it still closes.
 */
const MAX_UNWINDOWED_READ_CHARS = 16_000;
const UNWINDOWED_HEAD_CHARS = 12_000;
const UNWINDOWED_TAIL_CHARS = 4_000;
// Text-based formats agents can read and write directly.
const ALLOWED_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".jsonc", ".jsonl", ".yaml", ".yml", ".toml", ".env.example",
  ".mmd",
  ".ts", ".tsx", ".js", ".mjs", ".jsx", ".py", ".sh", ".bash",
  ".html", ".htm", ".css", ".sql", ".xml", ".csv", ".log",
  ".svg",  // SVG is text-based
]);
// MIME types for content-type inference and preview-mode selection.
// Binary formats (docx, xlsx, pptx, pdf, images, audio…) are download-only
// unless a viewer is built in. Agents can't write binary directly but an
// external tool (pandoc, python-docx, etc.) might produce them in the workspace.
const MIME_TYPES: Record<string, string> = {
  // Web
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  // Text / code
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".mmd": "text/vnd.mermaid; charset=utf-8",
  // Data
  ".json": "application/json; charset=utf-8",
  ".jsonc": "application/json; charset=utf-8",
  ".jsonl": "application/json; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  // Documents (download-only)
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".rtf": "application/rtf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  // Images
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  // Audio
  ".wav": "audio/wav",
  // 3D models
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".stl": "model/stl",
  ".3mf": "model/3mf",
  ".usdz": "model/vnd.usdz+zip",
  ".ply": "application/x-ply",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
  // Video
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  // Archives
  ".zip": "application/zip",
};

// Secrets + VCS internals that live INSIDE the workspace (the repo is bind-mounted
// as the workspace so the swarm can self-improve) but must never be read back by a
// file tool — prompt injection could otherwise coax read_file/search into
// exfiltrating them. The gateway process already holds the .env values it needs via
// env_file, and git operations use git COMMANDS, not raw object reads, so nothing
// legitimate is lost. `.env.example` is the shipped public template — allowed.
//
// The state directory (credential store, jwt secret, audit log, sessions, durable memory) is
// not on this list: its name is the product's (pathHasStateDirSegment), not a constant. The
// pattern that stood here named `.starlingai`, so under a fork's product.json the fork's own
// state directory was an ordinary readable folder for read_file and workspace_search.
const SENSITIVE_READ_PATTERNS: RegExp[] = [
  /(^|\/)\.git(\/|$)/,          // VCS internals (objects, refs, hooks, config)
  /(^|\/)credentials\.enc$/,
  /(^|\/)\.jwt_secret$/,
];

// Settings of this installation that hold credentials, by their place below the workspace: what the
// dashboard saved, where it is not told to keep that elsewhere. The others lie in the workspace only
// where that is the whole repository, as with one config file named on its own (SAI_CONFIG_PATH without
// SAI_WORKSPACE_CONFIG_PATH): the mail accounts, the object store's key and the compiled config.
const SETTINGS_FILE_PATTERNS: RegExp[] = [
  /^runtime\/runtime\.overrides\.json$/,
  /^config\/mail\/accounts(\.json|\.d(\/.*)?)$/,
  /^docker\/seaweedfs(\/|$)/,
  compiledConfigPattern([PRODUCT.configFileName, "starlingai.json"]),
];

/**
 * Whether a workspace path is one of those, or a local shard (`zz-own.local.jsonc`,
 * `agents/01-setup.local.jsonc`): git ignores them because they may hold an installation's own keys.
 * Where no shard is read from, such a name is a file of the user's own: in the working zones
 * (generated/, uploads/, …), and anywhere below an account's own root (users/<segment>).
 */
export function isInstallationSettingsPath(relativePath: string, workspaceRoot?: string): boolean {
  if (workspaceRoot !== undefined && basename(dirname(workspaceRoot)) === USERS_SUBDIR) return false;
  const place = comparablePath(relativePath).replace(/^workspace\//, "");
  if (SETTINGS_FILE_PATTERNS.some((re) => re.test(place))) return true;
  return /\.local\.jsonc?$/.test(place) && !(place.includes("/") && NON_CONFIG_WORKSPACE_ZONES.has(place.slice(0, place.indexOf("/"))));
}

/** The compiled config, at the root or beside a package started on its own. */
function compiledConfigPattern(names: readonly string[]): RegExp {
  const escaped = [...new Set(names.map((name) => name.toLowerCase()))].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^(?:packages/[^/]+/)?(?:${escaped.join("|")})$`);
}

// Dotenv files at ANY depth and under any name shape (security finding S1, 2026-10-05).
// The pattern used to be root-only `^\.env(\..+)?$`, so `prod.env`, `docker/staging.env` and
// `packages/x/.env` were ordinary readable files — workspace_search returned the contents of
// ".env" and "prod.env" for a canary key. `.env.example` (the public template) stays readable
// wherever it sits, but only when nothing else on the list matches: `.git/.env.example` is still
// VCS internals.
const DOTENV_PATTERNS: RegExp[] = [
  /(^|\/)\.env([-_.].+|~)?$/,   // .env, .env.local, .env-local, .env_prod, .env~, sub/.env.production, …
  /(^|\/)\.envrc$/,             // direnv: exports secrets into the shell
  // prod.env, docker/staging.env, and their editor/backup copies. Only backup suffixes: a source
  // file such as jest.env.js is code, not a dotenv file.
  /(^|\/)[^/]+\.env(\.(bak|old|orig|backup|save|swp|tmp)|~)?$/,
];
// Public templates, wherever they sit: .env.example/.sample/.template/.dist, example.env, sample.env.
const DOTENV_TEMPLATE = /(^|\/)(\.env\.(example|sample|template|dist)|(example|sample|template)\.env)$/;

/** True when a workspace-relative path points at a secret / VCS-internal file.
 *  Matched case-INSENSITIVELY: the repo is bind-mounted from Windows/macOS hosts whose
 *  Docker Desktop mounts are case-insensitive, so `.ENV` resolves to the real `.env` —
 *  a case-sensitive denylist would wave it straight through. */
export function isSensitiveWorkspacePath(relativePath: string, workspaceRoot?: string): boolean {
  return isSecretPath(relativePath) || isInstallationSettingsPath(relativePath, workspaceRoot);
}

const comparablePath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

/** The part of it that a path says of itself, wherever it lies: dotenv files, .git, the state directory. */
export function isSecretPath(path: string): boolean {
  const rel = comparablePath(path);
  // NTFS alternate data streams: `.env::$DATA` opens `.env` itself on a Windows host.
  if (process.platform === "win32" && rel.includes(":")) return true;
  if (pathHasStateDirSegment(rel)) return true;
  if (SENSITIVE_READ_PATTERNS.some((re) => re.test(rel))) return true;
  if (DOTENV_TEMPLATE.test(rel)) return false; // public template
  return DOTENV_PATTERNS.some((re) => re.test(rel));
}

export function guardPath(path: string, workspacePath: string): { safe: boolean; resolved: string } {
  try {
    const { resolved } = resolvePathWithinWorkspace(path, workspacePath);
    // Refuse secrets / VCS internals — on the lexical path AND, when the target exists,
    // its realpath, so a planted symlink (e.g. generated/notes.txt -> ../.env) can't
    // alias a denied file or escape the workspace under an innocent name.
    if (isSensitiveWorkspacePath(relative(workspacePath, resolved), workspacePath)) {
      return { safe: false, resolved };
    }
    // The resolver above held the path to its zone through any link (containedWorkspaceRealPath);
    // where it really leads must not be a denied file either.
    const real = containedWorkspaceRealPath(resolved, workspacePath);
    if (!real || isSensitiveWorkspacePath(relative(real.root, real.real), workspacePath)) {
      return { safe: false, resolved };
    }
    return { safe: true, resolved };
  } catch {
    return { safe: false, resolved: resolve(workspacePath, path.replace(/^\//, "")) };
  }
}

/**
 * Guard for MUTATING file ops (write/edit/create/delete): roots the target
 * under the workspace's `generated/` subfolder so agent output never clutters
 * the config zone. Reads keep guardPath (workspace-wide). Returns the
 * workspace-rooted relativePath (e.g. "generated/index.html") for artifacts.
 *
 * AND WRITES THROUGH NO LINK. A sandbox can leave links where it can write, and the write tools
 * followed them: write_file to generated/evil.jsonc linked to ../agents/evil.jsonc overwrote a
 * config shard, and generated/up linked to .. reached the parent (review 2026-10-11). The directory
 * the target is in must really be in the target's zone (resolveWorkspaceWritePath,
 * containedWorkspaceRealPath), and where a link on the way makes its real path differ from the path
 * as named, the real path must not be one the file tools refuse to read (refusedWriteTarget). The
 * target itself must not be a link: write_file, edit_file and create_dir refuse one, which would
 * write wherever it leads; delete_file (`finalLink: "remove"`) removes the link and leaves what it
 * leads to.
 *
 * BY NAME, THE GATEWAY'S STATE DIRECTORY AND A REPOSITORY'S INTERNALS. Applying read_file's whole
 * denylist to the path as named refused `app/.env` and `.envrc`, which a coder scaffolding a project
 * writes, and said the path escaped the workspace (review 2026-10-11); dotenv names stay writable.
 * The state directory is one the write tools must not write under any name or spelling (a
 * full-scope agent's root holds accounts.json and approvals/ there). `.git` is the other: write_file
 * and edit_file run with no per-call approval, and wrote a hook, or a config with core.fsmonitor or
 * core.hooksPath, which the git tools (git_status among them, Tier 0) then ran in the git sandbox
 * (review 2026-10-12). A refusal by name says "protected path".
 */
function guardWritePath(
  path: string,
  workspacePath: string,
  finalLink: "refuse" | "remove" = "refuse",
): { safe: boolean; resolved: string; relativePath: string; refusal?: WriteRefusal } {
  try {
    const { resolved, relativePath } = resolveWorkspaceWritePath(path, workspacePath, { final: "link" });
    const named = relative(workspacePath, resolved);
    if (isWriteProtectedName(named)) return { safe: false, resolved, relativePath, refusal: "protected" };
    const real = containedWorkspaceRealPath(resolved, workspacePath, { final: "link" });
    if (real === null || (finalLink === "refuse" && isLink(resolved))) {
      return { safe: false, resolved, relativePath, refusal: "boundary" };
    }
    if (refusedWriteTarget(named, relative(real.root, real.real))) {
      return { safe: false, resolved, relativePath, refusal: "protected" };
    }
    return { safe: true, resolved, relativePath };
  } catch {
    return { safe: false, resolved: resolve(workspacePath, path.replace(/^\//, "")), relativePath: path, refusal: "boundary" };
  }
}

/** Why guardWritePath refused a path: it leads out of its zone, or it is a protected path. */
type WriteRefusal = "boundary" | "protected";

/** The error a write tool returns for a path guardWritePath refused. */
function writeRefusalError(refusal: WriteRefusal | undefined): string {
  return refusal === "protected"
    ? `Refused: protected path (the gateway's state directory, ${PRODUCT.stateDirName}/, or a file a link on the way leads to that read_file refuses)`
    : "Path escapes workspace boundary";
}

/** Whether a workspace-relative path names, under either separator and in any case (a
 *  case-insensitive bind opens `.STARLINGAI/` as `.starlingai/`), what the write tools refuse by
 *  name: the gateway's state directory or anything in it, or a `.git` segment anywhere (a
 *  repository's internals, or a `.git` file that points git at another directory). */
function isWriteProtectedName(relativePath: string): boolean {
  if (pathHasStateDirSegment(relativePath)) return true;
  return relativePath.replace(/\\/g, "/").toLowerCase().split("/").includes(".git");
}

/**
 * Whether a write tool refuses where a path really leads (`real`, relative to the real root) for the
 * path as named (`named`, relative to the root): always where that is the state directory or a
 * repository's internals (isWriteProtectedName), and, only where a link on the way makes the two
 * differ, where it is a file read_file refuses (isSensitiveWorkspacePath): `app` linked to another
 * directory must not turn a write of `app/.env` into one of that directory's `.env`. A path reached
 * through no link is judged by name alone (guardWritePath).
 */
function refusedWriteTarget(named: string, real: string): boolean {
  if (isWriteProtectedName(real)) return true;
  const norm = (rel: string) => {
    const slashed = rel.replace(/\\/g, "/");
    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
  };
  return norm(named) !== norm(real) && isSensitiveWorkspacePath(real);
}

/** refusedWriteTarget for a path guardWritePath accepted, applied again where the write tools open,
 *  make or remove it (tools/workspace-containment.ts). */
function writeTargetRefuser(resolved: string, workspacePath: string): (real: string) => boolean {
  const named = relative(workspacePath, resolved);
  return (real) => refusedWriteTarget(named, real);
}

/** Whether the path itself is a link (a junction too), without following it. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `budget` chars off one end of `content`, snapped to a line boundary when one falls
 *  inside the slice. A minified bundle or a single-line JSON has no boundary to snap to,
 *  so the raw slice stands rather than returning nothing. */
function sliceAtLineBoundary(content: string, budget: number, end: "head" | "tail"): string {
  if (end === "head") {
    const raw = content.slice(0, budget);
    const cut = raw.lastIndexOf("\n");
    return cut > 0 ? raw.slice(0, cut) : raw;
  }
  const raw = content.slice(content.length - budget);
  const cut = raw.indexOf("\n");
  return cut >= 0 && cut < raw.length - 1 ? raw.slice(cut + 1) : raw;
}

function countLines(text: string): number {
  return text.split("\n").length;
}

/**
 * The line read_file and edit_file add when the file they were asked for does not exist.
 *
 * In the E2E guards scenario the coder was told to change generated/e2e-guards/sommeraktion.html
 * and not to create a new file. read_file reported the file missing, and glob_files and
 * list_files confirmed it. The coder then wrote the file with write_file, and the reply had to
 * admit that it had gone against the instruction. A missing file is where that choice gets made,
 * so the result says it there. edit_file says it too: it is the tool for changing a file, so a
 * run that goes to it first meets the missing file there. It sits on its own line after
 * "File not found: <path>", so the first line, which audit rows and failure lists keep, is
 * unchanged.
 */
export const MISSING_FILE_IS_NOT_A_CHANGE =
  "Creating this file is a different action from changing it: if your task is to change it, report it as missing instead of creating it.";

/** The binary formats write_file refuses that another tool makes: the format it makes, and the tool. */
const BINARY_FORMAT_MAKERS: Readonly<Record<string, { format: string; tool: string }>> = {
  ".docx": { format: ".docx", tool: "generate_docx" },
  ".doc": { format: ".docx", tool: "generate_docx" },
  ".pptx": { format: ".pptx", tool: "generate_pptx" },
  ".ppt": { format: ".pptx", tool: "generate_pptx" },
  ".pdf": { format: ".pdf", tool: "render_pdf" },
};

/**
 * The line write_file adds when it refuses a binary format another tool makes, or null for any
 * other refused type.
 *
 * "File type .docx is not allowed for writing" read as ".docx cannot be made". In the harness-lab
 * task asking for an HTML chart and a .docx report, chart_designer (which holds write_file and not
 * generate_docx) tried write_file on a .docx in 9 of 18 runs, was refused, and answered that the
 * report could not be made as a .docx, while content_writer's step had made it with generate_docx.
 * The QA verdict believed the failure. The refusal now says which tool makes the format and that a
 * run without it leaves the file to an agent that has it. It sits on its own line after the
 * refusal, so the first line, which audit rows and failure lists keep, is unchanged. Exported for
 * tests.
 */
export function binaryFormatMakerNote(ext: string): string | null {
  const maker = BINARY_FORMAT_MAKERS[ext];
  if (!maker) return null;
  return `write_file writes text only; a ${maker.format} file is made with ${maker.tool}. Use it if it is among your tools; `
    + `if it is not, the file is another agent's to make: leave it to that agent, and do not report the format as impossible.`;
}

/**
 * The files each run found missing (read_file, edit_file), and those its write_file already asked about.
 *
 * The line above did not hold. In the E2E guards scenario of 2026-10-23 qa_guard read the file the user
 * had asked to change and not to create, got the line, and created the file with its next write. So the
 * write that would create such a file is where the run is asked: it is refused once, with the question,
 * and goes through when the run calls again. In the two days of audit before it, 19 runs had found a
 * file missing and only that one wrote it; a run that does mean to create the file pays one call.
 */
const missingFilesByRun = new Map<string, { missing: Set<string>; asked: Set<string> }>();
const MISSING_FILE_RUNS_KEPT = 256;

function noteMissingFile(ctx: ToolContext, resolved: string): void {
  if (!ctx.sessionId) return;
  let run = missingFilesByRun.get(ctx.sessionId);
  if (!run) {
    if (missingFilesByRun.size >= MISSING_FILE_RUNS_KEPT) missingFilesByRun.delete(missingFilesByRun.keys().next().value!);
    run = { missing: new Set(), asked: new Set() };
    missingFilesByRun.set(ctx.sessionId, run);
  }
  run.missing.add(resolved);
}

/** Whether this write would create a file its run found missing, and the run was not asked about it yet. */
function firstCreateOfMissingFile(ctx: ToolContext, resolved: string): boolean {
  const run = ctx.sessionId ? missingFilesByRun.get(ctx.sessionId) : undefined;
  if (!run?.missing.has(resolved) || run.asked.has(resolved) || existsSync(resolved)) return false;
  run.asked.add(resolved);
  return true;
}

registerTool({
  name: "read_file",
  description: "Read the contents of a file within the workspace directory. A .docx or .pptx reads as its text the way Word or PowerPoint lays it out (# headings, 1. numbered items, | table rows |, ## Slide N). A file over ~16 KB comes back as head+tail — pass offset/limit to read any other window of it.",
  embeddingDescription: "Open, view, inspect, or load a file. Read source code, markdown, JSON, YAML, CSV, text, a Word .docx or PowerPoint .pptx. Datei lesen, öffnen, einsehen, anzeigen, laden. Inhalt einer Datei abrufen.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace" },
      offset: { type: "number", description: "1-indexed line to start from. Use with limit to read a WINDOW of a large file instead of all of it." },
      limit: { type: "number", description: "Maximum number of lines to return, counted from offset." },
    },
    required: ["path"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? "");
    const offset = Number.isFinite(Number(args["offset"])) ? Math.max(1, Math.floor(Number(args["offset"]))) : undefined;
    const limit = Number.isFinite(Number(args["limit"])) ? Math.max(1, Math.floor(Number(args["limit"]))) : undefined;
    const { safe, resolved } = guardPath(path, ctx.workspacePath);

    if (!safe) {
      return { success: false, output: "", error: "Path escapes workspace boundary" };
    }
    const tooLarge = (size: number | undefined): ToolResult => ({
      success: false,
      output: "",
      error: `File too large to read (${size} bytes > ${MAX_TEXT_FILE_BYTES} limit). Find the lines you need with grep_files, passing this file as path.`,
    });
    // A file the person sent in the chat is an upload: under `storage.backend: "s3"` (the compose
    // default) it is on no disk, and read from the disk alone it was "not found".
    let uploaded: Buffer | undefined;
    let size: number;
    if (!existsSync(resolved)) {
      const { readWorkspaceFileOrUpload } = await import("./workspace-or-upload.js");
      const read = await readWorkspaceFileOrUpload(path, ctx.workspacePath, { maxBytes: MAX_TEXT_FILE_BYTES });
      if (read.ok) {
        uploaded = read.bytes;
        size = read.bytes.byteLength;
      } else if (read.reason === "too_large") {
        return tooLarge(read.size);
      } else {
        noteMissingFile(ctx, resolved);
        return { success: false, output: "", error: `File not found: ${path}\n${MISSING_FILE_IS_NOT_A_CHANGE}` };
      }
    } else {
      const stat = statSync(resolved);
      if (stat.isDirectory()) {
        return { success: false, output: "", error: "Path is a directory, use list_files instead" };
      }
      if (stat.size > MAX_TEXT_FILE_BYTES) return tooLarge(stat.size);
      size = stat.size;
    }

    const ext = extname(resolved).toLowerCase();
    // A .docx or .pptx reads as its text, the way Word and PowerPoint lay it out: refused, the
    // writer of one could not check it and wrote it again (office-document-text.ts).
    const officeDocument = OFFICE_TEXT_EXTENSIONS.has(ext);
    if (!officeDocument && !ALLOWED_EXTENSIONS.has(ext) && ext !== "") {
      return { success: false, output: "", error: `File type ${ext} is not allowed for reading` };
    }

    try {
      // Through the open descriptor, held to its zone as it is opened: guardPath judged the path when
      // it was resolved, and a sandbox can swap a directory on the way for a link in between.
      const bytes = uploaded ?? withContainedWorkspaceFile(
        resolved,
        ctx.workspacePath,
        { mode: "read", refuse: (real) => isSensitiveWorkspacePath(real, ctx.workspacePath) },
        (file) => file.read(),
      );
      let content: string;
      if (officeDocument) {
        try {
          content = officeDocumentText(bytes, ext);
        } catch (err) {
          return { success: false, output: "", error: `Could not read ${path} as a ${ext} document: ${err instanceof Error ? err.message : String(err)}` };
        }
      } else {
        content = bytes.toString("utf-8");
      }
      // Windowed read. Without it the only way to see part of a large file was to
      // pull the whole thing into context and let the model find its way — the
      // single biggest source of wasted prompt on a big source tree.
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split("\n");
        const start = (offset ?? 1) - 1;
        const end = limit !== undefined ? start + limit : lines.length;
        const window = lines.slice(start, end);
        const shown = window.map((l, i) => `${start + i + 1}\t${clipLine(l)}`).join("\n");
        return {
          success: true,
          output: shown,
          metadata: {
            path, size, ext,
            totalLines: lines.length,
            firstLine: start + 1,
            lastLine: Math.min(end, lines.length),
            truncated: end < lines.length || start > 0,
          },
        };
      }
      const totalLines = content.split("\n").length;
      // Unwindowed read of a large file: the caller did not ask for a window, but the
      // whole file would be re-prefilled on every later iteration of that agent's turn.
      // Hand back head+tail and say exactly how to get the middle.
      if (content.length > MAX_UNWINDOWED_READ_CHARS) {
        const head = sliceAtLineBoundary(content, UNWINDOWED_HEAD_CHARS, "head");
        const tail = sliceAtLineBoundary(content, UNWINDOWED_TAIL_CHARS, "tail");
        const firstTailLine = totalLines - countLines(tail) + 1;
        const lastHeadLine = countLines(head);
        return {
          success: true,
          output: `${head}\n\n[read_file returned a window: ${content.length} chars total, `
            + `showing lines 1-${lastHeadLine} and ${firstTailLine}-${totalLines}. `
            + `Call read_file again with offset/limit to see the elided middle.]\n\n${tail}`,
          metadata: {
            path, size, ext, totalLines,
            firstLine: 1,
            lastLine: totalLines,
            truncated: true,
            returnedChars: head.length + tail.length,
          },
        };
      }
      return {
        success: true,
        output: content,
        metadata: { path, size, ext, totalLines },
      };
    } catch (err) {
      if (isWorkspaceContainmentError(err)) return { success: false, output: "", error: err.message };
      log.error({ err, path }, "read_file failed");
      return { success: false, output: "", error: `Read failed: ${String(err)}` };
    }
  },
});

registerTool({
  name: "list_files",
  description: "List files and directories within a path in the workspace.",
  embeddingDescription: "List, browse, enumerate, or show files and folders in a directory. Dateien und Ordner auflisten, durchsuchen, anzeigen. Verzeichnisinhalt anzeigen. Directory listing.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace (default: root)", default: "." },
      recursive: { type: "boolean", description: "List recursively (max 3 levels)", default: false },
    },
    required: [],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? ".");
    const recursive = Boolean(args["recursive"] ?? false);
    const { safe, resolved } = guardPath(path, ctx.workspacePath);

    if (!safe) {
      return { success: false, output: "", error: "Path escapes workspace boundary" };
    }
    if (!existsSync(resolved)) {
      // A scope-confined agent listing its still-empty working zone (generated/
      // only exists after the first write): report an empty zone, not an error.
      if (resolved === generatedZoneDir(ctx.workspacePath)) {
        return { success: true, output: "(empty — no files generated yet; create files with write_file)", metadata: { path, count: 0 } };
      }
      return { success: false, output: "", error: `Path not found: ${path}` };
    }

    // A FILE path answered "(empty directory — no files yet…)": readdir threw on it, the catch
    // swallowed that, and the caller was told an existing file's directory was empty.
    let rootStat;
    try { rootStat = statSync(resolved); }
    catch (err) { return { success: false, output: "", error: `Could not read ${path}: ${errorCode(err)}` }; }
    if (!rootStat.isDirectory()) {
      return {
        success: true,
        output: `${path} is a file (${rootStat.size} bytes), not a directory — use read_file to read it.`,
        metadata: { path, count: 0, isFile: true, size: rootStat.size },
      };
    }

    const notes: ListDirNotes = { unreadable: 0, cutByDepth: 0, links: 0 };
    let entries: string[];
    try {
      entries = listDir(resolved, recursive ? LIST_RECURSIVE_DEPTH : 0, recursive, listHintPrefix(path), notes);
    } catch (err) {
      return { success: false, output: "", error: `Could not list ${path}: ${errorCode(err)}` };
    }
    const footer = [
      notes.unreadable > 0 ? `${notes.unreadable} entr${notes.unreadable === 1 ? "y" : "ies"} could not be read — marked "unreadable" above.` : "",
      notes.cutByDepth > 0 ? `${notes.cutByDepth} director${notes.cutByDepth === 1 ? "y was" : "ies were"} not expanded: the recursive listing stops ${LIST_RECURSIVE_DEPTH} levels down — call list_files on the path shown to see inside.` : "",
      notes.links > 0 ? `${notes.links} entr${notes.links === 1 ? "y is a link" : "ies are links"}, marked "@" above: listed, not followed.` : "",
    ].filter(Boolean).join("\n");
    // An empty-string output reads as "something went wrong" to the model — it
    // retries the same listing over and over (audit a438ef4a: 5 identical
    // list_files calls on an empty working zone). Say "empty" explicitly.
    return {
      success: true,
      output: (entries.length > 0 ? entries.join("\n") : "(empty directory — no files yet; create files with write_file)")
        + (footer ? `\n\n${footer}` : ""),
      metadata: {
        path,
        count: entries.length,
        ...(notes.unreadable > 0 ? { unreadable: notes.unreadable } : {}),
        ...(notes.cutByDepth > 0 ? { cutByDepth: notes.cutByDepth } : {}),
        ...(notes.links > 0 ? { links: notes.links } : {}),
      },
    };
  },
});

registerTool({
  name: "export_workspace_artifact",
  description:
    "Expose an existing workspace file or folder as a downloadable chat artifact. " +
    "Use this when the file already exists and should be previewed or downloaded by the user.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative workspace path to an existing file or folder" },
      title: { type: "string", description: "Optional display title for the artifact card" },
    },
    required: ["path"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? "").trim();
    const title = typeof args["title"] === "string" && args["title"].trim()
      ? args["title"].trim()
      : undefined;

    if (!path) {
      return { success: false, output: "", error: "path is required" };
    }

    let resolvedPath: { resolved: string; relativePath: string };
    try {
      resolvedPath = resolvePathWithinWorkspace(path, ctx.workspacePath);
    } catch {
      return { success: false, output: "", error: "Path escapes workspace boundary" };
    }

    if (!existsSync(resolvedPath.resolved)) {
      return { success: false, output: "", error: `Path not found: ${path}` };
    }

    try {
      const fileStat = statSync(resolvedPath.resolved);
      const isDirectory = fileStat.isDirectory();
      const filename = artifactFilename(resolvedPath.relativePath, ctx.workspacePath);
      const contentType = isDirectory
        ? "application/x-directory"
        : inferArtifactContentType(resolvedPath.relativePath);
      // Directories that contain an index.html are previewable as a website.
      const hasIndexHtml = isDirectory && existsSync(join(resolvedPath.resolved, "index.html"));
      const previewMode = isDirectory
        ? (hasIndexHtml ? "website" : "download")
        : inferArtifactPreviewMode(contentType);

      return {
        success: true,
        output: isDirectory
          ? `Workspace folder ready for download: ${resolvedPath.relativePath}`
          : `Workspace file ready for download: ${resolvedPath.relativePath}`,
        metadata: {
          artifactKind: isDirectory ? "workspace_directory" : "workspace_file",
          outputPath: resolvedPath.relativePath,
          filename,
          title,
          contentType,
          previewMode,
          isDirectory,
          size: fileStat.isFile() ? fileStat.size : undefined,
          entryCount: isDirectory ? safeEntryCount(resolvedPath.resolved) : undefined,
        },
      };
    } catch (err) {
      log.error({ err, path }, "export_workspace_artifact failed");
      return { success: false, output: "", error: `Export failed: ${String(err)}` };
    }
  },
});

/**
 * Structural sniff for a sensible default file path when a write_file call carries
 * substantial content but no "path" (exported for tests). Language-independent —
 * keyed off the content's own syntax, never off request wording.
 */
export function defaultWritePathForContent(content: string): string {
  const t = content.trimStart();
  if (/^(?:<!DOCTYPE\s+html|<html[\s>])/i.test(t)) return "index.html";
  if (/^<svg[\s>]/i.test(t)) return "image.svg";
  if (/^<\?xml/i.test(t)) return "document.xml";
  if (/^[{[]/.test(t)) {
    try {
      JSON.parse(content);
      return "data.json";
    } catch { /* not valid JSON — fall through */ }
  }
  if (/^#{1,6}\s/.test(t)) return "document.md";
  return "output.txt";
}

/** Length of the shared leading run of two strings, sampled over the first 2 KB — a cheap,
 *  content-agnostic "is this a regeneration of the same document?" signal for the write-churn
 *  nudge. A file rebuilt from the top reproduces its opening identically; a genuinely different
 *  replacement diverges early. */
export function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length, 2048);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * Would this overwrite REPLACE FINISHED WORK WITH PLACEHOLDERS?
 *
 * Run 2dc5832c is why this exists. web_coder spent 13 iterations filling six of eight
 * UNFINISHED_STUB subsystems with real code via edit_file; the orchestrator then
 * re-delegated, and the next run answered with ONE write_file carrying a fresh 4,037-byte
 * skeleton holding all eight markers again. Every filled subsystem was destroyed in a
 * single call, and the file that reached the user threw on its first line.
 *
 * The rule is the narrowest one that catches it: an overwrite may not RAISE the number of
 * unfilled markers in a file THAT IS STILL BEING BUILT. Fewer is progress, equal is a harmless
 * re-skeleton of a skeleton, more is work being thrown away. It reads one literal — the same
 * token the staged-build directive tells the model to write and artifactFileLooksTruncated
 * greps back off disk — so the prompt half and the mechanical half still agree on one string.
 *
 * A FINISHED FILE (zero markers) IS A DIFFERENT CASE and is deliberately NOT blocked. The
 * staged-build directive, now default-on, orders a skeleton as the FIRST tool call of any
 * large build — so "rebuild this from scratch, differently" over a completed artifact hit this
 * guard and was refused, with a message telling the model to edit marker lines that do not
 * exist in that file, on a run holding no delete tool. Nothing was being interrupted there:
 * the file was done, and replacing a done file is what a rebuild IS. It is reported instead of
 * refused, so the deliberate rebuild proceeds and an accidental one is still visible.
 *
 * Unlike the churn nudge above this BLOCKS, because here refusing the write is what
 * preserves the work rather than what risks it. edit_file remains available and is the
 * correct tool for the job the model was attempting.
 */
export function evaluateStubRegression(
  existing: string,
  content: string,
): { regressed: boolean; replacesFinished: boolean; existingStubs: number; newStubs: number } {
  const count = (text: string): number => text.split(UNFINISHED_STUB_MARKER).length - 1;
  const existingStubs = count(existing);
  const newStubs = count(content);
  return {
    regressed: existingStubs > 0 && newStubs > existingStubs,
    replacesFinished: existingStubs === 0 && newStubs > 0,
    existingStubs,
    newStubs,
  };
}

/** Pure write-churn decision for the regeneration nudge (orchestration.detectWriteChurnOverwrite).
 *  A file rebuilt from the top after a completion-limit cut-off reproduces its opening identically,
 *  so a substantial (≥500-byte) file whose OVERWRITE shares ≥90% of the first 2 KB is a regeneration,
 *  not a genuine replacement. Mutates tracker.count (the caller persists it per turn+path, only for
 *  regeneration-shaped overwrites) and churns on the 2nd such overwrite. Structural only — file size +
 *  shared-prefix ratio + count; no content/topic inspection. */
export function evaluateWriteChurn(
  existing: string,
  content: string,
  tracker: { count: number },
): { churned: boolean; prefixPct: number } {
  const sampleLen = Math.min(existing.length, content.length, 2048);
  if (existing.length < 500 || sampleLen === 0) return { churned: false, prefixPct: 0 };
  const prefixPct = (100 * commonPrefixLength(existing, content)) / sampleLen;
  if (prefixPct < 90) return { churned: false, prefixPct };
  tracker.count += 1;
  return { churned: tracker.count >= 2, prefixPct };
}

registerTool({
  name: "write_file",
  description: "Write content to a file within the workspace. For a normal-sized deliverable, pass the full content in one call (mode defaults to 'overwrite'). For a VERY LARGE single file (e.g. a 30 KB+ HTML page or reveal.js deck, a long report, a multi-thousand-line script) that the model cannot reliably emit in one completion, build it INCREMENTALLY: write the first chunk, then call write_file again with mode:'append' for each subsequent chunk until the file is complete — each chunk is appended verbatim with no overlap. This keeps every call bounded and avoids the single-giant-completion timeout on slow backends. Creates the file and parent directories if needed. mode:'overwrite' (default) replaces an existing file; mode:'append' adds to it (creating it if missing); mode:'create' fails if the file already exists.",
  embeddingDescription: "Write, save, create, append, or persist a file with given content. Datei schreiben, speichern, erstellen, anhängen, sichern. Write code, documents, reports, generated output. Build large files incrementally by appending chunks. Große Dateien stückweise per Append aufbauen.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace" },
      content: { type: "string", description: "File content to write (for mode:'append', the chunk to append verbatim)" },
      mode: {
        type: "string",
        enum: ["overwrite", "append", "create"],
        description: "'overwrite' (default) replaces/creates the file; 'append' adds to the end (creating it if missing) — use this to build a large file in bounded chunks; 'create' fails if the file already exists.",
      },
      createDirs: { type: "boolean", description: "Create parent directories if needed", default: true },
    },
    required: ["path", "content"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    let path = String(args["path"] ?? "");
    const content = String(args["content"] ?? "");
    const createDirs = Boolean(args["createDirs"] ?? true);
    const rawMode = String(args["mode"] ?? "overwrite").toLowerCase();
    const mode: "overwrite" | "append" | "create" =
      rawMode === "append" || rawMode === "create" ? rawMode : "overwrite";

    // Reject malformed calls instead of silently producing junk (audit ca36debc: the slow
    // 35B blew its completion budget emitting a 12 KB doc inline, the tool call was truncated
    // with finishReason:"length", and write_file got an empty path + empty content — it then
    // wrote a 0-byte file named "generated" and surfaced it to the user as a download. An
    // empty write is never a real deliverable; fail with the same clear signal generate_document
    // gives ("content is required") so no 0-byte artifact is created and the model can recover.
    //
    // BUT when the call carries substantial content and only the path is missing (audit
    // 0ac7d3fc: the model spent ~2 minutes generating a complete app, then emitted args with
    // content but no path), failing throws away the expensive part to protect the cheap part.
    // Default the path from the content's structure instead and say so in the output. Append
    // mode is excluded — there is no way to know which existing file the chunk belongs to.
    let defaultedPathNote = "";
    if (!path.trim() && mode !== "append" && content.trim().length >= 200) {
      path = defaultWritePathForContent(content);
      defaultedPathNote = ` (note: your call omitted "path" — it was defaulted to "${path}" from the content. Use this exact path in any follow-up write_file mode:"append" or edit_file calls.)`;
      logAudit("guardrail_flagged", {
        type: "write_file_missing_path_defaulted",
        defaultedPath: path,
        contentChars: content.length,
      }, { sessionId: ctx.sessionId, severity: "warn" });
    }
    if (!path.trim()) {
      return { success: false, output: "", error: "path is required — provide the relative file path to write (e.g. \"report.md\")." };
    }
    if (!content.trim()) {
      return { success: false, output: "", error: "content is required — write_file needs the file content (or, for mode:\"append\", the chunk to append). Refusing to write a 0-byte file. If the content is large, build it in bounded chunks with mode:\"append\"." };
    }

    const { safe, resolved, relativePath, refusal } = guardWritePath(path, ctx.workspacePath);

    if (!safe) {
      return { success: false, output: "", error: writeRefusalError(refusal) };
    }

    const ext = extname(resolved).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext) && ext !== "") {
      const makerNote = binaryFormatMakerNote(ext);
      return { success: false, output: "", error: `File type ${ext} is not allowed for writing${makerNote ? `\n${makerNote}` : ""}` };
    }

    if (firstCreateOfMissingFile(ctx, resolved)) {
      logAudit("guardrail_flagged", { type: "write_file_create_after_missing_read", path: relativePath }, { sessionId: ctx.sessionId, severity: "info" });
      return {
        success: false,
        output: "",
        error: `Not written: ${relativePath} did not exist when this run read it. If your task is to change that file, it is missing: report that, and do not create it. If your task is to create it, call write_file again.`,
      };
    }

    // Opened once, held to its zone as it is opened (openContainedWorkspaceFile): guardWritePath
    // judged the path when it was resolved, and a sandbox can swap a directory on the way for a link
    // in between. The file is not truncated by the open; every read and write below goes through it.
    let file: OpenContainedFile;
    try {
      file = openContainedWorkspaceFile(resolved, ctx.workspacePath, {
        mode: mode === "create" ? "create" : "write",
        createDirs,
        refuse: writeTargetRefuser(resolved, ctx.workspacePath),
      });
    } catch (err) {
      if (mode === "create" && (err as NodeJS.ErrnoException).code === "EEXIST") {
        return { success: false, output: "", error: `File already exists: ${relativePath} (use mode:"append" to add to it, or mode:"overwrite" to replace it)` };
      }
      if (isWorkspaceContainmentError(err)) return { success: false, output: "", error: err.message };
      log.error({ err, path }, "write_file failed");
      return { success: false, output: "", error: `Write failed: ${String(err)}` };
    }
    const fileExists = !file.created;

    // write_file regeneration nudge (orchestration.detectWriteChurnOverwrite, default off): a builder that
    // re-emits a file from the top after a completion-limit cut-off — instead of appending the remainder —
    // shows up as repeated near-identical OVERWRITES of the same path (run 663ac153: a ~21-item block
    // re-emitted 3×). Detect it structurally (per-turn overwrite count + ≥90% shared prefix over the first
    // 2 KB; no content/topic heuristics) and attach a SOFT append nudge. Computed BEFORE the write (the old
    // content is about to be replaced); a full replacement with different content diverges early and is
    // never flagged. Never blocks the write — work is preserved.
    // BLOCK an overwrite that would replace finished work with placeholders (run 2dc5832c:
    // six filled subsystems destroyed by one skeleton write). Checked before the write, and
    // before the churn nudge, because a stub regression is never a nudge-and-continue case —
    // the whole point is that the bytes on disk are worth more than the bytes in the call.
    if (mode === "overwrite" && fileExists) {
      try {
        const previous = file.read().toString("utf-8");
        if (replacesSecretByMark(previous, content)) {
          logAudit("guardrail_flagged", {
            type: "write_file_secret_replaced_by_mark_blocked",
            path: relativePath,
          }, { sessionId: ctx.sessionId, severity: "warn" });
          file.close();
          return { success: false, output: "", error: secretReplacedRefusal(relativePath) };
        }
        const regression = evaluateStubRegression(previous, content);
        if (regression.replacesFinished) {
          // Allowed, but never silent: this is the shape of a deliberate rebuild AND the shape
          // of a clobber that arrives one iteration too late to be distinguished from one.
          logAudit("guardrail_flagged", {
            type: "write_file_skeleton_over_finished_file",
            path: relativePath,
            newStubs: regression.newStubs,
            existingChars: previous.length,
            newChars: content.length,
          }, { sessionId: ctx.sessionId, severity: "info" });
        }
        if (regression.regressed) {
          logAudit("guardrail_flagged", {
            type: "write_file_stub_regression_blocked",
            path: relativePath,
            existingStubs: regression.existingStubs,
            newStubs: regression.newStubs,
            existingChars: previous.length,
            newChars: content.length,
          }, { sessionId: ctx.sessionId, severity: "warn" });
          file.close();
          return {
            success: false,
            output: "",
            error: `Refusing to overwrite '${relativePath}': the file on disk has ${regression.existingStubs} `
              + `unfinished ${UNFINISHED_STUB_MARKER} marker(s) and your replacement has ${regression.newStubs}. `
              + `That would DESTROY work already on disk and hand back a less complete file. Do not re-emit this `
              + `file from the top. Read it, then replace ONE ${UNFINISHED_STUB_MARKER} line at a time with `
              + `edit_file, using that line as old_string.`,
          };
        }
      } catch { /* read failure — fall through; never block a write on an unreadable file */ }
    }

    let churnNudge = "";
    if (mode === "overwrite" && fileExists && getConfig().orchestration?.detectWriteChurnOverwrite === true) {
      try {
        const existing = file.read().toString("utf-8");
        if (!ctx._turnWriteChurnTracker) ctx._turnWriteChurnTracker = new Map();
        const tracker = ctx._turnWriteChurnTracker.get(relativePath) ?? { count: 0 };
        const churn = evaluateWriteChurn(existing, content, tracker);
        ctx._turnWriteChurnTracker.set(relativePath, tracker);
        if (churn.churned) {
          churnNudge = `\n\nNOTE: '${relativePath}' has now been overwritten ${tracker.count}× this turn with near-identical`
            + ` content (~${Math.round(churn.prefixPct)}% shared prefix). If you are rebuilding a file that was cut off`
            + ` mid-write, append only the missing remainder with mode:"append" (or use edit_file for a targeted change)`
            + ` instead of re-emitting the whole file from the top — regenerating risks the same cut-off and wastes tokens.`;
          logAudit("guardrail_flagged", {
            type: "write_file_churn_detected",
            path: relativePath,
            overwriteCount: tracker.count,
            prefixMatchPct: Math.round(churn.prefixPct),
          }, { sessionId: ctx.sessionId, severity: "warn" });
        }
      } catch { /* read failure — skip the nudge, never block the write */ }
    }

    try {
      const appended = mode === "append" && fileExists;
      if (appended) {
        file.append(content);
      } else {
        file.replace(content);
      }
      // On append, preview/size reflect the full resulting file so the artifact
      // shows the whole deliverable as it is assembled — not just the last chunk.
      const fullContent = appended ? file.read().toString("utf-8") : content;
      const contentType = inferArtifactContentType(relativePath);
      const textPreview = buildArtifactTextPreview(fullContent);
      const verb = appended ? "appended to" : "written";
      return {
        success: true,
        output: (appended
          ? `Appended ${content.length} chars to ${relativePath} (now ${fullContent.length} chars total)`
          : `File ${verb}: ${relativePath} (${content.length} chars)`) + defaultedPathNote + churnNudge + markWrittenNote(content),
        metadata: {
          artifactKind: "workspace_file",
          path: relativePath,
          outputPath: relativePath,
          filename: artifactFilename(relativePath, ctx.workspacePath),
          contentType,
          previewMode: inferArtifactPreviewMode(contentType),
          isDirectory: false,
          size: fullContent.length,
          writeMode: mode,
          ...(textPreview ? { textPreview } : {}),
        },
      };
    } catch (err) {
      log.error({ err, path }, "write_file failed");
      return { success: false, output: "", error: `Write failed: ${String(err)}` };
    } finally {
      file.close();
    }
  },
});

registerTool({
  name: "edit_file",
  description: "Apply an exact string replacement to a file within the workspace. Fails if old_string is not found, or if it appears more than once and replace_all is not set — include surrounding lines to make it unique.",
  embeddingDescription: "Edit, modify, update, patch, or change a specific section of a file. Datei bearbeiten, anpassen, ändern, patchen. Surgical string replacement for targeted edits.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace" },
      old_string: { type: "string", description: "Exact string to find and replace. Must match EXACTLY ONE place in the file unless replace_all is true — add surrounding context lines to disambiguate." },
      new_string: { type: "string", description: "Replacement string" },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match. Default false.", default: false },
    },
    required: ["path", "old_string", "new_string"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? "");
    const oldStr = String(args["old_string"] ?? "");
    const newStr = String(args["new_string"] ?? "");
    const replaceAll = args["replace_all"] === true;
    const { safe, resolved, relativePath, refusal } = guardWritePath(path, ctx.workspacePath);

    if (!safe) return { success: false, output: "", error: writeRefusalError(refusal) };
    if (!oldStr) return { success: false, output: "", error: "old_string cannot be empty" };
    if (!existsSync(resolved)) {
      noteMissingFile(ctx, resolved);
      return { success: false, output: "", error: `File not found: ${path}\n${MISSING_FILE_IS_NOT_A_CHANGE}` };
    }

    const stat = statSync(resolved);
    if (stat.size > MAX_TEXT_FILE_BYTES) {
      return { success: false, output: "", error: `File too large to edit (${stat.size} bytes > ${MAX_TEXT_FILE_BYTES} limit)` };
    }

    const ext = extname(resolved).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext) && ext !== "") {
      return { success: false, output: "", error: `File type ${ext} is not allowed for editing` };
    }

    let file: OpenContainedFile | undefined;
    try {
      // Read and written through one open file, held to its zone as it is opened, as write_file does.
      file = openContainedWorkspaceFile(resolved, ctx.workspacePath, { mode: "edit", refuse: writeTargetRefuser(resolved, ctx.workspacePath) });
      const content = file.read().toString("utf-8");
      if (!content.includes(oldStr)) {
        // "old_string not found in file" is true and useless: it tells the caller the edit
        // missed but not what to aim at instead. During a staged build the overwhelmingly
        // common cause is targeting a marker that an earlier iteration already filled — the
        // model lost track of its own progress — and recovering from the bare message costs
        // a grep_files round trip, which on a 14-iteration budget is real headroom spent on
        // rediscovering something the file already knows.
        //
        // So when the miss was aimed at a stub marker, answer the question the caller is
        // actually asking: which markers are still there. Naming them lets the next call
        // land instead of hunting.
        const missedAStub = oldStr.includes(UNFINISHED_STUB_MARKER);
        const remaining = missedAStub
          ? content.split("\n")
              .filter(line => line.includes(UNFINISHED_STUB_MARKER))
              .map(line => line.trim())
              .map(line => clipLine(line, line.indexOf(UNFINISHED_STUB_MARKER)))
              .slice(0, 20)
          : [];
        const hint = !missedAStub ? ""
          : remaining.length > 0
            ? ` This file still holds ${remaining.length} unfilled marker(s) — target one of these exactly: ${remaining.join(" | ")}`
            : ` No ${UNFINISHED_STUB_MARKER} markers remain in this file; every subsystem is already filled.`;
        const markHint = holdsRedactionMark(oldStr) && shownText(content).includes(oldStr)
          ? " [REDACTED:…] stands where a secret, or a text that looks like one, was cut out of what you read; the file holds the original there. Choose an old_string without that mark, or, to replace the original itself, write the whole file with write_file and the new text in the mark's place."
          : "";
        return { success: false, output: "", error: `old_string not found in file.${markHint}${hint}` };
      }
      // Count first. `String.replace` with a string pattern rewrites only the FIRST
      // match, and this reported `replacements: 1` unconditionally — so an ambiguous
      // old_string silently edited whichever occurrence came first, which is very
      // often not the intended one, and the caller was told it succeeded.
      const occurrences = content.split(oldStr).length - 1;
      if (occurrences > 1 && !replaceAll) {
        return {
          success: false,
          output: "",
          error: `old_string matches ${occurrences} places in ${path}. Add surrounding lines so it identifies exactly one, or pass replace_all: true to change all ${occurrences}.`,
        };
      }
      // As a function: a plain text's "$&" and "$'" would be read as patterns.
      const updated = replaceAll ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr);
      file.replace(updated);
      const replacements = replaceAll ? occurrences : 1;
      return {
        success: true,
        output: `File edited: ${relativePath} (${replacements} replacement${replacements === 1 ? "" : "s"}).`,
        metadata: { path: relativePath, replacements },
      };
    } catch (err) {
      if (isWorkspaceContainmentError(err)) return { success: false, output: "", error: err.message };
      log.error({ err, path }, "edit_file failed");
      return { success: false, output: "", error: `Edit failed: ${String(err)}` };
    } finally {
      file?.close();
    }
  },
});

registerTool({
  name: "create_dir",
  description: "Create a directory (and any missing parent directories) within the workspace.",
  embeddingDescription: "Create, make, or add a folder or directory. Ordner anlegen, Verzeichnis erstellen, neues Verzeichnis. mkdir, new folder.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace" },
    },
    required: ["path"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? "");
    const { safe, resolved, relativePath, refusal } = guardWritePath(path, ctx.workspacePath);

    if (!safe) return { success: false, output: "", error: writeRefusalError(refusal) };
    if (!path.trim()) return { success: false, output: "", error: "path is required" };

    try {
      // One level at a time, none entered through a link, held to its zone as it is made.
      makeContainedWorkspaceDir(resolved, ctx.workspacePath, { refuse: writeTargetRefuser(resolved, ctx.workspacePath) });
      return {
        success: true,
        output: `Directory created: ${relativePath}`,
        metadata: { path: relativePath },
      };
    } catch (err) {
      if (isWorkspaceContainmentError(err)) return { success: false, output: "", error: err.message };
      log.error({ err, path }, "create_dir failed");
      return { success: false, output: "", error: `Create directory failed: ${String(err)}` };
    }
  },
});

registerTool({
  name: "delete_file",
  description: "Delete a file within the workspace. Requires per-call approval (Tier 1 — destructive).",
  embeddingDescription: "Delete, remove, or destroy a file permanently. Datei löschen, entfernen, vernichten. Remove file from workspace. Destructive operation with approval.",
  costHint: "low",
  latencyHint: "low",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path within workspace" },
    },
    required: ["path"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = String(args["path"] ?? "");
    const { safe, resolved, relativePath, refusal } = guardWritePath(path, ctx.workspacePath, "remove");

    if (!safe) return { success: false, output: "", error: writeRefusalError(refusal) };
    // lstat: a link is removed itself, never what it leads to, and one that leads nowhere is there too.
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(resolved);
    } catch {
      return { success: false, output: "", error: `File not found: ${path}` };
    }
    if (stat.isDirectory()) {
      return { success: false, output: "", error: "Cannot delete directories with this tool — use shell_exec for recursive removal" };
    }

    try {
      // Removed in the directory it is found in, held to its zone as that is opened.
      removeContainedWorkspaceFile(resolved, ctx.workspacePath, { refuse: writeTargetRefuser(resolved, ctx.workspacePath) });
      log.info({ path, relativePath, sessionId: ctx.sessionId }, "delete_file: file deleted");
      return {
        success: true,
        output: `File deleted: ${relativePath}`,
        metadata: { path: relativePath },
      };
    } catch (err) {
      if (isWorkspaceContainmentError(err)) return { success: false, output: "", error: err.message };
      log.error({ err, path }, "delete_file failed");
      return { success: false, output: "", error: `Delete failed: ${String(err)}` };
    }
  },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** How many levels below the listed directory a recursive list_files descends. */
const LIST_RECURSIVE_DEPTH = 3;

interface ListDirNotes { unreadable: number; cutByDepth: number; links: number }

/** The error's code (EACCES, ENOENT, …) when it has one, else its message. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.message : String(err);
}

/** The caller's own path, as the prefix of a path a follow-up list_files call can take. */
function listHintPrefix(path: string): string {
  const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return trimmed === "" || trimmed === "." ? "" : trimmed;
}

/**
 * One directory of a listing, every entry accounted for. The try used to wrap the whole loop,
 * so ONE entry whose stat failed (a broken symlink, a permission error) ended the listing: that
 * entry and every one after it vanished, and the caller saw a shorter directory than the one on
 * disk. Now such an entry is listed as unreadable and the loop goes on. A directory the depth
 * limit stops at is marked with how much lies below it, so a recursive listing never presents a
 * cut-off subtree as an empty one. Throws only when `dir` itself cannot be read and `isRoot`.
 */
function listDir(dir: string, depth: number, recursive: boolean, relDir: string, notes: ListDirNotes, isRoot = true): string[] {
  const entries: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (isRoot) throw err;
    notes.unreadable++;
    return [`(unreadable directory: ${errorCode(err)})`];
  }
  for (const name of names) {
    const full = resolve(dir, name);
    const rel = relDir ? `${relDir}/${name}` : name;
    let stat;
    try {
      // lstat: a link is listed by its name and not followed; a sandbox can leave one leading out.
      stat = lstatSync(full);
    } catch (err) {
      notes.unreadable++;
      entries.push(`${name} (unreadable: ${errorCode(err)})`);
      continue;
    }
    // Marked, so a link to a directory does not read as an empty file (the footer says what @ is).
    if (stat.isSymbolicLink()) {
      notes.links++;
      entries.push(`${name}@`);
      continue;
    }
    if (!stat.isDirectory()) {
      entries.push(name);
      continue;
    }
    if (depth > 0) {
      entries.push(`${name}/`);
      entries.push(...listDir(full, depth - 1, recursive, rel, notes, false).map(c => `  ${c}`));
      continue;
    }
    if (recursive) {
      let below = 0;
      try { below = readdirSync(full).length; } catch { /* listing it directly reports why */ }
      if (below > 0) {
        notes.cutByDepth++;
        entries.push(`${name}/ (${below} entr${below === 1 ? "y" : "ies"} below the depth limit — list_files path="${rel}")`);
        continue;
      }
    }
    entries.push(`${name}/`);
  }
  return entries;
}

export function artifactFilename(relativePath: string, workspacePath: string): string {
  return relativePath === "." ? basename(workspacePath) : basename(relativePath);
}

export function inferArtifactContentType(relativePath: string): string {
  return MIME_TYPES[extname(relativePath).toLowerCase()] ?? "application/octet-stream";
}

export function inferArtifactPreviewMode(contentType: string): "image" | "html" | "pdf" | "text" | "json" | "audio" | "model" | "download" {
  if (contentType.startsWith("image/svg")) return "html"; // SVGs render in an iframe
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("audio/")) return "audio";
  // The chat's 3D viewer reads glTF, STL and 3MF.
  if (/^model\/(gltf|stl|3mf)/.test(contentType)) return "model";
  if (contentType.startsWith("video/")) return "download"; // no inline video viewer yet
  if (contentType.startsWith("text/html")) return "html";
  if (contentType.startsWith("application/pdf")) return "pdf";
  if (contentType.startsWith("application/json")) return "json";
  // Office documents: their types name "...openxmlformats...", which the xml test below took for
  // text, so a .docx opened as a text preview of its zip bytes.
  if (contentType.startsWith("application/vnd.")) return "download";
  if (contentType.startsWith("text/") || contentType.includes("yaml") || contentType.includes("xml") || contentType.includes("mermaid")) return "text";
  // Office docs, archives and other binary formats → trigger browser download
  return "download";
}

function safeEntryCount(dir: string): number {
  try {
    return readdirSync(dir).length;
  } catch {
    return 0;
  }
}
