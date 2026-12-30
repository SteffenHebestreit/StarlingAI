import { beforeEach, describe, expect, it, vi } from "vitest";

describe("the locked screen", () => {
  beforeEach(() => { vi.resetModules(); });

  it("is what the desktop app tells, however many places want to know it", async () => {
    const listeners: Array<(locked: boolean) => void> = [];
    vi.stubGlobal("starlingDesktop", { onLocked: (listener: (locked: boolean) => void) => { listeners.push(listener); } });
    const { screenLocked } = await import("./screenLock");
    const [here, there] = [screenLocked(), screenLocked()];
    expect([here.value, listeners.length]).toEqual([false, 1]);
    listeners[0]!(true);
    expect([here.value, there.value]).toEqual([true, true]);
    listeners[0]!(false);
    expect(here.value).toBe(false);
  });

  it("is open in a browser, where nobody tells", async () => {
    vi.unstubAllGlobals();
    const { screenLocked } = await import("./screenLock");
    expect(screenLocked().value).toBe(false);
  });
});
