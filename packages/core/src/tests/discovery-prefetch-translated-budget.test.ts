import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A REQUEST THE CATALOG SEARCH TRANSLATES FIRST GETS THE LONGER CAPSULE CAP.
 *
 * The capsule's search waits for the request in English (agent/routing-english.ts). Under one 2.5 s
 * cap, 23 of 76 German lab requests of 300 to 500 characters lost their capsule to a slow
 * translation, and the orchestrator then routed a Word file to coder (2026-12-07). Here the real
 * prefetch start (turn-setup.ts) and the real rendering run against a translation model that
 * takes as long as each case says; only the catalog search behind the rendering is stubbed.
 */
const model = vi.hoisted(() => ({ delayMs: 0 }));
const search = vi.hoisted(() => ({ delayMs: 0, queries: [] as string[] }));

const GERMAN = "Erstelle ein Word-Dokument mit einer Überschrift, fünf nummerierten Regeln für die Werkstatt und einer Tabelle darunter.";
const ENGLISH = "Create a Word document with a heading, five numbered workshop rules and a table below them.";

vi.mock("../providers/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../providers/index.js")>();
  const provider = {
    complete: async () => {
      await new Promise((resolve) => setTimeout(resolve, model.delayMs));
      return { content: ENGLISH };
    },
  };
  return { ...actual, getChatProviderForTier: (tier: string) => (tier === "translation" ? provider : null) };
});
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn(), subscribeToAudit: () => () => {} }));
// The capsule's search as the real one runs it: the request in English first, then the catalog.
vi.mock("../agent/discovery-prefetch.js", () => ({
  formatDiscoveryCapsule: () => "",
  prefetchCapabilityCandidates: async (query: string) => {
    const { routingEnglish } = await import("../agent/routing-english.js");
    const english = await routingEnglish(query);
    search.queries.push(english.text);
    await new Promise((resolve) => setTimeout(resolve, search.delayMs));
    return "[CAPABILITY CANDIDATES]\n- content_writer [high]";
  },
}));

const tempDirs: string[] = [];

async function load() {
  const dir = mkdtempSync(join(tmpdir(), "sai-prefetch-translated-budget-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents: { defaults: { model: { primary: "mock-model" } } },
    orchestration: { discoveryPrefetch: true, routingEnglish: true },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  await (await import("../agent/text-language.js")).warmTextLanguageDetector();
  const [turnSetup, routingEnglish] = await Promise.all([import("../agent/turn-setup.js"), import("../agent/routing-english.js")]);
  return { turnSetup, routingEnglish };
}

/** The capsule for `message` as a turn starts it (the request primed first), and how long it took. */
async function capsuleFor(message: string, caps: { budgetMs: number; translatedBudgetMs: number }) {
  const { turnSetup, routingEnglish } = await load();
  routingEnglish.primeRoutingEnglish(message);
  const startedAt = Date.now();
  const capsule = await turnSetup.startDiscoveryPrefetch({ userMessage: message, sessionId: "s-budget", ...caps }).capsule();
  return { capsule, ms: Date.now() - startedAt };
}

afterEach(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  model.delayMs = 0;
  search.delayMs = 0;
  search.queries = [];
});

describe("the discovery capsule's cap", () => {
  it("waits past the short cap for a request whose translation is slow, and searches it in English", async () => {
    model.delayMs = 200;
    const { capsule, ms } = await capsuleFor(GERMAN, { budgetMs: 50, translatedBudgetMs: 1_500 });
    expect(capsule).toContain("content_writer");
    expect(ms).toBeGreaterThanOrEqual(190);
    expect(search.queries).toEqual([ENGLISH]);
  });

  it("still drops the capsule at the longer cap", async () => {
    model.delayMs = 2_000;
    const { capsule, ms } = await capsuleFor(GERMAN, { budgetMs: 50, translatedBudgetMs: 300 });
    expect(capsule).toBe("");
    expect(ms).toBeLessThan(1_500);
  });

  it("keeps the short cap for a request in English, which waits on no model", async () => {
    search.delayMs = 300;
    const { capsule, ms } = await capsuleFor(ENGLISH, { budgetMs: 50, translatedBudgetMs: 1_500 });
    expect(capsule).toBe("");
    expect(ms).toBeLessThan(250);
  });

  it("uses a capsule that came after the cap while the turn was still busy before its first prompt", async () => {
    // Session 71e3a090: an attachment's retrieval held the turn for 74 s, and a capsule dropped at
    // the cap was one the first prompt would have waited for anyway.
    search.delayMs = 300;
    const { turnSetup } = await load();
    const prefetch = turnSetup.startDiscoveryPrefetch({ userMessage: ENGLISH, sessionId: "s-busy", budgetMs: 50, translatedBudgetMs: 1_500 });
    await new Promise((resolve) => setTimeout(resolve, 450));
    const askedAt = Date.now();
    expect(await prefetch.capsule()).toContain("content_writer");
    expect(Date.now() - askedAt).toBeLessThan(100);
  });

  it("gives up at once when the first prompt asks after the cap and the capsule is still out", async () => {
    search.delayMs = 2_000;
    const { turnSetup } = await load();
    const prefetch = turnSetup.startDiscoveryPrefetch({ userMessage: ENGLISH, sessionId: "s-stalled", budgetMs: 50, translatedBudgetMs: 1_500 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const askedAt = Date.now();
    expect(await prefetch.capsule()).toBe("");
    expect(Date.now() - askedAt).toBeLessThan(100);
  });

  it("is 2.5 s, and 4.5 s for a translated request: past every late capsule the lab measured (2.52 to 3.97 s)", async () => {
    const { turnSetup } = await load();
    expect(turnSetup.DISCOVERY_PREFETCH_BUDGET_MS).toBe(2_500);
    expect(turnSetup.DISCOVERY_PREFETCH_TRANSLATED_BUDGET_MS).toBe(4_500);
    const bench = await import("../agent/pre-router-bench.js");
    expect([bench.DISCOVERY_PREFETCH_BUDGET_MS, bench.DISCOVERY_PREFETCH_TRANSLATED_BUDGET_MS])
      .toEqual([turnSetup.DISCOVERY_PREFETCH_BUDGET_MS, turnSetup.DISCOVERY_PREFETCH_TRANSLATED_BUDGET_MS]);
  });
});
