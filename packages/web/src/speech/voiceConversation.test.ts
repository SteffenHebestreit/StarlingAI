import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AFTER_APPROVAL_MS,
  BEFORE_MS,
  CALL_MS,
  MIN_CONFIDENCE,
  PAUSE_MS,
  TRANSCRIBE_LIMIT_MS,
  UNSEEN_MS,
  VoiceConversation,
  type ConversationMicrophone,
  type ConversationPhase,
  type ConversationPorts,
  type Interjection,
  type MicrophoneEvents,
  type OpenQuestion,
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
  /** What the judge makes of the first words after a wake word, one after the other: at the end the last one stays. */
  called?: Array<Interjection | Promise<Interjection>>;
  openFails?: Error;
}

function setup(options: Setup = {}) {
  const log: string[] = [];
  const state = {
    speaking: null as "reply" | "line" | null,
    running: false,
    question: null as (Omit<OpenQuestion, "known"> & { known?: boolean }) | null,
    heard: "",
    answerTaken: true,
    /** The approval they have answered on the page, and with what. */
    clicked: null as { id: string; answer: "approve" | "refuse" } | null,
    /** The same of one that was answered on another device. */
    elsewhere: null as { id: string; answer: "approve" | "refuse" } | null,
    /** Whether the page gets a message out. */
    sends: true,
    waiting: false,
    calledClearly: false,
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
  /** The approval each of the words was judged with. */
  const judgedFor: Array<string | undefined> = [];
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
      judgedFor.push(words.approval);
      const { called = [] } = options;
      if (words.during === "call") return (called.length > 1 ? called.shift() : called[0]) ?? "message";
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
    turn: {
      running: () => state.running,
      question: () => state.question && { known: true, ...state.question },
      answered: (id) => {
        const by = [state.clicked, state.elsewhere].find((answer) => answer?.id === id);
        return by ? { answer: by.answer, here: by === state.clicked } : null;
      },
    },
    submit: async (text, context) => {
      log.push(`submit ${text}${context.heardReply !== undefined ? ` (heard: ${context.heardReply})` : ""}`);
      state.running = state.sends;
      return state.sends;
    },
    addToTurn: async (text) => { log.push(`add ${text}`); return state.sends; },
    answer: async (id, text) => { log.push(`answer ${id}: ${text}`); state.question = null; return state.answerTaken; },
    answerApproval: async (id, answer) => { log.push(`approval ${id}: ${answer}`); state.question = null; return state.answerTaken; },
    askAgain: (id) => { log.push(`ask ${id} again`); },
    stopTurn: async () => { log.push("stopTurn"); state.running = false; },
    quietTurn: () => { log.push("quietTurn"); },
    signal: (kind, detail) => { log.push(`signal ${kind}${detail ? ` ${detail}` : ""}`); },
    calledClearly: () => state.calledClearly,
    nobodyCame: ({ noService }) => { log.push(noService ? "nobody can be understood" : "nobody came"); conversation.stop(); },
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
  return { conversation, ports, state, log, phases, endSilences, transcribed, aborted, interpreted, before, judgedFor, say, settle, events: () => events };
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

  it("sends them to the screen for what is answered only there, and hands on what they said", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.state.question = { id: "card-1", kind: "screen" };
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

describe("a question of the turn's that ends as the person speaks to it", () => {
  /** The question is over `after` ms before they begin, or while they speak, and they say `text`, understood as `meaning`. */
  async function saidTo(text: string, meaning: Interjection, after: number | "meanwhile" = "meanwhile", how: Partial<ReturnType<typeof setup>["state"]> = {}) {
    const t = setup({ interpret: meaning });
    await t.conversation.start();
    Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken" } });
    t.conversation.sync();
    if (after === "meanwhile") t.events().onSpeechStart();
    Object.assign(t.state, { question: null, ...how });
    t.conversation.sync();
    if (after !== "meanwhile") {
      t.state.now += after;
      t.events().onSpeechStart();
    }
    t.events().onUtterance(said(text));
    await t.settle();
    return { judgedFor: t.judgedFor, did: t.log.slice(2) };
  }

  it("gets no halt out of a no: the turn goes on and has their words", async () => {
    for (const after of ["meanwhile", 0, UNSEEN_MS - 1] as const) {
      expect(await saidTo("Nein, lass das", "refuse", after)).toEqual({ judgedFor: ["q1"], did: ["silence", "add Nein, lass das", "signal added"] });
      expect(await saidTo("Ja, alle", "approve", after)).toEqual({ judgedFor: ["q1"], did: ["silence", "add Ja, alle", "signal added"] });
    }
    expect(await saidTo("Moment", "stop")).toEqual({ judgedFor: ["q1"], did: ["silence"] });
    expect(await saidTo("Brich alles ab", "cancel")).toEqual({ judgedFor: ["q1"], did: ["silence", "stopTurn"] });
  });

  it("is not what a halt is about that comes after it, nor what they say once no turn is left", async () => {
    expect(await saidTo("Stopp!", "stop", UNSEEN_MS)).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
    expect(await saidTo("Nein, lass das", "refuse", "meanwhile", { running: false, waiting: true })).toEqual({ judgedFor: ["q1"], did: ["silence"] });
  });

  it("is not answered by a no to the approval that has only just taken its place", async () => {
    const next = { question: { id: "p1", kind: "approval", bySpeech: false, known: false } } as const;
    expect(await saidTo("Nein, lass das", "refuse", 200, next)).toEqual({ judgedFor: ["q1"], did: ["silence", "add Nein, lass das", "signal onScreen"] });
  });

  it("leaves a halt that follows their spoken answer to the work", async () => {
    const t = setup({ interpret: "stop" });
    await t.conversation.start();
    Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken" } });
    await t.say("Ja, alle");
    t.conversation.sync();
    await t.say("Stopp!");
    expect(t.judgedFor).toEqual([undefined]);
    expect(t.log.slice(-3)).toEqual(["signal heard", "silence", "stopTurn"]);
  });

  it("is not sent an answer the server would call too late when it ended while that was judged", async () => {
    const verdict = deferred<Interjection>();
    const t = setup({ interpret: verdict.promise });
    await t.conversation.start();
    Object.assign(t.state, { running: true, question: { id: "q1", kind: "spoken" }, speaking: "reply", heard: "Welcher Teil" });
    await t.say("Der obere");
    t.state.question = null;
    verdict.resolve("message");
    await t.settle();
    expect(t.log).toEqual(["listen", "hold", "silence", "add Der obere", "signal added"]);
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

describe("an approval the turn waits for", () => {
  const BY_SPEECH = { id: "p1", kind: "approval", bySpeech: true } as const;
  const BY_CLICK = { id: "p1", kind: "approval", bySpeech: false } as const;

  async function waiting(question: { id: string; kind: "approval"; bySpeech: boolean; known?: boolean; reading?: boolean }, options: Setup = {}) {
    const t = setup(options);
    await t.conversation.start();
    Object.assign(t.state, { running: true, question });
    return t;
  }

  it("is given by a spoken yes once what it is for has been heard", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "approve" });
    await t.say("Freigeben");
    expect(t.judgedFor).toEqual(["p1"]);
    expect(t.log.slice(2)).toEqual(["silence", "approval p1: approve", "signal approved"]);
  });

  it("is not given by a yes when it needs a click", async () => {
    const t = await waiting(BY_CLICK, { interpret: "approve" });
    await t.say("Freigeben");
    expect(t.log.slice(2)).toEqual(["silence", "signal onScreen"]);
  });

  it("is refused by a no, whatever it is for and however little of it was heard", async () => {
    for (const question of [BY_SPEECH, BY_CLICK, { ...BY_SPEECH, known: false }]) {
      const t = await waiting(question, { interpret: "refuse" });
      await t.say("Nein, lass das");
      expect(t.log.slice(2)).toEqual(["silence", "approval p1: refuse", "signal refused"]);
    }
  });

  it("is refused with what is to be different, which the turn has before it goes on", async () => {
    for (const question of [BY_SPEECH, BY_CLICK]) {
      const t = await waiting(question, { interpret: "change" });
      await t.say("Lieber um neun");
      expect(t.log.slice(2)).toEqual(["silence", "add Lieber um neun", "approval p1: change", "signal added"]);
    }
  });

  it("stays open when the turn did not get what is to be different", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "change" });
    t.state.sends = false;
    await t.say("Lieber um neun");
    expect(t.log.slice(2)).toEqual(["silence", "add Lieber um neun", "signal failed"]);
  });

  it("is read on after a yes that came before what it is for, and read again when nothing is being read", async () => {
    const t = await waiting({ ...BY_SPEECH, known: false, reading: true }, { interpret: "approve" });
    Object.assign(t.state, { speaking: "reply", heard: "Ich möchte" });
    await t.say("Ja");
    expect(t.log.slice(1)).toEqual(["hold", "goOn"]);
    t.state.speaking = null;
    // Heard by the time they are understood, but not when they spoke.
    t.events().onSpeechStart();
    t.state.question = { ...BY_SPEECH, known: true };
    t.events().onUtterance(said("Ja"));
    await t.settle();
    expect(t.log.slice(3)).toEqual(["signal heard", "ask p1 again"]);
  });

  it("is read again after a yes the recogniser is unsure of, and given by the next one", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "approve", transcripts: { ja: { text: "Ja", confidence: 0.42 } } });
    await t.say("ja");
    expect(t.log.slice(2)).toEqual(["ask p1 again"]);
    await t.say("ja");
    expect(t.log.slice(4)).toEqual(["silence", "approval p1: approve", "signal approved"]);
  });

  it("does not count such a yes for another approval", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "approve", transcripts: { ja: { text: "Ja", confidence: 0.42 } } });
    await t.say("ja");
    t.state.question = { ...BY_SPEECH, id: "p2" };
    t.conversation.sync();
    t.state.now += UNSEEN_MS;
    await t.say("ja");
    expect(t.log.filter((entry) => !entry.startsWith("signal"))).toEqual(["listen", "ask p1 again", "ask p2 again"]);
  });

  it("is not what they spoke of when it came up only meanwhile", async () => {
    const t = setup();
    await t.conversation.start();
    t.state.running = true;
    t.events().onSpeechStart();
    t.state.question = BY_SPEECH;
    t.events().onUtterance(said("Ja, genau"));
    await t.settle();
    expect(t.judgedFor).toEqual([undefined]);
    expect(t.log.slice(2)).toEqual(["silence", "add Ja, genau", "signal added"]);
  });

  it("stays open over anything else that is said, and is read again when it can be given by voice", async () => {
    const spoken = await waiting(BY_SPEECH);
    await spoken.say("Wer kommt da eigentlich?");
    expect(spoken.log.slice(2)).toEqual(["silence", "add Wer kommt da eigentlich?", "signal added", "ask p1 again"]);
    const clicked = await waiting(BY_CLICK);
    await clicked.say("Wer kommt da eigentlich?");
    expect(clicked.log.slice(2)).toEqual(["silence", "add Wer kommt da eigentlich?", "signal onScreen"]);
    const hum = await waiting(BY_SPEECH, { interpret: "backchannel" });
    await hum.say("Mhm");
    expect(hum.log).toEqual(["listen", "signal heard"]);
  });

  it("is read after a yes said over something else that was being read", async () => {
    const t = await waiting({ ...BY_SPEECH, known: false, reading: false }, { interpret: "approve" });
    Object.assign(t.state, { speaking: "reply", heard: "Morgen bleibt es trocken" });
    await t.say("Ja");
    expect(t.log.slice(1)).toEqual(["hold", "ask p1 again", "goOn"]);
  });

  it("is not begun twice when they spoke just before its first word", async () => {
    const t = await waiting({ ...BY_SPEECH, known: false, reading: true });
    Object.assign(t.state, { speaking: "reply", heard: "" });
    await t.say("Und Brot brauche ich auch");
    expect(t.log.slice(1)).toEqual(["hold", "add Und Brot brauche ich auch", "signal added", "goOn"]);
  });

  it("does not count two unsure yeses with a question between them", async () => {
    const t = await waiting(BY_SPEECH, { transcripts: { ja: { text: "Ja", confidence: 0.42 } } });
    t.ports.interpret = async ({ text }) => (text === "Ja" ? "approve" : "message");
    await t.say("ja");
    await t.say("Was steht da genau drin?");
    await t.say("ja");
    expect(t.log.some((entry) => entry.startsWith("approval"))).toBe(false);
  });

  it("ends with the turn when they call everything off, over its reading too", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "cancel" });
    await t.say("Brich alles ab");
    expect(t.log.slice(2)).toEqual(["silence", "stopTurn"]);
    const over = await waiting({ ...BY_SPEECH, known: false, reading: true }, { interpret: "cancel" });
    Object.assign(over.state, { speaking: "reply", heard: "Ich möchte" });
    await over.say("Brich alles ab");
    expect(over.log.slice(1)).toEqual(["hold", "silence", "stopTurn"]);
  });

  it("does not end the turn over a word that is no answer: it waits for them as it is", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "stop" });
    await t.say("Moment");
    expect(t.log.slice(2)).toEqual(["silence"]);
  });

  describe("that ends while they speak of it", () => {
    /** Says `text`, understood as `meaning`. Before the words are out the approval is gone: `ended` says how, or it was answered on another device or ran out. */
    async function saidOver(text: string, meaning: Interjection, ended: Partial<ReturnType<typeof setup>["state"]> = {}, question: Parameters<typeof waiting>[0] = BY_SPEECH) {
      const t = await waiting(question, { interpret: meaning, transcripts: { undeutlich: { text: "Ja", confidence: 0.42 } } });
      t.events().onSpeechStart();
      Object.assign(t.state, { question: null, answerTaken: false, ...ended });
      t.events().onUtterance(said(text));
      await t.settle();
      await t.settle();
      expect(t.judgedFor).toEqual(["p1"]);
      expect(t.log.slice(0, 2)).toEqual(["listen", "signal heard"]);
      return t.log.slice(2);
    }
    const denied = { clicked: { id: "p1", answer: "refuse" } } as const;
    const approved = { clicked: { id: "p1", answer: "approve" } } as const;

    it("is what their no was meant for: the turn goes on, and they are told that it came too late", async () => {
      expect(await saidOver("Nein, lass das", "refuse")).toEqual(["approval p1: refuse", "signal failed"]);
      expect(await saidOver("Nein, lass das", "refuse", { question: { ...BY_SPEECH, id: "p2" } })).toEqual(["approval p1: refuse", "signal failed"]);
      // It still waits at the server, whatever the page shows.
      expect(await saidOver("Nein, lass das", "refuse", { answerTaken: true })).toEqual(["approval p1: refuse", "signal refused"]);
    });

    it("is not answered twice when a click said the same, on whichever page, and they hear it when that said the opposite", async () => {
      for (const by of ["clicked", "elsewhere"] as const) {
        const answered = (answer: "approve" | "refuse") => ({ [by]: { id: "p1", answer } });
        expect(await saidOver("Nein, lass das", "refuse", answered("refuse"))).toEqual(["signal refused"]);
        expect(await saidOver("Nein, lass das", "refuse", answered("approve"))).toEqual(["approval p1: refuse", "signal failed"]);
        expect(await saidOver("Ja, mach das", "approve", answered("approve"))).toEqual([]);
        expect(await saidOver("Ja, mach das", "approve", answered("refuse"))).toEqual(["approval p1: approve", "signal failed"]);
      }
    });

    it("does not let their yes go unanswered, and gets none that would not have counted", async () => {
      expect(await saidOver("Ja, mach das", "approve")).toEqual(["approval p1: approve", "signal failed"]);
      expect(await saidOver("Ja, mach das", "approve", { answerTaken: true }, { ...BY_SPEECH, known: false })).toEqual(["signal tooLate"]);
      expect(await saidOver("Ja, mach das", "approve", { answerTaken: true }, { ...BY_CLICK, known: false })).toEqual(["signal tooLate"]);
      expect(await saidOver("undeutlich", "approve", { answerTaken: true })).toEqual(["signal tooLate"]);
      expect(await saidOver("Ja, mach das", "approve", approved, { ...BY_CLICK, known: false })).toEqual([]);
    });

    it("is over just the same when it ends while their words are judged", async () => {
      const judged = async (text: string, meaning: Interjection, question: Parameters<typeof waiting>[0], ended: Partial<ReturnType<typeof setup>["state"]>) => {
        const verdict = deferred<Interjection>();
        const t = await waiting(question, { interpret: verdict.promise, transcripts: { undeutlich: { text: "Ja", confidence: 0.42 } } });
        await t.say(text);
        Object.assign(t.state, { question: null, answerTaken: false, ...ended });
        verdict.resolve(meaning);
        await t.settle();
        await t.settle();
        return t.log.slice(2);
      };
      // The answer they were asked for on the screen is there: they are not sent to it once more.
      expect(await judged("Ja, mach das", "approve", { ...BY_CLICK, known: false }, approved)).toEqual([]);
      expect(await judged("undeutlich", "approve", BY_SPEECH, {})).toEqual(["signal tooLate"]);
      expect(await judged("Ja", "approve", { ...BY_SPEECH, known: false, reading: true }, {})).toEqual(["signal tooLate"]);
      expect(await judged("Nein, lass das", "refuse", BY_SPEECH, denied)).toEqual(["signal refused"]);
      // Its turn is over, and the answer waits to be read.
      expect(await judged("Ja, mach das", "approve", { ...BY_CLICK, known: false }, { ...approved, running: false, waiting: true })).toEqual([]);
    });

    it("tells them of a yes that came too late once they have finished", async () => {
      for (const [first, sure] of [["Ja", true], ["undeutlich", false]] as const) {
        const t = await waiting(BY_SPEECH, { transcripts: { undeutlich: { text: "Ja", confidence: 0.42 } } });
        t.ports.interpret = async ({ text }) => (text === "Ja" ? "approve" : "message");
        t.events().onSpeechStart();
        Object.assign(t.state, { question: null, answerTaken: false });
        t.events().onUtterance(said(first));
        t.events().onSpeechStart();
        await t.settle();
        expect(t.log.filter((entry) => /^(?:approval|signal (?!heard))/.test(entry)), `sure: ${sure}`).toEqual([]);
        t.events().onUtterance(said("Und danach das Wetter"));
        await t.settle();
        await t.settle();
        expect(t.log.slice(-3), `sure: ${sure}`).toEqual(["add Und danach das Wetter", "signal added", "signal tooLate"]);
      }
    });

    it("lets the next message tell of an answer they silenced with a word to wait, or by calling everything off", async () => {
      for (const [text, meaning] of [["Moment", "stop"], ["Brich alles ab", "cancel"]] as const) {
        const verdict = deferred<Interjection>();
        const t = await waiting(BY_CLICK, { interpret: verdict.promise });
        await t.say(text);
        Object.assign(t.state, { question: null, running: false, waiting: true, ...approved });
        verdict.resolve(meaning);
        await t.settle();
        t.state.waiting = false;
        await t.say("Wie spät ist es?");
        expect(t.log.slice(2).filter((entry) => entry !== "signal heard"), text).toEqual(["silence", "submit Wie spät ist es? (heard: )"]);
      }
    });

    it("has their wish already, which the words that follow at once are about", async () => {
      for (const [text, meaning, does] of [
        ["Ja, genau", "approve", []],
        ["Ach nein, lass es ganz", "refuse", ["silence", "add Ach nein, lass es ganz", "signal added"]],
      ] as const) {
        const wish = deferred<Interjection>();
        const t = await waiting(BY_SPEECH);
        t.ports.interpret = async (words) => (words.text === "Lieber um neun" ? wish.promise : meaning);
        await t.say("Lieber um neun");
        t.events().onSpeechStart();
        wish.resolve("change");
        await t.settle();
        t.state.answerTaken = false;
        t.log.length = 0;
        t.events().onUtterance(said(text));
        await t.settle();
        await t.settle();
        expect(t.log.filter((entry) => entry !== "signal heard"), text).toEqual(does);
      }
    });

    it("is nothing to speak of once the turn is over", async () => {
      expect(await saidOver("Nein, lass das", "refuse", { running: false })).toEqual([]);
      expect(await saidOver("Ja, mach das", "approve", { running: false }, { ...BY_SPEECH, known: false })).toEqual([]);
    });

    it("leaves the rest as it is: a wish goes to the turn, a word to wait ends nothing, a halt to everything ends it", async () => {
      expect(await saidOver("Lieber um zehn", "change")).toEqual(["silence", "add Lieber um zehn", "signal added"]);
      expect(await saidOver("Moment", "stop")).toEqual(["silence"]);
      expect(await saidOver("Brich alles ab", "cancel")).toEqual(["silence", "stopTurn"]);
    });
  });

  describe("that ended just before they speak", () => {
    /** The approval is gone, `how`, and `after` ms later they say `text`, understood as `meaning`. */
    async function saidAfter(after: number, text: string, meaning: Interjection, how: Partial<ReturnType<typeof setup>["state"]>) {
      const t = await waiting(BY_CLICK, { interpret: meaning });
      t.conversation.sync();
      Object.assign(t.state, { question: null, answerTaken: false, ...how });
      t.conversation.sync();
      t.state.now += after;
      await t.say(text);
      await t.settle();
      return { judgedFor: t.judgedFor, did: t.log.filter((entry) => !["listen", "signal heard", "hold"].includes(entry)) };
    }
    const denied = { clicked: { id: "p1", answer: "refuse" } } as const;
    const approved = { clicked: { id: "p1", answer: "approve" } } as const;

    it("is still what their no is about, and the turn goes on: they hear that it was this step alone", async () => {
      expect(await saidAfter(250, "Nein, lass das", "refuse", denied)).toEqual({ judgedFor: ["p1"], did: ["signal refused"] });
      expect(await saidAfter(AFTER_APPROVAL_MS, "Stopp!", "refuse", denied)).toEqual({ judgedFor: ["p1"], did: ["signal refused"] });
      // It ran out, or was answered on another device: they are told that theirs did not count.
      expect(await saidAfter(1_000, "Nein, lass das", "refuse", {})).toEqual({ judgedFor: ["p1"], did: ["approval p1: refuse", "signal failed"] });
      expect(await saidAfter(1_000, "Nein, lass das", "refuse", { elsewhere: { id: "p1", answer: "approve" } })).toEqual({ judgedFor: ["p1"], did: ["approval p1: refuse", "signal failed"] });
      expect(await saidAfter(1_000, "Doch, mach es", "approve", denied)).toEqual({ judgedFor: ["p1"], did: ["approval p1: approve", "signal failed"] });
    });

    it("is not, once they have had time to turn to something else", async () => {
      expect(await saidAfter(AFTER_APPROVAL_MS + 1, "Lass das", "stop", denied)).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
      // Nor when the clock was set back since.
      expect(await saidAfter(-3_600_000, "Lass das", "stop", denied)).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
    });

    it("is what they speak of when the next one has only just taken its place, which nobody has read by then", async () => {
      const next = { question: { ...BY_CLICK, id: "p2", known: false } };
      expect(await saidAfter(UNSEEN_MS - 1, "Nein, lass das", "refuse", { ...denied, ...next })).toEqual({ judgedFor: ["p1"], did: ["signal refused"] });
      expect(await saidAfter(UNSEEN_MS, "Nein, lass das", "refuse", { ...denied, ...next, answerTaken: true })).toEqual({ judgedFor: ["p2"], did: ["silence", "approval p2: refuse", "signal refused"] });
      // After their yes a no is a halt to everything, with the next one waiting, too.
      expect(await saidAfter(300, "Nein, halt!", "stop", { ...approved, ...next })).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
    });

    it("keeps no halt from the work: not after their yes, and not one that is no answer", async () => {
      expect(await saidAfter(500, "Nein, halt!", "stop", approved)).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
      expect(await saidAfter(500, "Warte mal", "stop", denied)).toEqual({ judgedFor: ["p1"], did: ["silence", "stopTurn"] });
      expect(await saidAfter(500, "Brich alles ab", "cancel", denied)).toEqual({ judgedFor: ["p1"], did: ["silence", "stopTurn"] });
      // Over a slow line the page still shows what they have just said yes to.
      expect(await saidAfter(500, "Stopp!", "stop", { ...approved, question: BY_CLICK })).toEqual({ judgedFor: [undefined], did: ["silence", "stopTurn"] });
    });

    it("leaves a wish to the turn, and what is said over the answer to the answer", async () => {
      expect(await saidAfter(500, "Lieber um zehn", "change", denied)).toEqual({ judgedFor: ["p1"], did: ["silence", "add Lieber um zehn", "signal added"] });
      expect(await saidAfter(500, "Danke, das reicht", "stop", { ...denied, running: false, speaking: "reply", heard: "Gut, dann" })).toEqual({ judgedFor: [undefined], did: ["silence"] });
    });

    it("takes the second half of a spoken no for one, too", async () => {
      const t = await waiting(BY_SPEECH, { interpret: "refuse" });
      await t.say("Nein.");
      await t.settle();
      t.state.now += 1_200;
      t.state.answerTaken = false;
      await t.say("Lass das.");
      await t.settle();
      expect(t.judgedFor).toEqual(["p1", "p1"]);
      expect(t.log.filter((entry) => !/^(?:listen|signal heard|silence)$/.test(entry))).toEqual(["approval p1: refuse", "signal refused", "signal refused"]);
    });

    it("is forgotten with the chat it was asked in", async () => {
      const t = await waiting(BY_CLICK, { interpret: "stop" });
      t.conversation.sync();
      t.state.question = null;
      t.conversation.sync();
      t.conversation.changeChat();
      await t.say("Lass das");
      await t.settle();
      expect(t.judgedFor).toEqual([undefined]);
    });
  });

  describe("and they go on after a breath", () => {
    /** Says `first`, and `then` before it is understood: null for a sound that was nothing. */
    async function goingOn(first: [string, Interjection], then: [string, Interjection] | null, question: Parameters<typeof waiting>[0] = BY_SPEECH) {
      const t = await waiting(question, { transcripts: { kaputt: new Error("no speech service") } });
      const verdict = deferred<Interjection>();
      t.ports.interpret = async ({ text, before }) => {
        t.before.push(before);
        return text === first[0] ? verdict.promise : then![1];
      };
      await t.say(first[0]);
      t.events().onSpeechStart();
      verdict.resolve(first[1]);
      await t.settle();
      // Not yet: they are speaking.
      expect(t.log.some((entry) => entry.startsWith("approval"))).toBe(false);
      t.events().onUtterance(then && said(then[0]));
      await t.settle();
      await t.settle();
      return { ...t, came: t.log.filter((entry) => /^(?:add|approval|ask|stopTurn|signal (?!heard))/.test(entry)) };
    }

    it("takes what they go on with for the answer", async () => {
      const t = await goingOn(["Ja", "approve"], ["aber erst um zehn", "change"]);
      expect(t.before).toEqual(["", "Ja"]);
      expect(t.came).toEqual(["add aber erst um zehn", "approval p1: change", "signal added"]);
      expect((await goingOn(["Nein", "refuse"], ["Lieber um zehn", "change"])).came).toEqual(["add Lieber um zehn", "approval p1: change", "signal added"]);
      expect((await goingOn(["Ja", "approve"], ["Ach nein, lass es", "refuse"])).came).toEqual(["approval p1: refuse", "signal refused"]);
      expect((await goingOn(["Ja", "approve"], ["Ach was, brich alles ab", "cancel"])).came).toEqual(["stopTurn"]);
      expect((await goingOn(["Ja", "approve"], ["Mach das", "approve"])).came).toEqual(["approval p1: approve", "signal approved"]);
    });

    it("gives the yes after a sound, a hum or a wish for silence", async () => {
      for (const then of [null, ["Danke", "backchannel"], ["Und sei dabei still", "quiet"]] as const) {
        expect((await goingOn(["Ja", "approve"], then && [...then])).came).toEqual(["approval p1: approve", "signal approved"]);
      }
    });

    it("asks once more when they went on with something else, or nobody knows with what", async () => {
      expect((await goingOn(["Ja", "approve"], ["Wer kommt da?", "message"])).came).toEqual(["ask p1 again", "add Wer kommt da?", "signal added"]);
      expect((await goingOn(["Ja", "approve"], ["Moment", "stop"])).came).toEqual(["ask p1 again"]);
      expect((await goingOn(["Ja", "approve"], ["kaputt", "message"])).came).toEqual(["ask p1 again", "signal failed no speech service"]);
    });

    it("leaves a no as it is, whatever they add", async () => {
      expect((await goingOn(["Nein", "refuse"], ["Wie wird das Wetter?", "message"])).came).toEqual(["add Wie wird das Wetter?", "signal added", "approval p1: refuse", "signal refused"]);
      expect((await goingOn(["Nein", "refuse"], ["Wie wird das Wetter?", "message"], BY_CLICK)).came).toEqual(["add Wie wird das Wetter?", "signal added", "approval p1: refuse", "signal refused"]);
    });

    it("answers nothing that was answered on the page meanwhile", async () => {
      const t = await waiting(BY_SPEECH);
      const verdict = deferred<Interjection>();
      t.ports.interpret = () => verdict.promise;
      await t.say("Ja");
      t.events().onSpeechStart();
      verdict.resolve("approve");
      await t.settle();
      t.state.question = { ...BY_SPEECH, id: "p2" };
      t.state.clicked = { id: "p1", answer: "approve" };
      t.events().onUtterance(null);
      await t.settle();
      expect(t.log.some((entry) => entry.startsWith("approval"))).toBe(false);
    });

    /** A yes or no that is held when `change` happens. */
    async function heldWhile(answer: "approve" | "refuse", change: (t: Awaited<ReturnType<typeof waiting>>) => void) {
      const t = await waiting(BY_SPEECH);
      const verdict = deferred<Interjection>();
      t.ports.interpret = () => verdict.promise;
      await t.say(answer === "approve" ? "Ja" : "Nein");
      t.events().onSpeechStart();
      verdict.resolve(answer);
      await t.settle();
      change(t);
      t.events().onUtterance(null);
      await t.settle();
      return t.log.filter((entry) => /^(?:approval|signal (?!heard))/.test(entry));
    }

    it("reaches the approval it was said to when the page shows the next one by now", async () => {
      expect(await heldWhile("refuse", (t) => { t.state.question = { ...BY_SPEECH, id: "p2" }; })).toEqual(["approval p1: refuse", "signal refused"]);
    });

    it("tells them when the approval ran out meanwhile, and nothing when the turn has ended", async () => {
      expect(await heldWhile("approve", (t) => { t.state.question = null; t.state.answerTaken = false; })).toEqual(["approval p1: approve", "signal failed"]);
      expect(await heldWhile("approve", (t) => { t.state.question = null; t.state.running = false; })).toEqual([]);
    });

    it("keeps the no when the turn did not get what is to be different", async () => {
      const t = await waiting(BY_SPEECH);
      const verdict = deferred<Interjection>();
      t.ports.interpret = async ({ text }) => (text === "Nein" ? verdict.promise : "change");
      t.state.sends = false;
      await t.say("Nein");
      t.events().onSpeechStart();
      verdict.resolve("refuse");
      await t.settle();
      t.events().onUtterance(said("Lieber um zehn"));
      await t.settle();
      await t.settle();
      expect(t.log.slice(-4)).toEqual(["add Lieber um zehn", "signal failed", "approval p1: refuse", "signal refused"]);
    });

    it("does not count an unsure yes before a clear no", async () => {
      const t = await waiting(BY_SPEECH, { transcripts: { ja: { text: "Ja", confidence: 0.42 } } });
      const verdict = deferred<Interjection>();
      t.ports.interpret = async ({ text }) => (text === "Nein" ? verdict.promise : "approve");
      await t.say("ja");
      await t.say("Nein");
      t.events().onSpeechStart();
      verdict.resolve("refuse");
      await t.settle();
      t.events().onUtterance(said("ja"));
      await t.settle();
      await t.settle();
      expect(t.log.filter((entry) => /^(?:approval|ask)/.test(entry))).toEqual(["ask p1 again", "ask p1 again"]);
    });
  });

  it("takes no yes or no from an admin to a question that is put to somebody else, and leaves that person's work alone", async () => {
    const theirs = async (text: string, meaning: Interjection, ended = false) => {
      const t = setup({ interpret: meaning });
      await t.conversation.start();
      Object.assign(t.state, { running: true, question: { id: "q1", kind: "screen", anothers: true } });
      t.events().onSpeechStart();
      if (ended) t.state.question = null;
      t.events().onUtterance(said(text));
      await t.settle();
      await t.settle();
      expect(t.judgedFor).toEqual(["q1"]);
      return t.log.slice(2);
    };
    for (const meaning of ["approve", "refuse"] as const) {
      expect(await theirs("Nein, lass das", meaning)).toEqual(["silence", "signal onScreen"]);
      expect(await theirs("Nein, lass das", meaning, true)).toEqual([]);
    }
    expect(await theirs("Moment", "stop")).toEqual(["silence"]);
    expect(await theirs("Das Foyer", "message")).toEqual(["silence", "add Das Foyer", "signal onScreen"]);
    expect(await theirs("Brich alles ab", "cancel")).toEqual(["silence", "stopTurn"]);
  });

  it("says so when the answer was not taken", async () => {
    const t = await waiting(BY_SPEECH, { interpret: "approve" });
    t.state.answerTaken = false;
    await t.say("Freigeben");
    expect(t.log.slice(-2)).toEqual(["approval p1: approve", "signal failed"]);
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
    // Refused only then, it is nothing they have to be told of, and not of the talk that has begun since.
    const refusal = deferred<void>();
    t.ports.openMicrophone = (events) => ({ ...open(events), open: () => refusal.promise });
    const called = t.conversation.start("Hey Starling");
    t.conversation.stop();
    t.ports.openMicrophone = open;
    expect(await t.conversation.start()).toBe(true);
    refusal.reject(new Error("Permission denied"));
    expect(await called).toBe(false);
    expect(t.conversation.active).toBe(true);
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

  it.each([
    ["ended", (t: ReturnType<typeof setup>) => t.conversation.stop()],
    ["gone over to another chat", (t: ReturnType<typeof setup>) => t.conversation.changeChat()],
  ])("does not even have understood what still waited for that when it has %s", async (_how, end) => {
    const t = setup({ transcripts: { eins: new Promise<Transcript>(() => undefined) } });
    await t.conversation.start();
    await t.say("eins");
    await t.say("zwei");
    end(t);
    await t.settle();
    expect(t.transcribed).toEqual(["eins"]);
  });
});

