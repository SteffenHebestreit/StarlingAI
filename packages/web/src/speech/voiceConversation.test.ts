import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BEFORE_MS,
  MIN_CONFIDENCE,
  PAUSE_MS,
  TRANSCRIBE_LIMIT_MS,
  VoiceConversation,
  type ConversationMicrophone,
  type ConversationPhase,
  type ConversationPorts,
  type Interjection,
  type MicrophoneEvents,
  type Transcript,
} from "./voiceConversation";
import { endSilenceFor } from "./endpointing";
import type { Utterance } from "./voiceCapture";

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const audio = (name: string) => new Blob([name], { type: "audio/wav" });
const said = (name: string, sinceSnapshot = true, speechMs = 900): Utterance => ({ audio: audio(name), speechMs, sinceSnapshot });

interface Setup {
  /** What the recogniser makes of a recording, by the recording's name. */
  transcripts?: Record<string, Transcript | Promise<Transcript> | Error>;
  interpret?: Interjection | Promise<Interjection>;
  openFails?: Error;
}

function setup(options: Setup = {}) {
  const log: string[] = [];
  const state = {
    speaking: null as "reply" | "line" | null,
    running: false,
    question: null as { id: string; kind: "spoken" | "screen"; known?: boolean } | null,
    heard: "",
    answerTaken: true,
    /** Whether the page gets a message out. */
    sends: true,
    waiting: false,
    now: 10_000,
    closed: false,
    bargeIn: false,
  };
  const phases: ConversationPhase[] = [];
  const endSilences: number[] = [];
  const transcribed: string[] = [];
  const aborted: string[] = [];
  const interpreted: Array<[string, string, string]> = [];
  const before: string[] = [];
  let events!: MicrophoneEvents;
  const microphone: ConversationMicrophone = {
    open: async () => { if (options.openFails) throw options.openFails; },
    listen: () => { log.push("listen"); },
    setBargeIn: (on) => { state.bargeIn = on; },
    setEndSilence: (ms) => { endSilences.push(ms); },
    close: () => { state.closed = true; },
  };
  const ports: ConversationPorts = {
    openMicrophone: (given) => { events = given; return microphone; },
    transcribe: async (blob, signal) => {
      const name = await blob.text();
      transcribed.push(name);
      signal.addEventListener("abort", () => aborted.push(name));
      const result = options.transcripts?.[name] ?? { text: name, language: "de" };
      if (result instanceof Error) throw result;
      return await Promise.race([result, new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); })]);
    },
    interpret: async (words) => {
      interpreted.push([words.text, words.during, words.saying]);
      before.push(words.before);
      return options.interpret ?? "message";
    },
    voice: {
      speaking: () => state.speaking,
      hold: () => { log.push("hold"); },
      goOn: () => { log.push("goOn"); },
      stop: () => { log.push("silence"); state.speaking = null; },
      stopReading: () => { log.push("silence the reading"); state.speaking = null; },
      heard: () => state.heard,
      waiting: () => state.waiting,
    },
    turn: { running: () => state.running, question: () => state.question && { known: true, ...state.question } },
    submit: async (text, context) => {
      log.push(`submit ${text}${context.heardReply !== undefined ? ` (heard: ${context.heardReply})` : ""}`);
      state.running = state.sends;
      return state.sends;
    },
    addToTurn: async (text) => { log.push(`add ${text}`); return state.sends; },
    answer: async (id, text) => { log.push(`answer ${id}: ${text}`); state.question = null; return state.answerTaken; },
    stopTurn: async () => { log.push("stopTurn"); state.running = false; },
    quietTurn: () => { log.push("quietTurn"); },
    signal: (kind, detail) => { log.push(`signal ${kind}${detail ? ` ${detail}` : ""}`); },
    onPhase: (phase) => { phases.push(phase); },
    now: () => state.now,
  };
  const conversation = new VoiceConversation(ports);
  const say = async (name: string, speechMs?: number) => {
    events.onSpeechStart();
    events.onUtterance(said(name, true, speechMs));
    // Blob.text() resolves on a task of its own.
    await new Promise((done) => setTimeout(done, 0));
    await flush();
  };
  const settle = async () => { await new Promise((done) => setTimeout(done, 0)); await flush(); };
  return { conversation, ports, state, log, phases, endSilences, transcribed, aborted, interpreted, before, say, settle, events: () => events };
}

