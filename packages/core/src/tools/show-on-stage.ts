/**
 * Puts something on the stage of an interface that has one (agent/stage.ts). Offered only to the
 * assistant of a turn that came from such an interface, never to a specialist or a workflow step.
 */
import { frameOutsideResult } from "../guardrails/untrusted-content.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { listOf, partOf, readSurface, STAGE_KINDS, STAGE_TOOL, type StageSurface } from "../agent/stage.js";
import { registerTool, type ToolResult } from "./registry.js";

const madeOf = ({ kind, rows, columns, text = "", cutFrom, columnsCutFrom }: StageSurface): string => (rows
  ? `${rows.length}${cutFrom ? ` of ${cutFrom}` : ""} rows, ${columns?.length || rows[0]?.length || 0}${columnsCutFrom ? ` of ${columnsCutFrom}` : ""} columns`
  : `${text.split("\n").length} lines${cutFrom ? `, ${partOf(kind, text.length, cutFrom)}` : ""}`);
/** Asked for headings its source does not have, a table shows its others too (stage-table.ts withColumns). */
const withOthers = (has: readonly string[], asked: unknown): string => {
  const known = new Set(has.map((column) => column.trim().toLowerCase()));
  return listOf(asked).some((column) => !known.has(String(column).trim().toLowerCase()))
    ? " Not every column asked for is in it by that name, so its others are shown too."
    : "";
};

const UNREAD = (id: string): string => " But it has no mail address. If you know it, put it in. If the draft answers somebody's message, it is not finished: "
  + `have that message read now, before you answer, then change ${id}: whom it goes to, and what the message calls for. If there is no such message, or it is no mail, leave it as it is.`;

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
      text: { type: "string", description: "statement, draft, or output without a source: the text, without Markdown. A draft holds no placeholder such as [name] or [date]: leave out what you do not know." },
      to: { type: "string", description: "draft: whom it is for." },
      subject: { type: "string", description: "draft: its subject." },
      id: { type: "string", description: "The id of what to change, such as \"st1\": the new one takes its place. Without it, something new is shown, such as another draft." },
    },
    required: ["kind", "title"],
  },
  execute(args): Promise<ToolResult> {
    const stage = currentRequestContext()?.stage;
    if (!stage) return Promise.resolve({ success: false, output: "", error: "This conversation has no stage. Write the answer out." });
    const read = readSurface(args, stage.results);
    if ("error" in read) return Promise.resolve({ success: false, output: "", error: read.error });
    const id = typeof args["id"] === "string" ? args["id"] : undefined;
    const { surface, changed } = stage.put(read.surface, id, read.named);
    const asked = String(args["kind"]).trim().toLowerCase();
    // All its source has, also those that are not shown: by their names a next call can choose among them.
    const columns = surface.kind === "table" && surface.source ? stage.results.find(String(args["source"]))?.table?.columns ?? [] : [];
    return Promise.resolve({
      success: true,
      output: `${changed ? "Changed" : "Shown"} as ${surface.id}: ${surface.kind} ${JSON.stringify(surface.title)}, ${madeOf(surface)}.`
        + `${asked === surface.kind ? "" : ` There is no ${asked} in it, so it is shown as kind ${surface.kind}.`}${columns.length > 0 ? withOthers(columns, args["columns"]) : ""} The person sees it.`
        + `${!changed && stage.unread(surface) ? UNREAD(surface.id) : ""}`
        // They are the source's text, and marked as such.
        + `${columns.length > 0 && surface.source ? `\nIts columns:\n${frameOutsideResult(surface.source.tool, columns.join(" | "))}` : ""}`,
      metadata: { stageSurface: surface },
    });
  },
});
