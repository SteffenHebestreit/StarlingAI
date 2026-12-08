import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../tools/registry.js";

const execFileAsyncMock = vi.fn();

vi.mock("node:child_process", () => {
  const execFile = vi.fn();
  (execFile as unknown as Record<PropertyKey, unknown>)[promisify.custom] = execFileAsyncMock;
  return { execFile };
});

vi.mock("../tools/workspace-mount.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/workspace-mount.js")>()),
  resolveDockerWorkspaceBind: vi.fn(() => "/srv/workspace:/workspace"),
  callerSandboxMounts: vi.fn(() => ({ args: ["-v", "/srv/workspace:/workspace"] })),
}));

/**
 * THE FILES A SANDBOXED RUN WROTE ARE ITS ARTIFACTS.
 *
 * A .docx a specialist's script had assembled was in the workspace, and nothing said so:
 * shell_exec and run_script reported only what the program printed, so the user got no download
 * and nothing checked the file. The run's tool now compares the writable workspace before and
 * after, and reports the new or changed deliverables as artifacts.
 */
let workspace = "";
const put = (relative: string, content = "x") => {
  mkdirSync(dirname(join(workspace, relative)), { recursive: true });
  writeFileSync(join(workspace, relative), content);
};

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "sai-produced-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  execFileAsyncMock.mockReset();
});

