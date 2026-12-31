/**
 * A generator that writes a file into the workspace HAS produced a deliverable.
 *
 * Session 2c6bdb30 is the proof that this was not obvious enough. image_creator was asked
 * for a sunset, called `generate_image`, saved a 1.5 MB PNG and recorded the artifact — and
 * the delegation was classified a FAILURE. `ARTIFACT_PRODUCING_TOOLS` held
 * `generate_document`, `generate_website`, `generate_pdf` and `fetch_image`, but not
 * `generate_image`, so `looksLikeArtifactDeliverableMiss` saw an agent that owned artifact
 * tools, was asked for a deliverable, and appeared to have called none of them.
 *
 * Only the best-partial fallback rescued the turn, so the user still got their picture — but
 * every image delegation came back `partialFallback: true`, tripped the
 * source_sensitive_failed_delegation_evidence_backstop, and told the orchestrator its
 * specialist had failed at the thing it had just done.
 *
 * The gap was general rather than about images: ten workspace-writing tools were absent, so
 * audio, charts, diagrams, spreadsheets, pentest reports and PDF form-filling were all
 * misjudged the same way. These tests are written per capability so that adding a generator
 * without adding it here shows up as a named failure.
 */
import { describe, expect, it } from "vitest";

import { listToolTierDefs } from "../guardrails/tool-tiers.js";
import {
  agentCfgCanFulfillArtifactTask,
  ARTIFACT_PRODUCING_TOOLS,
  classifyDelegationResult,
  type DelegationRunSignals,
  looksLikeArtifactDeliverableMiss,
  narrativeOnlyReason,
  OTHER_MACHINE_WRITING_TOOLS,
} from "../tools/delegation-artifact-classification.js";

type Cfg = import("../config/schema.js").SubAgentConfig;
const agent = (tools: string[]): Cfg => ({ tools } as unknown as Cfg);

const DELIVERABLE_TASK = "Erstelle ein Bild eines Sonnenuntergangs am Strand.";
// The delegation asked for the image as a file (DelegationDeliverable): only then is a run that
// wrote none a miss.
const ASKED_FOR_FILE = "file" as const;

