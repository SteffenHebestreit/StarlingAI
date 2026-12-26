import { afterEach, describe, expect, it, vi } from "vitest";
import { SpeechPlayer, type FallbackVoice, type PlayOptions, type SpeechActivity, type SpeechSink, type SpeechTiming } from "./speechPlayer";
import { spokenLength } from "./spokenForm";
import { SpeechStream } from "./speechStream";

afterEach(() => { vi.useRealTimers(); });

/** A clip's text travels in the Blob, so the sink can say what it played. */
const clip = (text: string) => new Blob([text]);

interface Pending { text: string; signal: AbortSignal; resolve: () => void; reject: (error: Error) => void }

/** Synthesis the test finishes by hand; records every request. */
function manualSynth() {
  const requests: Pending[] = [];
  const synthesize = (text: string, _language: string, signal: AbortSignal) => new Promise<Blob>((resolve, reject) => {
    const entry: Pending = { text, signal, resolve: () => resolve(clip(text)), reject };
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    requests.push(entry);
  });
  return { requests, synthesize };
}

/** Synthesis that answers at once (or fails for the texts named). */
function instantSynth(failFor: string[] = []) {
  const requests: string[] = [];
  const synthesize = async (text: string) => {
    requests.push(text);
    if (failFor.some((part) => text.includes(part))) throw new Error("synthesis failed");
    return clip(text);
  };
  return { requests, synthesize };
}

