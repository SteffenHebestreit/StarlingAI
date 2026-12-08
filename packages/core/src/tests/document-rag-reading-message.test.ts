import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnProgressFacts } from "../agent/turn-progress.js";

/**
 * Reading the attached files in can take a minute (session 71e3a090: 74 s, and the turn said
 * nothing for its first 97 s). Past READING_MESSAGE_DELAY_MS the person is told which files are
 * being read; a quick read-in says nothing.
 */
const ingest = vi.hoisted(() => ({ finish: () => {}, names: ["angebot-2027.pdf"] as string[], namingFails: false }));

vi.mock("../retrieval/document-rag.js", () => ({
  attachmentsToReadIn: () => {
    if (ingest.namingFails) throw new Error("no names");
    return ingest.names;
  },
  augmentTurnWithDocuments: () => new Promise((resolve) => {
    ingest.finish = () => resolve({ ingested: 1, failed: 0, contextBlock: "", retrievalUnavailable: false });
  }),
}));
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn(), subscribeToAudit: () => () => {} }));

const { prepareDocumentRag, READING_MESSAGE_DELAY_MS } = await import("../agent/turn-prepare.js");

function prepare(reportProgress: (facts: TurnProgressFacts) => void) {
  const session = { id: "s-reading", userId: undefined, identity: () => undefined, getWorkspacePath: () => "/w", addMessage: () => {} };
  return prepareDocumentRag({
    detectedDynamicGuidance: null as never,
    userMessage: "vergleiche die angebote",
    opts: { userAttachments: [{ filename: "angebot-2027.pdf", relativePath: "uploads/angebot-2027.pdf" }] } as never,
    session: session as never,
    reportProgress,
  });
}

afterEach(() => {
  vi.useRealTimers();
  ingest.names = ["angebot-2027.pdf"];
  ingest.namingFails = false;
});

describe("reading the attached files in", () => {
  it("tells the person which files it reads once that takes longer than the delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const told: TurnProgressFacts[] = [];
    const done = prepare((facts) => told.push(facts));
    await vi.advanceTimersByTimeAsync(READING_MESSAGE_DELAY_MS - 100);
    expect(told).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(told).toEqual([{ kind: "reading", files: ["angebot-2027.pdf"] }]);
    ingest.finish();
    expect((await done).documentsAttachedThisTurn).toBe(true);
  });

  it("says nothing when the files are read in quickly, or when there is nothing to read in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const told: TurnProgressFacts[] = [];
    const done = prepare((facts) => told.push(facts));
    await vi.advanceTimersByTimeAsync(1_000);
    ingest.finish();
    await done;
    await vi.advanceTimersByTimeAsync(READING_MESSAGE_DELAY_MS * 2);
    expect(told).toEqual([]);

    ingest.names = [];
    const none = prepare((facts) => told.push(facts));
    await vi.advanceTimersByTimeAsync(READING_MESSAGE_DELAY_MS * 2);
    ingest.finish();
    await none;
    expect(told).toEqual([]);
  });

  it("reads the files in all the same when naming them fails: the message never costs the turn its documents", async () => {
    ingest.namingFails = true;
    const told: TurnProgressFacts[] = [];
    const done = prepare((facts) => told.push(facts));
    await new Promise((resolve) => setTimeout(resolve, 10));
    ingest.finish();
    expect((await done).documentsAttachedThisTurn).toBe(true);
    expect(told).toEqual([]);
  });
});
