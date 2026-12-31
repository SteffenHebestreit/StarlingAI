/**
 * Pictures in the answers of MCP servers.
 *
 * An agent reads text, and a picture in an answer was JSON text with the base64 inside, which the
 * tool-result cap cut into noise: a browser specialist's screenshot was 828,000 characters of it, of
 * which it read 20,000 tokens and saw nothing. Every picture is kept as a workspace file instead, and
 * the answer names it, for analyze_image to look at and the chat to show.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Jimp } from "jimp";
import { decodesWithinDeclaredSize, readImageHeaderSize } from "../multimodal/image-generation.js";
import type { ToolContext, ToolResult } from "../tools/registry.js";
import { resolveWorkspaceWritePath } from "../tools/workspace-path.js";

export interface McpContentPart { type: string; text?: string; data?: string; mimeType?: string }

const PICTURE_EXTENSIONS: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };
/** A screenshot of an 8K screen; a picture that declares more is kept, not decoded. */
const MAX_CHECKED_PIXELS = 40_000_000;

/**
 * Whether a picture is one flat colour. Blender's window screenshot of a minimized window is: the
 * agent read it as an empty scene. Undefined when the picture is not decoded (too large, a format
 * Jimp does not read, or a header the decode guard refuses).
 */
export async function isFlatPicture(bytes: Buffer): Promise<boolean | undefined> {
  const size = readImageHeaderSize(bytes);
  if (!size || size.width * size.height > MAX_CHECKED_PIXELS || !decodesWithinDeclaredSize(bytes)) return undefined;
  const image = await Jimp.read(bytes).catch(() => undefined);
  if (!image) return undefined;
  const { data } = image.bitmap;
  // Every 97th pixel: a prime stride lands on other columns in each row.
  for (let i = 4 * 97; i + 3 < data.length; i += 4 * 97) {
    for (let c = 0; c < 4; c++) if (Math.abs(data[i + c]! - data[c]!) > 2) return false;
  }
  return true;
}

/** The Playwright server's name, here as in mcp/registry.ts. */
const BROWSER = "playwright";
/** What a picture of one colour can mean. The browser has no window that anybody could bring up, and a page with a word or
 *  two on it passes for one colour as well. */
const FLAT = " It is one flat colour, so it shows nothing: a screenshot of a minimized window looks like this. Ask the user to bring the window up, then take it again.";
const FLAT_PAGE = " It looks like one flat colour: the page may be blank or not painted yet. Open it or wait for it, then take the screenshot again.";

/** An MCP answer as the agent reads it, each picture in it kept as a file and named. */
export async function readMcpAnswer(
  parts: McpContentPart[],
  serverName: string,
  toolName: string,
  ctx: ToolContext | undefined,
): Promise<{ output: string; artifacts: Array<Record<string, unknown>> }> {
  const lines: string[] = [];
  const artifacts: Array<Record<string, unknown>> = [];
  const pictures = parts.filter((part) => part.type === "image");
  const base = `mcp/${serverName}_${toolName}_${Date.now()}`.replace(/[^a-z0-9_/]/gi, "_");
  for (const part of parts) {
    if (part.type === "text") { lines.push(part.text ?? ""); continue; }
    const extension = part.type === "image" && typeof part.data === "string" ? PICTURE_EXTENSIONS[part.mimeType ?? ""] : undefined;
    if (!extension) { lines.push(JSON.stringify(part)); continue; }
    if (!ctx?.workspacePath) { lines.push("(A picture came back; with no workspace it is not kept.)"); continue; }
    const index = pictures.indexOf(part);
    try {
      const bytes = Buffer.from(part.data!, "base64");
      const { resolved, relativePath } = resolveWorkspaceWritePath(`${base}${pictures.length > 1 ? `_${index + 1}` : ""}${extension}`, ctx.workspacePath);
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, bytes);
      const size = readImageHeaderSize(bytes);
      const flat = await isFlatPicture(bytes);
      lines.push(
        `Picture saved as ${relativePath}${size ? ` (${size.width}x${size.height})` : ""}. Pass it to analyze_image to see what it shows.`
        + (flat ? serverName === BROWSER ? FLAT_PAGE : FLAT : ""),
      );
      artifacts.push({
        outputPath: relativePath,
        filename: basename(relativePath),
        contentType: part.mimeType,
        bytes: bytes.byteLength,
        ...(size ? { width: size.width, height: size.height } : {}),
        ...(flat ? { flat: true } : {}),
      });
    } catch (err) {
      lines.push(`(A picture came back but could not be kept: ${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { output: lines.join("\n"), artifacts };
}

/**
 * What the Playwright server says of the file it wrote beside the picture. The file lies in the
 * browser's own container, so the agent can neither open it nor hand it on.
 */
const FILE_IN_THE_BROWSER = /^#{1,4}[ \t]*Result[ \t]*\n-[ \t]*\[[^\]\n]*\]\([^)\n]*\)[ \t]*(?:\n|$)|^#{1,4}[ \t]*Ran Playwright code[ \t]*\n```[\s\S]*?```[ \t]*(?:\n|$)/gm;

/**
 * An answer of the browser: its text, and its pictures apart. They are no files yet, because which
 * page they show is judged after the call (tools/web.ts refusedBrowserAnswer), and a file written
 * before that would keep an internal page that is then refused. withKeptPictures writes them.
 */
export function browserAnswer(parts: readonly McpContentPart[]): { output: string; pictures: McpContentPart[] } {
  const pictures = parts.filter((part) => part.type === "image");
  const output = parts.filter((part) => part.type !== "image").map((part) => (part.type === "text" ? part.text ?? "" : JSON.stringify(part))).join("\n");
  return { output: pictures.length > 0 ? output.replace(FILE_IN_THE_BROWSER, "").trim() : output, pictures };
}

/** The browser's answer whose page may be shown, with its pictures kept: marked as what the agent saw (isScreenshot). */
export async function withKeptPictures(result: ToolResult, pictures: McpContentPart[], toolName: string, ctx: ToolContext | undefined): Promise<ToolResult> {
  if (pictures.length === 0) return result;
  const { output, artifacts } = await readMcpAnswer(pictures, BROWSER, toolName, ctx);
  return {
    ...result,
    output: [result.output, output].filter(Boolean).join("\n"),
    metadata: { ...result.metadata, ...(artifacts.length > 0 ? { artifacts: artifacts.map((artifact) => ({ ...artifact, screenshot: true })) } : {}) },
  };
}