/** A sink that plays until the test ends the clip, or at once with `instant`. */
function recordingSink(instant = true) {
  const played: string[] = [];
  const playing: Array<{ text: string; end: () => void; signal: AbortSignal }> = [];
  const controls: string[] = [];
  /** How much of the clip playing has been heard. */
  const state = { played: 0 };
  const sink: SpeechSink = {
    pause: () => { controls.push("pause"); },
    resume: () => { controls.push("resume"); },
    played: () => state.played,
    async play(audio, signal) {
      const text = await (audio as Blob).text();
      played.push(text);
      if (instant) return;
      await new Promise<void>((resolve) => {
        playing.push({ text, end: resolve, signal });
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  return { sink, played, playing, controls, state };
}

function fallbackVoice() {
  const spoken: string[] = [];
  const voice: FallbackVoice = {
    available: () => true,
    speak: async (text) => { spoken.push(text); },
    pause: () => undefined,
    resume: () => undefined,
    played: () => 0,
  };
  return { voice, spoken };
}

/** Lets every promise chain that can move, move (a Blob is read across a few turns). */
async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const LONG = `Der erste Satz ist hier. ${["zweite", "dritte", "vierte", "fünfte", "sechste", "siebte", "achte", "neunte"]
  .map((which) => `Danach kommt der ${which} und längere Satz mit etwas mehr Inhalt darin.`).join(" ")}`;

describe("SpeechPlayer", () => {
  it("synthesises the next pieces while the first one plays", async () => {
    const synth = manualSynth();
    const out = recordingSink(false);
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true, lookahead: 1 });
    const outcome = player.speak({ text: LONG, language: "de", priority: "reply" });
    await flush();
    expect(synth.requests.map((request) => request.text)).toEqual(["Der erste Satz ist hier."]);
    synth.requests[0]!.resolve();
    await flush();
    expect(out.playing[0]?.text).toBe("Der erste Satz ist hier.");
    // While the first plays, the second is asked for; the third is not its turn yet.
    expect(synth.requests).toHaveLength(2);
    for (let index = 1; index < 10; index += 1) {
      synth.requests[index]?.resolve();
      out.playing[index - 1]?.end();
      await flush();
    }
    for (const request of synth.requests) request.resolve();
    for (const playing of out.playing) playing.end();
    await flush();
    out.playing.forEach((playing) => playing.end());
    await expect(outcome).resolves.toBe("done");
    expect(out.played.join(" ").replace(/\s+/g, "")).toBe(LONG.replace(/\s+/g, ""));
    expect(player.current).toBeNull();
  });

  it("asks for a piece once the one before it has begun to arrive: sent together, a later one may get there first", async () => {
    const synth = manualSynth();
    const out = recordingSink(false);
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true, lookahead: 2 });
    const outcome = player.speak({ text: LONG, language: "de", priority: "reply" });
    await flush();
    expect(synth.requests).toHaveLength(1);
    synth.requests[0]!.resolve();
    await flush();
    expect(synth.requests).toHaveLength(2);
    // Not held up by the piece that plays, only by the one before it.
    synth.requests[1]!.resolve();
    await flush();
    expect(synth.requests).toHaveLength(3);
    synth.requests[2]!.resolve();
    await flush();
    expect(out.playing).toHaveLength(1);
    expect(synth.requests).toHaveLength(3);
    out.playing[0]!.end();
    await flush();
    expect(synth.requests).toHaveLength(4);
    player.stop();
    await expect(outcome).resolves.toBe("stopped");
  });

  it("drops a line while the answer plays, and the answer replaces a line", async () => {
    const synth = instantSynth();
    const out = recordingSink(false);
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
    const progress = player.speak({ text: "Ich suche gerade.", language: "de", priority: "progress" });
    await flush();
    expect(player.current?.priority).toBe("progress");
    const reply = player.speak({ text: "Die Antwort.", language: "de", priority: "reply" });
    await expect(progress).resolves.toBe("stopped");
    await flush();
    expect(player.current?.priority).toBe("reply");
    await expect(player.speak({ text: "Noch dran.", language: "de", priority: "progress" })).resolves.toBe("dropped");
    out.playing.at(-1)!.end();
    await expect(reply).resolves.toBe("done");
    expect(out.played).toEqual(["Ich suche gerade.", "Die Antwort."]);
  });

  it("stops at once: the clip, the syntheses under way, and the state", async () => {
    const synth = manualSynth();
    const out = recordingSink(false);
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
    const states: Array<string | null> = [];
    player.onChange((activity) => states.push(activity ? activity.priority : null));
    const outcome = player.speak({ text: LONG, language: "de", priority: "reply" });
    await flush();
    synth.requests[0]!.resolve();
    await flush();
    player.stop();
    await expect(outcome).resolves.toBe("stopped");
    expect(out.playing[0]!.signal.aborted).toBe(true);
    expect(synth.requests.slice(1).every((request) => request.signal.aborted)).toBe(true);
    expect(player.current).toBeNull();
    expect(states.at(-1)).toBeNull();
    // Nothing more is played after the stop.
    expect(out.played).toEqual(["Der erste Satz ist hier."]);
  });

  it("stops only what is of the kind it is told to stop", async () => {
    const out = recordingSink(false);
    const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
    const reply = player.speak({ text: "Die Antwort.", language: "de", priority: "reply" });
    await flush();
    player.stop("progress");
    expect(player.current?.priority).toBe("reply");
    expect(out.playing[0]!.signal.aborted).toBe(false);
    player.stop("reply");
    await expect(reply).resolves.toBe("stopped");
  });

  // Replay right after Stop asks for the same pieces while the stopped syntheses are still failing;
  // joined to them, the replay failed too and fell back to the browser's voice.
  it("does not share a stopped speech's syntheses with the speech after it", async () => {
    const synth = manualSynth();
    const out = recordingSink();
    const fallback = fallbackVoice();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, fallback: fallback.voice, serviceAvailable: () => true });
    const first = player.speak({ text: "Ein kurzer Satz zum Test.", language: "de", priority: "reply" });
    await flush();
    const second = player.speak({ text: "Ein kurzer Satz zum Test.", language: "de", priority: "reply" });
    await expect(first).resolves.toBe("stopped");
    await flush();
    synth.requests.at(-1)!.resolve();
    await expect(second).resolves.toBe("done");
    expect(synth.requests).toHaveLength(2);
    expect(fallback.spoken).toEqual([]);
    expect(out.played).toEqual(["Ein kurzer Satz zum Test."]);
  });

  it("hands the rest to the browser's voice when a piece cannot be synthesised, and ends idle", async () => {
    const synth = instantSynth(["zweite"]);
    const out = recordingSink();
    const fallback = fallbackVoice();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, fallback: fallback.voice, serviceAvailable: () => true });
    await expect(player.speak({ text: LONG, language: "de", priority: "reply" })).resolves.toBe("done");
    expect(out.played).toEqual(["Der erste Satz ist hier."]);
    expect(fallback.spoken).toHaveLength(1);
    expect(fallback.spoken[0]!.startsWith("Danach kommt")).toBe(true);
    expect(player.current).toBeNull();
  });

  it("fails without a fallback voice, and is free for the next line", async () => {
    const synth = instantSynth(["kaputt"]);
    const out = recordingSink();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
    await expect(player.speak({ text: "Das ist kaputt.", language: "de", priority: "progress" })).resolves.toBe("failed");
    expect(player.current).toBeNull();
    await expect(player.speak({ text: "Das geht.", language: "de", priority: "ack" })).resolves.toBe("done");
  });

  it("speaks with the browser's voice while the speech service is down", async () => {
    const synth = instantSynth();
    const out = recordingSink();
    const fallback = fallbackVoice();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, fallback: fallback.voice, serviceAvailable: () => false });
    await expect(player.speak({ text: "Hallo.", language: "de", priority: "ack" })).resolves.toBe("done");
    expect(synth.requests).toEqual([]);
    expect(fallback.spoken).toEqual(["Hallo."]);
  });

  it("synthesises a phrase once, ahead of time or the first time it is said", async () => {
    const synth = instantSynth();
    const out = recordingSink();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
    await player.prefetch("Ich bin dran.", "de");
    await player.speak({ text: "Ich bin dran.", language: "de", priority: "ack" });
    await player.speak({ text: "Ich bin dran.", language: "de", priority: "ack" });
    await player.speak({ text: "Ich bin dran.", language: "en", priority: "ack" });
    expect(synth.requests).toEqual(["Ich bin dran.", "Ich bin dran."]);
    player.clearCache();
    await player.speak({ text: "Ich bin dran.", language: "de", priority: "ack" });
    expect(synth.requests).toHaveLength(3);
  });

  it("keeps as many pieces as it is given room for, the ones said last", async () => {
    const synth = instantSynth();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, serviceAvailable: () => true, cacheEntries: 2 });
    for (const text of ["Eins.", "Zwei.", "Eins.", "Drei.", "Eins.", "Zwei."]) await player.speak({ text, language: "de", priority: "ack" });
    expect(synth.requests).toEqual(["Eins.", "Zwei.", "Drei.", "Zwei."]);
  });

  it("gives the voice a text as it is said, and shows and remembers it as it is written", async () => {
    const synth = instantSynth();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, serviceAvailable: () => true });
    const shown: string[] = [];
    player.onChange((activity) => { if (activity) shown.push(activity.text); });
    await player.speak({ text: "Das ist am 22. Dezember, z. B. um 15:30 Uhr.", language: "de", priority: "reply" });
    expect(synth.requests).toEqual(["Das ist am zweiundzwanzigsten Dezember, zum Beispiel um fünfzehn Uhr dreißig."]);
    expect(shown[0]).toBe("Das ist am 22. Dezember, z. B. um 15:30 Uhr.");
    expect(player.heard()).toBe("Das ist am 22. Dezember, z. B. um 15:30 Uhr.");
  });

  it("cuts a text by how long it is to say: a phone number leaves no room for a second one in its piece", async () => {
    const synth = instantSynth();
    const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, serviceAvailable: () => true });
    await player.speak({
      text: "Du erreichst die Werkstatt telefonisch. Die Nummer ist 0171 5550123, und die Zentrale hat die 030 12345678.",
      language: "de",
      priority: "reply",
    });
    expect(synth.requests).toEqual([
      "Du erreichst die Werkstatt telefonisch.",
      "Die Nummer ist null eins sieben eins, fünf fünf fünf null eins zwei drei,",
      "und die Zentrale hat die null drei null, eins zwei drei vier fünf sechs sieben acht.",
    ]);
  });

  describe("pause and resume", () => {
    const TWO = "Das ist der erste richtige Satz. Und hier kommt der zweite.";

    it("holds the clip playing and goes on with it, however often it is asked", async () => {
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      const states: Array<boolean | null> = [];
      player.onChange((activity) => states.push(activity ? activity.paused : null));
      player.pause();
      player.resume();
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await flush();
      states.length = 0;
      player.pause();
      player.pause();
      expect(player.current?.paused).toBe(true);
      player.resume();
      player.resume();
      expect(player.current?.paused).toBe(false);
      expect(out.controls).toEqual(["pause", "resume"]);
      expect(states).toEqual([true, false]);
      out.playing[0]!.end();
      await flush();
      out.playing[1]!.end();
      await expect(outcome).resolves.toBe("done");
    });

    it("starts no further piece while it is held, and starts it on resume", async () => {
      const synth = manualSynth();
      const out = recordingSink();
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      player.pause();
      synth.requests[0]!.resolve();
      await flush();
      expect(out.played).toEqual([]);
      // The pieces after it are made all the same.
      expect(synth.requests).toHaveLength(2);
      synth.requests[1]!.resolve();
      player.resume();
      await expect(outcome).resolves.toBe("done");
      expect(out.played).toEqual(["Das ist der erste richtige Satz.", "Und hier kommt der zweite."]);
    });

    it("tells whether anything is heard: neither before the first piece nor while it is held", async () => {
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      expect(player.sounding).toBe(false);
      const outcome = player.speak({ text: "Das geht.", language: "de", priority: "reply" });
      expect(player.sounding).toBe(false);
      await flush();
      expect(player.sounding).toBe(true);
      player.pause();
      expect(player.sounding).toBe(false);
      player.resume();
      expect(player.sounding).toBe(true);
      out.playing[0]!.end();
      await outcome;
      expect(player.sounding).toBe(false);
    });

    it("starts nothing when it is let go and held again at once", async () => {
      const out = recordingSink();
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      player.pause();
      await flush();
      player.resume();
      player.pause();
      await flush();
      expect(out.played).toEqual([]);
      player.resume();
      await expect(outcome).resolves.toBe("done");
      expect(out.played).toHaveLength(2);
    });

    it("ends with a stop while it is held, during a clip and before one", async () => {
      for (const ready of [true, false]) {
        const synth = manualSynth();
        const out = recordingSink(false);
        const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
        const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
        if (ready) {
          synth.requests[0]!.resolve();
          await flush();
        }
        player.pause();
        if (!ready) synth.requests[0]!.resolve();
        await flush();
        player.stop();
        await expect(outcome).resolves.toBe("stopped");
        expect(out.played).toHaveLength(ready ? 1 : 0);
        expect(player.current).toBeNull();
        // The next speech is not held.
        const next = player.speak({ text: "Das geht.", language: "de", priority: "ack" });
        synth.requests.at(-1)!.resolve();
        await flush();
        expect(out.played.at(-1)).toBe("Das geht.");
        out.playing.at(-1)!.end();
        await expect(next).resolves.toBe("done");
      }
    });
  });

  describe("heard", () => {
    const TWO = "Das ist der erste richtige Satz. Und hier kommt jetzt der zweite.";

    it("is the pieces played and the whole words of the one playing, and stays after a stop", async () => {
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      expect(player.heard()).toBe("");
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      expect(player.heard()).toBe("");
      await flush();
      // 14 of 32 characters: "Das ist der er".
      out.state.played = 14 / 32;
      expect(player.heard()).toBe("Das ist der");
      // 17: the word has just ended.
      out.state.played = 17 / 32;
      expect(player.heard()).toBe("Das ist der erste");
      out.state.played = 0;
      out.playing[0]!.end();
      await flush();
      expect(player.heard()).toBe("Das ist der erste richtige Satz.");
      out.state.played = 0.5;
      player.stop();
      out.state.played = 0;
      await outcome;
      expect(player.heard()).toBe("Das ist der erste richtige Satz. Und hier kommt");
      const next = player.speak({ text: "Neu.", language: "de", priority: "reply" });
      expect(player.heard()).toBe("");
      await flush();
      out.playing.at(-1)!.end();
      await next;
      expect(player.heard()).toBe("Neu.");
    });

    it("counts a word that ends exactly where the voice is, although the share is a rounded quotient", async () => {
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      const text = "Das ist Mira, die morgen aus Moosgrund kommt.";
      void player.speak({ text, language: "de", priority: "reply" });
      await flush();
      expect((13 / text.length) * text.length).toBeLessThan(13);
      out.state.played = 13 / text.length;
      expect(player.heard()).toBe("Das ist Mira,");
      player.stop();
    });

    it("counts what the browser's voice said of the rest", async () => {
      const out = recordingSink();
      let end = () => undefined as void;
      const voice: FallbackVoice = {
        ...fallbackVoice().voice,
        speak: () => new Promise<void>((resolve) => { end = resolve; }),
        played: () => 0.5,
      };
      const player = new SpeechPlayer({ synthesize: instantSynth(["zweite"]).synthesize, sink: out.sink, fallback: voice, serviceAvailable: () => true });
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await flush();
      expect(player.heard()).toBe("Das ist der erste richtige Satz. Und hier kommt");
      end();
      await outcome;
      expect(player.heard()).toBe(TWO);
    });

    // A date is short to write and long to say.
    it.each([
      ["Am 22.12.2026 um 15:30 Uhr", " beginnt im Museum von Moosgrund die neue Ausstellung.",
        "Am zweiundzwanzigsten Dezember zweitausendsechsundzwanzig um fünfzehn Uhr dreißig"],
      ["Für 1.299,99 €", " bekommst du das große Paket mit allem, was dazugehört.",
        "Für zwölfhundertneunundneunzig Euro neunundneunzig"],
    ])("stands where the voice is, not where as much is written: %s", async (said, rest, inWords) => {
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: out.sink, serviceAvailable: () => true });
      const outcome = player.speak({ text: said + rest, language: "de", priority: "reply" });
      await flush();
      out.state.played = inWords.length / (inWords.length + rest.length);
      expect(player.heard()).toBe(said);
      out.state.played = (inWords.length - 3) / (inWords.length + rest.length);
      expect(said.startsWith(player.heard())).toBe(true);
      expect(player.heard()).not.toBe(said);
      player.stop();
      await outcome;
    });

    it("counts by what is written while the browser's voice speaks, which tells its place that way", async () => {
      const said = "Am 22.12.2026 um 15:30 Uhr";
      const text = `${said} beginnt im Museum von Moosgrund die Ausstellung.`;
      const voice: FallbackVoice = { ...fallbackVoice().voice, speak: () => new Promise<void>(() => undefined), played: () => said.length / text.length };
      const player = new SpeechPlayer({ synthesize: instantSynth().synthesize, sink: recordingSink().sink, fallback: voice, serviceAvailable: () => false });
      void player.speak({ text, language: "de", priority: "reply" });
      await flush();
      expect(player.heard()).toBe(said);
    });

    it("ends where a clip broke off, and with the rest when the browser's voice says that", async () => {
      for (const withFallback of [false, true]) {
        const state = { played: 0 };
        const sink: SpeechSink = {
          pause: () => undefined,
          resume: () => undefined,
          played: () => state.played,
          play: async (audio) => {
            if ((await (audio as Blob).text()).startsWith("Das")) return;
            state.played = 0.5;
            throw new Error("The sound broke off");
          },
        };
        const fallback = fallbackVoice();
        const timings: SpeechTiming[] = [];
        const player = new SpeechPlayer({
          synthesize: instantSynth().synthesize,
          sink,
          serviceAvailable: () => true,
          onTiming: (timing) => { timings.push(timing); },
          ...(withFallback ? { fallback: fallback.voice } : {}),
        });
        await expect(player.speak({ text: TWO, language: "de", priority: "reply" })).resolves.toBe(withFallback ? "done" : "failed");
        expect(player.heard()).toBe(withFallback ? TWO : "Das ist der erste richtige Satz. Und hier kommt");
        expect(fallback.spoken).toEqual(withFallback ? ["Und hier kommt jetzt der zweite."] : []);
        expect(timings[0]!.pieces).toBe(withFallback ? 3 : 2);
      }
    });

    it("goes on after the sentences heard whole when a clip broke off, once a word of the next one was heard", async () => {
      const [first, second, third] = ["Ja, gern.", "Das geht so.", "Und hier kommt der dritte Satz."];
      const text = `${first} ${second} ${third}`;
      const share = (words: string) => (spokenLength(words, "de") + 0.5) / spokenLength(text, "de");
      for (const [heard, rest] of [
        ["Ja,", text],
        [first, text],
        [`${first} Das`, `${second} ${third}`],
        [`${first} ${second}`, `${second} ${third}`],
        [`${first} ${second} Und`, third],
        [text, third],
      ] as const) {
        const spoken: Array<{ text: string; heard: string; activity: SpeechActivity | null }> = [];
        const requests: string[] = [];
        const player: SpeechPlayer = new SpeechPlayer({
          synthesize: async (piece) => { requests.push(piece); return clip(piece); },
          sink: { ...recordingSink().sink, played: () => Math.min(1, share(heard)), play: async () => { throw new Error("The sound broke off"); } },
          serviceAvailable: () => true,
          fallback: { ...fallbackVoice().voice, speak: async (said) => { spoken.push({ text: said, heard: player.heard(), activity: player.current }); } },
        });
        await expect(player.speak({ text, language: "de", priority: "reply" })).resolves.toBe("done");
        expect(requests).toEqual([text]);
        expect(spoken.map((call) => call.text)).toEqual([rest]);
        // What the voice has said until now is what came before the rest.
        expect(`${spoken[0]!.heard} ${rest}`.trim()).toBe(text);
        expect(spoken[0]!.activity).toMatchObject(rest === text ? { piece: 0, pieces: 1 } : { piece: 1, pieces: 2 });
        expect(player.heard()).toBe(text);
      }
    });

    it("counts nothing twice while the rest of a clip that broke off is held", async () => {
      const text = "Ja, gern. Das geht so. Und hier kommt der dritte Satz.";
      let breakOff!: (error: Error) => void;
      const fallback = fallbackVoice();
      const player = new SpeechPlayer({
        synthesize: instantSynth().synthesize,
        sink: { ...recordingSink().sink, played: () => 0.6, play: () => new Promise((_, reject) => { breakOff = reject; }) },
        serviceAvailable: () => true,
        fallback: fallback.voice,
      });
      const outcome = player.speak({ text, language: "de", priority: "reply" });
      await flush();
      player.pause();
      breakOff(new Error("The sound broke off"));
      await flush();
      expect(player.heard()).toBe("Ja, gern. Das geht so.");
      expect(fallback.spoken).toEqual([]);
      player.resume();
      await expect(outcome).resolves.toBe("done");
      expect(fallback.spoken).toEqual(["Und hier kommt der dritte Satz."]);
    });

    it("is nothing when the browser's voice may not speak", async () => {
      const timings: SpeechTiming[] = [];
      const voice: FallbackVoice = { ...fallbackVoice().voice, speak: async () => { throw new Error("not-allowed"); } };
      const player = new SpeechPlayer({
        synthesize: instantSynth().synthesize,
        sink: recordingSink().sink,
        fallback: voice,
        serviceAvailable: () => false,
        onTiming: (timing) => { timings.push(timing); },
      });
      await expect(player.speak({ text: TWO, language: "de", priority: "reply" })).resolves.toBe("failed");
      expect(player.heard()).toBe("");
      expect(timings).toMatchObject([{ pieces: 0, stopped: false }]);
    });
  });

  describe("onTiming", () => {
    const TWO = "Das ist der erste richtige Satz. Und hier kommt der zweite.";

    function timedPlayer() {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
      const synth = manualSynth();
      const out = recordingSink(false);
      const timings: SpeechTiming[] = [];
      const player = new SpeechPlayer({
        synthesize: synth.synthesize,
        sink: out.sink,
        serviceAvailable: () => true,
        onTiming: (timing) => { timings.push(timing); },
      });
      const after = async (ms: number, act: () => void) => {
        vi.setSystemTime(Date.now() + ms);
        act();
        await flush();
      };
      return { synth, out, player, timings, after };
    }

    it("tells the wait for the first sound and the longest silence between two pieces, once the reply has ended", async () => {
      const { synth, out, player, timings, after } = timedPlayer();
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await after(1_500, () => synth.requests[0]!.resolve());
      await after(2_000, () => out.playing[0]!.end());
      await after(650, () => synth.requests[1]!.resolve());
      expect(timings).toEqual([]);
      await after(2_000, () => out.playing[1]!.end());
      await outcome;
      expect(timings).toEqual([{ synthesisMs: 1_500, longestGapMs: 650, pieces: 2, stopped: false }]);
    });

    it("does not count a pause as silence, and reports a reply that was stopped", async () => {
      const { synth, out, player, timings, after } = timedPlayer();
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await after(1_000, () => synth.requests[0]!.resolve());
      synth.requests[1]!.resolve();
      player.pause();
      await after(5_000, () => out.playing[0]!.end());
      await after(5_000, () => player.resume());
      vi.setSystemTime(Date.now() + 500);
      player.stop();
      // Known as soon as it is stopped, before the next speech could be taken for it.
      expect(timings).toHaveLength(1);
      await outcome;
      expect(timings).toEqual([{ synthesisMs: 1_000, longestGapMs: 0, pieces: 2, stopped: true }]);
    });

    it("says that nothing was heard of a reply stopped before its first sound, and nothing about other lines", async () => {
      const { synth, out, player, timings, after } = timedPlayer();
      const line = player.speak({ text: "Ich suche.", language: "de", priority: "progress" });
      await after(100, () => synth.requests[0]!.resolve());
      out.playing[0]!.end();
      await line;
      const reply = player.speak({ text: TWO, language: "de", priority: "reply" });
      await after(400, () => player.stop());
      await reply;
      expect(timings).toEqual([{ synthesisMs: 400, longestGapMs: 0, pieces: 0, stopped: true }]);
    });
  });

  describe("a voice that is heard while it is still being made", () => {
    const TWO = "Das ist der erste richtige Satz. Und hier kommt der zweite.";
    /** `seconds` of a voice, at 1 kHz. */
    const voice = (seconds: number) => new Float32Array(Math.round(seconds * 1_000)).fill(0.5);

    /** A service whose clips the test makes bit by bit, and a sink that plays each until the test ends it. */
    function streaming(options: { fallback?: FallbackVoice; onTiming?: (timing: SpeechTiming) => void } = {}) {
      const requests: Array<{ text: string; stream: SpeechStream; signal: AbortSignal }> = [];
      const played: Array<{ stream: SpeechStream; options: PlayOptions; end: () => void }> = [];
      const player = new SpeechPlayer({
        serviceAvailable: () => true,
        ...options,
        synthesize: async (text, _language, signal) => {
          const stream = new SpeechStream(1_000);
          signal.addEventListener("abort", () => stream.breakOff(new DOMException("Aborted", "AbortError")), { once: true });
          requests.push({ text, stream, signal });
          return stream;
        },
        sink: {
          pause: () => undefined,
          resume: () => undefined,
          played: () => 0,
          play: (audio, signal, given = {}) => new Promise<void>((resolve) => {
            played.push({ stream: audio as SpeechStream, options: given, end: resolve });
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        },
      });
      return { requests, played, player };
    }

    it("begins as soon as a moment of it is there, and asks for the pieces after it as ever", async () => {
      const { requests, played, player } = streaming();
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await flush();
      expect(requests).toHaveLength(2);
      requests[0]!.stream.push(voice(0.29));
      await flush();
      expect(played).toEqual([]);
      expect(player.sounding).toBe(false);
      requests[0]!.stream.push(voice(0.02));
      await flush();
      expect(played.map((clip) => clip.stream)).toEqual([requests[0]!.stream]);
      expect(player.sounding).toBe(true);
      requests[0]!.stream.finish();
      requests[1]!.stream.push(voice(1));
      played[0]!.end();
      await flush();
      expect(played).toHaveLength(2);
      requests[1]!.stream.finish();
      played[1]!.end();
      await expect(outcome).resolves.toBe("done");
    });

    it("is asked for once: said again it is the same clip, whether it is still arriving or all there", async () => {
      const { requests, played, player } = streaming();
      const ahead = player.prefetch("Das geht.", "de");
      await flush();
      requests[0]!.stream.push(voice(0.5));
      const first = player.speak({ text: "Das geht.", language: "de", priority: "ack" });
      await flush();
      expect(played.map((clip) => clip.stream)).toEqual([requests[0]!.stream]);
      requests[0]!.stream.finish();
      await ahead;
      played[0]!.end();
      await first;
      const second = player.speak({ text: "Das geht.", language: "de", priority: "ack" });
      await flush();
      played[1]!.end();
      await expect(second).resolves.toBe("done");
      expect(requests).toHaveLength(1);
    });

    it("is made anew when it broke off", async () => {
      const { requests, played, player } = streaming();
      const first = player.speak({ text: "Das geht.", language: "de", priority: "ack" });
      await flush();
      requests[0]!.stream.push(voice(0.5));
      await flush();
      requests[0]!.stream.breakOff(new Error("The voice failed"));
      played[0]!.end();
      await first;
      void player.speak({ text: "Das geht.", language: "de", priority: "ack" });
      await flush();
      expect(requests).toHaveLength(2);
      player.stop();
    });

    it("gives way to the browser's voice when it breaks off before it is heard", async () => {
      const fallback = fallbackVoice();
      const { requests, played, player } = streaming({ fallback: fallback.voice });
      const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
      await flush();
      requests[0]!.stream.push(voice(0.1));
      requests[0]!.stream.breakOff(new Error("The voice failed"));
      await expect(outcome).resolves.toBe("done");
      expect(played).toEqual([]);
      expect(fallback.spoken).toEqual([TWO]);
      expect(requests[1]!.signal.aborted).toBe(true);
    });

    it("is stopped before anything of it is there, and while it arrives", async () => {
      for (const seconds of [0, 1]) {
        const { requests, played, player } = streaming();
        const outcome = player.speak({ text: TWO, language: "de", priority: "reply" });
        await flush();
        requests[0]!.stream.push(voice(seconds));
        await flush();
        expect(played).toHaveLength(seconds);
        player.stop();
        await expect(outcome).resolves.toBe("stopped");
        expect(requests.map((request) => request.signal.aborted)).toEqual([true, true]);
      }
    });

    it("keeps the service busy until all of it is there: a line is made ahead of time only then", async () => {
      const { requests, player } = streaming();
      void player.speak({ text: "Die Antwort.", language: "de", priority: "reply" });
      await flush();
      const ahead = player.prefetch("Ist notiert. Ich melde mich gleich.", "de");
      requests[0]!.stream.push(voice(1));
      await flush();
      expect(requests).toHaveLength(1);
      requests[0]!.stream.finish();
      await flush();
      expect(requests.map((request) => request.text)).toEqual(["Die Antwort.", "Ist notiert. Ich melde mich gleich."]);
      let made = false;
      void ahead.then(() => { made = true; });
      requests[1]!.stream.push(voice(1));
      await flush();
      expect(made).toBe(false);
      requests[1]!.stream.finish();
      await flush();
      expect(made).toBe(true);
      player.stop();
    });

    it("learns how fast the voice speaks, for the clips whose length is not known yet, until another one speaks", async () => {
      const { requests, played, player } = streaming();
      const say = async (text: string, seconds: number) => {
        const outcome = player.speak({ text, language: "de", priority: "ack" });
        await flush();
        const { stream } = requests.at(-1)!;
        // Silence is not speech, but for a moment before it.
        stream.push(new Float32Array(600));
        stream.push(voice(0.9));
        await flush();
        const { expectedSeconds } = played.at(-1)!.options;
        stream.push(voice(seconds - 1));
        stream.finish();
        played.at(-1)!.end();
        await outcome;
        return expectedSeconds!;
      };
      const texts = ["Mira", "Nils", "Olaf"].map((name) => `Heute kommt ${name} aus Moosgrund zu Besuch.`);
      const chars = texts[0]!.length;
      expect(await say(texts[0]!, 5)).toBeCloseTo(chars / 15, 5);
      // 150 characters at fifteen a second, and these, which took five seconds.
      expect(await say(texts[1]!, 5)).toBeCloseTo((chars * 15) / (150 + chars), 5);
      player.clearCache();
      expect(await say(texts[2]!, 5)).toBeCloseTo(chars / 15, 5);
    });

    it("tells with every clip what it says, as the voice was given it", async () => {
      const { requests, played, player } = streaming();
      void player.speak({ text: "Um 14:30 Uhr sind es 20 °C.", language: "de", priority: "ack" });
      await flush();
      requests.at(-1)!.stream.push(voice(2));
      await flush();
      expect(played.at(-1)!.options.said).toEqual({ text: requests.at(-1)!.text, language: "de" });
      expect(requests.at(-1)!.text).not.toMatch(/\d/);
    });

    it("waits for more of it after one that ran out, which counts as silence, and for less again when none does", async () => {
      const timings: SpeechTiming[] = [];
      const { requests, played, player } = streaming({ onTiming: (timing) => { timings.push(timing); } });
      const waits = vi.spyOn(SpeechStream.prototype, "voiceAhead");
      /** How much of the voice was waited for. */
      const say = async (index: number, silences: number[] = []) => {
        const outcome = player.speak({ text: `Das ist Satz ${index}.`, language: "de", priority: "reply" });
        while (requests.length < index) await Promise.resolve();
        requests.at(-1)!.stream.push(voice(1));
        requests.at(-1)!.stream.finish();
        while (played.length < index) await Promise.resolve();
        for (const ms of silences) played.at(-1)!.options.onSilence!(ms);
        played.at(-1)!.end();
        await outcome;
        return waits.mock.lastCall![0];
      };
      expect(await say(1, [200, 50])).toBeCloseTo(0.3, 5);
      expect(timings.at(-1)).toMatchObject({ longestGapMs: 200, pieces: 1 });
      expect(await say(2)).toBeCloseTo(0.55, 5);
      expect(timings.at(-1)).toMatchObject({ longestGapMs: 0 });
      expect(await say(3, [5_000])).toBeCloseTo(0.55 * 0.98, 5);
      expect(await say(4)).toBeCloseTo(0.8, 5);
      for (let index = 5; index < 60; index += 1) await say(index);
      expect(await say(60)).toBeCloseTo(0.3, 5);
      waits.mockRestore();
    });
  });

  describe("syntheses nobody waits for", () => {
    it("ends the ones under way when the browser's voice takes over", async () => {
      const synth = manualSynth();
      const voice: FallbackVoice = { ...fallbackVoice().voice, speak: () => new Promise<void>(() => undefined) };
      let breakOff = () => {};
      const sink: SpeechSink = { ...recordingSink().sink, play: () => new Promise((_resolve, reject) => { breakOff = () => reject(new Error("no sound")); }) };
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink, fallback: voice, serviceAvailable: () => true });
      void player.speak({ text: LONG, language: "de", priority: "reply" });
      synth.requests[0]!.resolve();
      await flush();
      expect(synth.requests.map((request) => request.signal.aborted)).toEqual([false, false]);
      breakOff();
      await flush();
      expect(player.current?.voice).toBe("browser");
      expect(synth.requests.map((request) => request.signal.aborted)).toEqual([true, true]);
    });

    it("asks for no further piece after one that could not be made", async () => {
      const synth = manualSynth();
      const { voice, spoken } = fallbackVoice();
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, fallback: voice, serviceAvailable: () => true });
      const outcome = player.speak({ text: LONG, language: "de", priority: "reply" });
      synth.requests[0]!.reject(new Error("synthesis failed"));
      await expect(outcome).resolves.toBe("done");
      await flush();
      expect(spoken).toEqual([LONG]);
      expect(synth.requests).toHaveLength(1);
    });

    it("lets a speech go before a line made ahead of time, and makes that line afterwards", async () => {
      const synth = manualSynth();
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, serviceAvailable: () => true });
      const ahead = player.prefetch("Ich bin noch dran.", "de");
      await flush();
      const reply = player.speak({ text: "Die Antwort.", language: "de", priority: "reply" });
      await flush();
      expect(synth.requests.map((request) => [request.text, request.signal.aborted])).toEqual([["Ich bin noch dran.", true], ["Die Antwort.", false]]);
      synth.requests[1]!.resolve();
      await reply;
      await flush();
      expect(synth.requests.map((request) => request.text)).toEqual(["Ich bin noch dran.", "Die Antwort.", "Ich bin noch dran."]);
      synth.requests[2]!.resolve();
      await ahead;
      await player.speak({ text: "Ich bin noch dran.", language: "de", priority: "ack" });
      expect(synth.requests).toHaveLength(3);
    });

    it("keeps a line made ahead of time that the speech is about to say, and makes others while a finished piece plays", async () => {
      const synth = manualSynth();
      const out = recordingSink(false);
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: out.sink, serviceAvailable: () => true });
      void player.prefetch("Alles klar.", "de");
      await flush();
      const line = player.speak({ text: "Alles klar.", language: "de", priority: "ack" });
      await flush();
      expect(synth.requests.map((request) => request.signal.aborted)).toEqual([false]);
      const ahead = player.prefetch("Ist notiert.", "de");
      await flush();
      expect(synth.requests).toHaveLength(1);
      synth.requests[0]!.resolve();
      await flush();
      expect(out.playing).toHaveLength(1);
      expect(synth.requests.map((request) => request.text)).toEqual(["Alles klar.", "Ist notiert."]);
      synth.requests[1]!.resolve();
      await ahead;
      out.playing[0]!.end();
      await expect(line).resolves.toBe("done");
    });

    it("gives up on a line that cannot be made ahead of time", async () => {
      const synth = instantSynth(["kaputt"]);
      const player = new SpeechPlayer({ synthesize: synth.synthesize, sink: recordingSink().sink, serviceAvailable: () => true });
      await player.prefetch("Das ist kaputt.", "de");
      expect(synth.requests).toEqual(["Das ist kaputt."]);
    });
  });
});
