import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shownArgs } from "./approvalArgs";

describe("an approval's arguments on its card", () => {
  it("says in German what a session on a linked computer allows, for every wording the gateway has", () => {
    const source = readFileSync(join(__dirname, "../../../core/src/tools/linked-computers.ts"), "utf8");
    const allows = /allows: allowsInput\(computer\)\s*\? "([^"]+)"\s*: "([^"]+)"/.exec(source);
    expect(allows).not.toBeNull();
    for (const words of allows!.slice(1)) {
      expect(shownArgs({ node: "Laptop", allows: words }, "en")).toEqual({ node: "Laptop", allows: words });
      expect(shownArgs({ node: "Laptop", allows: words }, "de")).toEqual({ node: "Laptop", allows: expect.stringMatching(/^Bildschirm sehen.* bis die Sitzung endet/) });
    }
  });

  it("changes nothing else", () => {
    expect(shownArgs({ command: "df -h", allows: "anything" }, "de")).toEqual({ command: "df -h", allows: "anything" });
  });
});
