/**
 * Quorum drain for parallel delegation (orchestration.quorumEarlySynthesis).
 *
 * Runs N slices concurrently and resolves as soon as K of them SUCCEED (or all settle),
 * then gives in-flight stragglers a grace window before ABORTING them — so a fan-out can
 * synthesize on a sufficient majority instead of blocking on the slowest slice. Each slice
 * gets its own AbortSignal (chained to the parent), so abandoned stragglers truly stop
 * rather than orphan. If fewer than K succeed, it waits for ALL to settle (never abandons
 * prematurely). Generic + dependency-injected (setTimeoutFn) so it is unit-testable without
 * real timers, and `default-off` at the call site restores plain Promise.all (wait-for-all).
 *
 * A slice that has asked a person is never a straggler: it is waited for until it is done. Of three
 * letters that each needed an approval, the third card closed eight seconds after the first two were
 * sent, and the yes to it came too late; and one that had its yes was reported as abandoned while its
 * tool still ran.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { userInputBroker } from "./user-input-broker.js";

/** One slice of a running fan-out, and the slice it was started from, if a slice fanned out again. */
interface Slice {
  askedPerson: boolean;
  within?: Slice;
}

/** The slice the current code runs in. */
const runningSlice = new AsyncLocalStorage<Slice>();

export interface QuorumOptions<T> {
  /** Number of SUCCESSFUL results that forms the quorum. */
  k: number;
  /** Grace window (ms) granted to stragglers after the quorum is reached. */
  graceMs: number;
  isSuccess: (result: T) => boolean;
  /** Build the placeholder for a slice whose runner threw. */
  onError: (err: unknown, index: number) => T;
  /** Build the placeholder for a slice abandoned after the quorum + grace. */
  onAbandon: (index: number) => T;
  /** Aborting this signal aborts every still-running slice. */
  parentSignal?: AbortSignal;
  /** Injectable timer (tests). Defaults to setTimeout. May return a handle to cancel. */
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
}

export async function awaitQuorum<T>(
  runners: ReadonlyArray<(signal: AbortSignal) => Promise<T>>,
  opts: QuorumOptions<T>,
): Promise<T[]> {
  const n = runners.length;
  const results = new Array<T | undefined>(n);
  const aborts = runners.map(() => new AbortController());
  const onParentAbort = (): void => { for (const a of aborts) a.abort(); };
  opts.parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  // Already-cancelled parent: adding an "abort" listener to an already-aborted signal never fires,
  // so without this a pre-aborted turn would still launch N fresh sub-agents. Abandon every slice.
  if (opts.parentSignal?.aborted) {
    onParentAbort();
    opts.parentSignal.removeEventListener("abort", onParentAbort);
    return runners.map((_, i) => opts.onAbandon(i));
  }

  const schedule = opts.setTimeoutFn ?? ((cb: () => void, ms: number): unknown => setTimeout(cb, ms));
  const k = Math.max(1, Math.min(opts.k, n));
  let succeeded = 0;
  let settled = 0;
  const abandoned = new Set<number>();
  let resolveDone!: () => void;
  const quorumOrAll = new Promise<void>((res) => { resolveDone = res; });

  const within = runningSlice.getStore();
  const slices = runners.map((): Slice => ({ askedPerson: false, ...(within ? { within } : {}) }));
  // Every wait for a person is told here as it starts, in the async context of the run that asks,
  // however deep it runs: approvals, questions, a browser handoff, and the work they approved.
  const unfollow = userInputBroker.onHumanWait((wait) => {
    if (wait.kind !== "start") return;
    for (let slice = runningSlice.getStore(); slice; slice = slice.within) slice.askedPerson = true;
  });

  const tasks = runners.map((run, i) =>
    runningSlice.run(slices[i]!, async () => run(aborts[i]!.signal))
      .then((r) => { if (!abandoned.has(i)) { results[i] = r; if (opts.isSuccess(r) && ++succeeded >= k) resolveDone(); } })
      .catch((err) => { if (!abandoned.has(i)) results[i] = opts.onError(err, i); })
      .finally(() => { if (!abandoned.has(i) && ++settled >= n) resolveDone(); }),
  );

  await quorumOrAll;

  // Quorum reached (or everything settled) — let any stragglers finish within the grace
  // window, then stop waiting. Whichever of (all settled) / (grace elapsed) comes first wins.
  if (settled < n) {
    await new Promise<void>((res) => {
      let done = false;
      // `let`, not `const`, and not assigned at its declaration: `finish` closes over `handle`
      // and `schedule` is injectable (opts.setTimeoutFn). A stub that invokes the callback
      // synchronously would hit the temporal dead zone on a `const` and throw; as a `let` it
      // reads `undefined` and clearTimeout(undefined) is a no-op.
      // eslint-disable-next-line prefer-const
      let handle: unknown;
      // Clear the grace timer when the stragglers settle first (the common fast case) so it does
      // not stay armed for the full graceMs after awaitQuorum returns — a live ref'd timer per
      // quorum-with-stragglers fan-out otherwise delays clean event-loop idle.
      const finish = (): void => { if (!done) { done = true; clearTimeout(handle as ReturnType<typeof setTimeout>); res(); } };
      handle = schedule(finish, opts.graceMs);
      void Promise.allSettled(tasks).then(finish);
    });
  }

  // A slice that has asked a person goes on; any other that is still running is abandoned: its late
  // callbacks are ignored, so its placeholder cannot be overwritten after we hand the array back.
  for (let i = 0; i < n; i++) {
    if (results[i] !== undefined || slices[i]!.askedPerson) continue;
    abandoned.add(i);
    aborts[i]!.abort();
    results[i] = opts.onAbandon(i);
  }
  await Promise.allSettled(tasks.filter((_, i) => !abandoned.has(i)));
  unfollow();
  opts.parentSignal?.removeEventListener("abort", onParentAbort);
  return results as T[];
}