describe("called by its wake word", () => {
  const WORD = "Hey Starling";
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** A talk that began with the wake word, whose clock goes with the timers. */
  async function calledTalk(options: Setup = {}, word = WORD) {
    const t = setup(options);
    const pass = async (ms: number) => {
      // Step by step, as the clock is read in between.
      for (let gone = 0; gone < ms; gone += 500) {
        t.state.now += 500;
        await vi.advanceTimersByTimeAsync(500);
      }
      await flush();
    };
    const end = async (name: string) => {
      t.events().onUtterance(said(name));
      // Blob.text() resolves on a task of its own, which is no timer.
      await new Promise((done) => setImmediate(done));
      await flush();
    };
    const say = async (name: string) => {
      t.events().onSpeechStart();
      await end(name);
    };
    await t.conversation.start(word);
    t.log.length = 0;
    return { ...t, pass, say, end };
  }

  it("asks whether its first words were for the assistant, sends them without the call, and does not ask again", async () => {
    const t = await calledTalk();
    await t.say("Hey Sterling, wie wird das Wetter?");
    expect(t.interpreted).toEqual([["Hey Sterling, wie wird das Wetter?", "call", WORD]]);
    expect(t.log).toEqual(["signal heard", "submit Wie wird das Wetter?"]);
    t.state.running = false;
    await t.say("Und morgen?");
    await t.say("Hey Starling, hör auf damit.");
    expect(t.interpreted).toHaveLength(2);
    expect(t.interpreted[1]).toEqual(["Hör auf damit.", "work", ""]);
  });

  it("takes the words for its own that begin with a clear call, and asks about any others", async () => {
    const clear = await calledTalk({ called: ["backchannel"] });
    clear.state.calledClearly = true;
    await clear.say("Und nun das Wetter für morgen.");
    expect([clear.interpreted.length, clear.log.at(-1)]).toEqual([1, "signal heard"]);
    await clear.say("Hey Stalin, und morgen?");
    expect([clear.interpreted.length, clear.log.at(-1)]).toEqual([1, "submit Und morgen?"]);
    const yes = await calledTalk({ interpret: "approve" });
    Object.assign(yes.state, { calledClearly: true, running: true, question: { id: "a1", kind: "approval", bySpeech: true } });
    await yes.say("Hey Starling, ja, mach das.");
    expect(yes.log).toContain("approval a1: approve");
  });

  it("knows whether anybody has said anything to it by now, from the moment it was called", async () => {
    const t = await calledTalk({ called: ["backchannel", "message"] });
    expect(t.conversation.calledInVain).toBe(true);
    await t.say("Hey Starling?");
    await t.say("Kommst du zum Essen?");
    expect(t.conversation.calledInVain).toBe(true);
    await t.say("Wie wird das Wetter?");
    expect(t.conversation.calledInVain).toBe(false);
    t.conversation.stop();
    // The browser still asks whether the page may have the microphone.
    const opened = t.conversation.start(WORD);
    expect(t.conversation.calledInVain).toBe(true);
    await opened;
    t.conversation.stop();
    expect(t.conversation.calledInVain).toBe(false);
    await t.conversation.start();
    expect(t.conversation.calledInVain).toBe(false);
  });

  it("leaves a wake word of a single word in what they say later on, where it may belong to that", async () => {
    const t = await calledTalk({}, "Computer");
    await t.say("Computer, was kostet ein Drucker?");
    t.state.running = false;
    await t.say("Computer kaufen lohnt sich nicht?");
    t.state.running = false;
    await t.say("Computer?");
    expect(t.log.filter((line) => line.startsWith("submit"))).toEqual(["submit Was kostet ein Drucker?", "submit Computer kaufen lohnt sich nicht?"]);
  });

  it("drops what was said to somebody else, and hears the next words as the first ones", async () => {
    const t = await calledTalk({ called: ["backchannel", "backchannel", "message"] });
    await t.say("Und nun das Wetter für morgen.");
    await t.say("Kommst du zum Essen?");
    expect(t.log.filter((line) => line !== "signal heard")).toEqual([]);
    await t.say("Schreib Anna, dass ich komme.");
    expect(t.interpreted.map(([, during]) => during)).toEqual(["call", "call", "call"]);
    expect(t.log.at(-1)).toBe("submit Schreib Anna, dass ich komme.");
  });

  it("closes the microphone when nobody says anything to it, and not while they are at it", async () => {
    const t = await calledTalk({ called: ["backchannel"] });
    await t.pass(5_000);
    await t.say("Und nun das Wetter für morgen.");
    await t.pass(CALL_MS - 5_500);
    expect(t.state.closed).toBe(false);
    await t.pass(500);
    expect(t.log.at(-1)).toBe("nobody came");
    expect(t.state.closed).toBe(true);
    // Once.
    await t.pass(60_000);
    expect(t.log.filter((line) => line === "nobody came")).toHaveLength(1);
  });

  it("hears what they began in time to its end, and then goes by what that was", async () => {
    for (const [meaning, last] of [["backchannel", "nobody came"], ["message", "submit Wie wird das Wetter?"]] as const) {
      const t = await calledTalk({ called: [meaning] });
      await t.pass(CALL_MS - 500);
      t.events().onSpeechStart();
      await t.pass(4_000);
      expect(t.state.closed).toBe(false);
      await t.end("Wie wird das Wetter?");
      expect(t.log.at(-1)).toBe(last);
      await t.pass(60_000);
      expect(t.state.closed).toBe(meaning === "backchannel");
    }
  });

  it("waits for the recogniser and the judge, and not for what somebody begins after that time", async () => {
    const meaning = deferred<Interjection>();
    const t = await calledTalk({ called: [meaning.promise] });
    await t.pass(CALL_MS - 1_000);
    await t.say("Kommst du zum Essen?");
    await t.pass(3_000);
    expect(t.state.closed).toBe(false);
    t.events().onSpeechStart();
    meaning.resolve("backchannel");
    await flush();
    expect(t.log.at(-1)).toBe("nobody came");
  });

  it("goes on by a cough, and by whatever nobody said", async () => {
    const t = await calledTalk({ transcripts: { noise: { text: "[Musik]" } } });
    t.events().onSpeechStart();
    t.events().onUtterance(null);
    await t.say("noise");
    expect(t.interpreted).toEqual([]);
    await t.pass(CALL_MS);
    expect(t.log.at(-1)).toBe("nobody came");
  });

  it("gives them the time anew when they only called once more", async () => {
    const t = await calledTalk();
    await t.pass(10_000);
    await t.say("Hey Starling?");
    expect(t.interpreted).toEqual([]);
    expect(t.log).toEqual(["signal heard"]);
    await t.pass(CALL_MS - 500);
    expect(t.state.closed).toBe(false);
    await t.pass(500);
    expect(t.log.at(-1)).toBe("nobody came");
  });

  it("closes nothing any more when they call once more in the middle of the talk", async () => {
    const t = await calledTalk();
    await t.say("Hey Starling, wie wird das Wetter?");
    t.state.running = false;
    await t.say("Hey Starling?");
    await t.pass(60_000);
    expect(t.state.closed).toBe(false);
  });

  it("says nothing to a chat that is opened while the judge thinks it over", async () => {
    const meaning = deferred<Interjection>();
    const t = await calledTalk({ called: [meaning.promise, "message"] });
    await t.say("Schreib Anna, dass ich komme.");
    t.conversation.changeChat();
    meaning.resolve("message");
    await flush();
    expect(t.log).toEqual(["signal heard"]);
    // Nor do they count as the first ones of the chat that is open now.
    await t.say("Wie wird das Wetter?");
    expect(t.interpreted.map(([, during]) => during)).toEqual(["call", "call"]);
    expect(t.log.at(-1)).toBe("submit Wie wird das Wetter?");
  });

  it("does not count its own voice as their time", async () => {
    const t = await calledTalk();
    t.state.speaking = "line";
    await t.pass(CALL_MS + 5_000);
    t.state.speaking = null;
    expect(t.state.closed).toBe(false);
    await t.pass(CALL_MS - 5_500);
    expect(t.state.closed).toBe(false);
    await t.pass(500);
    expect(t.log.at(-1)).toBe("nobody came");
  });

  it("gives them their time from the end of what was read to them, however long that took", async () => {
    const t = await calledTalk();
    t.state.speaking = "reply";
    t.conversation.sync();
    await t.pass(CALL_MS - 1_000);
    t.state.speaking = null;
    t.conversation.sync();
    await t.pass(CALL_MS - 500);
    expect(t.state.closed).toBe(false);
    await t.pass(500);
    expect(t.log.at(-1)).toBe("nobody came");
    // They have spoken to it meanwhile: nothing ends then.
    const spoken = await calledTalk();
    await spoken.say("Wie wird das Wetter?");
    spoken.state.speaking = "reply";
    spoken.conversation.sync();
    spoken.state.speaking = null;
    spoken.conversation.sync();
    await spoken.pass(60_000);
    expect(spoken.state.closed).toBe(false);
  });

  it("gives them no time anew for every line about its work", async () => {
    const t = await calledTalk();
    for (let gone = 0; gone < CALL_MS; gone += 5_000) {
      expect(t.state.closed).toBe(false);
      t.state.speaking = "line";
      t.conversation.sync();
      await t.pass(1_000);
      t.state.speaking = null;
      t.conversation.sync();
      await t.pass(4_000);
    }
    expect(t.log.at(-1)).toBe("nobody came");
  });

  const BROKEN = new Error("no speech service");

  it("gives them their time once more when what they said was lost, and only once", async () => {
    const t = await calledTalk({ transcripts: { eins: BROKEN, zwei: BROKEN } });
    await t.pass(CALL_MS - 1_000);
    await t.say("eins");
    await t.pass(CALL_MS - 1_000);
    await t.say("zwei");
    await t.pass(500);
    expect(t.state.closed).toBe(false);
    await t.pass(500);
    expect(t.log.filter((line) => line !== "signal heard")).toEqual(["signal failed no speech service", "signal failed no speech service", "nobody can be understood"]);
  });

  it("hears them to the end, and does what they say, however much was lost before", async () => {
    const second = deferred<Transcript>();
    const t = await calledTalk({ transcripts: { eins: BROKEN, zwei: second.promise } });
    // In one go: nobody knows yet that the first one is lost.
    await t.say("eins");
    await t.say("zwei");
    t.events().onSpeechStart();
    second.reject(BROKEN);
    await t.pass(500);
    expect([t.state.closed, t.log.at(-1)]).toEqual([false, "signal failed no speech service"]);
    await t.pass(CALL_MS);
    await t.end("Wie wird das Wetter?");
    expect(t.log.at(-1)).toBe("submit Wie wird das Wetter?");
    // In a talk that has begun nothing that is lost has its time.
    for (let index = 0; index < 3; index += 1) await t.say("eins");
    await t.pass(60_000);
    expect(t.state.closed).toBe(false);
  });

  it("does not listen on to a television of which it understands only a part", async () => {
    const t = await calledTalk({ transcripts: { lost: BROKEN }, called: ["backchannel"] });
    const from = t.state.now;
    for (let passage = 0; passage < 40 && !t.state.closed; passage += 1) {
      await t.say(passage % 2 ? "Und nun zum Sport." : "lost");
      await t.pass(4_000);
    }
    expect([t.state.closed, t.state.now - from <= 2 * CALL_MS + 4_000]).toEqual([true, true]);
  });

  it("ends in time while it tells them of that, and reads them to the end what it has for them", async () => {
    const t = await calledTalk({ transcripts: { eins: BROKEN, zwei: BROKEN } });
    await t.say("eins");
    t.state.speaking = "reply";
    t.conversation.sync();
    await t.pass(CALL_MS + 5_000);
    t.state.speaking = null;
    t.conversation.sync();
    await t.pass(CALL_MS - 500);
    await t.say("zwei");
    expect(t.state.closed).toBe(false);
    t.state.speaking = "line";
    await t.pass(500);
    expect(t.log.at(-1)).toBe("nobody can be understood");
  });

  it("says when it ends whether the last they said was lost", async () => {
    const hangs = new Promise<Transcript>(() => undefined);
    for (const [then, ends] of [["", "nobody can be understood"], ["noise", "nobody came"], ["Kommst du zum Essen?", "nobody came"], ["hangs", "nobody can be understood"]] as const) {
      const t = await calledTalk({ transcripts: { hangs, noise: { text: "[Musik]" } }, called: ["backchannel"] });
      await t.say("hangs");
      await t.pass(TRANSCRIBE_LIMIT_MS);
      expect([t.state.closed, t.log.at(-1)?.startsWith("signal failed")]).toEqual([false, true]);
      if (then) await t.say(then);
      await t.pass(CALL_MS - 500);
      expect(t.state.closed).toBe(false);
      await t.pass(TRANSCRIBE_LIMIT_MS);
      expect(t.log.at(-1), then).toBe(ends);
    }
  });

  it("has no such time once they have spoken to it, nor when it was called by hand", async () => {
    const spoken = await calledTalk();
    await spoken.say("Wie wird das Wetter?");
    await spoken.pass(60_000);
    expect(spoken.state.closed).toBe(false);
    spoken.conversation.stop();
    spoken.state.running = false;
    await spoken.conversation.start();
    await spoken.say("Hey Starling, was heißt das?");
    expect(spoken.log.at(-1)).toBe("submit Hey Starling, was heißt das?");
    await spoken.pass(60_000);
    expect(spoken.log).not.toContain("nobody came");
  });

  it("ends with the talk: nobody is told of it later", async () => {
    const t = await calledTalk();
    t.conversation.stop();
    await t.conversation.start();
    await t.pass(60_000);
    expect(t.log).not.toContain("nobody came");
  });

  it("asks once more after a yes that came first, for somebody on the telephone may have said it", async () => {
    const t = await calledTalk({ interpret: "approve" });
    t.state.running = true;
    t.state.question = { id: "a1", kind: "approval", bySpeech: true };
    await t.say("Hey Starling, ja, mach das.");
    expect(t.interpreted).toEqual([["Hey Starling, ja, mach das.", "call", WORD], ["Ja, mach das.", "work", ""]]);
    expect(t.judgedFor).toEqual(["a1", "a1"]);
    expect(t.log).toEqual(["signal heard", "ask a1 again"]);
    await t.say("Ja.");
    expect(t.log.slice(2)).toEqual(["signal heard", "silence", "approval a1: approve", "signal approved"]);
  });

  it("takes a no at its word the first time", async () => {
    const t = await calledTalk({ interpret: "refuse" });
    t.state.running = true;
    t.state.question = { id: "a1", kind: "approval", bySpeech: true };
    await t.say("Hey Starling, nein.");
    expect(t.log).toContain("approval a1: refuse");
  });
});
