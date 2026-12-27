/**
 * When the avatar is drawn, and what it does when the page, the graphics card or the server lets it
 * down. The page is acted here, its clock included; what is drawn is avatarPlayer.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { avatarMeta } from "./avatar.fixture";
import type { AvatarVoice } from "./avatarActor";
import { readAvatarMeta, type AvatarState } from "./avatarFormat";
import { AvatarLife, type AvatarMood } from "./avatarLife";
import { SpeechStream } from "../speech/speechStream";

const world = vi.hoisted(() => ({
  load: (async () => null) as (folder: string) => Promise<unknown>,
  /** Over when the pictures are decoded. */
  decoding: Promise.resolve() as Promise<unknown>,
  asked: [] as string[],
  voice: null as AvatarVoice,
  drawn: [] as { at: number; state: AvatarState; pixels: number }[],
  players: [] as { disposed: boolean }[],
}));

vi.mock("./avatarFiles", () => ({
  AvatarUnreachable: class extends Error {},
  loadAvatar: (folder: string) => { world.asked.push(folder); return world.load(folder); },
}));
vi.mock("./avatarPlayer", () => ({
  AvatarPlayer: {
    create: async (canvas: { width: number }) => {
      const player = {
        disposed: false,
        draw: (state: AvatarState) => { world.drawn.push({ at: performance.now(), state, pixels: canvas.width }); },
        dispose() { this.disposed = true; },
      };
      world.players.push(player);
      await world.decoding;
      return player;
    },
  },
}));

const { AvatarUnreachable } = await import("./avatarFiles");
const { AvatarStage } = await import("./avatarStage");
type Options = ConstructorParameters<typeof AvatarStage>[0];

/** How many listeners and observers there are. */
let watching = 0;
class Watched extends EventTarget {
  override addEventListener(...listener: Parameters<EventTarget["addEventListener"]>) { watching += 1; super.addEventListener(...listener); }
  override removeEventListener(...listener: Parameters<EventTarget["removeEventListener"]>) { watching -= 1; super.removeEventListener(...listener); }
}

