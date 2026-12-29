import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { combineWorkflowScores } from "../tools/workflow-catalog.js";

/** How near each scene's document is to the query, by the scene's name (the embedding's stand-in). */
const near = vi.hoisted(() => ({ byName: {} as Record<string, number> }));

vi.mock("../providers/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/index.js")>()),
  getEmbeddingProvider: () => ({
    embed: async (texts: string[]) => texts.map((text) => {
      const name = Object.keys(near.byName).find((candidate) => text.includes(`Workflow Name: ${candidate}`));
      const cosine = text.startsWith("Workflow query:") ? 1 : name ? near.byName[name]! : 0;
      return new Float32Array([cosine, Math.sqrt(1 - cosine * cosine)]);
    }),
  }),
}));

/**
 * search_workflows blends a keyword score and a semantic score per entry. Until 2026-12 an entry that
 * shared no word with the query kept its whole semantic score while one that shared a few was blended
 * down, so a matching word ranked an entry BELOW entries that matched none. The scores below are
 * observed ones: for a request to write somebody a status update, the scene for such updates had a
 * semantic score of 0.686 and a keyword score of 0.40, incident_response 0.704 and none. The old
 * blend gave them 0.614 and 0.704.
 */
describe("combineWorkflowScores (search_workflows)", () => {
  it("never ranks an entry that shares words with the query below one that shares none, at the same meaning", () => {
    for (const semantic of [0.3, 0.55, 0.8]) {
      expect(combineWorkflowScores(0.2, semantic, true)).toBeGreaterThan(combineWorkflowScores(0, semantic, true));
    }
  });

  it("ranks the status update first for the request observed, where the old blend put incident_response first", () => {
    const statusUpdate = combineWorkflowScores(0.40, 0.686, true);
    const incidentResponse = combineWorkflowScores(0, 0.704, true);
    expect(statusUpdate).toBeGreaterThan(incidentResponse);
  });

  it("still lets meaning outrank a few shared words", () => {
    expect(combineWorkflowScores(0, 0.8, true)).toBeGreaterThan(combineWorkflowScores(0.3, 0.6, true));
  });

  it("lets the keyword score decide alone without a semantic score, and discounts it when other entries have one", () => {
    expect(combineWorkflowScores(0.5, 0, false)).toBe(0.5);
    expect(combineWorkflowScores(0.5, 0, true)).toBeCloseTo(0.325);
    expect(combineWorkflowScores(0, 0, true)).toBe(0);
  });
});

describe("search_workflows: the ranking, and what may force a workflow", () => {
  let dir = "";

  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The matches of one search over `scenes` (name → description and nearness), and whether they force a run. */
  async function search(query: string, scenes: Record<string, { description: string; nearness: number }>, limit?: number) {
    dir = mkdtempSync(join(tmpdir(), "sai-workflow-blend-"));
    mkdirSync(join(dir, "workspace", ".starlingai"), { recursive: true });
    near.byName = Object.fromEntries(Object.entries(scenes).map(([name, scene]) => [name, scene.nearness]));
    writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
      workspacePath: join(dir, "workspace"),
      agents: { defaults: { model: { primary: "lmstudio/qwen", embeddingModel: "test-embedding" } } },
      orchestration: { routingEnglish: false },
      scenes: Object.fromEntries(Object.entries(scenes).map(([name, scene]) => [name, { description: scene.description, task: "Do it." }])),
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/workflow-catalog.js");
    const { extractWorkflowCatalogMatchesFromMetadata, shouldRequireWorkflowExecutionAfterSearch } = await import("../agent/workflow-catalog-routing.js");
    const result = await getTool("search_workflows")!.execute({ query, ...(limit ? { limit } : {}) }, { sessionId: "s-blend", workspacePath: join(dir, "workspace") });
    const matches = extractWorkflowCatalogMatchesFromMetadata(result.metadata);
    return { matches, forced: shouldRequireWorkflowExecutionAfterSearch(matches) };
  }

  // A few words of the request are in the first scene, none in the others.
  const QUERY = "image generation workflow";
  const DECK = { description: "Puts an image on each slide of a deck.", nearness: 0.62 };

  it("ranks the entry that shares a word first, and forces nothing where meaning alone does not set it apart", async () => {
    const { matches, forced } = await search(QUERY, {
      slide_pictures: DECK,
      deep_study: { description: "Reads sources in depth.", nearness: 0.63 },
      article: { description: "Writes an article.", nearness: 0.6 },
    });

    expect(matches[0]).toMatchObject({ name: "slide_pictures", matchedTerms: expect.arrayContaining(["image"]) });
    expect(matches[0]!.unrelatedScore).toBeCloseTo(0.63, 2);
    // In the ranking the next entry is far behind, by meaning it is not.
    expect(matches[0]!.score - matches[1]!.score).toBeGreaterThan(0.03);
    expect(forced).toBe(false);
  });

  it("forces nothing either when the limit cuts the unrelated entry from the list", async () => {
    const { matches, forced } = await search(QUERY, {
      slide_pictures: DECK,
      deep_study: { description: "Reads sources in depth.", nearness: 0.63 },
    }, 1);

    expect(matches.map((match) => match.name)).toEqual(["slide_pictures"]);
    expect(forced).toBe(false);
  });

  it("forces the entry that stands clear by meaning as well", async () => {
    const { matches, forced } = await search(QUERY, {
      slide_pictures: { ...DECK, nearness: 0.8 },
      deep_study: { description: "Reads sources in depth.", nearness: 0.5 },
    });

    expect(matches[0]!.name).toBe("slide_pictures");
    expect(forced).toBe(true);
  });
});
