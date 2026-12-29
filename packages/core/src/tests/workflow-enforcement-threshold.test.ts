import { describe, expect, it } from "vitest";
import { shouldRequireWorkflowExecutionAfterSearch } from "../agent/runtime.js";
import { mergeWorkflowCatalogMatches, type WorkflowCatalogMatch } from "../agent/workflow-catalog-routing.js";

type Match = WorkflowCatalogMatch;
const m = (score: number, matchedTerms: string[]): Match => ({ name: "x", workflowType: "job", score, matchedTerms });

describe("shouldRequireWorkflowExecutionAfterSearch", () => {
  it("does NOT force workflow execution on a weak/incidental match", () => {
    // Regression: an unrelated database_analysis job scored 0.245 on two generic
    // terms ("inspection","analysis") and used to hard-force run_workflow,
    // deadlocking a 'research this repo' turn into an empty answer.
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.245, ["inspection", "analysis"])])).toBe(false);
    // Three generic terms but still a weak score must also not force it.
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.245, ["inspection", "analysis", "data"])])).toBe(false);
  });

  it("forces workflow execution on a genuinely strong match", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.5, ["a"])])).toBe(true);
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.72, ["audit"])])).toBe(true);
  });

  it("forces execution on 3+ matched terms backed by a non-trivial score", () => {
    // Preserves existing behavior: a 0.33 score with 3 matched terms still fires.
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.33, ["paper", "protocol", "mcp"])])).toBe(true);
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.34, ["paper", "mcp", "a2a"])])).toBe(true);
  });

  it("returns false for no matches", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([])).toBe(false);
  });

  it("does NOT force on pure-semantic match below the strong-semantic threshold", () => {
    // Regression: session b15e2099 (2026-05-28) had apply_jobs (a freelance
    // application scene) score 0.65 against an unrelated "create a CPSA-F
    // learning website" request — pure semantic, zero keyword overlap. The
    // old 0.5 floor forced run_workflow and burned 12 min of browser
    // automation on the wrong workflow. With no keyword overlap, require
    // a much higher semantic score (0.78+) before forcing.
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.65, [])])).toBe(false);
  });

  it("does not force a match barely above workflows that share no word with the request", () => {
    // The lab: "ComfyUI image generation workflow" forced deck_images and the turn fetched stock photos.
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.56, ["image", "workflow"]), m(0.5537, []), m(0.551, [])])).toBe(false);
  });

  it("still forces a match that stands clear of the unrelated ones", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.62, ["image", "workflow"]), m(0.55, [])])).toBe(true);
  });

  it("still forces when the close runners-up share words with the request, as sibling workflows do", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.62, ["deck", "slides"]), m(0.6, ["deck"]), m(0.59, ["deck", "sources"])])).toBe(true);
  });

  it("looks past close siblings to the first unrelated match", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.56, ["deck"]), m(0.555, ["deck"]), m(0.55, [])])).toBe(false);
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.74, [])])).toBe(false);
  });

  it("still forces on a strong pure-semantic match", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([m(0.82, [])])).toBe(true);
  });

  // `score` ranks, and blends an entry that shares no word down to three quarters of its meaning.
  it("judges by meaning, not by the ranking score that was blended down", () => {
    const byMeaning = (semanticScore: number): Match => ({ ...m(semanticScore * 0.75, []), semanticScore });
    expect(shouldRequireWorkflowExecutionAfterSearch([byMeaning(0.82)])).toBe(true);
    expect(shouldRequireWorkflowExecutionAfterSearch([byMeaning(0.74)])).toBe(false);
    // The unrelated entry is at 0.41 in the ranking and at 0.55 by meaning: no margin to speak of.
    expect(shouldRequireWorkflowExecutionAfterSearch([{ ...m(0.56, ["image", "workflow"]), unrelatedScore: 0.5537 }, byMeaning(0.5537)])).toBe(false);
    expect(shouldRequireWorkflowExecutionAfterSearch([{ ...m(0.62, ["image", "workflow"]), unrelatedScore: 0.55 }, byMeaning(0.55)])).toBe(true);
  });

  it("knows the nearest unrelated entry when the list was cut above it", () => {
    expect(shouldRequireWorkflowExecutionAfterSearch([{ ...m(0.56, ["deck"]), unrelatedScore: 0.55 }, m(0.555, ["deck"])])).toBe(false);
  });

  it("keeps the scores of one search together when two are merged", () => {
    const weak = { ...m(0.4, ["deck"]), semanticScore: 0.5, unrelatedScore: 0.55 };
    const strong = { ...m(0.62, ["slides"]), semanticScore: 0.7, unrelatedScore: 0.5 };
    for (const groups of [[[weak], [strong]], [[strong], [weak]]]) {
      expect(mergeWorkflowCatalogMatches(...groups)).toEqual([{ ...strong, matchedTerms: expect.arrayContaining(["deck", "slides"]) }]);
    }
  });

  // A run_workflow with a name that does not exist adds the nearest entries by their words, without a score by meaning.
  it("keeps the nearest unrelated entry of the search when a match by words alone is stronger", () => {
    const searched = { ...m(0.575, ["deck"]), semanticScore: 0.6, unrelatedScore: 0.64 };
    const unrelated: Match = { ...m(0.48, []), name: "other", semanticScore: 0.64 };
    const byName = m(0.62, ["deck", "images"]);
    for (const groups of [[[searched, unrelated], [byName]], [[byName], [searched, unrelated]]]) {
      const merged = mergeWorkflowCatalogMatches(...groups);
      expect(merged[0]).toMatchObject({ score: 0.62, unrelatedScore: 0.64 });
      expect(shouldRequireWorkflowExecutionAfterSearch(merged)).toBe(false);
    }
    expect(shouldRequireWorkflowExecutionAfterSearch([byName, unrelated])).toBe(false);
  });
});