describe("a hands-free conversation", () => {
  it("sends what the person says as a message and keeps the microphone open", async () => {
    const t = setup();
    await t.conversation.start();
    await t.say("Wie wird das Wetter?");
    expect(t.log).toEqual(["listen", "signal heard", "submit Wie wird das Wetter?"]);
    expect(t.interpreted).toEqual([]);
    expect(t.state.closed).toBe(false);
    expect(t.phases).toEqual(["listening", "hearing", "transcribing", "thinking"]);
  });

  it("transcribes at the first pause, waits as long as the transcript says, and does not transcribe again", async () => {
    const t = setup({ transcripts: { "bis hier": { text: "Wie wird das Wetter?", language: "de" } } });
    await t.conversation.start();
    t.events().onSpeechStart();
    t.events().onPause(said("bis hier"));
    await t.settle();
    expect(t.endSilences).toEqual([endSilenceFor("Wie wird das Wetter?")]);
    t.events().onUtterance(said("ganz", false));
    await t.settle();
    expect(t.transcribed).toEqual(["bis hier"]);
    expect(t.log).toContain("submit Wie wird das Wetter?");
  });

  it("drops the early transcript when the person goes on, and takes the whole", async () => {
    const early = deferred<Transcript>();
    const t = setup({ transcripts: { "bis hier": early.promise } });
    await t.conversation.start();
    t.events().onSpeechStart();
    t.events().onPause(said("bis hier"));
    await t.settle();
    t.events().onResume();
    expect(t.aborted).toEqual(["bis hier"]);
    early.resolve({ text: "Buche einen Termin am." });
    await t.settle();
    expect(t.endSilences).toEqual([]);
    t.events().onUtterance(said("Buche einen Termin am Dienstag."));
    await t.settle();
    expect(t.log).toContain("submit Buche einen Termin am Dienstag.");
  });

  it("transcribes the whole when the early attempt failed", async () => {
    const t = setup({ transcripts: { "bis hier": new Error("busy") } });
    await t.conversation.start();
    t.events().onSpeechStart();
    t.events().onPause(said("bis hier"));
    await t.settle();
    t.events().onUtterance(said("Guten Morgen", false));
    await t.settle();
    expect(t.transcribed).toEqual(["bis hier", "Guten Morgen"]);
    expect(t.log).toContain("submit Guten Morgen");
  });

  it.each([
    ["nothing", { text: "" }],
    ["punctuation only", { text: "..." }],
    ["words made of a noise", { text: "Vielen Dank.", confidence: MIN_CONFIDENCE - 0.01 }],
    ["a noise the recogniser names", { text: "*Husten*" }],
    ["one it names in brackets", { text: "[laughter]", confidence: 0.9 }],
    // 10 letters in 0.3 s.
    ["more words than anybody says in that time", { text: "Vielen Dank.", confidence: 0.55 }, 300],
  ])("sends nothing for %s", async (_name, transcript, speechMs = 900) => {
    const t = setup({ transcripts: { noise: transcript } });
    await t.conversation.start();
    await t.say("noise", speechMs);
    expect(t.log).toEqual(["listen", "signal heard"]);
    expect(t.conversation.phase).toBe("listening");
  });

  it.each([
    ["a short word the recogniser is unsure of", { text: "Ja.", confidence: 0.39 }, 200],
    ["quick words it is sure of", { text: "Vielen Dank.", confidence: 0.6 }, 300],
    ["doubtful words that took their time", { text: "Vielen Dank.", confidence: 0.4 }, 500],
    ["quick words of a recogniser that does not say how sure it is", { text: "Vielen Dank." }, 300],
    ["words with something in brackets", { text: "(Leise) Mach das Licht aus.", confidence: 0.9 }, 1_500],
  ])("sends %s", async (_name, transcript, speechMs) => {
    const t = setup({ transcripts: { words: transcript } });
    await t.conversation.start();
    await t.say("words", speechMs);
    expect(t.log).toContain(`submit ${transcript.text}`);
  });

  it("takes utterances in the order they were said", async () => {
    const first = deferred<Transcript>();
    const t = setup({ transcripts: { eins: first.promise } });
    await t.conversation.start();
    await t.say("eins");
    await t.say("zwei");
    expect(t.log.filter((entry) => /^(?:submit|add) /.test(entry))).toEqual([]);
    first.resolve({ text: "eins" });
    await t.settle();
    expect(t.log.filter((entry) => /^(?:submit|add) /.test(entry))).toEqual(["submit eins", "add zwei"]);
  });

  it("says that a transcription failed, and goes on listening", async () => {
    const t = setup({ transcripts: { kaputt: new Error("no speech service") } });
    await t.conversation.start();
    await t.say("kaputt");
    expect(t.log).toContain("signal failed no speech service");
    await t.say("Nochmal");
    expect(t.log).toContain("submit Nochmal");
  });
});

