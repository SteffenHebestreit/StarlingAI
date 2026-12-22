import { describe, expect, it } from "vitest";
import { transcriptConfidence } from "../multimodal/transcript-confidence.js";

describe("transcriptConfidence", () => {
  it("is the exponential of the mean log probability, a segment weighing as much as it is long", () => {
    expect(transcriptConfidence([{ start: 0, end: 2, avg_logprob: -0.2 }])).toBeCloseTo(Math.exp(-0.2), 10);
    // Nine clear seconds and a doubtful one: (9 * -0.1 + 1 * -2) / 10. Unweighted it would be -1.05.
    expect(transcriptConfidence([
      { start: 0, end: 9, avg_logprob: -0.1 },
      { start: 9, end: 10, avg_logprob: -2 },
    ])).toBeCloseTo(Math.exp(-0.29), 10);
  });

  it("gives a segment without a length no weight beside those that have one", () => {
    const clear = { start: 0, end: 10, avg_logprob: -0.1 };
    for (const stray of [{ start: 10, end: 10 }, { start: 10, end: 9.5 }, {}]) {
      expect(transcriptConfidence([clear, { ...stray, avg_logprob: -3 }])).toBeCloseTo(Math.exp(-0.1), 10);
      expect(transcriptConfidence([{ ...stray, avg_logprob: -3 }, clear])).toBeCloseTo(Math.exp(-0.1), 10);
    }
  });

  it("weighs segments the same when none of them has a length", () => {
    expect(transcriptConfidence([{ start: 0, end: 0, avg_logprob: -0.4 }])).toBeCloseTo(Math.exp(-0.4), 10);
    expect(transcriptConfidence([{ start: 0, end: 0, avg_logprob: -0.1 }, { avg_logprob: -0.5 }])).toBeCloseTo(Math.exp(-0.3), 10);
  });

  it("reads the segments that carry a number, and stays within 0 and 1", () => {
    expect(transcriptConfidence([{ start: 0, end: 1, text: "ja" }, { start: 1, end: 2, avg_logprob: -0.3 }])).toBeCloseTo(Math.exp(-0.3), 10);
    expect(transcriptConfidence([{ start: 0, end: 1, avg_logprob: 0.4 }])).toBe(1);
    expect(transcriptConfidence([{ start: 0, end: 1, avg_logprob: -2000 }])).toBe(0);
  });

  it("is 0 for words that last longer than a short sound did", () => {
    const words = [{ start: 0, end: 2.6, avg_logprob: -0.7 }];
    expect(transcriptConfidence(words, 0.5)).toBe(0);
    // Speech is padded too, by up to a second and a half.
    expect(transcriptConfidence(words, 0.6)).toBeCloseTo(Math.exp(-0.7), 10);
    expect(transcriptConfidence([{ start: 0, end: 12.5, avg_logprob: -0.2 }], 10)).toBe(0);
    expect(transcriptConfidence([{ start: 0, end: 12.6, avg_logprob: -0.2 }], 10.1)).toBeCloseTo(Math.exp(-0.2), 10);
    // A length of 0 is one the service does not know.
    expect(transcriptConfidence(words, 0)).toBeCloseTo(Math.exp(-0.7), 10);
  });

  it("is absent when nothing carries a number", () => {
    for (const segments of [undefined, null, "text", {}, [], ["ja"], [null], [{ text: "ja" }], [{ avg_logprob: "-0.2" }], [{ avg_logprob: Number.NaN }]]) {
      expect(transcriptConfidence(segments)).toBeUndefined();
    }
  });
});
