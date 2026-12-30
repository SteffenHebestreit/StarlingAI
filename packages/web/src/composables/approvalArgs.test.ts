import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shownArgs } from "./approvalArgs";

describe("an approval's arguments on its card", () => {
  it("says in German what a session on a linked computer allows, for every wording the gateway has", () => {
    const source = readFileSync(join(__dirname, "../../../core/src/tools/linked-computers.ts"), "utf8");
    const wording = /function linkedSessionApproval\([\s\S]*?\n\}/.exec(source)![0];
    const screenOnly = /const screenOnly = "([^"]+)"/.exec(wording)![1]!;
    const sentences = [...wording.matchAll(/"([^"]+)"|`([^`]+)`/g)].map(([, plain, made]) => plain ?? made!.replace("${screenOnly}", screenOnly));
    expect(sentences).toHaveLength(3);
    const german = sentences.map((words) => {
      expect(shownArgs({ node: "Laptop", allows: words }, "en")).toEqual({ node: "Laptop", allows: words });
      const shown = shownArgs({ node: "Laptop", allows: words }, "de");
      expect(shown).toEqual({ node: "Laptop", allows: expect.stringMatching(/^Bildschirm sehen.* bis die Sitzung endet/) });
      return shown["allows"] as string;
    });
    // Each says something of its own: that nobody is asked, that somebody is asked each time and why, or neither.
    expect(german.map((words) => [/ohne bei jedem Schritt zu fragen/, /wird gefragt, weil jemand anderes/].map((says) => says.test(words))))
      .toEqual(sentences.map((words) => [/without asking for each step/, /You are asked .* because somebody else/].map((says) => says.test(words))));
  });

  it("changes nothing else", () => {
    expect(shownArgs({ command: "df -h", allows: "anything" }, "de")).toEqual({ command: "df -h", allows: "anything" });
  });
});