describe("talking over the answer", () => {
  const speaking = (t: ReturnType<typeof setup>) => { t.state.speaking = "reply"; t.state.heard = "Morgen bleibt es trocken"; t.conversation.sync(); };

  it("holds the voice at once, and lets it go on after a cough", async () => {
    const t = setup();
    await t.conversation.start();
    speaking(t);
    expect(t.state.bargeIn).toBe(true);
    t.events().onSpeechStart();
    expect(t.log.at(-1)).toBe("hold");
    expect(t.state.bargeIn).toBe(false);
    t.events().onUtterance(null);
    expect(t.log.at(-1)).toBe("goOn");
    expect(t.conversation.phase).toBe("speaking");
  });

  it("lets it go on after a listener's mhm", async () => {
    const t = setup({ interpret: "backchannel" });
    await t.conversation.start();
    speaking(t);
    await t.say("mhm");
    expect(t.interpreted).toEqual([["mhm", "reply", "Morgen bleibt es trocken"]]);
    expect(t.log).toEqual(["listen", "hold", "goOn"]);
  });

  it("lets it go on after its own voice from the loudspeaker, asking nobody", async () => {
    const heard = "Morgen bleibt es trocken, und am Dienstag um neun";
    /** Says `text` over the answer, its last sound `after` milliseconds after the voice was held. */
    const over = async (text: string, after: number) => {
      const t = setup();
      await t.conversation.start();
      Object.assign(t.state, { speaking: "reply", heard });
      t.events().onSpeechStart();
      t.state.now += after + PAUSE_MS;
      t.events().onPause(said(text));
      t.state.now += 250;
      t.events().onUtterance(said(text, false));
      await t.settle();
      return { log: t.log.slice(1), asked: t.interpreted.length };
    };
    const itself = { log: ["hold", "goOn"], asked: 0 };
    expect(await over("Am Dienstag um neun.", 80)).toEqual(itself);
    // Cut off on both sides, and misheard there.
    expect(await over("Denn Dienstag um neu", 80)).toEqual(itself);
    // The same words from somebody who goes on talking once the voice is held…
    expect(await over("Am Dienstag um neun?", 900)).toMatchObject({ asked: 1 });
    // …a word of their own, and one the voice said long before.
    expect(await over("Nein.", 80)).toMatchObject({ asked: 1 });
    expect(await over("Morgen?", 80)).toMatchObject({ asked: 1 });
    // One word of the voice's among several of their own.
    expect(await over("Dienstag kann ich nicht", 80)).toMatchObject({ asked: 1 });
  });

  it("ends on a stop, with nothing sent", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    speaking(t);
    await t.say("Stopp");
    expect(t.log).toEqual(["listen", "hold", "silence"]);
  });

  it("sends anything else with what had been heard of the answer", async () => {
    const t = setup();
    await t.conversation.start();
    speaking(t);
    await t.say("Und übermorgen?");
    expect(t.log).toEqual(["listen", "hold", "silence", "submit Und übermorgen? (heard: Morgen bleibt es trocken)"]);
  });

  it("tells of an answer that was cut off before its first word", async () => {
    const t = setup();
    await t.conversation.start();
    speaking(t);
    t.state.heard = "";
    await t.say("Und übermorgen?");
    expect(t.log.at(-1)).toBe("submit Und übermorgen? (heard: )");
  });

  it("tells of an answer that never began because the person was speaking", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.events().onSpeechStart();
    // The turn ends while they speak; its answer waits for them.
    Object.assign(t.state, { running: false, waiting: true });
    t.events().onUtterance(said("Und übermorgen?"));
    await t.settle();
    expect(t.log.at(-1)).toBe("submit Und übermorgen? (heard: )");
  });

  it("leaves the voice held while they are at their next words, which then decide", async () => {
    const verdicts = [deferred<Interjection>(), deferred<Interjection>()];
    const t = setup();
    let asked = 0;
    t.ports.interpret = () => verdicts[asked++]!.promise;
    await t.conversation.start();
    speaking(t);
    await t.say("Mhm");
    t.events().onSpeechStart();
    verdicts[0]!.resolve("backchannel");
    await t.settle();
    expect(t.log).toEqual(["listen", "hold", "hold"]);
    t.events().onUtterance(said("Und am Dienstag?"));
    await t.settle();
    expect(t.log).toEqual(["listen", "hold", "hold"]);
    verdicts[1]!.resolve("message");
    await t.settle();
    expect(t.log.slice(3)).toEqual(["silence", "submit Und am Dienstag? (heard: Morgen bleibt es trocken)"]);
  });

  it("does not let it go on for a knock while a stop is being understood", async () => {
    const verdict = deferred<Interjection>();
    const t = setup({ interpret: verdict.promise });
    await t.conversation.start();
    speaking(t);
    await t.say("Stopp");
    t.events().onSpeechStart();
    t.events().onUtterance(null);
    expect(t.log).toEqual(["listen", "hold", "hold"]);
    verdict.resolve("stop");
    await t.settle();
    expect(t.log.slice(3)).toEqual(["silence"]);
  });

  it("goes on once, when the last of two sounds was nothing either", async () => {
    const t = setup({ interpret: "backchannel" });
    await t.conversation.start();
    speaking(t);
    await t.say("Mhm");
    t.events().onSpeechStart();
    t.events().onUtterance(null);
    t.events().onSpeechStart();
    t.events().onUtterance(null);
    expect(t.log).toEqual(["listen", "hold", "goOn", "hold", "goOn", "hold", "goOn"]);
    // The answer has ended since, and nothing is held any more.
    t.state.speaking = null;
    t.events().onSpeechStart();
    t.events().onUtterance(null);
    expect(t.log).toHaveLength(7);
  });

  it("ends an answer that is read again, and not the turn that runs meanwhile", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    speaking(t);
    t.state.running = true;
    await t.say("Stopp");
    expect(t.log).toEqual(["listen", "hold", "silence"]);
    // Said once more, with nothing being read, it is meant for the work.
    await t.say("Stopp");
    expect(t.log.at(-1)).toBe("stopTurn");
  });

  it("tells nothing of an answer when it was a question they spoke over and its turn has ended since", async () => {
    for (const heard of ["", "Soll ich alle"]) {
      const verdict = deferred<Interjection>();
      const t = setup({ interpret: verdict.promise as unknown as Interjection });
      await t.conversation.start();
      Object.assign(t.state, { running: true, speaking: "reply", heard, question: { id: "q1", kind: "spoken", known: heard !== "" } });
      t.events().onSpeechStart();
      t.events().onUtterance(said("Und die von gestern"));
      Object.assign(t.state, { running: false, question: null, speaking: null });
      await t.settle();
      verdict.resolve("message");
      await t.settle();
      expect(t.log.at(-1)).toBe("submit Und die von gestern");
    }
  });

  it("ends an answer that came to wait while their words over an unheard question were judged", async () => {
    const verdict = deferred<Interjection>();
    const t = setup({ interpret: verdict.promise as unknown as Interjection });
    await t.conversation.start();
    Object.assign(t.state, { running: true, speaking: "reply", question: { id: "q1", kind: "spoken", known: false } });
    t.events().onSpeechStart();
    t.events().onUtterance(said("Und die von gestern"));
    await t.settle();
    Object.assign(t.state, { running: false, question: null, speaking: null, waiting: true });
    verdict.resolve("message");
    await t.settle();
    expect(t.log.slice(-2)).toEqual(["silence", "submit Und die von gestern (heard: )"]);
  });

  it("ends only that, too, while the turn has a question that was not read yet", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    speaking(t);
    Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken", known: false } });
    await t.say("Stopp");
    expect(t.log).toEqual(["listen", "hold", "silence"]);
  });

  it("no longer takes an answer for cut off that was heard to its end after all", async () => {
    let meaning: Interjection = "stop";
    const t = setup();
    t.ports.interpret = async () => meaning;
    await t.conversation.start();
    speaking(t);
    await t.say("Stopp");
    t.conversation.answerHeard();
    meaning = "message";
    await t.say("Danke");
    expect(t.log.at(-1)).toBe("submit Danke");
  });

  it("remembers after a stop where the answer was cut off, for the next message only", async () => {
    let meaning: Interjection = "stop";
    const t = setup();
    t.ports.interpret = async () => meaning;
    await t.conversation.start();
    speaking(t);
    await t.say("Stopp");
    meaning = "message";
    t.state.now += 10_000;
    await t.say("Und übermorgen?");
    expect(t.log.at(-1)).toBe("submit Und übermorgen? (heard: Morgen bleibt es trocken)");
    t.state.running = false;
    t.state.now += 10_000;
    await t.say("Danke");
    expect(t.log.at(-1)).toBe("submit Danke");
  });

  it("forgets it when another turn was opened on the page", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    speaking(t);
    await t.say("Stopp");
    t.state.running = true;
    t.conversation.sync();
    t.state.running = false;
    t.conversation.sync();
    t.state.now += 10_000;
    await t.say("Danke");
    expect(t.log.at(-1)).toBe("submit Danke");
  });

  it("goes on when what was said cannot be transcribed", async () => {
    const t = setup({ transcripts: { kaputt: new Error("no speech service") } });
    await t.conversation.start();
    speaking(t);
    await t.say("kaputt");
    expect(t.log).toContain("goOn");
  });
});

