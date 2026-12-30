import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shownArgs, withHiddenShown } from "./approvalArgs";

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

describe("a sign that nobody sees", () => {
  it.each([
    ["turns the order around", "invoice\u202Egnp.exe", "invoice⟨U+202E⟩gnp.exe"],
    ["isolates a part from it", "a\u2066b\u2069", "a⟨U+2066⟩b⟨U+2069⟩"],
    ["goes back to the beginning of the line", "rm -rf ~\recho hello", "rm -rf ~⟨U+000D⟩echo hello"],
    ["writes over what a terminal has shown", "a\u001B[2K\u0008\u009Bb", "a⟨U+001B⟩[2K⟨U+0008⟩⟨U+009B⟩b"],
    ["stands between two letters", "pay\u200Bpal\uFEFF\u2060", "pay⟨U+200B⟩pal⟨U+FEFF⟩⟨U+2060⟩"],
    ["breaks a line that is none", "a\u2028b\u2029c\u0085d", "a⟨U+2028⟩b⟨U+2029⟩c⟨U+0085⟩d"],
    ["hides words of its own", "ls\u{E0072}\u{E006D}", "ls⟨U+E0072⟩⟨U+E006D⟩"],
  ])("is written out where it %s", (_what, text, shown) => {
    expect(withHiddenShown(text)).toBe(shown);
  });

  it("is not made of what belongs to the text: its lines, a word's own signs, an emoji, a mail's blanks", () => {
    // A family, a flag of England, Persian and Hindi with their joiners, a soft hyphen and a narrow blank.
    const text = "one\n\ttwo 👨\u200D👩\u200D👧 🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} می\u200Cخواهم क्\u200Dष Donau\u00ADdampfer 1\u202F000\u00A0€";
    expect(withHiddenShown(text)).toBe(text);
    // Windows' line ends are line ends.
    expect(withHiddenShown("one\r\ntwo\r\n")).toBe("one\ntwo\n");
  });
});
