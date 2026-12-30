import { describe, expect, it } from "vitest";
import { withUnseenShown } from "../tools/shown-text.js";

/**
 * A command stands on its approval card as it runs. What nobody would see in it is written out there. What is part of a
 * sign or a word is not: written out, it tore emoji apart and cut Persian words in two, whose halves then stood in the
 * wrong order. The card read otherwise than the command, which is what it is there to prevent.
 */
describe("a command on its card", () => {
  it.each([
    ["an emoji in its coloured form", 'git commit -m "\u267b\ufe0f Rechnungen aufgeteilt"'],
    ["one at the end", 'Set-Content gruss.txt "Danke \u2764\ufe0f"'],
    ["keycaps", 'echo "1\ufe0f\u20e3 #\ufe0f\u20e3"'],
    ["a family, and somebody at a computer", 'echo "\u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u{1f469}\u{1f3fd}\u200d\u{1f4bb}"'],
    ["flags", 'echo "\u{1f3f3}\ufe0f\u200d\u{1f308} \u{1f1e9}\u{1f1ea} \u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"'],
    ["Persian", 'ls "/home/sara/\u06a9\u062a\u0627\u0628\u200c\u0647\u0627"'],
    ["Hindi and Sinhala", 'echo "\u0915\u094d\u200d\u0937 \u0dc1\u0dca\u200d\u0dbb\u0dd3"'],
    ["Arabic and Hebrew with their points", 'echo "\u0645\u064e\u0631\u0652\u062d\u064e\u0628\u064b\u0627 \u05e9\u05c1\u05b8\u05dc\u05d5\u05b9\u05dd"'],
    ["an umlaut of two characters", 'ls "Mu\u0308ller"'],
    ["lines and tabs", 'for f in *.jpg; do\n\tconvert "$f"\ndone'],
  ])("keeps %s", (_what, command) => {
    expect(withUnseenShown(command)).toBe(command);
  });

  it.each([
    ["a direction mark", "echo \u202egpj.exe", "echo \u27e8U+202E\u27e9gpj.exe"],
    ["one within a Persian word", "ls \u0645\u061c\u0631", "ls \u0645\u27e8U+061C\u27e9\u0631"],
    ["a joiner in a Latin name", "curl exam\u200dple.org m\u00fc\u200cller.example", "curl exam\u27e8U+200D\u27e9ple.org m\u00fc\u27e8U+200C\u27e9ller.example"],
    ["a joiner at the end of a word, or two of them", "ls \u0645\u200c \u0645\u200c\u200c\u0631", "ls \u0645\u27e8U+200C\u27e9 \u0645\u27e8U+200C\u27e9\u27e8U+200C\u27e9\u0631"],
    ["the sign for a coloured form where nothing has one", "curl 10\ufe0f.example.org", "curl 10\u27e8U+FE0F\u27e9.example.org"],
    ["words in tags behind an emoji", "echo \u{1f600}\u{e0072}\u{e006d}", "echo \u{1f600}\u27e8U+E0072\u27e9\u27e8U+E006D\u27e9"],
    ["a soft hyphen, and a blank without a width", "curl ex\u00adam\u200bple.org", "curl ex\u27e8U+00AD\u27e9am\u27e8U+200B\u27e9ple.org"],
    ["blanks that are none to a shell", "rm\u00a0-rf\u3164~\u2800/", "rm\u27e8U+00A0\u27e9-rf\u27e8U+3164\u27e9~\u27e8U+2800\u27e9/"],
    ["a carriage return and an escape", "ls\rrm \u001b[8m", "ls\u27e8U+000D\u27e9rm \u27e8U+001B\u27e9[8m"],
  ])("shows %s", (_what, command, shown) => {
    expect(withUnseenShown(command)).toBe(shown);
  });

  it("is there at once, however long it is", () => {
    const long = "\u0645\u200c\u267b\ufe0fa\u200d".repeat(40_000);
    const began = performance.now();
    expect(withUnseenShown(long).split("\u27e8U+200D\u27e9")).toHaveLength(40_001);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});