describe("talking while a turn runs", () => {
  it("adds what was said to the turn", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    await t.say("Aber nur vegetarisch");
    expect(t.interpreted).toEqual([["Aber nur vegetarisch", "work", ""]]);
    expect(t.log.slice(2)).toEqual(["silence", "add Aber nur vegetarisch", "signal added"]);
  });

  it("ignores a remark that asks for nothing", async () => {
    const t = setup({ interpret: "backchannel" });
    await t.conversation.start();
    t.state.running = true;
    await t.say("ja genau");
    expect(t.log).toEqual(["listen", "signal heard"]);
  });

  it("stops the turn when asked to", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    t.state.running = true;
    await t.say("Halt, lass es");
    expect(t.log.slice(2)).toEqual(["silence", "stopTurn"]);
  });

  it("silences the turn and lets it work on when only that was asked", async () => {
    const t = setup({ interpret: "quiet" });
    await t.conversation.start();
    t.state.running = true;
    await t.say("Sei ruhig, mach weiter");
    expect(t.log.slice(2)).toEqual(["silence", "quietTurn"]);
  });

  it("tells the judge what was said a moment before, which the words may be the rest of", async () => {
    const t = setup();
    await t.conversation.start();
    await t.say("Buche einen Termin am");
    t.state.now += BEFORE_MS - 1;
    await t.say("Dienstag");
    expect(t.log).toContain("add Dienstag");
    t.state.now += BEFORE_MS;
    await t.say("Um neun");
    expect(t.before).toEqual(["Buche einen Termin am", ""]);
  });

  it("tells it of no hum and no cough, which nothing goes on from", async () => {
    let meaning: Interjection = "backchannel";
    const t = setup({ transcripts: { husten: { text: "*Husten*" } } });
    t.ports.interpret = async ({ before }) => { t.before.push(before); return meaning; };
    await t.conversation.start();
    t.state.running = true;
    await t.say("Mhm");
    await t.say("husten");
    meaning = "stop";
    await t.say("Stopp, lass es");
    expect(t.before).toEqual(["", ""]);
    expect(t.log.at(-1)).toBe("stopTurn");
  });

  it("says that the turn did not get what was said, or that a message did not go out", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.sends = false;
    await t.say("Such mir ein Zelt");
    expect(t.log.slice(-2)).toEqual(["submit Such mir ein Zelt", "signal failed"]);
    t.state.running = true;
    await t.say("Für zwei Personen");
    expect(t.log.slice(-2)).toEqual(["add Für zwei Personen", "signal failed"]);
  });

  it("answers the turn's question with whatever is said once it has been read, and asks nobody", async () => {
    const t = setup({ interpret: "backchannel" });
    await t.conversation.start();
    t.state.running = true;
    t.state.question = { id: "q1", kind: "spoken" };
    await t.say("Ja");
    expect(t.log).toEqual(["listen", "signal heard", "silence", "answer q1: Ja"]);
    expect(t.interpreted).toEqual([]);
  });

  it("asks what words over the question itself mean: a hum lets it go on, a halt leaves it open, the rest answers it", async () => {
    for (const [meaning, then] of [["backchannel", ["goOn"]], ["stop", ["silence"]], ["message", ["silence", "answer q1: Mhm"]]] as const) {
      const t = setup({ interpret: meaning });
      await t.conversation.start();
      Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken" }, speaking: "reply", heard: "Welcher Teil" });
      t.conversation.sync();
      await t.say("Mhm");
      expect(t.interpreted).toEqual([["Mhm", "reply", "Welcher Teil"]]);
      expect(t.log).toEqual(["listen", "hold", ...then]);
    }
  });

  it("does not lose an answer that came too late", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.state.answerTaken = false;
    t.state.question = { id: "q1", kind: "spoken" };
    await t.say("Die blaue");
    expect(t.log.slice(-2)).toEqual(["add Die blaue", "signal added"]);
  });

  it("never takes what was said for an approval: it goes to the turn, and the person is sent to the screen", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.state.question = { id: "approval-1", kind: "screen" };
    await t.say("Ja, mach das");
    expect(t.log.some((entry) => entry.startsWith("answer"))).toBe(false);
    expect(t.log.slice(-2)).toEqual(["add Ja, mach das", "signal onScreen"]);
  });

  it("listens while the turn waits on a question", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.conversation.sync();
    expect(t.conversation.phase).toBe("thinking");
    t.state.question = { id: "q1", kind: "spoken" };
    t.conversation.sync();
    expect(t.conversation.phase).toBe("listening");
  });

  it("sends a message of its own when the turn ended while it was being understood", async () => {
    const meaning = deferred<Interjection>();
    const t = setup({ interpret: meaning.promise });
    await t.conversation.start();
    t.state.running = true;
    await t.say("Und mach eine Liste daraus");
    t.state.running = false;
    meaning.resolve("message");
    await t.settle();
    expect(t.log.at(-1)).toBe("submit Und mach eine Liste daraus");
  });
});

