/**
 * THE STAGE of an interface that is no chat (agent/stage.ts): what a tool returned is shown as it was
 * returned, a call that does not fit is put right or refused with the way out, and nothing the model
 * writes can pass for an approval.
 */
import { describe, expect, it } from "vitest";
import "../tools/show-on-stage.js";
import { readSurface, Stage, StageResults, stageAnswerGuidance, surfacesOf, STAGE_KINDS, STAGE_TOOL } from "../agent/stage.js";
import { tableOfText, withColumns } from "../agent/stage-table.js";
import { startsTurn } from "../agent/turn-boundary.js";
import { runWithRequestContext } from "../runtime/request-context.js";
import { executeTool, registerTool, unregisterTool, type ToolContext } from "../tools/registry.js";

const MAILS = JSON.stringify([
  { from: "Ada Beispiel", subject: "Rechnung", unread: true },
  { from: "Ben Muster", subject: "Termin am\nMontag", unread: false, folder: { name: "Arbeit" } },
]);
const PACKAGES = "Pending updates:\n\n| Package | Now | New |\n|---|:--:|---|\n| **curl** | 8.1 | 8.2 |\n| a \\| b | 1 | 2 |\n\nDone.";
const LOG = Array.from({ length: 30 }, (_, at) => `12:00:${String(at).padStart(2, "0")} service step ${at}`).join("\n");

const results = (...outputs: Array<[tool: string, output: string, agent?: string]>): StageResults => {
  const all = new StageResults();
  for (const [tool, output, agent] of outputs) all.note(tool, output, agent);
  return all;
};
const surface = (args: Record<string, unknown>, all = new StageResults()) => {
  const read = readSurface(args, all);
  if ("error" in read) throw new Error(read.error);
  return read.surface;
};
const refusal = (args: Record<string, unknown>, all = new StageResults()): string => {
  const read = readSurface(args, all);
  return "error" in read ? read.error : "";
};

describe("a table read out of a tool's answer", () => {
  it("is a JSON list, alone or as the one list of an object, with every key and nested values as JSON", () => {
    const table = { columns: ["from", "subject", "unread", "folder"], rows: [["Ada Beispiel", "Rechnung", "true", ""], ["Ben Muster", "Termin am Montag", "false", "{\"name\":\"Arbeit\"}"]] };
    expect(tableOfText(MAILS)).toEqual(table);
    expect(tableOfText(`{"total": 2, "mails": ${MAILS}}`)).toEqual(table);
    expect(tableOfText(`{"mails": ${MAILS}, "folders": [{"name": "Arbeit"}]}`)).toBeUndefined();
  });

  it("is a Markdown table between other lines, the longest of them, or the tab-separated rows of sql_query", () => {
    expect(tableOfText(PACKAGES)).toEqual({ columns: ["Package", "Now", "New"], rows: [["curl", "8.1", "8.2"], ["a | b", "1", "2"]] });
    expect(tableOfText(`| a |\n|---|\n| 1 |\n\n${PACKAGES}`)?.rows).toHaveLength(2);
    expect(tableOfText("id\tname\n----\t----\n1\tAda\n2\tBen\n\n[2 rows]")).toEqual({ columns: ["id", "name"], rows: [["1", "Ada"], ["2", "Ben"]] });
  });

  it("is not found in a log, a heading with a line under it, or broken JSON", () => {
    for (const text of [LOG, "Result\n------\nall good", "[{\"a\": 1", "[1, 2, 3]", "[{\"a\": 1}, 2]", ""]) expect(tableOfText(text)).toBeUndefined();
  });

  it("gives the asked columns in the asked order, and all of them when none is known", () => {
    const table = tableOfText(PACKAGES)!;
    expect(withColumns(table, ["new", "Package", "size"])).toEqual({ columns: ["New", "Package"], rows: [["8.2", "curl"], ["2", "a | b"]] });
    expect(withColumns(table, ["size"])).toEqual(table);
  });
});

