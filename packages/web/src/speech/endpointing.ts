/**
 * How long to wait for more once the user has paused: the transcript of what they said so far tells
 * a finished sentence from one that is still open. Only its form is read — the marks the speech
 * recogniser set — so it is the same for every language.
 */

/**
 * The silence, counted from the last sound, that ends an utterance whose transcript is a finished
 * sentence. It is not much shorter than the others: in recorded German turns, more than a third of
 * the finished sentences before a pause were followed by another one…
 */
export const COMPLETE_END_SILENCE_MS = 1_000;
/** …is still open: the user is looking for a word, or has more to add… */
export const OPEN_END_SILENCE_MS = 1_800;
/** …or does not tell. */
export const UNKNOWN_END_SILENCE_MS = 1_200;
/** …or has no word in it: a noise is not the beginning of a sentence. */
export const WORDLESS_END_SILENCE_MS = 600;

/** Quotes and brackets after the last mark say nothing about it. */
const CLOSERS = /[\s"'”“’‘»«›‹)\]]+$/u;
/** Marks nobody finishes a sentence with. */
const OPEN_END = /(?:\.\.|[…,;:،、–—-])$/u;
const SENTENCE_END = /[.!?。！？؟।]$/u;
/**
 * A full stop that may belong to what is before it and not to the sentence: "am 22.", "z. B.",
 * "Plan B.", "Dr.", "bzw.". What has no vowel is an abbreviation. One with a vowel ("ca.") looks
 * like a word, and a short word ends a sentence far more often than an abbreviation does.
 */
const OWN_STOP = "(?:^|[^\\p{L}\\p{N}.,:])\\p{N}{1,2}\\.|(?:^|[^\\p{L}\\p{N}])(?:\\p{L}|[b-df-hj-np-tv-xzß]+)\\.";
const OWN_STOP_AT_END = new RegExp(`(?:${OWN_STOP})$`, "iu");
const OWN_STOPS_WITHIN = new RegExp(`(?:${OWN_STOP})(?=\\s)`, "giu");
const MARK_WITHIN = /[.!?,;:…؟،।]\s|[。！？、]/u;

/** How long the silence after this transcript should be in all before what was said counts as said. */
export function endSilenceFor(transcript: string): number {
  const text = transcript.trim().replace(CLOSERS, "");
  if (!/[\p{L}\p{N}]/u.test(text)) return WORDLESS_END_SILENCE_MS;
  if (OPEN_END.test(text)) return OPEN_END_SILENCE_MS;
  if (OWN_STOP_AT_END.test(text)) return UNKNOWN_END_SILENCE_MS;
  if (SENTENCE_END.test(text)) return COMPLETE_END_SILENCE_MS;
  // No mark at the end: open when the recogniser set marks before it, a comma as well. Some never set any.
  return MARK_WITHIN.test(text.replace(OWN_STOPS_WITHIN, "")) ? OPEN_END_SILENCE_MS : UNKNOWN_END_SILENCE_MS;
}