describe("generators that write into the workspace", () => {
  it("counts every workspace-writing generator as artifact-producing", () => {
    // Named individually: a set membership assertion that loops over the set itself would be
    // tautological, and this is the list whose absence caused the misclassification.
    for (const tool of [
      "generate_image", "transform_image", "generate_svg", "generate_qr_code",
      "synthesize_speech", "generate_chart_html", "generate_mermaid_diagram",
      "spreadsheet_write", "pdf_fill", "pentest_report", "export_evidence_ledger",
    ]) {
      expect(ARTIFACT_PRODUCING_TOOLS.has(tool), `${tool} must count as producing an artifact`).toBe(true);
    }
  });

  it("does NOT treat a read-only tool as artifact-producing — the control", () => {
    // Without this, a set that had simply been filled with every tool name would pass the
    // case above while making the miss-detector unable to detect anything at all.
    for (const tool of ["read_file", "list_files", "analyze_image", "read_shared_facts", "web_search"]) {
      expect(ARTIFACT_PRODUCING_TOOLS.has(tool), `${tool} must not count`).toBe(false);
    }
  });

  it("no longer calls a successful image generation a deliverable MISS", () => {
    const stats = { toolCount: 1, toolNames: ["generate_image"], terminalState: "completed", outcome: "success" };
    expect(looksLikeArtifactDeliverableMiss(DELIVERABLE_TASK, stats, agent(["generate_image", "write_file"]), ASKED_FOR_FILE)).toBe(false);
  });

  it("does not call a document a script built a deliverable MISS", () => {
    // run_script reports the files its run wrote as artifacts (sandbox-produced-files.ts).
    const stats = { toolCount: 1, toolNames: ["run_script"], terminalState: "completed", outcome: "success" };
    const task = "Erstelle eine Word-Datei mit der Sicherheitsunterweisung.";
    expect(looksLikeArtifactDeliverableMiss(task, stats, agent(["run_script", "write_file"]), ASKED_FOR_FILE)).toBe(false);
  });

  it("still catches an agent that narrated and called NOTHING — the control that matters", () => {
    // This is the behaviour the set exists for, and widening it must not blunt it.
    const stats = { toolCount: 0, toolNames: [], terminalState: "completed", outcome: "success" };
    expect(looksLikeArtifactDeliverableMiss(DELIVERABLE_TASK, stats, agent(["generate_image", "write_file"]), ASKED_FOR_FILE)).toBe(true);
  });

  it("still catches an agent that only READ when asked to produce", () => {
    const stats = { toolCount: 2, toolNames: ["read_file", "analyze_image"], terminalState: "completed", outcome: "success" };
    expect(looksLikeArtifactDeliverableMiss(DELIVERABLE_TASK, stats, agent(["generate_image", "read_file", "analyze_image"]), ASKED_FOR_FILE)).toBe(true);
  });

  it("classifies the session-2c6bdb30 delegation as SUCCESS, not failure", () => {
    // The real shape, from the audit: one tool call, terminalState completed, artifact
    // recorded with its path and byte count.
    const output = "Das Bild eines Sonnenuntergangs am Strand wurde erfolgreich generiert und gespeichert unter:"
      + " generated/.starlingai/generated/image-1790026186413.png";
    const stats = { toolCount: 1, toolNames: ["generate_image"], terminalState: "completed", outcome: "success" };
    const artifacts = [{
      sourceAgent: "image_creator", sourceTool: "generate_image",
      outputPath: "generated/.starlingai/generated/image-1790026186413.png",
      bytes: 1565883, contentType: "image/png",
    }];

    const verdict = classifyDelegationResult(
      output, "success", stats, agent(["generate_image", "analyze_image", "write_file"]),
      "image_creator", "Generiere ein Bild eines Sonnenuntergangs am Strand.", artifacts, { deliverable: ASKED_FOR_FILE },
    );

    expect(verdict).toBe("success");
  });

  it("does the same for the other capabilities that were misjudged", () => {
    const cases: Array<[string, string, string]> = [
      ["synthesize_speech", "Erstelle eine Sprachaufnahme des Textes.", "audio_agent"],
      ["generate_chart_html", "Erstelle ein Diagramm der Umsatzzahlen.", "chart_designer"],
      ["generate_mermaid_diagram", "Erstelle ein Architekturdiagramm.", "diagram_designer"],
      ["spreadsheet_write", "Erstelle eine Excel-Datei mit den Daten.", "sql_specialist"],
    ];
    for (const [tool, task, name] of cases) {
      const stats = { toolCount: 1, toolNames: [tool], terminalState: "completed", outcome: "success" };
      const verdict = classifyDelegationResult(
        `Fertig, gespeichert unter generated/out-${tool}.bin`, "success", stats,
        agent([tool, "write_file"]), name, task, [{ sourceTool: tool, outputPath: "generated/out.bin" }],
        { deliverable: ASKED_FOR_FILE },
      );
      expect(verdict, `${tool} should classify as success`).toBe("success");
    }
  });
});

