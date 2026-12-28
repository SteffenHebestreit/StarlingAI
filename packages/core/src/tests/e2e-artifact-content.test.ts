import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from "docx";
import { artifactTextOf } from "../e2e/artifact-text.js";
import { checkArtifacts, withArtifactTexts, type ArtifactRef } from "../e2e/assertions.js";
import { semanticIssues } from "../e2e/loader.js";
import type { E2EScenario } from "../e2e/scenario.js";
import type { ToolContext } from "../tools/registry.js";

/**
 * A CONTENT CHECK READS A DELIVERED FILE THE WAY ITS READER SEES IT.
 *
 * 2026-12-07: every lab run of "a Word document with a numbered list and a table" passed, because
 * the scenario checked only that a .docx was delivered. The documents had their rules unnumbered
 * and the table as one paragraph of pipes. These tests pin the reading (artifact-text.ts) on
 * documents built both ways, and the check that judges it.
 */
const workspace = mkdtempSync(join(tmpdir(), "sai-artifact-content-"));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

async function generated(tool: "generate_docx" | "generate_pptx", args: Record<string, unknown>): Promise<Uint8Array> {
  await import("../tools/office-output.js");
  const { getTool } = await import("../tools/registry.js");
  const result = await getTool(tool)!.execute(args, { sessionId: "content-test", workspacePath: workspace } as ToolContext);
  expect(result.success).toBe(true);
  return new Uint8Array(readFileSync(join(workspace, String(args["output_file"]))));
}

const textOf = (bytes: Uint8Array, filename: string): string => {
  const read = artifactTextOf(bytes, filename);
  if ("error" in read) throw new Error(read.error);
  return read.text;
};

describe("artifactTextOf: a .docx as Word lays it out", () => {
  it("reads headings, numbered lists (each restarting), bullets and a table with its header row", async () => {
    const bytes = await generated("generate_docx", {
      output_file: "briefing.docx",
      content: [
        "# Sicherheitsunterweisung Werkstatt",
        "",
        "1. Schutzbrille tragen",
        "2. Gehörschutz ab 85 dB",
        "",
        "Zwischentext & mehr",
        "",
        "1. eins",
        "2. zwei",
        "",
        "- Punkt",
        "",
        "## Nachweis",
        "",
        "| Datum | Thema | Dauer |",
        "|---|---|---|",
        "| 06.10.2026 | Jahresunterweisung | 45 Minuten |",
      ].join("\n"),
    });

    expect(textOf(bytes, "briefing.docx")).toBe([
      "# Sicherheitsunterweisung Werkstatt",
      "1. Schutzbrille tragen",
      "2. Gehörschutz ab 85 dB",
      "Zwischentext & mehr",
      "1. eins",
      "2. zwei",
      "- Punkt",
      "## Nachweis",
      "| Datum | Thema | Dauer |",
      "| --- | --- | --- |",
      "| 06.10.2026 | Jahresunterweisung | 45 Minuten |",
    ].join("\n"));
  }, 30_000);

  it("shows no number where the numbering reference points nowhere, as Word shows none", async () => {
    // What generate_docx wrote before 2026-12-07: a reference no definition backs. The library refuses to
    // write that now, so the definitions are taken out of the file.
    const doc = new Document({
      numbering: { config: [{ reference: "rules", levels: [{ level: 0, format: "decimal", text: "%1." }] }] },
      sections: [{ children: [
        new Paragraph({ children: [new TextRun("Schutzbrille tragen")], numbering: { reference: "rules", level: 0 } }),
        new Paragraph({ children: [new TextRun("Kabel prüfen")], numbering: { reference: "rules", level: 0 } }),
      ] }],
    });
    const declared = new Uint8Array(await Packer.toBuffer(doc));
    expect(textOf(declared, "new.docx")).toBe("1. Schutzbrille tragen\n2. Kabel prüfen");
    const undeclared = new Uint8Array(await Packer.toBuffer(doc, undefined, [
      { path: "word/numbering.xml", data: '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' },
    ]));
    expect(textOf(undeclared, "old.docx")).toBe("Schutzbrille tragen\nKabel prüfen");
  }, 30_000);

  it("reads a table without a header row as rows only, so a check can tell the two apart", async () => {
    const doc = new Document({
      sections: [{ children: [new Table({ rows: [
        new TableRow({ children: [new TableCell({ children: [new Paragraph("Datum")] }), new TableCell({ children: [new Paragraph("Thema")] })] }),
        new TableRow({ children: [new TableCell({ children: [new Paragraph("06.10.2026")] }), new TableCell({ children: [new Paragraph("Jahresunterweisung")] })] }),
      ] })] }],
    });

    expect(textOf(new Uint8Array(await Packer.toBuffer(doc)), "plain.docx")).toBe("| Datum | Thema |\n| 06.10.2026 | Jahresunterweisung |");
  }, 30_000);

  it("knows a heading by its style's name, so a localized Word's style ids read as headings too", async () => {
    const doc = new Document({
      styles: { paragraphStyles: [{ id: "berschrift2", name: "heading 2", run: { bold: true } }] },
      sections: [{ children: [new Paragraph({ style: "berschrift2", children: [new TextRun("Regeln")] })] }],
    });

    expect(textOf(new Uint8Array(await Packer.toBuffer(doc)), "localized.docx")).toBe("## Regeln");
  }, 30_000);
});