describe("a turn that asks or ends while the person speaks", () => {
  /** Says `text`; what `meanwhile` does happens before it is understood. */
  const during = async (t: ReturnType<typeof setup>, text: string, meanwhile: () => void) => {
    t.events().onSpeechStart();
    meanwhile();
    t.events().onUtterance(said(text));
    await t.settle();
  };

  it("does not take their words for the answer to a question they had not heard", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    await during(t, "Ja, genau", () => { t.state.question = { id: "q1", kind: "spoken" }; });
    expect(t.interpreted).toEqual([["Ja, genau", "work", ""]]);
    expect(t.log.slice(-2)).toEqual(["add Ja, genau", "signal added"]);
    await t.say("Ja");
    expect(t.log.at(-1)).toBe("answer q1: Ja");
  });

  it("has the question read after words said before its first sound", async () => {
    for (const [meaning, then] of [
      ["message", ["add Und die alten", "signal added", "goOn"]], ["backchannel", ["goOn"]], ["quiet", ["quietTurn", "goOn"]], ["stop", ["silence", "stopTurn"]],
    ] as const) {
      const t = setup({ interpret: meaning });
      await t.conversation.start();
      Object.assign(t.state, { running: true, speaking: "reply", heard: "", question: { id: "q1", kind: "spoken", known: false } });
      await t.say("Und die alten");
      // Over nothing they had heard: it is the work they speak over.
      expect(t.interpreted).toEqual([["Und die alten", "work", ""]]);
      expect(t.log).toEqual(["listen", "hold", ...then]);
    }
  });

  it("takes them for an answer to the question they knew, though another has come since", async () => {
    const t = setup();
    await t.conversation.start();
    Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken" } });
    await during(t, "Die blaue", () => { t.state.question = { id: "q2", kind: "spoken" }; });
    expect(t.log.some((entry) => entry.startsWith("answer"))).toBe(false);
  });

  it("reads the answer after a hum, and not after a stop", async () => {
    for (const [meaning, silenced] of [["backchannel", false], ["quiet", false], ["stop", true]] as const) {
      const t = setup({ interpret: meaning });
      await t.conversation.start();
      t.state.running = true;
      await during(t, "Mhm", () => Object.assign(t.state, { running: false, waiting: true }));
      expect(t.interpreted).toEqual([["Mhm", "work", ""]]);
      expect(t.log.slice(2)).toEqual(silenced ? ["silence"] : []);
    }
  });

  it("asks what a sound was that they make while the answer waits for their words before it", async () => {
    const first = deferred<Transcript>();
    const t = setup({ interpret: "backchannel", transcripts: { husten: first.promise } });
    await t.conversation.start();
    t.state.running = true;
    await during(t, "husten", () => Object.assign(t.state, { running: false, waiting: true }));
    await t.say("Mhm");
    first.resolve({ text: "*Husten*" });
    await t.settle();
    expect(t.interpreted).toEqual([["Mhm", "work", ""]]);
    expect(t.log.some((entry) => entry.startsWith("submit"))).toBe(false);
  });

  it("sees an answer that came while their words were being judged", async () => {
    for (const [meaning, last] of [["quiet", "signal heard"], ["message", "submit Und übermorgen? (heard: )"]] as const) {
      const verdict = deferred<Interjection>();
      const t = setup({ interpret: verdict.promise });
      await t.conversation.start();
      t.state.running = true;
      await t.say("Und übermorgen?");
      Object.assign(t.state, { running: false, waiting: true });
      verdict.resolve(meaning);
      await t.settle();
      expect(t.log.at(-1)).toBe(last);
    }
  });

  it("does not take a line they stopped for the answer that was cut off", async () => {
    let meaning: Interjection = "stop";
    const t = setup();
    t.ports.interpret = async () => meaning;
    await t.conversation.start();
    Object.assign(t.state, { running: true, speaking: "line", heard: "Ich suche gerade" });
    // The turn has ended, with nothing to be read.
    await during(t, "Stopp", () => { t.state.running = false; });
    meaning = "message";
    await t.say("Wie spät ist es?");
    expect(t.log.at(-1)).toBe("submit Wie spät ist es?");
  });
});