describe("what a turn's tools returned", () => {
  it("is named with where it came from and what it is made of, without the swarm's own bookkeeping", () => {
    const all = results(["mail_search", MAILS, "mail_agent"], ["search_agents", LOG], ["delete_file", "Deleted."], ["ssh_exec", LOG, "main"]);
    expect(all.list()).toEqual(["r1 mail_search (mail_agent): table, 2 rows: from, subject, unread, folder", "r2 ssh_exec: 30 lines of text"]);
    expect(all.find(" R2 ")?.tool).toBe("ssh_exec");
    expect(all.find("r3")).toBeUndefined();
  });

  it("names the latest eight and keeps the latest forty", () => {
    const all = results(...Array.from({ length: 45 }, (_, at): [string, string] => [`tool_${at + 1}`, LOG]));
    expect(all.list()).toHaveLength(8);
    expect(all.list().at(-1)).toMatch(/^r45 tool_45/);
    expect(all.find("r5")).toBeUndefined();
    expect(all.find("r6")).toBeDefined();
  });

  it("holds no secret a tool repeated", () => {
    const key = `sk-ant-api03-${"a1B2c3D4".repeat(6)}`;
    const shown = surface({ kind: "output", title: "Log", source: "r1" }, results(["ssh_exec", `${LOG}\nkey=${key}`]));
    expect(shown.text).toContain("service step 29");
    expect(shown.text).not.toContain(key);
  });
});

describe("what a call shows", () => {
  const all = results(["mail_search", MAILS, "mail_agent"], ["ssh_exec", LOG]);

  it("a table by its source has the tool's own values, whatever rows the model wrote beside it", () => {
    expect(surface({ kind: "table", title: "Mails", source: "r1", columns: ["subject", "from"], rows: [["made up", "x"]] }, all)).toEqual({
      kind: "table", title: "Mails", columns: ["subject", "from"], rows: [["Rechnung", "Ada Beispiel"], ["Termin am Montag", "Ben Muster"]],
      source: { tool: "mail_search", agent: "mail_agent" },
    });
  });

  it("a source without a table is shown as the output it is", () => {
    expect(surface({ kind: "table", title: "Log", source: "r2" }, all)).toEqual({ kind: "output", title: "Log", text: LOG, source: { tool: "ssh_exec" } });
    expect(surface({ kind: "statement", title: "", source: "r2" }, all)).toMatchObject({ kind: "output", title: "ssh_exec" });
  });

  it("rows the model wrote are filled up to one width, also as JSON text, as objects or as a Markdown table", () => {
    const asked = { kind: "table", title: "Preise", columns: ["Ware", "Preis"] };
    expect(surface({ ...asked, rows: [["Tee", 3], ["Kaffee"]] })).toEqual({ kind: "table", title: "Preise", columns: ["Ware", "Preis"], rows: [["Tee", "3"], ["Kaffee", ""]] });
    expect(surface({ ...asked, rows: "[[\"Tee\", \"3\"]]" }).rows).toEqual([["Tee", "3"]]);
    expect(surface({ ...asked, rows: [{ Ware: "Tee", Preis: 3 }] })).toMatchObject({ columns: ["Ware", "Preis"], rows: [["Tee", "3"]] });
    expect(surface({ ...asked, text: "| Ware |\n|---|\n| Tee |" })).toMatchObject({ kind: "table", rows: [["Tee"]] });
    expect(surface({ ...asked, text: "Tee kostet drei Euro." })).toMatchObject({ kind: "statement", text: "Tee kostet drei Euro." });
  });

  it("a draft has whom it is for and its subject, and is titled with it", () => {
    expect(surface({ kind: "draft", title: "", to: "ada@example.org", subject: "Termin", text: "Hallo Ada" }))
      .toEqual({ kind: "draft", title: "Termin", to: "ada@example.org", subject: "Termin", text: "Hallo Ada" });
  });

  it("what is too long keeps the first rows of a table and the end of an output, and says so", () => {
    const long = results(["sql_query", JSON.stringify(Array.from({ length: 250 }, (_, id) => ({ id })))], ["ssh_exec", `${"x".repeat(50_000)}end`]);
    const table = surface({ kind: "table", title: "Rows", source: "r1" }, long);
    expect([table.rows?.length, table.rows?.[0], table.cutFrom]).toEqual([200, ["0"], 250]);
    const output = surface({ kind: "output", title: "Log", source: "r2" }, long);
    expect([output.text?.length, output.text?.endsWith("end"), output.cutFrom]).toEqual([40_000, true, 50_003]);
  });

  it("is never empty, and never an approval: the refusal names what there is", () => {
    expect(refusal({ kind: "approval", title: "Allow?", text: "yes" })).toBe(`There is no kind "approval". There is: ${STAGE_KINDS.join(", ")}.`);
    expect(refusal({ kind: "table", title: "Mails", rows: [] })).toMatch(/needs the id of a result/);
    expect(refusal({ kind: "table", title: "Mails", rows: [{ from: "Ada" }, ["Ben"]] })).toMatch(/needs the id of a result/);
    expect(refusal({ kind: "statement", title: "Hi" })).toMatch(/needs its text/);
    expect(refusal({ kind: "table", title: "Mails", source: "r9" }, all)).toMatch(/no result "r9"[^]+r1 mail_search/);
    expect(refusal({ kind: "table", title: "Mails", source: "r1" })).toMatch(/give the rows or the text yourself/);
  });
});