class Element extends Watched {
  style: Record<string, string> = {};
  children: Element[] = [];
  parent: Element | null = null;
  hidden = false;
  textContent = "";
  width = 300;
  height = 150;
  clientWidth = 400;
  clientHeight = 300;
  setAttribute() {}
  append(...children: Element[]) { for (const child of children) { child.parent = this; this.children.push(child); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
}

/** The page: whether it is looked at, and the two that tell the stage of its place. */
let page: EventTarget & { hidden: boolean; createElement: () => Element };
let calmer: EventTarget & { matches: boolean };
let inView: (...is: boolean[]) => void;
let resized: () => void;
let host: Element;
let shown: boolean[];
const stages: InstanceType<typeof AvatarStage>[] = [];
const files = { meta: readAvatarMeta(avatarMeta()) };

const put = (options: Partial<Options> = {}) => {
  const stage = new AvatarStage({ host: host as unknown as HTMLElement, folder: "/avatar/", voice: () => world.voice, onShown: (is) => shown.push(is), ...options });
  stages.push(stage);
  return stage;
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** How often it was drawn in the next `ms`. */
const drawnIn = async (ms: number) => { const before = world.drawn.length; await pass(ms); return world.drawn.length - before; };
const canvas = () => host.children[0]!;
const words = () => host.children[1]!;
const tell = (target: EventTarget, type: string) => target.dispatchEvent(new Event(type, { cancelable: true }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  // It blinks 4.25 s after the first drawing, moves its head 2.1 s after it and 7 s after that.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  Object.assign(world, { load: async () => files, decoding: Promise.resolve(), asked: [], voice: null, drawn: [], players: [] });
  watching = 0;
  page = Object.assign(new Watched(), { hidden: false, createElement: () => new Element() });
  calmer = Object.assign(new Watched(), { matches: false });
  host = new Element();
  shown = [];
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", page);
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("matchMedia", () => calmer);
  vi.stubGlobal("requestAnimationFrame", (draw: (now: number) => void) => setTimeout(() => draw(performance.now()), 1_000 / 60));
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => clearTimeout(frame));
  vi.stubGlobal("IntersectionObserver", class {
    constructor(told: (entries: unknown[]) => void) { inView = (...is) => told(is.map((isIntersecting) => ({ isIntersecting }))); }
    observe() { watching += 1; }
    disconnect() { watching -= 1; }
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(told: () => void) { resized = told; }
    observe() { watching += 1; }
    disconnect() { watching -= 1; }
  });
});
afterEach(() => {
  for (const stage of stages.splice(0)) stage.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AvatarStage", () => {
  it("draws thirty times a second while the avatar moves, and not at all in between", async () => {
    put();
    await pass(100);
    expect(shown).toEqual([true]);
    expect(await drawnIn(1_900), "nothing moves yet").toBe(0);
    const moving = await drawnIn(1_000);
    expect(moving).toBeGreaterThan(20);
    expect(moving).toBeLessThanOrEqual(33);
    await pass(3_000);
    expect(await drawnIn(2_500), "it holds its pose").toBe(0);
  });

  it("sees a voice begin while nothing moves, and shuts the mouth at its end", async () => {
    put();
    await pass(200);
    expect(world.drawn.at(-1)!.state.open).toBe(0);
    // A second of a tone in the middle of the band that opens the mouth (speechMouth.ts).
    const tone = Float32Array.from({ length: 16_000 }, (_, at) => 0.4 * Math.sin((2 * Math.PI * 1_200 * at) / 16_000));
    world.voice = { stream: SpeechStream.of(tone, 16_000), second: 0.5 };
    await pass(80);
    expect(world.drawn.at(-1)!.state.open, "a sound the page plays").toBeGreaterThan(0);
    world.voice = null;
    await pass(1_000);
    expect(world.drawn.at(-1)!.state.open).toBe(0);
    world.voice = "unknown";
    await pass(400);
    expect(world.drawn.at(-1)!.state.open, "a voice whose sound the page never gets").toBeGreaterThan(0);
  });

  it("sleeps through the silence of an interface's own player", async () => {
    world.voice = { open: 0.01 };
    put();
    await pass(200);
    expect(await drawnIn(1_700)).toBe(0);
  });

  it("goes on when the interface cannot say what is heard, and says so once", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    let player: { level: () => number } | undefined;
    put({ voice: () => ({ open: player!.level() }) });
    await pass(8_000);
    expect(shown).toEqual([true]);
    expect(warned).toHaveBeenCalledTimes(1);
    player = { level: () => 0.6 };
    await pass(100);
    expect(world.drawn.at(-1)!.state.open).toBe(0.6);
  });

  it.each([
    ["the page is hidden", (is: boolean) => { page.hidden = is; tell(page, "visibilitychange"); }],
    ["the avatar is scrolled out of view", (is: boolean) => inView(!is)],
    ["its place has no size", (is: boolean) => { host.clientHeight = is ? 0 : 300; resized(); }],
  ])("neither draws nor listens while %s", async (_, away) => {
    put();
    await pass(100);
    world.voice = "unknown";
    await pass(100);
    away(true);
    await pass(50);
    expect(await drawnIn(10_000)).toBe(0);
    expect(vi.getTimerCount(), "it still listens").toBe(0);
    away(false);
    expect(await drawnIn(200)).toBeGreaterThan(3);
  });

  it("believes the last of what it is told at once of its place, by a page that was busy", async () => {
    put();
    inView(false, true);
    await pass(100);
    expect(shown).toEqual([true]);
    inView(true, false);
    world.voice = "unknown";
    expect(await drawnIn(1_000)).toBe(0);
  });

  it("is drawn as large as its place, at no more than one and a half pixels to one of the page", async () => {
    vi.stubGlobal("devicePixelRatio", 3);
    put();
    await pass(100);
    expect(world.drawn.at(-1)!.pixels).toBe(450);
    expect(canvas().style).toMatchObject({ width: "300px", height: "300px" });
    Object.assign(host, { clientWidth: 200, clientHeight: 900 });
    resized();
    await pass(100);
    expect(world.drawn.at(-1)!.pixels).toBe(300);
  });

  it.each<[string, AvatarMood]>([
    ["listening", "listening"], ["waiting", "waiting"], ["activity", "working"], ["output", "working"], ["criticalError", "rest"],
  ])("follows what goes on, in the orb's words: %s", async (word, mood) => {
    const stage = put();
    await pass(100);
    stage.state = "listening";
    await pass(1_500);
    stage.state = word;
    await pass(2_500);
    // The pose of that mood, where chance has no say.
    const life = new AvatarLife(() => 0.5);
    life.at(0, mood);
    const pose = Array.from({ length: 200 }, (_, at) => life.at(4_000 + at * 33, mood))[100]!;
    const { yaw, pitch, roll } = world.drawn.at(-1)!.state;
    expect(Math.hypot(yaw - pose.yaw, pitch - pose.pitch, roll - pose.roll)).toBeLessThan(0.3);
  });

  it("holds its head still for a viewer who asked for less movement, from the beginning or from then on", async () => {
    put();
    await pass(3_500);
    expect(world.drawn.at(-1)!.state.yaw).not.toBe(0);
    calmer.matches = true;
    tell(calmer, "change");
    await pass(8_000);
    expect(world.drawn.at(-1)!.state.yaw).toBe(0);
    for (const stage of stages.splice(0)) stage.dispose();
    world.drawn = [];
    put();
    expect(await drawnIn(8_000)).toBeGreaterThan(0);
    expect(world.drawn.every(({ state }) => state.yaw === 0)).toBe(true);
  });

  it("says at its foot what the interface calls it, once it is there", async () => {
    const stage = put();
    stage.label = "KI-Assistentin";
    expect(words().hidden, "said before there is an avatar").toBe(true);
    await pass(100);
    expect(words()).toMatchObject({ hidden: false, textContent: "KI-Assistentin" });
    stage.label = "";
    expect(words().hidden).toBe(true);
  });

  it("keeps these words legible: large in a large place, never too small, and in lines whatever the page around it says", () => {
    put();
    const sizes = [[1_200, 900], [300, 300], [2_000, 96]].map(([clientWidth, clientHeight]) => {
      Object.assign(host, { clientWidth, clientHeight });
      resized();
      return words().style.fontSize;
    });
    expect(sizes).toEqual(["23px", "11px", "11px"]);
    expect(words().style.cssText).toContain("white-space:normal");
  });

  it("tells once that there is no avatar, and asks for none again", async () => {
    world.load = async () => null;
    put();
    await pass(120_000);
    expect(shown).toEqual([false]);
    expect(world.asked).toHaveLength(1);
    expect(words().hidden).toBe(true);
  });

  it("asks again for files that did not come, and not for files that are wrong", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    world.load = async () => { throw new AvatarUnreachable("avatar.json: the server answers 502"); };
    put();
    await pass(29_000);
    expect(shown).toEqual([false]);
    expect(world.asked).toHaveLength(1);
    world.load = async () => files;
    await pass(2_000);
    expect(shown).toEqual([false, true]);

    world.load = async () => { throw new Error("version 9"); };
    put();
    await pass(120_000);
    expect(shown).toEqual([false, true, false]);
    expect(warned.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining("answers 502"), expect.stringContaining("version 9")]);
  });