describe("another chat", () => {
  it("gets nothing of what was said to the one before, and nothing of what was heard there", async () => {
    let words = deferred<Transcript>();
    const t = setup({ interpret: "stop" });
    t.ports.transcribe = () => words.promise;
    await t.conversation.start();
    await t.say("Lösch die letzte Zeile");
    t.conversation.changeChat();
    words.resolve({ text: "Lösch die letzte Zeile" });
    await t.settle();
    expect(t.log).toEqual(["listen", "signal heard"]);
    expect(t.conversation.phase).toBe("listening");

    words = deferred();
    Object.assign(t.state, { speaking: "reply", heard: "Morgen bleibt es trocken" });
    words.resolve({ text: "Stopp" });
    await t.say("Stopp");
    t.conversation.changeChat();
    words = deferred();
    words.resolve({ text: "Wie spät ist es?" });
    await t.say("Wie spät ist es?");
    expect(t.log.at(-1)).toBe("submit Wie spät ist es?");
  });

  it("gets the sentence the person is in the middle of, as a message of its own", async () => {
    const t = setup();
    await t.conversation.start();
    Object.assign(t.state, { speaking: "reply", heard: "Morgen bleibt es trocken" });
    t.events().onSpeechStart();
    t.state.speaking = null;
    t.conversation.changeChat();
    expect(t.conversation.phase).toBe("hearing");
    t.events().onUtterance(said("Wie spät ist es?"));
    await t.settle();
    expect(t.interpreted).toEqual([]);
    expect(t.log.at(-1)).toBe("submit Wie spät ist es?");
  });
});

