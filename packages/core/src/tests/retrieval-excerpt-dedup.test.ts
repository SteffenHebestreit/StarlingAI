import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildModelVisibleToolResult,
  retrievalEvidenceCeilingChars,
  retrievalEvidenceTurnBudget,
  type RetrievalEvidenceTally,
} from "../agent/tool-result-format.js";
import { getConfig } from "../config/loader.js";

/**
 * A SEARCH THE TURN REPEATS PAGES ON (session 7afef123, 2026-12-05).
 *
 * The user attached a long plan and asked for an analysis. Every search_documents call returned the
 * same top excerpts, and the turn's retrieval budget cut each to the head it had already shown: the
 * model searched again for the rest eleven times, saw the same 1,400 characters each time, and the
 * loop brake ended the turn. The frame now knows which excerpt it showed, and how much of it.
 */

// An invented boat-restoration log, in search_documents' own layout (tools/documents.ts).
const SECTION_A = `Hull. ${"The planks below the waterline were refastened with bronze screws and the seams paid with cotton and putty. ".repeat(12)}HULL-END`;
const SECTION_B = `Rigging. ${"The mast was unstepped, the spreaders rebuilt in ash and every shroud replaced with new wire. ".repeat(6)}RIGGING-END`;
const SECTION_C = `Engine. ${"The inboard was rebuilt with new rings, a fresh impeller and a cleaned heat exchanger. ".repeat(6)}ENGINE-END`;

interface Chunk { key: string; title: string; text: string }
const A: Chunk = { key: "doc-1:c1", title: "restoration-log.md", text: SECTION_A };
const B: Chunk = { key: "doc-1:c2", title: "restoration-log.md", text: SECTION_B };
const C: Chunk = { key: "doc-1:c3", title: "restoration-log.md", text: SECTION_C };

function searchResult(chunks: Chunk[]): { text: string; metadata: Record<string, unknown> } {
  const blocks = chunks.map((c, i) => `[${i + 1}] (${c.title}, score ${(0.9 - i / 10).toFixed(3)})\n${c.text.trim()}`);
  return {
    text: `Top ${chunks.length} excerpt(s):\n\n${blocks.join("\n\n---\n\n")}`,
    metadata: { hits: chunks.length, excerpts: chunks.map((c) => ({ key: c.key })) },
  };
}

const frame = (chunks: Chunk[], shown: RetrievalEvidenceTally) => {
  const { text, metadata } = searchResult(chunks);
  return buildModelVisibleToolResult("search_documents", text, metadata, { retrievalShown: shown });
};

let saved: { max: number; attached: number };
beforeEach(() => {
  const rag = getConfig().retrieval.documentRag;
  saved = { max: rag.maxContextChars, attached: rag.attachedTurnMaxContextChars };
  rag.maxContextChars = 6000;
  rag.attachedTurnMaxContextChars = 24_000;
});
afterEach(() => {
  const rag = getConfig().retrieval.documentRag;
  rag.maxContextChars = saved.max;
  rag.attachedTurnMaxContextChars = saved.attached;
});