describe("what stands on the stage", () => {
  const shown = (id: string, title: string) => ({ role: "tool", metadata: { stageSurface: { id, kind: "table", title, rows: [["1"]] } } });
  const history = [{ role: "user" }, shown("s1", "Mails"), { role: "assistant" }, { role: "user" }, shown("s2", "Pakete"), shown("s3", "Dienste"), { role: "assistant" }, { role: "user" }];

  it("is changed in place by its id, or by the same kind and title, and numbered on otherwise", () => {
    const stage = new Stage(surfacesOf(history, startsTurn));
    const put = (title: string, id?: string) => { const { surface: { id: got }, changed } = stage.put({ kind: "table", title, rows: [["2"]] }, id); return [got, changed]; };
    expect(put("Alle Mails", "s1")).toEqual(["s1", true]);
    expect(put("pakete")).toEqual(["s2", true]);
    expect(put("Neu", "s99")).toEqual(["s4", false]);
    expect(put("Noch eins")).toEqual(["s5", false]);
  });

  it("makes room for something new, and stays when one of it is only changed", () => {
    const stage = new Stage(surfacesOf(history, startsTurn));
    const standing = () => /to change it: (.*)\.$/m.exec(stage.guidance())?.[1];
    stage.put({ kind: "table", title: "Pakete heute", rows: [["2"]] }, "s2");
    expect(standing()).toBe("s2 table \"Pakete heute\"; s3 table \"Dienste\"");
    stage.put({ kind: "table", title: "Neu", rows: [["2"]] });
    expect(standing()).toBe("s2 table \"Pakete heute\"; s4 table \"Neu\"");
    // One that had left comes back like something new, beside what this turn showed.
    stage.put({ kind: "table", title: "Mails", rows: [["2"]] });
    expect(standing()).toBe("s2 table \"Pakete heute\"; s4 table \"Neu\"; s1 table \"Mails\"");
    const later = [...history, shown("s3", "Dienste neu"), { role: "user" }];
    expect(new Stage(surfacesOf(later, startsTurn)).guidance()).toContain("s2 table \"Pakete\"; s3 table \"Dienste neu\".");
  });

  it("the guidance names what the latest turn that showed something left there, and the results to show", () => {
    const stage = new Stage(surfacesOf(history, startsTurn));
    expect(stage.guidance()).toContain("On the stage now, name its id to change it: s2 table \"Pakete\"; s3 table \"Dienste\".");
    expect(stage.guidance()).not.toContain("Results you can show");
    stage.results.note("ssh_exec", LOG);
    expect(stage.guidance()).toMatch(/instead of writing them out:\nr1 ssh_exec: 30 lines of text$/);
    expect(new Stage().guidance()).not.toContain("On the stage now");
    expect(stageAnswerGuidance(stage)).not.toContain(STAGE_TOOL);
    expect(stageAnswerGuidance(undefined)).toBe("");
  });

  it("is reviewed with the caption as the answer the person gets, as far as this turn put it there", () => {
    const stage = new Stage(surfacesOf(history, startsTurn));
    expect(stage.withShown("Zwei Mails.")).toBe("Zwei Mails.");
    stage.put({ kind: "table", title: "Mails", columns: ["from", "subject"], rows: [["Ada Beispiel", "Rechnung"]], cutFrom: 250, source: { tool: "mail_search" } });
    stage.put({ kind: "draft", title: "Antwort", to: "ada@example.org", subject: "Rechnung", text: "Hallo Ada" });
    expect(stage.withShown("Zwei Mails.")).toBe([
      "Zwei Mails.",
      "[Part of the answer, shown beside it: table \"Mails\", as mail_search returned it, 250 rows]\nfrom | subject\nAda Beispiel | Rechnung",
      "[Part of the answer, shown beside it: draft \"Antwort\"]\nTo: ada@example.org\nSubject: Rechnung\nHallo Ada",
    ].join("\n\n"));
  });

  it("is given to the review within bounds, the latest first", () => {
    const stage = new Stage();
    for (let at = 1; at <= 5; at += 1) stage.put({ kind: "output", title: `Log ${at}`, text: `${at}`.repeat(9_000) });
    const reviewed = stage.withShown("Fertig.");
    expect(reviewed.length).toBeLessThan(18_100);
    expect(reviewed).toContain("\"Log 5\"");
    expect(reviewed).not.toContain("\"Log 1\"");
    expect(reviewed.indexOf("\"Log 4\"")).toBeLessThan(reviewed.indexOf("\"Log 5\""));
  });
});