describe("files produced between two snapshots", () => {
  it("reports new and changed deliverables, and nothing a run keeps for itself", async () => {
    const { snapshotSandboxWritableFiles, filesProducedBetween } = await import("../tools/sandbox-produced-files.js");
    put("generated/old.docx", "v1");
    put("generated/untouched.pdf");
    const before = await snapshotSandboxWritableFiles(workspace);

    put("generated/new.docx");
    put("generated/old.docx", "version two");
    put("generated/chart.png");
    put("report.xlsx");
    // Not deliverables, or not the run's own to report:
    put("generated/data.json");
    put("generated/run.log");
    put("generated/.cache/hidden.png");
    put("node_modules/pkg/logo.png");
    put("generated/__pycache__/x.png");
    put("users/other-account/generated/theirs.docx");

    expect(filesProducedBetween(before, await snapshotSandboxWritableFiles(workspace))).toEqual([
      "generated/chart.png",
      "generated/new.docx",
      "generated/old.docx",
      "report.xlsx",
    ]);
  });

  it("does not follow a link a run planted, to a file or a directory", async () => {
    const { snapshotSandboxWritableFiles, filesProducedBetween } = await import("../tools/sandbox-produced-files.js");
    const outside = mkdtempSync(join(tmpdir(), "sai-produced-outside-"));
    try {
      writeFileSync(join(outside, "secret.pdf"), "x");
      const before = await snapshotSandboxWritableFiles(workspace);
      // Each link on its own: a Windows host without the right to link a file still makes a junction.
      let made = 0;
      for (const [target, link, type] of [[join(outside, "secret.pdf"), "linked.pdf", "file"], [outside, "linked-dir", "junction"]] as const) {
        try {
          symlinkSync(target, join(workspace, link), type);
          made++;
        } catch {
          // no right to make this kind of link here
        }
      }
      if (made === 0) return;
      put("generated/own.pdf"); // and what the run did write is still reported
      expect(filesProducedBetween(before, await snapshotSandboxWritableFiles(workspace))).toEqual(["generated/own.pdf"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("walks only the zones a full-scope sandbox has", async () => {
    const { snapshotSandboxWritableFiles, filesProducedBetween } = await import("../tools/sandbox-produced-files.js");
    const before = await snapshotSandboxWritableFiles(workspace, "full");
    put("generated/made.pdf");
    put("agents/diagram.svg");
    put("tools/bundle.zip"); // read-only for that sandbox
    put("config/notes.md"); // not bound at all

    expect(filesProducedBetween(before, await snapshotSandboxWritableFiles(workspace, "full"))).toEqual(["agents/diagram.svg", "generated/made.pdf"]);
  });

  it("reports nothing when a snapshot hit its bound: no difference is trustworthy then", async () => {
    const { snapshotSandboxWritableFiles, filesProducedBetween } = await import("../tools/sandbox-produced-files.js");
    for (let i = 0; i < 5; i++) put(`generated/f${i}.png`);
    const before = await snapshotSandboxWritableFiles(workspace, undefined, 4);
    put("generated/new.docx");

    expect(before.complete).toBe(false);
    expect(filesProducedBetween(before, await snapshotSandboxWritableFiles(workspace, undefined, 4))).toEqual([]);
    expect(filesProducedBetween(await snapshotSandboxWritableFiles(workspace), await snapshotSandboxWritableFiles(workspace))).toEqual([]);
  });

  it("does not take a file the first walk never reached for a new one", async () => {
    // A run that deletes files lets the second walk reach further than the first: a file that was
    // there all along would read as written by the run. The listing order is the filesystem's, so
    // the snapshots are spelled out.
    const { filesProducedBetween } = await import("../tools/sandbox-produced-files.js");
    const partial = { files: new Map([["generated/a.png", "1:1"]]), complete: false };
    const whole = { files: new Map([["generated/a.png", "1:1"], ["generated/old.pdf", "5:1"]]), complete: true };

    expect(filesProducedBetween(partial, whole)).toEqual([]);
    expect(filesProducedBetween(whole, { ...partial, files: new Map([["generated/b.png", "1:2"]]) })).toEqual([]);
    // The same snapshots, both complete, do report what changed (discriminance control).
    expect(filesProducedBetween({ ...partial, complete: true }, whole)).toEqual(["generated/old.pdf"]);
  });
});

describe("producedFileArtifacts", () => {
  it("shapes each file as write_file does, and names them for the model, at most eight", async () => {
    const { producedFileArtifacts, PRODUCED_FILES_MAX } = await import("../tools/sandbox-produced-files.js");
    const paths = Array.from({ length: PRODUCED_FILES_MAX + 2 }, (_, i) => `generated/chart-${i}.png`);
    for (const path of paths) put(path, "12345");
    put("generated/Bericht.docx", "x".repeat(2048));

    const result = (await producedFileArtifacts(workspace, ["generated/Bericht.docx", ...paths], "run_script"))!;

    expect(result.artifacts).toHaveLength(PRODUCED_FILES_MAX);
    expect(result.artifacts[0]).toEqual({
      artifactKind: "workspace_file",
      path: "generated/Bericht.docx",
      outputPath: "generated/Bericht.docx",
      filename: "Bericht.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      previewMode: "download",
      isDirectory: false,
      size: 2048,
      sourceTool: "run_script",
    });
    expect(result.note).toMatch(/^Files this run wrote, now the user's artifacts: generated\/Bericht\.docx \(2\.0 KB\), generated\/chart-0\.png \(5 B\), .* and 3 more\.$/);
    expect(await producedFileArtifacts(workspace, [], "run_script")).toBeNull();
  });
});

describe.each([
  { tool: "shell_exec", args: { command: "python make_doc.py" } },
  { tool: "run_script", args: { path: "make_doc.py" } },
])("$tool", ({ tool, args }) => {
  const run = async () => {
    await import("../tools/shell.js");
    const { getTool } = await import("../tools/registry.js");
    return getTool(tool)!.execute(args, { sessionId: `produced-${tool}`, workspacePath: workspace } as ToolContext);
  };

  it("reports the document its program wrote as an artifact, and tells the model", async () => {
    put("make_doc.py", "print('ok')");
    execFileAsyncMock.mockImplementation(async () => {
      put("generated/Sicherheitsunterweisung.docx", "PK-doc");
      return { stdout: "Dokument geschrieben", stderr: "" };
    });

    const result = await run();

    expect(result.success).toBe(true);
    expect(result.output).toBe("Dokument geschrieben\nFiles this run wrote, now the user's artifacts: generated/Sicherheitsunterweisung.docx (6 B).");
    expect(result.metadata?.["artifacts"]).toEqual([expect.objectContaining({ outputPath: "generated/Sicherheitsunterweisung.docx", sourceTool: tool, artifactKind: "workspace_file" })]);
    // What the model's own program printed is still counted alone.
    expect(result.metadata?.["programOutputChars"]).toBe("Dokument geschrieben".length);
  });

  it("reports nothing when the program wrote no deliverable (discriminance control)", async () => {
    put("make_doc.py", "print('ok')");
    execFileAsyncMock.mockImplementation(async () => {
      put("generated/scratch.json", "{}");
      return { stdout: "", stderr: "" };
    });

    const result = await run();

    expect(result.output).toBe("(no output)");
    expect(result.metadata).not.toHaveProperty("artifacts");
  });

  it("reports nothing for a run that failed", async () => {
    put("make_doc.py", "print('ok')");
    execFileAsyncMock.mockImplementation(async () => {
      put("generated/half.docx", "PK");
      throw Object.assign(new Error("Command failed"), { code: 1, stdout: "", stderr: "Traceback" });
    });

    const result = await run();

    expect(result.success).toBe(false);
    expect(result.metadata).not.toHaveProperty("artifacts");
  });
});
