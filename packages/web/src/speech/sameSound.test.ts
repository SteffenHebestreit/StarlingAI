import { describe, expect, it } from "vitest";
import { secondsInto, type Sound } from "./sameSound";
import { noise, voice } from "./sound.fixture";

const quiet = (seconds: number, rate: number, level = 0): Sound => ({ samples: new Float32Array(Math.round(seconds * rate)).fill(level), rate });

describe("where one microphone's sound lies in another's", () => {
  it.each([16_000, 44_100, 48_000])("finds it at %d samples a second, however loud it is", (rate) => {
    const long = { samples: voice(1, 16_000), rate: 16_000 };
    for (const place of [0, 0.123, 0.7]) {
      const short = { samples: voice(0.3, rate, place).map((sample) => sample * 0.2 + 0.2), rate };
      expect(secondsInto(long, short)).toBeCloseTo(place, 3);
    }
  });

  it("finds it in a noise that each of them hears for itself", () => {
    const [one, other] = [noise(1, 16_000, 7, 0.4), noise(0.3, 16_000, 99, 0.4)];
    const long = { samples: voice(1, 16_000).map((sample, at) => sample + one[at]!), rate: 16_000 };
    const short = { samples: voice(0.3, 16_000, 0.4).map((sample, at) => sample + other[at]!), rate: 16_000 };
    expect(secondsInto(long, short)).toBeCloseTo(0.4, 3);
  });

  it("does not find what is not in there, nor anything in silence", () => {
    const long = { samples: voice(1, 16_000), rate: 16_000 };
    expect(secondsInto(long, { samples: voice(0.3, 16_000, 5), rate: 16_000 })).toBeUndefined();
    expect(secondsInto(long, { samples: noise(0.3, 16_000, 3, 0.2), rate: 16_000 })).toBeUndefined();
    for (const level of [0, 0.1, 0.3, 0.7]) {
      expect(secondsInto(long, quiet(0.3, 48_000, level))).toBeUndefined();
      expect(secondsInto(quiet(1, 16_000, level), quiet(0.3, 48_000, level))).toBeUndefined();
    }
    expect(secondsInto({ samples: voice(0.2, 16_000), rate: 16_000 }, { samples: voice(0.3, 16_000), rate: 16_000 }), "shorter than what is looked for").toBeUndefined();
  });
});
