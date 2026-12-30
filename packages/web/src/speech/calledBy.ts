/** From here on two of three letters and more are the same: "Hey Sterling", "Hey Stalin", but not "Hey, stell den Wecker". */
const ALIKE = 0.7;

const lettersOf = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{N}]/gu) ?? []).join("");

/** How much two words have in common: 1 for the same, less for each letter that has to be changed, added or left out. */
function alike(one: string, other: string): number {
  let row = Array.from({ length: other.length + 1 }, (_, index) => index);
  for (let at = 1; at <= one.length; at += 1) {
    const next = [at];
    for (let to = 1; to <= other.length; to += 1) {
      next.push(Math.min(row[to]! + 1, next[to - 1]! + 1, row[to - 1]! + (one[at - 1] === other[to - 1] ? 0 : 1)));
    }
    row = next;
  }
  return 1 - row[other.length]! / Math.max(one.length, other.length);
}

/**
 * What somebody said, without the wake word it begins with: that was the call, and no part of what they want. The
 * recogniser rarely writes it as it is spelt, and may take it for one word or three.
 */
export function withoutCall(text: string, wakeWord: string): string {
  const call = lettersOf(wakeWord);
  let begun = "";
  let best = { alike: 0, end: 0 };
  for (const word of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    begun += lettersOf(word[0]);
    if (begun.length > call.length * 2) break;
    const now = alike(begun, call);
    // Of two that are as good the shorter one: the word after it is theirs.
    if (now >= ALIKE && now > best.alike) best = { alike: now, end: word.index + word[0].length };
  }
  if (best.end === 0) return text;
  const rest = text.slice(best.end).replace(/^[\s,.;:!?…–-]+/u, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
