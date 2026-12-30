import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * What floats over a page has its place on one scale (style.css). The chat's previews once kept a
 * z-50 of their own, beneath the chat's round controls at 220: those lay over the open preview and
 * could be clicked there.
 */
const SRC = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, SRC), "utf8");
const scale = new Map([...read("style.css").matchAll(/--(z-[\w-]+): (\d+);/g)].map(([, name, level]) => [name!, Number(level)]));

/** The place of every dialog: a sheet that dims the whole window. */
const sheets = (readdirSync(SRC, { recursive: true }) as string[])
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => path.endsWith(".vue"))
  .flatMap((path) => [...read(path).matchAll(/ class="([^"]*\bfixed inset-0\b[^"]* bg-black\/[^"]*)"/g)].map(([, classes]) => ({ path, levels: classes!.split(/\s+/).filter((name) => /^-?z-/.test(name)) })));

describe("the stacking order", () => {
  it("finds the dialogs, the chat's three previews among them", () => {
    expect(sheets.filter(({ path }) => path === "components/MessageBubble.vue")).toHaveLength(2);
    expect(sheets.filter(({ path }) => path === "pages/Chat.vue")).toHaveLength(1);
  });

  it.each(sheets.map(({ path, levels }) => [path, levels] as const))("has a place on the scale for the dialog in %s", (_path, levels) => {
    expect(levels).toHaveLength(1);
    expect([...scale.keys()]).toContain(levels[0]);
  });

  it("covers the chat's round controls with a dialog, a dialog with the sign-in, which comes by itself, and nothing covers a notice", () => {
    const controls = Number(/\.orb-control \{[^}]*?z-index: (\d+)/.exec(read("pages/Chat.vue"))![1]);
    expect(controls).toBeLessThan(scale.get("z-modal")!);
    expect(sheets.find(({ path }) => path === "components/LoginModal.vue")!.levels).toEqual(["z-login"]);
    expect(scale.get("z-login")).toBeGreaterThan(scale.get("z-modal")!);
    expect(scale.get("z-login")).toBeLessThan(scale.get("z-toast")!);
  });

  it.each(["approval-banner", "intervention-banner"])("shows the %s over a preview that is open: the turn waits for its answer", (banner) => {
    const [, place] = new RegExp(String.raw`\n\.${banner} \{[^}]*?z-index: var\(--([\w-]+)\)`).exec(read("pages/Chat.vue").replaceAll("\r\n", "\n"))!;
    expect(scale.get(place!)).toBeGreaterThan(scale.get("z-modal")!);
    expect(scale.get(place!)).toBeLessThan(scale.get("z-login")!);
  });

  it("keeps an approval inside the window, however much it shows: which tool asks stands at its top, the buttons at its end", () => {
    const [, card] = /\n\.approval-banner \{([^}]*)\}/.exec(read("pages/Chat.vue").replaceAll("\r\n", "\n"))!;
    for (const rule of ["bottom: var(--card-bottom);", "display: flex;", "max-height: calc(100dvh - var(--card-bottom) - 0.5rem);", "overflow: hidden auto;"]) expect(card).toContain(`\n  ${rule}`);
  });

  it("brings a question over whatever lies over the chat, below an approval that waits as well, and lets a hint make room for both", () => {
    const chat = read("pages/Chat.vue").replaceAll("\r\n", "\n");
    expect(chat).toMatch(/<Teleport to="body" :disabled="!covered">\s*<Transition name="approval">\s*<div v-if="gateway\.pendingInputRequest"[^>]*:class="\{ 'question-over-dialog': covered \}"/);
    expect(chat).toContain("const covered = computed(() => dialogOpen.value || sidePanelOpen.value || liveBrowser.shown);");
    expect(chat).toMatch(/\n\.question-over-dialog \{[^}]*position: fixed;[^}]*z-index: calc\(var\(--z-question\) - 1\);/);
    expect(scale.get("z-question")! - 1).toBeGreaterThan(scale.get("z-asked")!);
    // Its field loses the focus when the card moves back into the chat.
    expect(chat).toMatch(/\nwatch\(covered, \(still\) => \{\n  const field = document\.activeElement;\n  if \(!still && [^\n]*\.closest\("\.question-over-dialog"\)\) void nextTick\(\(\) => field\.focus\(/);
    expect(chat).toContain("<div v-if=\"intervention\"");
    expect(chat).toContain("const intervention = computed(() => (gateway.pendingApproval || gateway.pendingInputRequest ? null : gateway.pendingIntervention));");
  });

  it("keeps the stage's cards over the live browser, which stands in the page itself there", () => {
    const [, rule] = /\n\.st-page:has\(\.browser-modal-overlay\) \.st-main > :is\(\.st-ask, \.uic, \.isc\) \{([^}]*)\}/.exec(read("stage/stage.css").replaceAll("\r\n", "\n"))!;
    expect(rule).toBe(" position: relative; z-index: var(--z-question); ");
    expect(read("pages/Stage.vue")).toMatch(/<OperatorRequestsDock [^>]*in-place \/>/);
  });

  it("puts the dock over an open preview only for as long as something in it asks, and a browser that needs a hand with it", () => {
    const dock = read("components/OperatorRequestsDock.vue").replaceAll("\r\n", "\n");
    const places = [...dock.matchAll(/\n\.(operator-dock|operator-dock--asked|browser-modal-overlay) \{[^}]*?z-index: var\(--([\w-]+)\)/g)].map(([, name, place]) => [name, place]);
    expect(places).toEqual([["operator-dock", "z-dock"], ["operator-dock--asked", "z-asked"], ["browser-modal-overlay", "z-asked"]]);
    expect(scale.get("z-dock")).toBeLessThan(scale.get("z-modal")!);
    expect(scale.get("z-asked")).toBeGreaterThan(scale.get("z-modal")!);
    expect(scale.get("z-asked")).toBeLessThan(scale.get("z-question")!);
  });
});
