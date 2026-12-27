import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

/** The last script of tutorials/avatar.html, which is the page's own. */
const script = readFileSync(new URL("../../../../tutorials/avatar.html", import.meta.url), "utf8").match(/<script>([^]*?)<\/script>\s*<\/body>/)![1]!;

it("has the avatar follow the sentence that is said, before it is spoken", () => {
  const steps: Array<[string, object?]> = [];
  const listeners: Record<string, (event: object) => void> = {};
  const input = { value: "Guten Tag!", defaultValue: "Good morning." };
  const form = { querySelector: () => input, addEventListener: (what: string, run: (event: object) => void) => { listeners[what] = run; } };
  const avatar = { follow: (words: object) => steps.push(["follow", words]), querySelector: () => ({}) };
  const speechSynthesis = { cancel: () => steps.push(["cancel"]), speak: (words: object) => steps.push(["speak", words]) };
  const document = {
    querySelector: (what: string) => (what === "ai-avatar" ? avatar : form),
    querySelectorAll: () => [],
    createElement: () => ({}),
    head: { appendChild: vi.fn() },
  };
  class SpeechSynthesisUtterance { lang = ""; constructor(readonly text: string) {} }
  const around = { document, window: { speechSynthesis }, speechSynthesis, SpeechSynthesisUtterance, location: { hostname: "box" }, navigator: { language: "de-DE" }, customElements: { get: () => undefined } };
  new Function(...Object.keys(around), script)(...Object.values(around));
  listeners["submit"]!({ preventDefault: vi.fn() });
  const words = { text: "Guten Tag!", lang: "de-DE" };
  expect(steps).toEqual([["follow", words], ["cancel"], ["speak", words]]);
  expect(steps[0]![1]).toBe(steps[2]![1]);
});
