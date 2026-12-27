import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AvatarStageOptions } from "./avatarStage";

const stages: AvatarStageOptions[] = [];
vi.mock("./avatarStage", () => ({ AvatarStage: class { constructor(options: AvatarStageOptions) { stages.push(options); } } }));

class FakeElement {
  shadowRoot: object | null = null;
  attachShadow() { return (this.shadowRoot = { innerHTML: "", querySelector: () => ({ hidden: false }) }); }
  getAttribute() { return null; }
  toggleAttribute() {}
}
const page = { lang: "" };
const define = vi.fn();
vi.stubGlobal("HTMLElement", FakeElement);
vi.stubGlobal("customElements", { define });
vi.stubGlobal("document", { currentScript: { src: "http://box:3001/ai-avatar.js" }, documentElement: page });
vi.stubGlobal("navigator", { language: "es-ES" });
await import("./avatarElement");
const [name, AvatarElement] = define.mock.calls[0]! as [string, new () => FakeElement & {
  voice: AvatarStageOptions["voice"];
  follow(utterance: SpeechSynthesisUtterance): void;
  connectedCallback(): void;
}];

/** An utterance, and the browser that tells of it. */
function utterance(more: object = {}) {
  const said = Object.assign(new EventTarget(), { text: "Hallo", lang: "", rate: 1, voice: null }, more) as unknown as SpeechSynthesisUtterance;
  return { said, tell: (what: string) => { said.dispatchEvent(new Event(what)); } };
}
/** The element in a page, and what its avatar hears. */
function shown() {
  const element = new AvatarElement();
  element.connectedCallback();
  return { element, hears: () => stages.at(-1)!.voice() };
}

describe("<ai-avatar>", () => {
  beforeEach(() => { page.lang = ""; });

  it("shows the avatar of the installation its script came from", () => {
    shown();
    expect(name).toBe("ai-avatar");
    expect(stages.at(-1)!.folder).toBe("http://box:3001/api/avatar/");
  });

  it("follows what the browser's voice says from its beginning to its end, one utterance after the other", () => {
    const { element, hears } = shown();
    const [first, second] = [utterance({ lang: "de" }), utterance({ text: "Hello", lang: "en-US" })];
    element.follow(first.said);
    element.follow(second.said);
    expect(hears()).toBeNull();
    first.tell("start");
    expect(hears()).toMatchObject({ text: "Hallo", language: "de" });
    first.tell("end");
    expect(hears()).toBeNull();
    second.tell("start");
    expect(hears()).toMatchObject({ text: "Hello", language: "en-US" });
  });

  it("says what is set by the time it is spoken, from its beginning every time", () => {
    const { element, hears } = shown();
    const { said, tell } = utterance();
    element.follow(said);
    Object.assign(said, { text: "Guten Tag", lang: "de-AT" });
    tell("start");
    expect(hears()).toMatchObject({ text: "Guten Tag", language: "de-AT" });
    said.dispatchEvent(Object.assign(new Event("boundary"), { charIndex: 0, name: "word" }));
    expect(hears()).toHaveProperty("words");
    tell("end");
    tell("start");
    expect(hears()).not.toHaveProperty("words");
  });

  it("goes by the language of the utterance, of its voice, of the page, of the browser", () => {
    const { element, hears } = shown();
    const language = (more: object) => {
      const { said, tell } = utterance(more);
      element.follow(said);
      tell("start");
      return (hears() as { language: string }).language;
    };
    expect(language({})).toBe("es-ES");
    page.lang = "en";
    expect(language({})).toBe("en");
    expect(language({ voice: { lang: "de-DE" } })).toBe("de-DE");
    expect(language({ voice: { lang: "de-DE" }, lang: "fr" })).toBe("fr");
  });

  it("hears a player of the page's own as well, whenever no utterance is heard", () => {
    const { element, hears } = shown();
    element.voice = () => "unknown";
    expect(hears()).toBe("unknown");
    const { said, tell } = utterance();
    element.follow(said);
    tell("start");
    expect(hears()).toMatchObject({ text: "Hallo" });
    tell("end");
    expect(hears()).toBe("unknown");
  });
});