describe("a recogniser that does not answer", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is given up after a while, counted once for the early transcript and the whole one, and nothing waits longer for it", async () => {
    vi.useFakeTimers();
    const never = new Promise<Transcript>(() => undefined);
    const t = setup({ transcripts: { "bis hier": never, ganz: never } });
    await t.conversation.start();
    t.events().onSpeechStart();
    t.events().onPause(said("bis hier"));
    t.events().onUtterance(said("ganz", false));
    let quiet = false;
    void t.conversation.whenQuiet().then(() => { quiet = true; });
    await vi.advanceTimersByTimeAsync(TRANSCRIBE_LIMIT_MS - 100);
    expect(quiet).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(quiet).toBe(true);
    expect(t.log.at(-1)).toMatch(/^signal failed .*20 s/);
    expect(t.transcribed).toEqual(["bis hier"]);
    expect(t.aborted).toEqual(["bis hier"]);
    expect(t.conversation.phase).toBe("listening");
  });

  it("is asked again at once when only the early transcript failed", async () => {
    const t = setup({ transcripts: { "bis hier": Promise.reject(new Error("502")) as unknown as Transcript } });
    await t.conversation.start();
    t.events().onSpeechStart();
    t.events().onPause(said("bis hier"));
    t.events().onUtterance(said("ganz", false));
    await t.settle();
    await t.settle();
    expect(t.transcribed).toEqual(["bis hier", "ganz"]);
    expect(t.log).toContain("submit ganz");
  });
});

