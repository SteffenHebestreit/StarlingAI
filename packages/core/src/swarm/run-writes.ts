/**
 * WHAT A FAN-OUT RUN WROTE TO THE SHARED CHANNEL, so a run the user's message dropped takes it back.
 *
 * A member of a fan-out (agent/steering-checkpoint.ts) runs under its own token. Every shared fact
 * and partial result written while it runs — by its own agent, by the agents that agent started, by
 * a finding distilled after the call that found it — is recorded with the value it replaced
 * (swarm/memory.ts). Dropping the run rolls those writes back, and whatever it still tries to write
 * afterwards is not written: the agents that run next, the answer and its QA read only what the
 * kept work found, and a later delegation is not served the dropped run's findings as reusable
 * evidence.
 *
 * The token travels with the run's async context (AsyncLocalStorage), so no write path needs to be
 * handed it. A run inside another run's member writes under both tokens: dropping the outer one
 * takes back the inner one's writes too.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type RunWrite =
  | {
    kind: "fact";
    sessionId: string;
    key: string;
    /** The value the write replaced; null when the key was new. */
    previous: string | null;
    written: string;
    /** Whether the key had been written earlier in this turn, before this write. */
    keyWrittenThisTurn: boolean;
  }
  | { kind: "result"; sessionId: string; entry: string };

const chainStore = new AsyncLocalStorage<readonly string[]>();
/** Each run's writes, oldest first. Bounded: the oldest run's record goes first. */
const journals = new Map<string, RunWrite[]>();
/** Runs that were dropped; a write under any of them is not made. */
const discarded = new Set<string>();
const MAX_RUNS = 1_000;

function cap<T>(collection: Map<string, T> | Set<string>): void {
  while (collection.size > MAX_RUNS) {
    const oldest = collection.keys().next().value;
    if (oldest === undefined) return;
    collection.delete(oldest);
  }
}

/** Run `fn` as the run `token`: what it writes to the shared channel is recorded under the token. */
export function runAsWriter<T>(token: string, fn: () => T): T {
  if (!journals.has(token)) {
    journals.set(token, []);
    cap(journals);
  }
  return chainStore.run([...(chainStore.getStore() ?? []), token], fn);
}

/** The runs the current code writes as, outermost first; empty outside every fan-out member. */
export function writerChain(): readonly string[] {
  return chainStore.getStore() ?? [];
}

/** True when any run in `chain` was dropped: its writes are no longer wanted. */
export function writerDiscarded(chain: readonly string[] = writerChain()): boolean {
  return chain.some((token) => discarded.has(token));
}

/** Record a write made under `chain`, for each run in it. */
export function recordRunWrite(chain: readonly string[], write: RunWrite): void {
  for (const token of chain) journals.get(token)?.push(write);
}

/**
 * Mark the run `token` dropped and hand back what it wrote, oldest first, for the caller to roll
 * back. A second call hands back only what was recorded since the first.
 */
export function takeRunWrites(token: string): RunWrite[] {
  discarded.add(token);
  cap(discarded);
  const writes = journals.get(token) ?? [];
  if (journals.has(token)) journals.set(token, []);
  return writes;
}

/** Reset for tests. */
export function resetRunWritesForTests(): void {
  journals.clear();
  discarded.clear();
}
