import { afterAll, beforeAll, expect, it, vi } from "vitest";

type Processor = { port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (piece: Float32Array, moved: ArrayBuffer[]) => void }; process(inputs: Float32Array[][]): boolean };
let Microphone!: new (options: { processorOptions: { length: number } }) => Processor;
let given: Float32Array[] = [];

beforeAll(async () => {
  vi.stubGlobal("AudioWorkletProcessor", class {
    // What is handed over is no longer this side's, as in a browser.
    port = { onmessage: null, postMessage: (piece: Float32Array, moved: ArrayBuffer[]) => { given.push(structuredClone(piece, { transfer: moved })); } };
  });
  vi.stubGlobal("registerProcessor", (name: string, processor: typeof Microphone) => { expect(name).toBe("microphone"); Microphone = processor; });
  await import("./microphoneWorklet");
});
afterAll(() => { vi.unstubAllGlobals(); });

it("hands over everything the microphone hears, in pieces of the length that was asked for", () => {
  given = [];
  const microphone = new Microphone({ processorOptions: { length: 512 } });
  const quantum = (first: number) => Float32Array.from({ length: 128 }, (_, at) => first + at);
  for (let at = 0; at < 9; at += 1) {
    expect(microphone.process([[quantum(at * 128)]])).toBe(true);
    // Before it has a stream, and between two, there is no input.
    expect(microphone.process([[]])).toBe(true);
  }
  expect(given.map(({ length }) => length)).toEqual([512, 512]);
  expect(given.flatMap((piece) => [...piece])).toEqual(Array.from({ length: 1_024 }, (_, at) => at));
});

it("ends when it is told that the microphone is closed", () => {
  const microphone = new Microphone({ processorOptions: { length: 512 } });
  microphone.port.onmessage!({ data: "close" });
  expect(microphone.process([[new Float32Array(128)]])).toBe(false);
});
