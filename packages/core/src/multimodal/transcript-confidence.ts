/**
 * How sure the speech service is of a transcript, 0 to 1, read from the segments of a verbose_json
 * answer: each carries the mean log probability of its words (`avg_logprob`). A sure transcript of a
 * clear sentence lies near 1; words guessed from a cough or a distant voice lie well below.
 */

/**
 * Words made up for a short noise are timed past its end: a cough of half a second comes back as
 * "Vielen Dank." that lasts more than two. In 453 recordings of speech of up to ten seconds the last
 * segment ended at most 1.49 s after the sound (2026-12-22). Longer sound is not judged by this.
 */
const SHORT_SOUND_SECONDS = 10;
const OVERRUN_SECONDS = 2;

interface ScoredSegment {
  logprob: number;
  /** Its length in seconds, 0 when it has none or the service does not say. */
  seconds: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function scoredSegment(segment: unknown): ScoredSegment | undefined {
  if (!segment || typeof segment !== "object") return undefined;
  const { avg_logprob: logprob, start, end } = segment as Record<string, unknown>;
  if (!finite(logprob)) return undefined;
  return { logprob, seconds: finite(start) && finite(end) ? Math.max(0, end - start) : 0 };
}

/**
 * The exponential of the mean log probability, each segment weighing as much as it is long: half a
 * second of doubtful sound must not outweigh ten clear ones, and one without a length weighs nothing
 * beside them. When none has a length they weigh the same. Undefined when no segment has a score.
 * 0 when the words last longer than the sound did: `soundSeconds` is its length.
 */
export function transcriptConfidence(segments: unknown, soundSeconds?: number): number | undefined {
  if (!Array.isArray(segments)) return undefined;
  if (soundSeconds !== undefined && soundSeconds > 0 && soundSeconds <= SHORT_SOUND_SECONDS) {
    const end = Math.max(...segments.map((segment) => (segment as { end?: unknown } | null)?.end).filter(finite), 0);
    if (end - soundSeconds > OVERRUN_SECONDS) return 0;
  }
  const scored = segments.map(scoredSegment).filter((segment): segment is ScoredSegment => segment !== undefined);
  if (scored.length === 0) return undefined;
  const timed = scored.some((segment) => segment.seconds > 0);
  const weight = (segment: ScoredSegment): number => (timed ? segment.seconds : 1);
  const total = scored.reduce((sum, segment) => sum + weight(segment), 0);
  const mean = scored.reduce((sum, segment) => sum + segment.logprob * weight(segment), 0) / total;
  return Math.min(1, Math.exp(mean));
}
