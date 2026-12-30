/**
 * A text as the person who approves it sees it, with what does not show in it written out: characters without
 * a width, direction marks, which turn the order of the rest around, blanks that are none to a shell. A command
 * otherwise reads as another one than the one that runs. Line feed, tab and the ordinary blank stay, and so does what
 * is part of a sign or a word: in an emoji, and between the letters of scripts that join them, such as Persian and Hindi.
 */
const SIGNS = new RegExp(String.raw`\p{RGI_Emoji}|(?<=[\p{Lo}\p{M}])[\u200c\u200d](?=[\p{Lo}\p{M}])|((?![\n\t ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800])`, "gv");

export function withUnseenShown(text: string): string {
  return text.replace(SIGNS, (seen, unseen?: string) => (unseen ? `\u27e8U+${unseen.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u27e9` : seen));
}