  it("leaves its place to something else when it is long in coming, until it is there", async () => {
    let come = (_: unknown) => {};
    world.load = () => new Promise((done) => { come = done; });
    put();
    await pass(2_900);
    expect(shown).toEqual([]);
    await pass(200);
    expect(shown).toEqual([false]);
    come(files);
    await pass(100);
    expect(shown).toEqual([false, true]);
  });

  it.each([
    ["at once", 100, [true]],
    ["after a while", 5_000, [true, false, true]],
  ])("begins anew when the graphics card gives back what it took %s", async (_, away, told) => {
    put();
    await pass(4_000);
    const event = new Event("webglcontextlost", { cancelable: true });
    canvas().dispatchEvent(event);
    expect(event.defaultPrevented, "without this it is never given back").toBe(true);
    expect(canvas().style["opacity"]).toBe("0");
    expect(await drawnIn(away)).toBe(0);
    tell(canvas(), "webglcontextrestored");
    await pass(100);
    expect(shown).toEqual(told);
    expect(canvas().style["opacity"]).toBe("1");
    expect(world.players).toHaveLength(2);
  });

  it("begins once when the graphics card takes something back while the pictures are decoded", async () => {
    let decoded = (_: unknown) => {};
    world.decoding = new Promise((done) => { decoded = done; });
    put();
    await pass(50);
    tell(canvas(), "webglcontextlost");
    tell(canvas(), "webglcontextrestored");
    decoded(null);
    await pass(100);
    expect(world.players).toHaveLength(1);
    expect(shown).toEqual([true]);
  });

  it.each([
    ["asleep", 1_000],
    ["moving", 3_000],
  ])("leaves nothing behind when it is taken away %s", async (_, after) => {
    const stage = put();
    await pass(after);
    expect(watching).toBeGreaterThan(4);
    stage.dispose();
    expect(host.children).toEqual([]);
    expect(world.players[0]!.disposed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(watching).toBe(0);
  });

  it("asks for no files any more once it is taken away", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    world.load = async () => { throw new AvatarUnreachable("avatar.json: the server answers 502"); };
    const stage = put();
    await pass(100);
    stage.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await pass(60_000);
    expect(world.asked).toHaveLength(1);
  });

  it.each(["its files are on the way", "its pictures are decoded"])("leaves nothing behind when it is taken away while %s", async (when) => {
    let done = (_: unknown) => {};
    const wait = new Promise((resolve) => { done = resolve; });
    if (when.startsWith("its files")) world.load = async () => { await wait; return files; };
    else world.decoding = wait;
    const stage = put();
    await pass(50);
    stage.dispose();
    done(null);
    expect(await drawnIn(5_000)).toBe(0);
    expect(shown).toEqual([]);
    expect(world.players.every((player) => player.disposed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