/** What a run made on another machine is no artifact here, and its report of it is no empty claim (found live, 2026-12-30). */
describe("a file on another machine", () => {
  const OPERATOR = agent(["computer_session_start", "computer_snapshot", "computer_type", "computer_hotkey", "computer_run_command", "share_finding"]);
  const verdict = (task: string, report: string, toolNames: string[], cfg: Cfg, run: DelegationRunSignals = {}) => classifyDelegationResult(
    report, "success", { toolCount: toolNames.length, toolNames, terminalState: "completed", outcome: "success" }, cfg, "specialist", task, [], run,
  );

  it.each([
    ["typed in an editor there", "Schreib unter den Text eine neue Zeile und speichere notiz.txt mit Strg+S.", "Ich habe die Zeile in die Datei notiz.txt eingefügt und sie gespeichert.", ["computer_session_start", "computer_snapshot", "computer_type", "computer_hotkey"], OPERATOR],
    ["written by a command on a linked computer", "Lege auf werkstatt die Datei liste.txt mit einer Zeile Brot an.", "Die Datei liste.txt wurde angelegt.", ["computer_run_command"], OPERATOR],
    ["written over SSH", "Create /etc/app/settings.conf with x=1 on 192.0.2.10.", "I created the file settings.conf on 192.0.2.10.", ["ssh_exec"], agent(["shell_exec", "ssh_exec", "write_file"])],
    ["applied in Grafana", "Create a dashboard with the CPU load in Grafana.", "The dashboard was created and saved: https://grafana.example/d/cpu", ["grafana_dashboard_apply"], agent(["grafana_dashboard_apply", "write_file"])],
  ])("is taken for made where the run did something there: %s", (_, task, report, toolNames, cfg) => {
    const there = { workedElsewhere: true };
    expect(verdict(task, report, toolNames, cfg, there)).toBe("success");
    expect(verdict(task, "Done: it stands there now.", toolNames, cfg, { ...there, deliverable: "file" })).toBe("success");
    // The name of a tool says nothing: the call may have failed, or the person refused it.
    expect(verdict(task, report, toolNames, cfg)).toBe("failure");
    expect(narrativeOnlyReason("failure", report, task, { toolCount: 1, toolNames }, cfg, undefined, {})).toBe("write_claimed");
    expect(narrativeOnlyReason("failure", report, task, { toolCount: 1, toolNames }, cfg, undefined, there)).toBeUndefined();
  });

  it("may come from each tool that works there, unless it is known to make none", () => {
    const makesNone = [
      "ssh_download", "computer_type_credential", "computer_clipboard_write", "computer_clipboard_read", "computer_download_file",
      "computer_list_nodes", "computer_list_sessions", "computer_session_start", "computer_session_attach", "computer_session_stop",
      "computer_snapshot", "computer_capture_region", "computer_list_windows", "computer_focus_window", "computer_scroll", "computer_wait_for",
      "computer_updates_check", "computer_restart",
      "vscode_open_file", "vscode_get_diagnostics", "vscode_focus_panel", "vscode_search_workspace", "vscode_get_active_editor", "vscode_diff",
      // An alert is nothing anybody would look for among the files.
      "grafana_dashboard_search", "grafana_alerts_list", "grafana_alert_apply",
    ];
    const there = listToolTierDefs().map(({ name }) => name).filter((tool) => /^(?:computer|vscode|ssh|ansible|grafana)_/.test(tool));
    expect(there.filter((tool) => !makesNone.includes(tool)).sort()).toEqual([...OTHER_MACHINE_WRITING_TOOLS].sort());
  });

  it("counts as a file somebody can make only where the task can be about another machine", () => {
    const task = "Erstelle einen Bericht und speichere ihn als Datei.";
    expect(agentCfgCanFulfillArtifactTask(task, OPERATOR, "file", true)).toBe(true);
    expect(agentCfgCanFulfillArtifactTask(task, OPERATOR, "file", false)).toBe(false);
    expect(agentCfgCanFulfillArtifactTask(task, agent(["write_file"]), "file", false)).toBe(true);
  });
});

/** What an agent saw of its browser is no file it made (agent/artifact-metadata.ts isScreenshot). */
describe("a picture of the browser", () => {
  const PICTURE = { outputPath: "generated/mcp/playwright_browser_screenshot_1.png", contentType: "image/png", screenshot: true };
  const BROWSER = agent(["browser_navigate", "browser_screenshot", "write_file"]);
  const stats = { toolCount: 2, toolNames: ["browser_navigate", "browser_screenshot"], terminalState: "completed", outcome: "success" };
  const verdict = (task: string, report: string, artifacts: Array<Record<string, unknown>>, run: DelegationRunSignals = {}) =>
    classifyDelegationResult(report, "success", stats, BROWSER, "browser_agent", task, artifacts, run);

  it("does not make up for the report that was wanted", () => {
    const task = "Sieh dir die Preise auf example.org an und schreib einen Bericht.";
    expect(verdict(task, "Die Preise liegen zwischen 9 und 49 Euro.", [PICTURE], { deliverable: "file" })).toBe("failure");
    const why = (...artifacts: object[]) => narrativeOnlyReason("failure", "Die Preise liegen zwischen 9 und 49 Euro.", task, stats, BROWSER, "file", { artifacts });
    expect(why(PICTURE)).toBe("file_missed");
    expect(why(PICTURE, { outputPath: "generated/preise.md" })).toBeUndefined();
    expect(verdict(task, "Der Bericht liegt unter generated/preise.md.", [PICTURE, { outputPath: "generated/preise.md" }], { deliverable: "file" })).toBe("success");
  });

  it("backs the words of a run that says it saved one", () => {
    const task = "Mach einen Screenshot von example.org.";
    const report = "Der Screenshot wurde als Datei gespeichert.";
    expect(verdict(task, report, [PICTURE])).toBe("success");
    expect(verdict(task, report, [])).toBe("failure");
  });
});
