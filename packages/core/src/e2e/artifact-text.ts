/**
 * A delivered file as text, for the content checks (`expect.artifacts.content`).
 *
 * The suite checked that a .docx was DELIVERED, never what it said. On 2026-12-07 every lab run of
 * the Word-document scenario "passed" with its five rules unnumbered and its table written as one
 * paragraph of pipes. A check needs the document as a reader sees it: a .docx or .pptx reads as
 * read_file reads it (tools/office-document-text.ts: `#` headings, `1.` numbered items, `| a | b |`
 * table rows), and text formats read as they are. Deterministic and in-process: no conversion
 * service, so a check means the same thing everywhere.
 */
import { extname } from "node:path";
import { OFFICE_TEXT_EXTENSIONS, officeDocumentText } from "../tools/office-document-text.js";

/** Larger files are not read; the check reports them as unread. */
export const ARTIFACT_TEXT_MAX_BYTES = 32 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".md", ".markdown", ".txt", ".html", ".htm", ".css", ".js", ".mjs", ".ts", ".json", ".csv", ".tsv",
  ".svg", ".xml", ".yaml", ".yml", ".mmd", ".mermaid", ".py", ".sh",
]);

export type ArtifactText = { text: string } | { error: string };

export function artifactTextOf(bytes: Uint8Array, filename: string): ArtifactText {
  const ext = extname(filename).toLowerCase();
  if (bytes.byteLength > ARTIFACT_TEXT_MAX_BYTES) return { error: `${bytes.byteLength} bytes, over the ${ARTIFACT_TEXT_MAX_BYTES} read limit` };
  try {
    if (OFFICE_TEXT_EXTENSIONS.has(ext)) return { text: officeDocumentText(bytes, ext) };
    if (TEXT_EXTENSIONS.has(ext)) return { text: Buffer.from(bytes).toString("utf8") };
  } catch (err) {
    return { error: `unreadable ${ext}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { error: `no text reading for ${ext || "a file without an extension"}` };
}