describe("artifactTextOf: other formats", () => {
  it("reads a .pptx slide by slide", async () => {
    const bytes = await generated("generate_pptx", {
      output_file: "deck.pptx",
      slides: [
        { layout: "title", title: "Kickoff", subtitle: "Werkstatt" },
        { layout: "title-content", title: "Regeln", bullets: ["Schutzbrille", "Gehörschutz"] },
      ],
    });

    expect(textOf(bytes, "deck.pptx")).toBe("## Slide 1\nKickoff\nWerkstatt\n## Slide 2\nRegeln\nSchutzbrille\nGehörschutz");
  }, 30_000);

  it("reads a text format as it is, and says when it has no reading for a format", () => {
    expect(textOf(new TextEncoder().encode("# Titel\nText"), "notes.md")).toBe("# Titel\nText");
    expect(artifactTextOf(new Uint8Array([0x25, 0x50, 0x44, 0x46]), "report.pdf")).toEqual({ error: "no text reading for .pdf" });
    expect(artifactTextOf(new TextEncoder().encode("not a zip"), "broken.docx")).toEqual({ error: expect.stringMatching(/^unreadable \.docx: /) });
  });
});

describe("artifacts.content", () => {
  const docx = (path: string, text: string): ArtifactRef => ({ path, filename: path.split("/").pop()!, text: { text } });
  const RULES = ["^1\\. Schutzbrille tragen$", "^\\| Datum \\| Thema \\| Dauer \\|\\n\\| --- \\| --- \\| --- \\|$"];

  it("passes when one selected file matches every pattern, line-anchored and case-insensitive", () => {
    const artifacts = [
      docx("generated/draft.docx", "Schutzbrille tragen"),
      docx("generated/final.docx", "# Titel\n1. SCHUTZBRILLE TRAGEN\n| Datum | Thema | Dauer |\n| --- | --- | --- |"),
    ];

    expect(checkArtifacts({ content: [{ path: "\\.docx$", matches: RULES }] }, artifacts)).toEqual([]);
  });

  it("names the patterns the closest file misses, and quotes what it reads", () => {
    const failures = checkArtifacts({ content: [{ path: "\\.docx$", matches: RULES }] }, [
      docx("generated/a.docx", "Schutzbrille tragen\n| Datum | Thema | Dauer | |---|---|---| | 06.10.2026 |"),
    ]);

    expect(failures).toEqual([
      `artifacts.content /\\.docx$/i: generated/a.docx does not match /${RULES[0]}/, /${RULES[1]}/; it reads: Schutzbrille tragen ⏎ | Datum | Thema | Dauer | |---|---|---| | 06.10.2026 |`,
    ]);
  });

  it("fails, never passes, when no file is selected or none could be read", () => {
    expect(checkArtifacts({ content: [{ path: "\\.docx$", matches: ["x"] }] }, [docx("generated/a.md", "x")]))
      .toEqual(["artifacts.content /\\.docx$/i: no artifact path matched (generated/a.md)"]);
    expect(checkArtifacts({ content: [{ path: "\\.docx$", matches: ["x"] }] }, [
      { path: "generated/a.docx", filename: "a.docx" },
      { path: "generated/b.docx", filename: "b.docx", text: { error: "read failed: HTTP 404" } },
    ])).toEqual(["artifacts.content /\\.docx$/i: no matching artifact could be read (generated/a.docx: not read; generated/b.docx: read failed: HTTP 404)"]);
  });

  it("reads only the files a content check selects, and keeps a failed read as its reason", async () => {
    const asked: string[] = [];
    const read = async (artifact: ArtifactRef): Promise<Uint8Array> => {
      asked.push(artifact.path);
      if (artifact.path.includes("gone")) throw new Error("HTTP 404");
      return new TextEncoder().encode("# ok");
    };
    const out = await withArtifactTexts({ artifacts: { content: [{ path: "\\.md$", matches: ["ok"] }] } }, [
      { path: "generated/a.md", filename: "a.md" },
      { path: "generated/gone.md", filename: "gone.md" },
      { path: "https://example.test/c.md", filename: "c.md" },
      { path: "generated/chart.png", filename: "chart.png" },
    ], read);

    expect(asked).toEqual(["generated/a.md", "generated/gone.md"]);
    expect(out.map((artifact) => artifact.text)).toEqual([
      { text: "# ok" },
      { error: "read failed: HTTP 404" },
      { error: "an external URL, not a workspace file" },
      undefined,
    ]);
    expect(await withArtifactTexts({ artifacts: { minCount: 1 } }, [{ path: "generated/a.md", filename: "a.md" }], read)).toEqual([{ path: "generated/a.md", filename: "a.md" }]);
    expect(asked).toHaveLength(2);
  });

  it("is checked when the scenarios load: a pattern that does not compile is an issue", () => {
    const scenario: E2EScenario = {
      id: "content-regex", title: "Content regex", group: "core",
      steps: [{ kind: "turn", id: "t", message: "x", expect: { artifacts: { content: [{ path: "(", matches: ["ok", "["] }] } } }],
    };

    expect(semanticIssues(scenario, workspace)).toEqual([
      expect.stringMatching(/expect\.artifacts\.content\[0\]\.path: \/\(\/ does not compile/),
      expect.stringMatching(/expect\.artifacts\.content\[0\]\.matches: \/\[\/ does not compile/),
    ]);
  });
});
