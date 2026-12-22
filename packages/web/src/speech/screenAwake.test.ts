import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenAwake } from "./screenAwake";

type Lock = { released: boolean; release: () => Promise<void> };
let locks: Lock[];
let visible: boolean;
let listeners: Set<() => void>;
const settled = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
const show = async (now: boolean) => {
  visible = now;
  // The browser takes the lock away from a page nobody sees.
  if (!now) for (const lock of locks) lock.released = true;
  for (const listener of [...listeners]) listener();
  await settled();
};
const held = () => locks.filter((lock) => !lock.released).length;

beforeEach(() => {
  locks = [];
  visible = true;
  listeners = new Set();
  vi.stubGlobal("document", {
    get visibilityState() { return visible ? "visible" : "hidden"; },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  });
  vi.stubGlobal("navigator", { wakeLock: { request: async () => {
    const lock: Lock = { released: false, release: async () => { lock.released = true; } };
    locks.push(lock);
    return lock;
  } } });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("ScreenAwake", () => {
  it("keeps the screen on from keep() to release(), with one lock however often it is asked", async () => {
    const awake = new ScreenAwake();
    awake.keep();
    awake.keep();
    await settled();
    await show(true);
    expect([locks.length, held()]).toEqual([1, 1]);
    awake.release();
    expect(held()).toBe(0);
  });

  it("asks again when the page is seen again, and only while it is wanted", async () => {
    const awake = new ScreenAwake();
    awake.keep();
    await settled();
    await show(false);
    expect(held()).toBe(0);
    await show(true);
    expect([locks.length, held()]).toEqual([2, 1]);
    awake.release();
    await show(false);
    await show(true);
    expect([locks.length, held()]).toEqual([2, 0]);
  });

  it("gives back a lock that comes after the end", async () => {
    const awake = new ScreenAwake();
    awake.keep();
    awake.release();
    await settled();
    expect([locks.length, held()]).toEqual([1, 0]);
  });

  it("keeps one of two that come together", async () => {
    const awake = new ScreenAwake();
    awake.keep();
    // Seen again before the first is there.
    await show(true);
    expect([locks.length, held()]).toEqual([2, 1]);
    awake.release();
    expect(held()).toBe(0);
  });

  it("does without it where the browser has none or refuses", async () => {
    vi.stubGlobal("navigator", {});
    new ScreenAwake().keep();
    vi.stubGlobal("navigator", { wakeLock: { request: async () => { throw new Error("low battery"); } } });
    const awake = new ScreenAwake();
    awake.keep();
    await settled();
    awake.release();
    expect(locks).toEqual([]);
  });
});