describe("a search_documents result the turn has partly seen", () => {
  it("comes back unchanged when nothing of it was shown before and it fits", () => {
    const shown: RetrievalEvidenceTally = { chars: 0 };
    const { text } = searchResult([A, B]);
    expect(frame([A, B], shown)).toBe(text);
    expect(shown.excerpts?.get(A.key)).toBe(A.text.length);
    expect(shown.excerpts?.get(B.key)).toBe(B.text.length);
  });

  it("names an excerpt shown whole in one line and gives the room to the new one", () => {
    const shown: RetrievalEvidenceTally = { chars: 0 };
    frame([A, B], shown);
    const again = frame([A, B, C], shown);
    expect(again).toContain("[1] (restoration-log.md, score 0.900) — shown in full earlier in this turn; not repeated here.");
    expect(again).toContain("[2] (restoration-log.md, score 0.800) — shown in full earlier in this turn; not repeated here.");
    expect(again).not.toContain("HULL-END");
    expect(again).toContain("ENGINE-END");
  });

  const LONG: Chunk = { key: "doc-1:c9", title: "restoration-log.md", text: `Deck. ${"The teak deck was lifted, the subdeck dried out and sealed, and the planks relaid in new compound. ".repeat(34)}DECK-END` };

  it("pages through an excerpt the budget cut: the next search shows the rest, not the head again", () => {
    getConfig().retrieval.documentRag.maxContextChars = 3000;
    expect(LONG.text.length).toBeGreaterThan(3000);
    const shown: RetrievalEvidenceTally = { chars: 0 };
    const first = frame([LONG, B], shown);
    shown.chars += first.length;
    expect(first.length).toBeLessThanOrEqual(3000);
    expect(first).toContain("Deck. The teak");
    expect(first).not.toContain("DECK-END");
    const cut = /the remaining (\d+) characters of this excerpt are not shown; searching for the same passage again shows them\./.exec(first);
    expect(cut).not.toBeNull();
    expect(first).toContain("excerpt 2 of this result is not shown.");
    const seenFirst = shown.excerpts!.get(LONG.key)!;
    expect(seenFirst).toBeGreaterThan(0);
    expect(seenFirst).toBeLessThan(LONG.text.length);
    expect(Number(cut![1])).toBe(LONG.text.length - seenFirst);

    // The budget is spent; at the floor of a quarter each repeat still moves on, to the end.
    const views: number[] = [seenFirst];
    for (let i = 0; i < 12 && shown.excerpts!.get(LONG.key)! < LONG.text.length; i++) {
      const next = frame([LONG], shown);
      shown.chars += next.length;
      expect(next.length).toBeLessThanOrEqual(750);
      expect(next).toContain(`[Continued: the first ${views[views.length - 1]} characters of this excerpt were shown earlier in this turn.]`);
      expect(next).not.toContain("Deck. The teak");
      views.push(shown.excerpts!.get(LONG.key)!);
      expect(views[views.length - 1]).toBeGreaterThan(views[views.length - 2]!);
    }
    expect(shown.excerpts!.get(LONG.key)).toBe(LONG.text.length);
    expect(frame([LONG], shown)).toContain("— shown in full earlier in this turn; not repeated here.");
  });

  it("says nothing new fits rather than showing a seen head again when the room left is too small", () => {
    getConfig().retrieval.documentRag.maxContextChars = 1200;
    const shown: RetrievalEvidenceTally = { chars: 0 };
    const first = frame([LONG], shown);
    shown.chars += first.length;
    // A quarter of 1,200 holds no continuation with its header and its cut line.
    const again = frame([LONG], shown);
    expect(again).not.toContain("Deck. The teak");
    expect(again).toBe("Top 1 excerpt(s):\n\n[Cut to fit the context budget: the turn's retrieval budget is used up, so this result's excerpt is not shown; what the turn has shown of them is in its earlier results.]");
  });

  it("knows the excerpts the turn started with in its [DOCUMENT CONTEXT]", () => {
    const shown: RetrievalEvidenceTally = { chars: 0, excerpts: new Map([[A.key, A.text.length]]) };
    const visible = frame([A, B], shown);
    expect(visible).toContain("— shown in full earlier in this turn; not repeated here.");
    expect(visible).not.toContain("HULL-END");
    expect(visible).toContain("RIGGING-END");
  });

  it("is cut like any retrieval result when its metadata names no excerpts", () => {
    getConfig().retrieval.documentRag.maxContextChars = 1200;
    const shown: RetrievalEvidenceTally = { chars: 0, excerpts: new Map([[A.key, A.text.length]]) };
    const { text } = searchResult([A, B]);
    const visible = buildModelVisibleToolResult("search_documents", text, { hits: 2 }, { retrievalShown: shown });
    expect(visible).toContain("Hull. The planks");
    expect(visible).toMatch(/\[Cut to fit the context budget: the remaining \d+ characters of this result are not shown\.\]$/);
  });

  it("holds to the turn's own budget when the tally carries one", () => {
    getConfig().retrieval.documentRag.maxContextChars = 1200;
    const { text } = searchResult([A, B, C]);
    expect(text.length).toBeGreaterThan(1200);
    const attachedTurn: RetrievalEvidenceTally = { chars: 0, budget: retrievalEvidenceTurnBudget(true)! };
    expect(frame([A, B, C], attachedTurn)).toBe(text);
    const ordinaryTurn: RetrievalEvidenceTally = { chars: 0 };
    expect(frame([A, B, C], ordinaryTurn).length).toBeLessThanOrEqual(1200);
  });
});

describe("the retrieval budget of a turn with an attachment", () => {
  it("is retrieval.documentRag.attachedTurnMaxContextChars, never below the ordinary budget", () => {
    expect(retrievalEvidenceTurnBudget(false)).toBeUndefined();
    expect(retrievalEvidenceTurnBudget(true)).toBe(24_000);
    getConfig().retrieval.documentRag.maxContextChars = 30_000;
    expect(retrievalEvidenceTurnBudget(true)).toBe(30_000);
  });

  it("sets the ceiling the history snippet holds one result to", () => {
    expect(retrievalEvidenceCeilingChars()).toBe(24_000);
  });
});
