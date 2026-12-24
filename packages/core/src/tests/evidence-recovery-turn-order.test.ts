import { describe, expect, it } from "vitest";
import { beginFactTurn, writeSharedFact } from "../swarm/memory.js";
import { formatSharedFactsForFinalSynthesis, getSharedFactsEvidenceForFinalSynthesis, sharedFindingsByTurn } from "../agent/evidence-recovery.js";

/**
 * The shared-facts backstops list the evidence for the answer to THIS question. Sorted by key
 * alone, a prior turn's facts came first and filled the budget — the facts-side twin of the
 * cross-turn deliverable replay.
 */
describe("shared-facts recovery — this turn's findings come first", () => {
  const sid = `turn-order-${Date.now()}`;

  it("ranks a current-turn key ahead of a prior-turn key that sorts before it", async () => {
    await writeSharedFact(sid, "a_prior_turn_finding", "The previous question was about the Alps: the highest road pass is at 2,770 m.");
    beginFactTurn(sid);
    await writeSharedFact(sid, "z_this_turn_finding", "The current question is about Bavaria: the beer garden opens at 11:00.");

    const evidence = (await getSharedFactsEvidenceForFinalSynthesis(sid))?.evidence ?? "";
    expect(evidence.indexOf("z_this_turn_finding")).toBeGreaterThanOrEqual(0);
    expect(evidence.indexOf("a_prior_turn_finding")).toBeGreaterThanOrEqual(0);
    expect(evidence.indexOf("z_this_turn_finding")).toBeLessThan(evidence.indexOf("a_prior_turn_finding"));

    const formatted = await formatSharedFactsForFinalSynthesis(sid);
    expect(formatted.indexOf("z_this_turn_finding")).toBeLessThan(formatted.indexOf("a_prior_turn_finding"));
  });

  it("tells this turn's findings from those of earlier questions", async () => {
    const own = `${sid}-split`;
    await writeSharedFact(own, "rate_first", "3,2 %: 780,00 € im Monat");
    await writeSharedFact(own, "rate_again", "erste Fassung");
    expect(await sharedFindingsByTurn(own)).toEqual({ thisTurn: ["- rate_again: erste Fassung", "- rate_first: 3,2 %: 780,00 € im Monat"], earlier: [] });
    beginFactTurn(own);
    // Nothing written yet: a turn that adds no finding still has the earlier ones, as earlier.
    expect(await sharedFindingsByTurn(own)).toEqual({ thisTurn: [], earlier: ["- rate_again: erste Fassung", "- rate_first: 3,2 %: 780,00 € im Monat"] });
    // A key written again belongs to the turn that wrote it last.
    await writeSharedFact(own, "rate_again", "3,9 %: 885,00 € im Monat");
    expect(await sharedFindingsByTurn(own)).toEqual({ thisTurn: ["- rate_again: 3,9 %: 885,00 € im Monat"], earlier: ["- rate_first: 3,2 %: 780,00 € im Monat"] });
    // One budget for both, this turn's first; the first line always fits, clipped.
    expect(await sharedFindingsByTurn(own, 45)).toEqual({ thisTurn: ["- rate_again: 3,9 %: 885,00 € im Monat"], earlier: [] });
    expect((await sharedFindingsByTurn(own, 20)).thisTurn).toEqual(["- rate_again: 3,9..."]);
    expect(await sharedFindingsByTurn(`${sid}-none`)).toEqual({ thisTurn: [], earlier: [] });
  });
});
