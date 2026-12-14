import { describe, expect, it } from "vitest";
import { followSteeringInterrupt, runWithSteeringInterrupt } from "../agent/steering-interrupt.js";

/**
 * The interrupt that ends the polish after a turn's answer (agent/steering-interrupt.ts): only
 * calls inside runWithSteeringInterrupt follow it, and outside it nothing changes.
 */
describe("steering interrupt", () => {
  it("aborts a call's own controller when the polish it runs in is interrupted", async () => {
    const interrupt = new AbortController();
    const call = new AbortController();
    let stop = (): void => {};
    await runWithSteeringInterrupt(interrupt.signal, async () => {
      await Promise.resolve();
      stop = followSteeringInterrupt(call);
    });
    expect(call.signal.aborted).toBe(false);
    interrupt.abort();
    expect(call.signal.aborted).toBe(true);
    stop();
  });

  it("aborts at once when the polish was already interrupted", async () => {
    const interrupt = new AbortController();
    interrupt.abort();
    const call = new AbortController();
    await runWithSteeringInterrupt(interrupt.signal, async () => {
      followSteeringInterrupt(call);
    });
    expect(call.signal.aborted).toBe(true);
  });

  it("leaves a call alone that stopped following, and any call made outside the polish", async () => {
    const interrupt = new AbortController();
    const followed = new AbortController();
    await runWithSteeringInterrupt(interrupt.signal, async () => {
      followSteeringInterrupt(followed)();
    });
    const outside = new AbortController();
    followSteeringInterrupt(outside)();
    interrupt.abort();
    expect(followed.signal.aborted).toBe(false);
    expect(outside.signal.aborted).toBe(false);
  });
});
