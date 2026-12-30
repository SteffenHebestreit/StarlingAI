/**
 * A text as the person who approves it sees it, with what does not show in it written out: characters without
 * a width, direction marks, which turn the order of the rest around, blanks that are none to a shell. A command
 * otherwise reads as another one than the one that runs. Line feed, tab and the ordinary blank stay.
 */
const UNSEEN = /(?![\n\t ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu;

export function withUnseenShown(text: string): string {
  return text.replace(UNSEEN, (char) => `\u27e8U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u27e9`);
}