it("tells another chat nothing of an answer, though the message that cut it off was refused only then", async () => {
  const t = setup();
  const refusal = deferred<boolean>();
  t.ports.submit = async (text, { heardReply }) => {
    t.log.push(`submit ${text} (heard: ${heardReply})`);
    return refusal.promise;
  };
  await t.conversation.start();
  Object.assign(t.state, { speaking: "reply", heard: "Morgen bleibt" });
  await t.say("Und übermorgen?");
  t.conversation.changeChat();
  refusal.resolve(false);
  await t.settle();
  await t.say("Wie spät ist es?");
  expect(t.log.filter((entry) => entry.startsWith("submit"))).toEqual([
    "submit Und übermorgen? (heard: Morgen bleibt)",
    "submit Wie spät ist es? (heard: undefined)",
  ]);
});

it("tells the judge in another chat nothing of what was said in the one before", async () => {
  const t = setup();
  await t.conversation.start();
  await t.say("Such mir ein Zelt");
  t.conversation.changeChat();
  t.state.running = true;
  await t.say("Für zwei Personen");
  expect(t.before).toEqual([""]);
});

describe("the floor", () => {
  it("is the person's from their first sound until what they said is dealt with", async () => {
    const words = deferred<Transcript>();
    const t = setup({ transcripts: { frage: words.promise } });
    await t.conversation.start();
    await expect(t.conversation.whenQuiet()).resolves.toBeUndefined();
    t.events().onSpeechStart();
    let quiet = false;
    void t.conversation.whenQuiet().then(() => { quiet = true; });
    t.events().onUtterance(said("frage"));
    await t.settle();
    expect(quiet).toBe(false);
    expect(t.conversation.userHasFloor).toBe(true);
    words.resolve({ text: "Wie spät ist es?" });
    await t.settle();
    expect(quiet).toBe(true);
    expect(t.conversation.userHasFloor).toBe(false);
  });

  it("is given back by a cough and by the end of the conversation", async () => {
    const t = setup();
    await t.conversation.start();
    t.events().onSpeechStart();
    const afterCough = t.conversation.whenQuiet();
    t.events().onUtterance(null);
    await expect(afterCough).resolves.toBeUndefined();
    t.events().onSpeechStart();
    const afterStop = t.conversation.whenQuiet();
    t.conversation.stop();
    await expect(afterStop).resolves.toBeUndefined();
  });
});

describe("starting and ending", () => {
  it("tells whether it has begun: not when it was ended while the browser asked for the microphone", async () => {
    const t = setup();
    const permission = deferred<void>();
    const open = t.ports.openMicrophone;
    t.ports.openMicrophone = (events) => ({ ...open(events), open: () => permission.promise });
    const first = t.conversation.start();
    expect(await t.conversation.start()).toBe(false);
    t.conversation.stop();
    permission.resolve();
    expect(await first).toBe(false);
    expect(t.state.closed).toBe(true);
    t.ports.openMicrophone = open;
    expect(await t.conversation.start()).toBe(true);
  });

  it("rejects without a microphone, and can be started again", async () => {
    const t = setup({ openFails: new Error("Permission denied") });
    await expect(t.conversation.start()).rejects.toThrow("Permission denied");
    expect(t.conversation.active).toBe(false);
    expect(t.state.closed).toBe(true);
    expect(t.conversation.phase).toBe("off");
  });

  it("sends nothing that was still being understood when it ended", async () => {
    const words = deferred<Transcript>();
    const t = setup({ transcripts: { frage: words.promise } });
    await t.conversation.start();
    await t.say("frage");
    t.conversation.stop();
    expect(t.aborted).toEqual(["frage"]);
    words.resolve({ text: "Wie spät ist es?" });
    await t.settle();
    expect(t.log.filter((entry) => /^(?:submit|add) /.test(entry))).toEqual([]);
    expect(t.state.closed).toBe(true);
    expect(t.conversation.phase).toBe("off");
  });
});
