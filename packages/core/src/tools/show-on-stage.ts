/**
 * Puts something on the stage of an interface that has one (agent/stage.ts). Offered only to the
 * assistant of a turn that came from such an interface, never to a specialist or a workflow step.
 */
import { frameOutsideResult } from "../guardrails/untrusted-content.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { listOf, readSurface, STAGE_KINDS, STAGE_TOOL, type StageSurface } from "../agent/stage.js";
import { registerTool, type ToolResult } from "./registry.js";

const madeOf = ({ rows, columns, text, cutFrom, columnsCutFrom }: StageSurface): string => (rows
  ? `${rows.length}${cutFrom ? ` of ${cutFrom}` : ""} rows, ${columns?.length || rows[0]?.length || 0}${columnsCutFrom ? ` of ${columnsCutFrom}` : ""} columns`
  : `${(text ?? "").split("\n").length} lines`);
/** Asked for headings its source does not have, a table is shown whole (stage-table.ts withColumns). */
const shownWhole = ({ source, columns }: StageSurface, asked: unknown): string => {
  const has = new Set(columns?.map((column) => column.trim().toLowerCase()));
  return source && columns && listOf(asked).some((column) => !has.has(String(column).trim().toLowerCase()))
    ? " Not every column asked for is in it by that name, so all of them are shown."
    : "";
};
/** By their names a next call can choose among them. They are the source's text, and marked as such. */
const headings = ({ source, columns }: StageSurface): string => (source && columns?.length
  ? `\nIts columns:\n${frameOutsideResult(source.tool, columns.join(" | "))}`
  : "");

registerTool({
  name: STAGE_TOOL,
  description:
    "Show the person something on the stage beside your answer. Pick a kind and fill its fields; the interface does the layout. "
    + "To change what already stands there, name its id.",
  embeddingDescription: "show display present table output draft on the stage screen; auf der Bühne anzeigen, darstellen",
  parameters: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: [...STAGE_KINDS],
        description: "statement: a text to read. table: rows to compare. output: what a command or log said. draft: a mail or letter to approve of.",
      },
      title: { type: "string", description: "A few words above it, in the person's language." },
      source: { type: "string", description: "table, output: the id of the result to show, such as \"r2\". It is shown as the tool returned it." },
      columns: { type: "array", items: { type: "string" }, description: "table: the headings. With a source: which of its columns, in this order." },
      rows: { type: "array", items: { type: "array", items: { type: "string" } }, description: "table without a source: its rows, each a list of cells." },
      text: { type: "string", description: "statement, draft, or output without a source: the text, without Markdown." },
      to: { type: "string", description: "draft: whom it is for." },
      subject: { type: "string", description: "draft: its subject." },
      id: { type: "string", description: "The id of what to change, such as \"st1\". Without it, something new is shown." },
    },
    required: ["kind", "title"],
  },
  execute(args): Promise<ToolResult> {
    const stage = currentRequestContext()?.stage;
    if (!stage) return Promise.resolve({ success: false, output: "", error: "This conversation has no stage. Write the answer out." });
    const read = readSurface(args, stage.results);
    if ("error" in read) return Promise.resolve({ success: false, output: "", error: read.error });
    const { surface, changed } = stage.put(read.surface, typeof args["id"] === "string" ? args["id"] : undefined, read.named);
    const asked = String(args["kind"]).trim().toLowerCase();
    return Promise.resolve({
      success: true,
      output: `${changed ? "Changed" : "Shown"} as ${surface.id}: ${surface.kind} ${JSON.stringify(surface.title)}, ${madeOf(surface)}.`
        + `${asked === surface.kind ? "" : ` There is no ${asked} in it, so it is shown as kind ${surface.kind}.`}${shownWhole(surface, args["columns"])} The person sees it.${headings(surface)}`,
      metadata: { stageSurface: surface },
    });
  },
});