describe("the tool", () => {
  const ctx = { sessionId: "sess", workspacePath: "/tmp" } as unknown as ToolContext;
  const answer = (name: string, output: string, success = true) => registerTool({ name, description: "x", parameters: { type: "object", properties: {} }, execute: async () => ({ success, output, ...(success ? {} : { error: "It broke off." }) }) });

  it("shows by reference what another tool of the turn returned, a specialist's as well, and stores it with its call", async () => {
    answer("wikipedia_lookup", MAILS);
    answer("get_weather", LOG, false);
    try {
      const stage = new Stage();
      const outcome = await runWithRequestContext({ agentName: "main", stage, stageResults: stage.results }, async () => {
        await runWithRequestContext({ agentName: "mail_agent", stageResults: stage.results }, () => executeTool("wikipedia_lookup", {}, ctx));
        await executeTool("get_weather", {}, ctx);
        return executeTool(STAGE_TOOL, { kind: "table", title: "Mails", source: "r1", columns: ["from"] }, ctx);
      });
      expect(stage.results.list()).toHaveLength(1);
      expect(outcome).toMatchObject({ success: true, metadata: { stageSurface: { id: "s1", rows: [["Ada Beispiel"], ["Ben Muster"]], source: { agent: "mail_agent" } } } });
      expect(outcome.output).toBe("Shown as s1: table \"Mails\", 2 rows: from. The person sees it.");
    } finally {
      unregisterTool("wikipedia_lookup");
      unregisterTool("get_weather");
    }
  });

  it("says so where there is no stage, and when a table was none", async () => {
    expect(await executeTool(STAGE_TOOL, { kind: "statement", title: "Hi", text: "Hi" }, ctx)).toMatchObject({ success: false, error: expect.stringContaining("no stage") });
    const stage = new Stage([], results(["ssh_exec", LOG]));
    const outcome = await runWithRequestContext({ stage }, () => executeTool(STAGE_TOOL, { kind: "table", title: "Log", source: "r1" }, ctx));
    expect(outcome.output).toBe("Shown as s1: output \"Log\", 30 lines. There is no table in it, so it is shown as kind output. The person sees it.");
  });
});
