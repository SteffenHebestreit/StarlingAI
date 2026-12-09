/**
 * The interrupt for the work a turn does after its answer is written: the coverage re-synthesis,
 * the QA verdicts, the rewrite (agent/turn-finalize-guards.ts). A message the person steers into
 * that phase makes the work moot — it polishes an answer they just redirected — so the turn
 * stops it and reads the message instead (agent/runtime.ts).
 *
 * The model calls of that phase each make their own AbortController, and none follows the turn's
 * signal: a timed-out turn still writes its partial answer through forceSynthesis with that signal
 * already aborted. So the interrupt travels separately, with the async context, and only the calls
 * that opt in (followSteeringInterrupt) end on it. Outside the phase there is none, and they run
 * as before.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const interruptStore = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` with `interrupt` as the signal that ends the polish calls made inside it. */
export function runWithSteeringInterrupt<T>(interrupt: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return interruptStore.run(interrupt, fn);
}

/**
 * Abort `controller` when the polish this call belongs to is interrupted; at once when it already
 * is. Returns the call that stops following it (for the caller's `finally`). A no-op outside
 * runWithSteeringInterrupt.
 */
export function followSteeringInterrupt(controller: AbortController): () => void {
  const interrupt = interruptStore.getStore();
  if (!interrupt) return () => {};
  if (interrupt.aborted) {
    controller.abort();
    return () => {};
  }
  const onInterrupt = (): void => controller.abort();
  interrupt.addEventListener("abort", onInterrupt, { once: true });
  return () => interrupt.removeEventListener("abort", onInterrupt);
}
