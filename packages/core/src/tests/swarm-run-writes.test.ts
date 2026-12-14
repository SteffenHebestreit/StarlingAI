import { beforeEach, describe, expect, it } from "vitest";

/**
 * A DROPPED RUN TAKES BACK WHAT IT SHARED (swarm/run-writes.ts, swarm/memory.ts).
 *
 * A fan-out member runs as its own writer. When the user's message drops it, the shared facts and
 * partial results it wrote are rolled back, and what it still writes is not written, so the agents
 * that run next, the answer and its QA read only what the kept work found. These pin the rules of
 * that roll-back: what it restores, what it leaves alone, and the writes that race it.
 */
const memory = await import("../swarm/memory.js");
const { filesWrittenBy, recordRunFile, resetRunWritesForTests, runAsWriter } = await import("../swarm/run-writes.js");

const SESSION = "run-writes-session";

describe("a dropped run's shared writes", () => {
  beforeEach(async () => {
    await memory.resetSharedMemoryForTests();
  });

  it("are rolled back to what they replaced, with a nested run's writes going with the outer run", async () => {
    await memory.writeSharedFact(SESSION, "nordlicht_station", "north mast");
    await runAsWriter("outer", async () => {
      await memory.writeSharedFact(SESSION, "nordlicht_station", "south mast");
      await runAsWriter("inner", async () => {
        await memory.writeSharedFact(SESSION, "series_b_mean", "17.2");
        await memory.appendPartialResult({ sessionId: SESSION, taskId: "b", agentName: "researcher", content: "SERIES-B partial", ts: "1" });
      });
    });
    // Outside every run: not the dropped run's, so not rolled back.
    await memory.writeSharedFact(SESSION, "series_a_mean", "41.0");

    await memory.discardRunWrites("outer");

    expect(await memory.readAllFacts(SESSION)).toEqual({ nordlicht_station: "north mast", series_a_mean: "41.0" });
    expect(await memory.readPartialResults(SESSION)).toEqual([]);
  });

  it("leave a key alone that kept work wrote again since", async () => {
    await runAsWriter("dropped", () => memory.writeSharedFact(SESSION, "nordlicht_station", "south mast"));
    await runAsWriter("kept", () => memory.writeSharedFact(SESSION, "nordlicht_station", "east mast"));

    await memory.discardRunWrites("dropped");

    expect(await memory.readSharedFact(SESSION, "nordlicht_station")).toBe("east mast");
  });

  it("are not made once the run is dropped, nor kept when the drop lands while one is on its way", async () => {
    await runAsWriter("dropped", async () => {
      // Started, then dropped before it lands: the roll-back has nothing recorded yet.
      const onItsWay = memory.writeSharedFact(SESSION, "series_b_mean", "17.2");
      void memory.discardRunWrites("dropped");
      await onItsWay;
      await memory.writeSharedFact(SESSION, "series_b_note", "cut off");
    });

    expect(await memory.readAllFacts(SESSION)).toEqual({});
  });

  it("are never visible once the run is dropped, not even for a moment", async () => {
    await memory.discardRunWrites("dropped");
    const seen: string[] = [];
    await runAsWriter("dropped", async () => {
      const late = Promise.all([
        memory.writeSharedFact(SESSION, "series_b_note", "cut off"),
        memory.appendPartialResult({ sessionId: SESSION, taskId: "b", agentName: "researcher", content: "SERIES-B cut off", ts: "2" }),
      ]);
      // Readers started at every tick while the run tries to write: one lands on each moment of it.
      const reads: Array<Promise<string[]>> = [];
      for (let tick = 0; tick < 60; tick++) {
        reads.push(memory.readAllFacts(SESSION).then(Object.keys));
        reads.push(memory.readPartialResults(SESSION).then((results) => results.map((result) => result.content)));
        await Promise.resolve();
      }
      await late;
      seen.push(...(await Promise.all(reads)).flat());
    });
    expect(seen).toEqual([]);
  });

  it("are gone for a read that starts while the roll-back is under way", async () => {
    await runAsWriter("dropped", () => memory.writeSharedFact(SESSION, "series_b_mean", "17.2"));
    void memory.discardRunWrites("dropped");
    expect(await memory.readAllFacts(SESSION)).toEqual({});
  });

  it("take a key the run wrote first out of this turn's keys, and keep one written earlier in the turn", async () => {
    memory.beginFactTurn(SESSION);
    await memory.writeSharedFact(SESSION, "nordlicht_station", "north mast");
    await runAsWriter("dropped", async () => {
      await memory.writeSharedFact(SESSION, "nordlicht_station", "south mast");
      await memory.writeSharedFact(SESSION, "series_b_mean", "17.2");
    });

    await memory.discardRunWrites("dropped");

    // The delegation reuse trusts this turn's keys as evidence gathered for this request.
    expect([...memory.currentTurnFactKeys(SESSION)]).toEqual(["nordlicht_station"]);
  });
});

describe("a run's files", () => {
  beforeEach(() => resetRunWritesForTests());

  it("are named once each, in the order first written, for the run and every run it works inside", async () => {
    await runAsWriter("outer", async () => {
      recordRunFile("texts/moosbank.md");
      // The inner run's files are the outer run's too.
      await runAsWriter("inner", async () => {
        recordRunFile("series/b.csv");
        recordRunFile("texts/moosbank.md");
        recordRunFile("series/b.csv");
      });
    });
    // Outside every run: nobody's.
    recordRunFile("texts/unowned.md");

    expect(filesWrittenBy("outer")).toEqual(["texts/moosbank.md", "series/b.csv"]);
    expect(filesWrittenBy("inner")).toEqual(["series/b.csv", "texts/moosbank.md"]);
    expect(filesWrittenBy("nobody")).toEqual([]);
  });

  it("are still named after the run's shared writes are rolled back", async () => {
    await runAsWriter("dropped", async () => {
      await memory.writeSharedFact(SESSION, "series_b_mean", "17.2");
      recordRunFile("series/b.csv");
    });
    await memory.discardRunWrites("dropped");
    expect(filesWrittenBy("dropped")).toEqual(["series/b.csv"]);
  });
});
