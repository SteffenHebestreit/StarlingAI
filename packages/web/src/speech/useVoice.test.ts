import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive, ref, watch, type Ref } from "vue";
import type { SpeechTiming } from "./speechPlayer";
import type { SpokenApproval } from "./approvalQuestion";
import type { ConversationPhase, Interjection as Kind } from "./voiceConversation";
import type { Utterance, VoiceCaptureEvents, VoiceCaptureOptions } from "./voiceCapture";

/**
 * The page's voice with everything around it invented: the store, the microphone and the speakers.
 * What is heard is the log of clips the speakers played, each under the text it was made from.
 */

type Message = { id: string; role: "user" | "assistant"; content: string; language?: string; steps?: Array<{ id: string; kind: "tool" | "note"; name: string }>; progress?: boolean; blocked?: boolean };

const world = vi.hoisted(() => ({
  heard: [] as string[],
  tones: [] as string[],
  /** Texts whose clip plays until it is let go on or cut off. */
  holding: new Set<string>(),
  clip: null as null | { text: string; end: () => void; paused: boolean },
  played: 0.55,
  /** Whether the screen is kept on. */
  screenOn: false,
  mic: null as null | { events: VoiceCaptureEvents; options: VoiceCaptureOptions; closed: boolean },
  /** They are speaking by the time it listens. */
  speaksAlready: false,
  /** What the browser's question for the microphone waits on. */
  permission: null as null | Promise<void>,
  /** Leaves the page. */
  leave: () => undefined as void,
  /** Locks the screen, or unlocks it. */
  lock: (_locked: boolean) => undefined as void,
  gateway: null as unknown,
}));

vi.mock("vue", async (original) => ({ ...await original<typeof import("vue")>(), onBeforeUnmount: (leave: () => void) => { world.leave = leave; } }));
vi.mock("@/desktop/screenLock", async () => {
  const locked = (await import("vue")).ref(false);
  world.lock = (now) => { locked.value = now; };
  return { screenLocked: () => locked };
});
vi.mock("@/stores/gateway", () => ({ useGatewayStore: () => world.gateway }));
vi.mock("@/stores/multimodal", () => ({
  useMultimodalStore: () => ({ config: { tts: { defaultLanguage: "German", speakReplySummaryMaxSentences: 3, api: "x", voices: {}, defaultVoiceId: "", defaultSpeaker: "" } } }),
}));
vi.mock("./browserVoice", () => ({ browserVoice: { available: () => false, speak: async () => undefined, pause() {}, resume() {}, played: () => 0 } }));
vi.mock("./audioOutput", () => ({
  playEarcon: (kind: string) => { world.tones.push(kind); },
  unlockAudio: () => undefined,
  webAudioSink: {
    play: async (audio: Blob, signal: AbortSignal) => {
      const text = await audio.text();
      if (signal.aborted) return;
      world.heard.push(text);
      if (!world.holding.has(text)) return;
      await new Promise<void>((resolve) => {
        world.clip = { text, end: resolve, paused: false };
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      world.clip = null;
    },
    pause: () => { if (world.clip) world.clip.paused = true; },
    resume: () => { if (world.clip) world.clip.paused = false; },
    played: () => world.played,
  },
}));
vi.mock("./screenAwake", () => ({ ScreenAwake: class { keep() { world.screenOn = true; } release() { world.screenOn = false; } } }));
vi.mock("./voiceCapture", () => ({
  VoiceCapture: class {
    readonly state: { events: VoiceCaptureEvents; options: VoiceCaptureOptions; closed: boolean };
    constructor(events: VoiceCaptureEvents, options: VoiceCaptureOptions) { this.state = { events, options, closed: false }; world.mic = this.state; }
    async open() { await world.permission; await this.state.options.soundBefore?.().catch(() => null); }
    listen() { if (world.speaksAlready) this.state.events.onSpeechStart?.(); }
    record() {}
    finish() {}
    setBargeIn() {}
    setEndSilence() {}
    close() { this.state.closed = true; }
  },
}));

const { useVoice } = await import("./useVoice");

function invent() {
  const calls: string[] = [];
  const gateway = reactive({
    messages: [] as Message[],
    isLoading: false,
    currentSessionId: "s-1" as string | null,
    currentSessionTranscriptLoading: false,
    liveProgress: null as null | { text: string; kind: string },
    pendingApproval: null as null | { approvalId: string; spokenApproval?: SpokenApproval; askedOf?: string },
    /** The approval they have answered on the page, and how. */
    clickedApproval: null as null | { id: string; approved: boolean },
    approvalAnswer: (id: string) => (gateway.clickedApproval?.id === id ? { approved: gateway.clickedApproval.approved, clicked: true } : null),
    /** Whether the server takes an answer to it. */
    approvalTaken: true,
    pendingInputRequest: null as null | { inputId: string; question: string; choices?: string[]; askedOf?: string },
    sessionUserInputs: [] as Array<{ inputId: string }>,
    pendingIntervention: null as null | { reasonCode: string },
    awaitedApprover: null as null | { approvalId: string; toolName: string; approverRoles: string[] },
    transcripts: {} as Record<string, { text: string; language?: string; confidence?: number }>,
    kind: "message" as Kind,
    /** A verdict that is still to come. */
    meaning: null as null | Promise<Kind>,
    timings: [] as Array<Record<string, unknown>>,
    streamSpeech: async ({ text }: { text: string }) => new Blob([text]),
    summarizeForSpeech: async () => { calls.push("summary"); return "Die Kurzfassung."; },
    warmSpeech: async () => 0,
    transcribeAudio: async (audio: Blob) => gateway.transcripts[await audio.text()] ?? { text: await audio.text(), language: "de" },
    /** What the last words were judged by, beside themselves. */
    judgedBy: {} as { request?: string; approval?: string },
    interpretInterjection: async ({ text, during, saying, before, ...judgedBy }: { text: string; during: string; saying?: string; before?: string; request?: string; approval?: string }) => {
      gateway.judgedBy = judgedBy;
      calls.push(`interpret ${during} "${text}" over "${saying ?? ""}"${before ? ` after "${before}"` : ""}`);
      return await gateway.meaning ?? gateway.kind;
    },
    respondInput: async (id: string, text: string) => { calls.push(`answer ${id} ${text}`); gateway.pendingInputRequest = null; return true; },
    respondApproval: async (id: string, approved: boolean, how: { spoken?: boolean; differently?: boolean } = {}) => {
      calls.push(`${approved ? "approve" : "refuse"} ${id} ${Object.keys(how).join(" ")}`);
      if (gateway.approvalTaken) gateway.pendingApproval = null;
      return gateway.approvalTaken;
    },
    cancelTurn: async () => { calls.push("cancel"); gateway.isLoading = false; },
    reportVoiceTiming: async (sessionId: string | null, timing: Record<string, unknown>) => { gateway.timings.push({ sessionId, ...timing }); },
  });
  return { gateway, calls };
}

/** `before` is what the store holds when the page opens. */
function setup(before: { messages?: Message[]; isLoading?: boolean } = {}, page: { notes?: boolean; heard?: Ref<boolean>; noSwitch?: boolean } = {}) {
  const { gateway, calls } = invent();
  Object.assign(gateway, before);
  world.gateway = gateway;
  const sent: Array<{ text: string; mark: unknown }> = [];
  let refused = false;
  let delivery: Promise<void> | null = null;
  const voice = useVoice({
    ...page,
    ttsAvailable: ref(true),
    recordSilenceMs: ref(1_200),
    appendToComposer: () => undefined,
    submit: async (text) => {
      await delivery;
      if (refused) return false;
      sent.push({ text, mark: voice.spokenMark(text) });
      if (gateway.isLoading) return true;
      gateway.messages.push({ id: `u-${sent.length}`, role: "user", content: text }, { id: "streaming", role: "assistant", content: "", steps: [] });
      gateway.isLoading = true;
      return true;
    },
  });
  /** Lets what is under way happen, and `ms` pass. */
  const pass = async (ms = 0) => { for (let step = 0; step < 5; step += 1) { await vi.advanceTimersByTimeAsync(step === 0 ? ms : 0); await nextTick(); } };
  const say = async (text: string) => {
    world.mic!.events.onSpeechStart?.();
    await pass(400);
    const utterance: Utterance = { audio: new Blob([text]), speechMs: 800, sinceSnapshot: true };
    world.mic!.events.onUtterance(utterance);
    await pass();
  };
  const answer = async (content: string) => {
    gateway.messages = [...gateway.messages.filter((message) => message.id !== "streaming"), { id: `a-${gateway.messages.length}`, role: "assistant", content }];
    gateway.isLoading = false;
    await pass();
  };
  const phase = (): ConversationPhase => voice.phase.value;
  return { gateway, calls, sent, voice, pass, say, answer, phase, refuse: (on = true) => { refused = on; }, deliverAfter: (until: Promise<void>) => { delivery = until; } };
}
type World = ReturnType<typeof setup>;

const later = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** From here on transcripts take 200 ms and verdicts 400 ms, or what is given for the words. */
function takingTime(t: World, words: Record<string, { transcribe?: number; judge?: number; kind?: Kind }> = {}): void {
  const { transcribeAudio, interpretInterjection } = t.gateway;
  t.gateway.transcribeAudio = async (audio) => { await later(words[await audio.text()]?.transcribe ?? 200); return transcribeAudio(audio); };
  t.gateway.interpretInterjection = async (request) => {
    await interpretInterjection(request);
    await later(words[request.text]?.judge ?? 400);
    return words[request.text]?.kind ?? "message";
  };
}
const begin = (): void => { world.mic!.events.onSpeechStart?.(); };
const end = (text: string): void => { world.mic!.events.onUtterance({ audio: new Blob([text]), speechMs: 900, sinceSnapshot: true }); };

const PROSE = "Morgen bleibt es trocken. Am Nachmittag wird es windig.";
const WITH_LIST = `${PROSE}\n\n- 8 Uhr: 4 Grad\n- 14 Uhr: 11 Grad`;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(world, { heard: [], tones: [], holding: new Set(), clip: null, played: 0.55, mic: null, speaksAlready: false, permission: null });
  const target = { addEventListener: () => undefined, removeEventListener: () => undefined, visibilityState: "visible" };
  vi.stubGlobal("document", target);
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval, ...target });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  world.lock(false);
  await nextTick();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function talking(page: { notes?: boolean; heard?: Ref<boolean>; noSwitch?: boolean } = {}) {
  const t = setup({}, page);
  await t.voice.toggleConversation();
  await t.pass();
  world.heard.length = 0;
  return t;
}

describe("a spoken exchange", () => {
  it("marks the message as spoken and reads the opening of the answer, with no summary made", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    expect(t.sent).toEqual([{ text: "Wie wird das Wetter?", mark: { spoken: true } }]);
    await t.answer(WITH_LIST);
    expect(world.heard.join(" ")).toBe(PROSE);
    expect(t.calls).toEqual([]);
    expect(t.phase()).toBe("listening");
  });

  it("says what a check noted at the end of the answer on a page that shows it as a caption", async () => {
    const NOTED = `${WITH_LIST}\n\n⚠️ **Die Prüfung hat diese Antwort beanstandet.** „Es bleibt nicht trocken.“`;
    for (const [page, said] of [[{ notes: true }, `${PROSE} Die Prüfung hat diese Antwort beanstandet.`], [{}, PROSE]] as const) {
      const t = await talking(page);
      await t.say("Wie wird das Wetter?");
      await t.answer(NOTED);
      expect(world.heard.join(" ")).toBe(said);
      world.heard.length = 0;
    }
  });

  it("sums up an answer that opens with a table, and says the check's note after it", async () => {
    const t = await talking({ notes: true });
    await t.say("Was kostet das?");
    await t.answer(`| Ware | Preis |\n|---|---|\n${"| Ein langes Kabel für den Garten | 9 Euro |\n".repeat(20)}\n⚠️ **Die Prüfung hat diese Antwort beanstandet.** Der Preis ist nicht belegt.`);
    expect(world.heard.join(" ")).toBe("Die Kurzfassung. Die Prüfung hat diese Antwort beanstandet.");
    expect(t.calls).toEqual(["summary"]);
    // Also when there is no summary to be had.
    world.heard.length = 0;
    t.gateway.summarizeForSpeech = async () => { throw new Error("busy"); };
    await t.say("Und das andere?");
    await t.answer(`| Ware | Preis |\n|---|---|\n${"| Ein kurzes Kabel für den Garten | 5 Euro |\n".repeat(20)}\n⚠️ **Die Prüfung hat diese Antwort beanstandet.** Der Preis ist nicht belegt.`);
    expect(world.heard.join(" ")).toMatch(/Die Prüfung hat diese Antwort beanstandet\.$/);
  });

  it("does not mark a message that was typed while the conversation is on", async () => {
    const t = await talking();
    expect(t.voice.spokenMark("Getippt")).toBeUndefined();
  });

  it("reports how long it took, once, and nothing for reading it again", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    await t.pass(2_000);
    await t.answer(PROSE);
    expect(t.gateway.timings).toHaveLength(1);
    expect(t.gateway.timings[0]).toMatchObject({ sessionId: "s-1", interrupted: false, transcribeMs: 0 });
    expect(t.gateway.timings[0]!["answerMs"]).toBeGreaterThanOrEqual(2_000);
    expect(t.gateway.timings[0]!["firstSoundMs"]).toBeGreaterThanOrEqual(2_000);
    await t.voice.replay();
    await t.pass();
    expect(t.gateway.timings).toHaveLength(1);
  });

  it("says no word of acknowledgement for a quick answer, and one when the turn does some work", async () => {
    const t = await talking();
    await t.say("Danke");
    await t.pass(1_400);
    await t.answer("Gern.");
    expect(world.heard).toEqual(["Gern."]);

    world.heard.length = 0;
    await t.say("Such mir das raus");
    t.gateway.messages.at(-1)!.steps!.push({ id: "1", kind: "tool", name: "web_search" });
    await t.pass(2_100);
    expect(world.heard).toEqual(["Alles klar."]);
  });

  it("acknowledges a request whose turn shows no sign of work, after a while", async () => {
    const t = await talking();
    await t.say("Überleg mal");
    await t.pass(3_500);
    expect(world.heard).toEqual([]);
    await t.pass(1_500);
    expect(world.heard).toEqual(["Alles klar."]);
  });
});

describe("talking over the answer", () => {
  async function answering() {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    world.holding.add("Morgen bleibt es trocken.");
    await t.answer(PROSE);
    expect(world.clip?.text).toBe("Morgen bleibt es trocken.");
    return t;
  }

  it("holds the voice and lets it go on after a mhm", async () => {
    const t = await answering();
    t.gateway.kind = "backchannel";
    world.mic!.events.onSpeechStart?.();
    expect(world.clip?.paused).toBe(true);
    world.mic!.events.onUtterance({ audio: new Blob(["Mhm."]), speechMs: 300, sinceSnapshot: true });
    await t.pass();
    expect(world.clip?.paused).toBe(false);
    world.clip!.end();
    await t.pass();
    expect(t.gateway.timings).toEqual([expect.objectContaining({ held: 1, wentOn: 1, interrupted: false, pieces: 2 })]);
    expect(t.calls).toEqual(['interpret reply "Mhm." over "Morgen bleibt"']);
    expect(t.sent).toHaveLength(1);
  });

  it("ends the voice for anything else, and sends it with what had been heard", async () => {
    const t = await answering();
    await t.say("Und übermorgen?");
    expect(world.clip).toBeNull();
    expect(t.sent.at(-1)).toEqual({ text: "Und übermorgen?", mark: { spoken: true, heardReply: "Morgen bleibt" } });
    expect(t.gateway.timings).toHaveLength(1);
    expect(t.gateway.timings[0]).toMatchObject({ interrupted: true });
  });

  it("reports how loud the answer came back through the loudspeaker, and not how loud the person was", async () => {
    const t = await answering();
    const hear = (...levels: number[]) => { for (const level of levels) world.mic!.events.onLevel!(level); };
    // Three in a row are as long as it takes to interrupt: 6, 5 and 7 percent.
    hear(0.02, 0.06, 0.05, 0.07, 0.01);
    // Their voice is told of once it has been loud for as long, so its first levels come before that.
    hear(0.5, 0.6, 0.7);
    world.mic!.events.onSpeechStart?.();
    hear(0.8, 0.8, 0.8, 0.8);
    world.mic!.events.onUtterance(null);
    await t.pass();
    world.clip!.end();
    await t.pass();
    hear(0.9, 0.9, 0.9, 0.9);
    expect(t.gateway.timings).toEqual([expect.objectContaining({ loudestLevel: 5, held: 1, wentOn: 1 })]);
  });

  it("takes nothing as heard of an answer that was still being prepared", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    // Opens with a list, so it needs a summary, and that never comes.
    t.gateway.summarizeForSpeech = () => new Promise<string>(() => undefined);
    await t.answer(`- ${"8 Uhr: vier Grad und leichter Wind aus Nordwest\n- ".repeat(20)}`);
    expect(t.phase()).toBe("speaking");
    await t.say("Und übermorgen?");
    expect(t.calls.at(-1)).toBe('interpret reply "Und übermorgen?" over ""');
    expect(t.sent.at(-1)!.mark).toEqual({ spoken: true, heardReply: "" });
  });

  it("does not begin to read while the person is speaking, and never reads what a new message replaced", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    world.mic!.events.onSpeechStart?.();
    await t.answer(PROSE);
    expect(world.heard).toEqual([]);
    world.mic!.events.onUtterance({ audio: new Blob(["Nein, das in Lindenau"]), speechMs: 900, sinceSnapshot: true });
    await t.pass();
    expect(t.sent).toHaveLength(2);
    // The model must not take for told what nobody heard.
    expect(t.sent[1]!.mark).toEqual({ spoken: true, heardReply: "" });
    await t.pass();
    expect(world.heard).toEqual([]);
  });
});

describe("a turn that asks or ends while the person speaks", () => {
  const begin = async (t: Awaited<ReturnType<typeof talking>>) => { world.mic!.events.onSpeechStart?.(); await t.pass(300); };
  const finish = async (t: Awaited<ReturnType<typeof talking>>, text: string) => {
    world.mic!.events.onUtterance({ audio: new Blob([text]), speechMs: 800, sinceSnapshot: true });
    await t.pass();
  };
  const deferred = () => { let settle!: (kind: Kind) => void; const promise = new Promise<Kind>((resolve) => { settle = resolve; }); return { promise, settle }; };

  it("reads a question that came while they spoke, and only then takes an answer to it", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    await begin(t);
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(1_100);
    await finish(t, "Ja, genau.");
    expect(t.calls).toEqual(['interpret work "Ja, genau." over "" after "Räum mein Postfach auf"']);
    await t.pass(1_100);
    expect(world.heard.at(-1)).toBe("Soll ich alle vierzig löschen?");
    await t.say("Nein");
    expect(t.calls.at(-1)).toBe("answer q1 Nein");
  });

  it("reads a question after all that they spoke over before its first sound", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    let made!: () => void;
    const synthesize = t.gateway.streamSpeech;
    t.gateway.streamSpeech = async (request) => { await new Promise<void>((resolve) => { made = resolve; }); return synthesize(request); };
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(1_100);
    expect(t.phase()).toBe("speaking");
    await t.say("Und die von gestern auch");
    expect(t.calls.filter((call) => call.startsWith("answer"))).toEqual([]);
    made();
    await t.pass();
    expect(world.heard.at(-1)).toBe("Soll ich alle vierzig löschen?");
  });

  it("ends the reading of a question that was answered on the page, and a stop over it leaves the turn alone", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    world.holding.add("Soll ich alle vierzig löschen?");
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(1_100);
    expect(world.clip?.text).toBe("Soll ich alle vierzig löschen?");
    t.gateway.kind = "stop";
    await begin(t);
    t.gateway.pendingInputRequest = null;
    await t.pass();
    expect(world.clip).toBeNull();
    await finish(t, "Stopp");
    expect(t.calls).not.toContain("cancel");
  });

  it("takes the answer to a question that is on the screen only when nothing is to be said while it works", async () => {
    const t = await talking();
    t.voice.speechUpdates.value = "off";
    await t.say("Räum mein Postfach auf");
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(1_100);
    expect(world.heard).toEqual([]);
    await t.say("Nein");
    expect(t.calls).toEqual(["answer q1 Nein"]);
  });

  it("reads the questions of a turn that ran before the conversation, or the page itself, was opened, and its answer", async () => {
    for (const pageOpen of [true, false]) {
      world.heard.length = 0;
      const running = { messages: [{ id: "u-1", role: "user" as const, content: "Räum mein Postfach auf" }, { id: "streaming", role: "assistant" as const, content: "", steps: [] }], isLoading: true };
      const t = setup(pageOpen ? {} : running);
      if (pageOpen) Object.assign(t.gateway, running);
      t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
      await t.pass(30_000);
      await t.voice.toggleConversation();
      await t.pass(1_100);
      expect(world.heard).toEqual(["Soll ich alle vierzig löschen?"]);
      await t.say("Ja");
      expect(t.calls).toEqual(["answer q1 Ja"]);
      await t.answer(PROSE);
      expect(world.heard.join(" ")).toContain(PROSE);
    }
  });

  it("takes the answer to a question of which something was heard, spoken over it or after it was silenced", async () => {
    for (const silenced of [false, true]) {
      const t = await talking();
      await t.say("Räum mein Postfach auf");
      world.holding.add("Soll ich alle vierzig löschen?");
      t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
      await t.pass(1_100);
      expect(world.clip?.text).toBe("Soll ich alle vierzig löschen?");
      if (silenced) t.voice.stopSpeaking();
      await t.pass();
      await t.say("Nein");
      expect(t.calls.at(-1)).toBe("answer q1 Nein");
      expect(world.clip).toBeNull();
    }
  });

  it("takes the answer to a question no voice could be made for: it is on the screen", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    t.gateway.streamSpeech = () => Promise.reject(new Error("The speech service is down"));
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(1_100);
    await t.say("Nein");
    expect(t.calls).toEqual(["answer q1 Nein"]);
  });

  it("tells of an approval first, and reads the question that waits beside it once that is given", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    t.gateway.pendingApproval = { approvalId: "p1" };
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?" };
    await t.pass(3_100);
    expect(world.heard).toHaveLength(1);
    expect(world.heard).not.toContain("Soll ich alle vierzig löschen?");
    t.gateway.pendingApproval = null;
    await t.pass(1_100);
    expect(world.heard.slice(1)).toEqual(["Soll ich alle vierzig löschen?"]);
  });

  it("does not read the answer after a stop, and reads it after a hum or a wish for silence", async () => {
    for (const [kind, text, reads] of [["stop", "Stopp", false], ["backchannel", "Mhm, ja.", true], ["quiet", "Sei ruhig, mach weiter", true]] as const) {
      world.heard.length = 0;
      const t = await talking();
      await t.say("Wie wird das Wetter?");
      const verdict = deferred();
      t.gateway.meaning = verdict.promise;
      await t.say(text);
      await t.answer(PROSE);
      expect(world.heard).toEqual([]);
      verdict.settle(kind);
      await t.pass();
      expect(world.heard.join(" ")).toBe(reads ? PROSE : "");
      expect(t.sent).toHaveLength(1);
      expect(t.calls).not.toContain("cancel");
    }
  });

  it("tells of an answer nobody heard, and never of a line that was stopped", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    const verdict = deferred();
    t.gateway.meaning = verdict.promise;
    await t.say("Stopp");
    await t.answer(PROSE);
    verdict.settle("stop");
    t.gateway.meaning = null;
    await t.pass(10_000);
    await t.say("Wie spät ist es?");
    expect(t.sent.at(-1)!.mark).toEqual({ spoken: true, heardReply: "" });
  });

  it("has nothing to tell of a turn that was stopped", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    t.gateway.kind = "stop";
    world.mic!.events.onSpeechStart?.();
    world.mic!.events.onUtterance({ audio: new Blob(["Stopp"]), speechMs: 400, sinceSnapshot: true });
    // They go on at once, while the turn is being stopped.
    world.mic!.events.onSpeechStart?.();
    await t.pass();
    expect(t.calls).toContain("cancel");
    t.gateway.kind = "message";
    await finish(t, "Such lieber ein Hotel");
    expect(t.sent.at(-1)).toEqual({ text: "Such lieber ein Hotel", mark: { spoken: true } });
  });

  it("says nothing more once the page was left, of the answer or of a turn that still runs", async () => {
    for (const answered of [true, false]) {
      const t = await talking();
      await t.say("Wie wird das Wetter?");
      await begin(t);
      t.gateway.liveProgress = { text: "Drei Zelte sind in der engeren Wahl.", kind: "step" };
      await t.pass();
      if (answered) await t.answer(PROSE);
      world.leave();
      await t.pass(5_000);
      expect(world.heard).toEqual([]);
      expect(world.mic!.closed).toBe(true);
    }
  });
});

describe("a sentence begun before the one before it was understood", () => {
  /** A quick answer is there before its question's second sentence has ended. */
  async function whileTheAnswerComes(second: string, kind: Kind) {
    const t = await talking();
    takingTime(t, { "Wie spät ist es?": { transcribe: 700 }, [second]: { kind } });
    begin();
    await t.pass(1_000);
    end("Wie spät ist es?");
    await t.pass(300);
    begin();
    await t.pass(2_000);
    await t.answer("Es ist zehn nach neun.");
    end(second);
    await t.pass(2_000);
    return t;
  }

  it("lets the answer be read after a hum, ends it with a halt, and says of a message that it was not heard", async () => {
    let t = await whileTheAnswerComes("Mhm, genau.", "backchannel");
    expect(t.sent).toHaveLength(1);
    expect(world.heard.join(" ")).toBe("Es ist zehn nach neun.");
    world.heard.length = 0;
    t = await whileTheAnswerComes("Ach lass, ich seh schon.", "stop");
    expect(t.sent).toHaveLength(1);
    t = await whileTheAnswerComes("Und wie wird das Wetter?", "message");
    expect(t.sent.at(-1)).toEqual({ text: "Und wie wird das Wetter?", mark: { spoken: true, heardReply: "" } });
    expect(world.heard).toEqual([]);
  });

  async function answering() {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    world.holding.add("Morgen bleibt es trocken.");
    await t.answer(PROSE);
    return t;
  }

  it("stops the turn that one opened, when that one was said over the answer", async () => {
    const t = await answering();
    takingTime(t, { "Ach nein, vergiss es.": { kind: "stop" } });
    begin();
    await t.pass(1_000);
    end("Und übermorgen?");
    await t.pass(300);
    begin();
    await t.pass(1_500);
    end("Ach nein, vergiss es.");
    await t.pass(1_000);
    expect(t.sent.at(-1)!.text).toBe("Und übermorgen?");
    expect(t.calls).toEqual([
      'interpret reply "Und übermorgen?" over "Morgen bleibt"',
      'interpret work "Ach nein, vergiss es." over "" after "Und übermorgen?"',
      "cancel",
    ]);
  });

  it("does not stop the turn that runs when a halt over an older answer is only said twice", async () => {
    const t = await answering();
    world.clip!.end();
    await t.say("Such mir ein Zelt");
    void t.voice.replay();
    await t.pass();
    takingTime(t, { "Stopp.": { kind: "stop" }, "Stopp jetzt!": { kind: "stop" } });
    begin();
    await t.pass(500);
    end("Stopp.");
    await t.pass(300);
    begin();
    await t.pass(500);
    end("Stopp jetzt!");
    await t.pass(2_000);
    expect(world.clip).toBeNull();
    expect(t.calls).not.toContain("cancel");
  });

  it("tells of an answer they stopped before a word of it, and not in another chat", async () => {
    for (const changes of [false, true]) {
      const t = await talking();
      await t.say("Wie wird das Wetter?");
      takingTime(t, { "Stopp": { kind: "stop", judge: 900 } });
      begin();
      await t.answer(PROSE);
      end("Stopp");
      await t.pass(500);
      begin();
      if (changes) t.gateway.currentSessionId = "s-2";
      await t.pass(2_000);
      end("Wie spät ist es?");
      await t.pass(2_000);
      expect(t.sent.at(-1)).toEqual({ text: "Wie spät ist es?", mark: { spoken: true, ...(changes ? {} : { heardReply: "" }) } });
    }
  });
});

it("tells where the answer was cut off with the first message that goes out", async () => {
  const t = await talking();
  await t.say("Wie wird das Wetter?");
  world.holding.add("Morgen bleibt es trocken.");
  await t.answer(PROSE);
  t.refuse();
  await t.say("Und übermorgen?");
  expect(t.sent).toHaveLength(1);
  t.refuse(false);
  await t.pass(8_000);
  await t.say("Und übermorgen?");
  expect(t.sent.at(-1)).toEqual({ text: "Und übermorgen?", mark: { spoken: true, heardReply: "Morgen bleibt" } });
});

it("ends with a halt the older answer that is read again, and reads the new one that came meanwhile", async () => {
  const t = await talking();
  await t.say("Wie wird das Wetter?");
  await t.answer(PROSE);
  await t.say("Such mir ein Zelt");
  world.holding.add("Morgen bleibt es trocken.");
  void t.voice.replay();
  await t.pass();
  world.heard.length = 0;
  begin();
  await t.answer("Das Zelt aus Lindenau passt am besten.");
  t.gateway.kind = "stop";
  end("Stopp");
  await t.pass(1_000);
  expect(t.calls.at(-1)).toBe('interpret reply "Stopp" over "Morgen bleibt"');
  expect(world.heard).toEqual(["Das Zelt aus Lindenau passt am besten."]);
});

describe("lines about the work", () => {
  const PLAN = "Zuerst sehe ich mir die Zelte an.";
  const STEP = "Drei Zelte sind in der engeren Wahl.";

  it("wait until it was told what became of the person's words", async () => {
    for (const [refused, line] of [[false, "Ist notiert."], [true, "Das ist nicht angekommen."]] as const) {
      const t = await talking();
      await t.say("Such mir ein Zelt");
      await t.pass(15_000);
      t.refuse(refused);
      world.holding.add(line);
      world.heard.length = 0;
      begin();
      t.gateway.liveProgress = { text: STEP, kind: "step" };
      await t.pass();
      t.gateway.messages.at(-1)!.steps!.push({ id: "1", kind: "tool", name: "web_search" });
      end("Für zwei Personen");
      await t.pass(3_000);
      expect(world.heard).toEqual([line]);
      expect(world.clip?.text).toBe(line);
      world.clip!.end();
      await t.pass(100);
      expect(world.heard.at(-1)).toBe(STEP);
    }
  });

  it("of which the sound never comes hold up the answer, or a question of the turn, for eight seconds and no longer", async () => {
    for (const next of ["answer", "question"] as const) {
      const t = await talking();
      const { streamSpeech } = t.gateway;
      t.gateway.streamSpeech = (request) => (["Ist notiert.", "Alles klar."].includes(request.text) ? new Promise<Blob>(() => undefined) : streamSpeech(request));
      await t.say("Such mir ein Zelt");
      await t.pass(15_000);
      await t.say("Für zwei Personen");
      world.heard.length = 0;
      if (next === "answer") await t.answer(PROSE);
      else t.gateway.pendingInputRequest = { inputId: "q1", question: "Welcher Teil des Tages?" };
      await t.pass(6_000);
      expect(world.heard).toEqual([]);
      await t.pass(4_000);
      expect(world.heard[0]).toBe(next === "answer" ? "Morgen bleibt es trocken." : "Welcher Teil des Tages?");
    }
  });

  it("are not left out once they have begun, also while they are held because the person speaks", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    await t.pass(15_000);
    world.holding.add("Ist notiert.");
    await t.say("Für zwei Personen");
    await t.pass(7_000);
    begin();
    await t.pass(4_000);
    expect(world.clip).toMatchObject({ text: "Ist notiert.", paused: true });
  });

  it("are not left out for the one before, whose eight seconds are over while their own sound is still being made", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    await t.pass(15_000);
    await t.say("Für zwei Personen");
    await t.pass(6_500);
    const { streamSpeech } = t.gateway;
    t.gateway.streamSpeech = async (request) => { await later(2_000); return streamSpeech(request); };
    await t.say("Und nicht zu teuer");
    await t.pass(3_000);
    expect(world.heard.slice(-2)).toEqual(["Ist notiert.", "Okay, nehme ich mit auf."]);
  });

  it("nor does the failing of a turn take the place of a message that did not get through", async () => {
    const t = await talking();
    // As without a connection: the turn begins on the page and is failed at once.
    t.refuse();
    let fail!: () => void;
    t.deliverAfter(new Promise<void>((resolve) => { fail = resolve; }));
    world.holding.add("Das ist nicht angekommen.");
    await t.say("Such mir ein Zelt");
    t.gateway.isLoading = true;
    await t.pass();
    t.gateway.messages = [{ id: "a-1", role: "assistant", content: "Keine Verbindung", blocked: true }];
    t.gateway.isLoading = false;
    await t.pass();
    fail();
    await t.pass(1_000);
    expect(world.heard).toEqual(["Das ist nicht angekommen."]);
    expect(world.clip?.text).toBe("Das ist nicht angekommen.");
    // Nor is it said after that: it is one matter.
    world.clip!.end();
    await t.pass(1_000);
    expect(world.heard).toEqual(["Das ist nicht angekommen.", "Warum, steht auf dem Bildschirm."]);
  });

  it("give way to the word that the turn has failed", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    world.holding.add("Ich suche gerade nach Informationen.");
    t.gateway.messages.at(-1)!.steps!.push({ id: "1", kind: "tool", name: "web_search" });
    await t.pass(12_000);
    expect(world.clip?.text).toBe("Ich suche gerade nach Informationen.");
    t.gateway.messages = [{ id: "a-1", role: "assistant", content: "Keine Verbindung", blocked: true }];
    t.gateway.isLoading = false;
    await t.pass();
    expect(world.heard.at(-1)).toMatch(/nicht geklappt/);
  });

  async function twoWaiting() {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    world.holding.add(PLAN);
    t.gateway.liveProgress = { text: PLAN, kind: "plan" };
    await t.pass();
    t.gateway.liveProgress = { text: STEP, kind: "step" };
    await t.pass();
    expect(world.clip?.text).toBe(PLAN);
    world.heard.length = 0;
    return t;
  }

  it("that wait are dropped by the stop button and with the voice", async () => {
    for (const end of ["stopSpeaking", "toggleConversation"] as const) {
      const t = await twoWaiting();
      void t.voice[end]();
      await t.pass(1_000);
      expect(world.clip).toBeNull();
      expect(world.heard).toEqual([]);
    }
  });

  it("that wait are still said when the person only adds something", async () => {
    const t = await twoWaiting();
    await t.say("Für zwei Personen");
    await t.pass(1_000);
    expect(world.heard).toEqual(["Ist notiert.", STEP]);
  });

  it("are not said once the voice is off, nor what became of the person's words", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    let fail!: () => void;
    t.deliverAfter(new Promise<void>((resolve) => { fail = resolve; }));
    await t.say("Für zwei Personen");
    await t.voice.toggleConversation();
    t.voice.toggleSpeak();
    expect(t.voice.speakEnabled.value).toBe(false);
    t.refuse();
    fail();
    await t.pass(1_000);
    expect(world.heard).toEqual([]);
  });

  it("name the approver a call waits for, once each, and tell of no work until they have decided", async () => {
    const t = await talking();
    await t.say("Bezahl die Rechnung vom Saal");
    await t.pass(2_000);
    world.heard.length = 0;
    t.gateway.awaitedApprover = { approvalId: "r1", toolName: "pay_invoice", approverRoles: ["treasurer"] };
    await t.pass(270_000);
    expect(world.heard).toEqual(["Pay invoice, wartet auf die Freigabe durch treasurer …"]);
    // Their own approval beside it is still announced.
    t.gateway.pendingApproval = { approvalId: "a1" };
    await t.pass(1_000);
    expect(world.heard).toHaveLength(2);
    t.gateway.pendingApproval = null;
    t.gateway.awaitedApprover = { approvalId: "r2", toolName: "pay_invoice", approverRoles: ["director"] };
    await t.pass(20_000);
    expect(world.heard.slice(2)).toEqual(["Pay invoice, wartet auf die Freigabe durch director …"]);
    // Decided: from here on the turn works, and says so after a while.
    t.gateway.awaitedApprover = null;
    await t.pass(29_000);
    expect(world.heard).toHaveLength(3);
    await t.pass(3_000);
    expect(world.heard.slice(3)).toEqual([expect.stringMatching(/arbeite|dran|dabei/)]);
  });

  it("name the approver of a wait that began before the voice was on or after an approval of their own, and not once it is over", async () => {
    const awaited = (approvalId: string) => ({ approvalId, toolName: "pay_invoice", approverRoles: ["treasurer"] });
    const line = "Pay invoice, wartet auf die Freigabe durch treasurer …";
    // The page was loaded again in the middle of it.
    const t = setup({ messages: [{ id: "u-1", role: "user", content: "Bezahl bitte die Rechnung vom Saal" }, { id: "streaming", role: "assistant", content: "", steps: [] }], isLoading: true });
    t.gateway.awaitedApprover = awaited("r1");
    await t.pass(30_000);
    await t.voice.toggleConversation();
    await t.pass(2_000);
    expect(world.heard).toEqual([line]);

    world.heard.length = 0;
    t.gateway.pendingApproval = { approvalId: "a1" };
    t.gateway.awaitedApprover = awaited("r2");
    await t.pass(20_000);
    expect(world.heard).toHaveLength(1);
    expect(world.heard).not.toContain(line);
    t.gateway.pendingApproval = null;
    await t.pass(2_000);
    expect(world.heard.slice(1)).toEqual([line]);

    // It begins and ends while something is read out.
    world.heard.length = 0;
    world.holding.add(STEP);
    t.gateway.liveProgress = { text: STEP, kind: "step" };
    await t.pass();
    t.gateway.awaitedApprover = awaited("r3");
    await t.pass(3_000);
    t.gateway.awaitedApprover = null;
    world.clip!.end();
    await t.pass(5_000);
    expect(world.heard).toEqual([STEP]);

    // Only tones were wanted when it began.
    world.heard.length = 0;
    t.voice.speechUpdates.value = "tones";
    t.gateway.awaitedApprover = awaited("r4");
    await t.pass(5_000);
    expect(world.heard).toEqual([]);
    t.voice.speechUpdates.value = "voice";
    await t.pass(2_000);
    expect(world.heard).toEqual([line]);
  });

  it("do not follow what they were told of their words with a word that the request was heard", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    await t.say("Für zwei Personen");
    await t.pass(6_000);
    expect(world.heard).toEqual(["Ist notiert."]);
  });
});

describe("a summary that is being made", () => {
  const LIST = `- ${"8 Uhr: vier Grad und leichter Wind aus Nordwest\n- ".repeat(20)}`;

  it("leaves nothing behind when the person has the last answer read in full instead", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    await t.answer(WITH_LIST);
    await t.say("Und stündlich?");
    t.gateway.summarizeForSpeech = async () => { await later(4_000); return "Die Kurzfassung."; };
    await t.answer(LIST);
    expect(t.voice.preparingReply.value).toBe(true);
    void t.voice.readFullReply();
    await t.pass(10_000);
    expect(t.voice.preparingReply.value).toBe(false);
    expect(t.phase()).toBe("listening");
    await t.say("Wie spät ist es?");
    expect(t.sent.at(-1)).toEqual({ text: "Wie spät ist es?", mark: { spoken: true } });
  });

  it("is not read once the person said stop while it was made", async () => {
    const t = await talking();
    await t.say("Und stündlich?");
    t.gateway.summarizeForSpeech = async () => { await later(1_000); return "Die Kurzfassung."; };
    await t.answer(LIST);
    begin();
    await t.pass(1_500);
    t.gateway.kind = "stop";
    end("Stopp");
    await t.pass(3_000);
    expect(world.heard).toEqual([]);
    expect(t.phase()).toBe("listening");
  });

  it("nor when the turn that ran meanwhile ends, with an answer or without", async () => {
    for (const blocked of [false, true]) {
      const t = await talking();
      await t.say("Wie wird das Wetter?");
      await t.answer(LIST);
      await t.say("Und wie spät ist es?");
      t.gateway.messages[1]!.id = `a-list-again-${blocked}`;
      t.gateway.summarizeForSpeech = async () => { await later(4_000); return "Die Kurzfassung."; };
      void t.voice.speakLatest();
      await t.pass();
      expect(t.voice.preparingReply.value).toBe(true);
      t.gateway.messages = [...t.gateway.messages.filter((message) => message.id !== "streaming"), { id: "a-9", role: "assistant", content: "Es ist zehn nach neun.", blocked }];
      t.gateway.isLoading = false;
      await t.pass(10_000);
      expect(t.voice.preparingReply.value).toBe(false);
      expect(t.phase()).toBe("listening");
    }
  });
});

it("shows a failure until the next thing said is understood", async () => {
  const t = await talking();
  const { transcribeAudio } = t.gateway;
  t.gateway.transcribeAudio = () => Promise.reject(new Error("The speech service is down"));
  await t.say("Wie wird das Wetter?");
  expect(t.voice.notice.value).toBe("The speech service is down");
  t.gateway.transcribeAudio = transcribeAudio;
  await t.say("Wie wird das Wetter?");
  expect(t.sent).toHaveLength(1);
  expect(t.voice.notice.value).toBe("");
});

describe("another chat", () => {
  it("gets neither the words said to the one before nor what was heard there", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    world.holding.add("Morgen bleibt es trocken.");
    await t.answer(PROSE);
    t.gateway.kind = "stop";
    await t.say("Stopp");
    t.gateway.currentSessionId = "s-2";
    await t.pass();
    t.gateway.kind = "message";
    await t.say("Wie spät ist es?");
    expect(t.sent.at(-1)).toEqual({ text: "Wie spät ist es?", mark: { spoken: true } });
  });

  it("opened when the one before was deleted does not get the words said before that", async () => {
    const t = await talking();
    t.gateway.currentSessionId = null;
    await t.pass();
    takingTime(t, { "Lösch die letzte Zeile": { transcribe: 900 } });
    begin();
    await t.pass(1_000);
    end("Lösch die letzte Zeile");
    await t.pass(300);
    Object.assign(t.gateway, { currentSessionTranscriptLoading: true, currentSessionId: "s-old" });
    await t.pass(2_000);
    expect(t.sent).toEqual([]);
  });

  it("that gets its id from the first message loses nothing of that message", async () => {
    const t = await talking();
    t.gateway.currentSessionId = null;
    await t.pass();
    let transcribed!: () => void;
    t.gateway.transcribeAudio = async () => { await new Promise<void>((resolve) => { transcribed = resolve; }); return { text: "Wie spät ist es?", language: "de" }; };
    await t.say("Wie spät ist es?");
    t.gateway.currentSessionId = "s-3";
    await t.pass();
    transcribed();
    await t.pass();
    expect(t.sent.map((message) => message.text)).toEqual(["Wie spät ist es?"]);
  });
});

describe("while a turn runs", () => {
  it("does not confirm over their next sentence what they said before it", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    let settle!: (kind: Kind) => void;
    t.gateway.meaning = new Promise<Kind>((resolve) => { settle = resolve; });
    await t.say("Für zwei Personen");
    world.mic!.events.onSpeechStart?.();
    settle("message");
    await t.pass();
    expect(t.sent.at(-1)!.text).toBe("Für zwei Personen");
    expect(world.heard).toEqual([]);
  });

  it("says that a message did not get through, and does not say it was noted", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    t.refuse();
    await t.say("Für zwei Personen");
    expect(world.heard.join(" ")).toBe("Das ist nicht angekommen. Warum, steht auf dem Bildschirm.");
    expect(world.tones.at(-1)).toBe("error");
  });

  it("goes on working when an answer that is read again is stopped", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    await t.answer(PROSE);
    await t.say("Such mir ein Zelt");
    world.holding.add("Morgen bleibt es trocken.");
    void t.voice.replay();
    await t.pass();
    t.gateway.kind = "stop";
    await t.say("Stopp");
    expect(world.clip).toBeNull();
    expect(t.calls).not.toContain("cancel");
  });

  it("reads its question with the choices, and takes the answer by voice", async () => {
    const t = await talking();
    await t.say("Plan mir den Freitag");
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Welcher Teil des Tages?", choices: ["Vormittag", "Nachmittag"] };
    // Once, however long it waits.
    await t.pass(5_100);
    expect(world.heard.join(" ")).toBe("Welcher Teil des Tages? Zur Auswahl stehen Vormittag oder Nachmittag.");
    await t.say("Vormittag");
    expect(t.calls).toEqual(["answer q1 Vormittag"]);
  });

  it("does not end over a no to its question that a click has answered meanwhile", async () => {
    const t = await talking();
    await t.say("Räum mein Postfach auf");
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Soll ich alle vierzig löschen?", choices: ["Ja", "Nein"] };
    await t.pass(3_000);
    t.gateway.kind = "refuse";
    begin();
    await t.pass(400);
    t.gateway.pendingInputRequest = null;
    end("Nein, lass das");
    await t.pass(1_000);
    expect(t.gateway.judgedBy.approval).toContain("Soll ich alle vierzig löschen?");
    expect(t.calls.filter((call) => /^(?:answer|cancel|refuse)/.test(call))).toEqual([]);
    expect(t.sent.at(-1)?.text).toBe("Nein, lass das");
    expect(t.gateway.isLoading).toBe(true);
  });

  it("gives no approval by voice that needs a click, and sends them to the screen", async () => {
    const t = await talking();
    await t.say("Schick die Mail ab");
    t.gateway.pendingApproval = { approvalId: "p1" };
    await t.pass(1_100);
    expect(t.voice.approvalBySpeech.value).toBe(false);
    world.heard.length = 0;
    t.gateway.kind = "approve";
    await t.say("Freigeben");
    expect(t.gateway.judgedBy).toEqual({ request: "Schick die Mail ab", approval: "" });
    expect(t.calls.filter((call) => /^(?:answer|approve|refuse)/.test(call))).toEqual([]);
    expect(world.heard.join(" ")).toMatch(/Bildschirm/);
  });

  it("refuses such a one by voice", async () => {
    const t = await talking();
    await t.say("Schick die Mail ab");
    t.gateway.pendingApproval = { approvalId: "p1" };
    await t.pass(1_100);
    world.heard.length = 0;
    t.gateway.kind = "refuse";
    await t.say("Nein, doch nicht");
    expect(t.calls.at(-1)).toBe("refuse p1 spoken");
    expect(world.heard).toEqual(["Gut, dann lasse ich das."]);
  });

  describe("with an approval that may be given by voice", () => {
    const REMINDER = { approvalId: "p1", spokenApproval: { kind: "once", task: "Erinnere an die Probe.", at: "2026-11-13T08:00:00.000Z", inMinutes: 20 } } as const;
    /** As the voice says it. */
    const CONTENT = "Ich möchte etwas einplanen, in zwanzig Minuten, Erinnere an die Probe.";

    async function asked(hold?: string) {
      const t = await talking();
      await t.say("Erinnere mich an die Probe");
      await t.pass(3_000);
      world.heard.length = 0;
      if (hold) world.holding.add(hold);
      t.gateway.pendingApproval = REMINDER;
      await t.pass(1_100);
      return t;
    }

    it("reads out what it would do, and takes the yes", async () => {
      const t = await asked();
      expect(world.heard.join(" ")).toBe(`${CONTENT} Darf ich?`);
      expect(t.voice.approvalBySpeech.value).toBe(true);
      // Once, however long it waits.
      await t.pass(5_000);
      expect(world.heard.join(" ")).toBe(`${CONTENT} Darf ich?`);
      world.heard.length = 0;
      t.gateway.kind = "approve";
      await t.say("Freigeben");
      expect(t.gateway.judgedBy).toEqual({ request: "Erinnere mich an die Probe", approval: "Ich möchte etwas einplanen, in 20 Minuten: Erinnere an die Probe. Darf ich?" });
      expect(t.calls.at(-1)).toBe("approve p1 spoken");
      expect(world.heard).toEqual(["Gut, mache ich."]);
      expect(t.voice.approvalBySpeech.value).toBe(false);
    });

    it("does not take a yes said into the reading, and takes the one after it", async () => {
      const t = await asked(CONTENT);
      expect(world.clip?.text).toBe(CONTENT);
      t.gateway.kind = "approve";
      await t.say("Ja");
      expect(t.calls.filter((call) => call.startsWith("approve"))).toEqual([]);
      expect(world.clip?.paused).toBe(false);
      world.clip!.end();
      await t.pass();
      expect(world.heard.at(-1)).toBe("Darf ich?");
      await t.say("Ja");
      expect(t.calls.at(-1)).toBe("approve p1 spoken");
    });

    it("takes a yes said over the question at its end", async () => {
      const t = await asked("Darf ich?");
      expect(world.clip?.text).toBe("Darf ich?");
      t.gateway.kind = "approve";
      await t.say("Ja");
      expect(t.calls.at(-1)).toBe("approve p1 spoken");
    });

    it("reads it again when the reading was silenced before its end and they say yes", async () => {
      const t = await asked(CONTENT);
      t.voice.stopSpeaking();
      await t.pass();
      world.heard.length = 0;
      world.holding.clear();
      t.gateway.kind = "approve";
      await t.say("Ja");
      expect(t.calls.filter((call) => call.startsWith("approve"))).toEqual([]);
      await t.pass(1_100);
      expect(world.heard.join(" ")).toBe(`${CONTENT} Darf ich?`);
    });

    it("reads it when the conversation is begun again after its reading was cut off", async () => {
      const t = await asked(CONTENT);
      await t.voice.toggleConversation();
      world.holding.clear();
      await t.voice.toggleConversation();
      await t.pass();
      world.heard.length = 0;
      await t.pass(1_100);
      expect(world.heard.join(" ")).toBe(`${CONTENT} Darf ich?`);
    });

    it("reads it once an answer that was read again in between has ended", async () => {
      const t = await talking();
      await t.say("Wie wird das Wetter?");
      await t.answer(PROSE);
      await t.say("Erinnere mich an die Probe");
      await t.pass(3_000);
      world.holding.add(CONTENT);
      t.gateway.pendingApproval = REMINDER;
      await t.pass(1_100);
      expect(world.clip?.text).toBe(CONTENT);
      world.holding.clear();
      void t.voice.replay();
      await t.pass();
      expect(world.heard.at(-1)).toBe("Am Nachmittag wird es windig.");
      world.heard.length = 0;
      await t.pass(5_000);
      expect(world.heard.join(" ")).toBe(`${CONTENT} Darf ich?`);
    });

    it("says nothing else while it is open: a yes to that would give it", async () => {
      const t = await asked();
      world.heard.length = 0;
      t.gateway.liveProgress = { text: "Die Noten sind gefunden.", kind: "step" };
      await t.pass(3_000);
      expect(world.heard).toEqual([]);
      // Answered, the turn goes on, and a notice that stays on the screen does not silence it.
      t.gateway.pendingApproval = null;
      t.gateway.pendingIntervention = { reasonCode: "approval_required" };
      t.gateway.liveProgress = { text: "Der Weg ist gefunden.", kind: "step" };
      await t.pass(3_000);
      expect(world.heard.join(" ")).toContain("Der Weg ist gefunden.");
    });

    it("reads it again after a word of theirs about it, which the turn gets", async () => {
      const t = await asked();
      world.heard.length = 0;
      await t.say("Welche Probe meinst du?");
      expect(t.sent.at(-1)?.text).toBe("Welche Probe meinst du?");
      await t.pass(3_000);
      expect(world.heard.join(" ")).toContain(`${CONTENT} Darf ich?`);
      // From now on that belongs to what they asked for.
      t.gateway.kind = "refuse";
      await t.say("Lass es");
      expect(t.gateway.judgedBy.request).toBe("Erinnere mich an die Probe\nWelche Probe meinst du?");
    });

    it("hands on what is to be different, and refuses it as it is", async () => {
      const t = await asked();
      t.gateway.kind = "change";
      await t.say("Lieber in einer Stunde");
      expect(t.sent.at(-1)?.text).toBe("Lieber in einer Stunde");
      expect(t.calls.at(-1)).toBe("refuse p1 spoken differently");
    });

    it("is not given when no voice could be made for it: nobody heard what it is for", async () => {
      const t = await talking();
      await t.say("Erinnere mich an die Probe");
      await t.pass(3_000);
      t.gateway.streamSpeech = () => Promise.reject(new Error("The speech service is down"));
      t.gateway.pendingApproval = REMINDER;
      await t.pass(1_100);
      t.gateway.kind = "approve";
      await t.say("Ja");
      expect(t.calls.filter((call) => call.startsWith("approve"))).toEqual([]);
    });

    it("stops being read when it is answered on the page", async () => {
      const t = await asked(CONTENT);
      t.gateway.pendingApproval = null;
      await t.pass();
      expect(world.clip).toBeNull();
      expect(world.heard).toEqual([CONTENT]);
    });

    it("is one for the screen when it cannot be said in full, or nothing is to be said while it works", async () => {
      const t = await talking();
      await t.say("Erinnere mich an die Probe");
      t.gateway.pendingApproval = { approvalId: "p1", spokenApproval: { ...REMINDER.spokenApproval, task: "Lies https://example.com/liste vor." } };
      await t.pass(1_100);
      expect(t.voice.approvalBySpeech.value).toBe(false);
      expect(world.heard.join(" ")).not.toContain("example");
      t.voice.speechUpdates.value = "off";
      t.gateway.pendingApproval = { ...REMINDER, approvalId: "p2" };
      await t.pass(1_100);
      expect(t.voice.approvalBySpeech.value).toBe(false);
      expect(world.heard.join(" ")).not.toContain(CONTENT);
    });

    it("tells them when their answer came too late", async () => {
      const t = await asked();
      t.gateway.approvalTaken = false;
      // It runs out while their words are judged: the page is told so before the answer goes out.
      let judged!: (kind: Kind) => void;
      t.gateway.meaning = new Promise((resolve) => { judged = resolve; });
      world.heard.length = 0;
      await t.say("Freigeben");
      t.gateway.pendingApproval = null;
      judged("approve");
      await t.pass(1_000);
      expect(world.heard.join(" ")).toBe("Das ist nicht angekommen. Warum, steht auf dem Bildschirm.");
      expect(t.voice.notice.value).toMatch(/zu spät|too late/);
    });

    it("still is what they speak of when it ends meanwhile: a no with the click beside it ends nothing", async () => {
      const t = await asked();
      t.gateway.kind = "refuse";
      begin();
      await t.pass(400);
      t.gateway.pendingApproval = null;
      t.gateway.clickedApproval = { id: "p1", approved: false };
      world.heard.length = 0;
      end("Nein, lass das");
      await t.pass(1_000);
      expect(t.gateway.judgedBy.approval).toBe("Ich möchte etwas einplanen, in 20 Minuten: Erinnere an die Probe. Darf ich?");
      expect(t.calls.filter((call) => call === "cancel" || call.startsWith("refuse"))).toEqual([]);
      expect(t.gateway.isLoading).toBe(true);
      expect(world.heard).toEqual(["Gut, dann lasse ich das."]);
      // The other button was pressed: the call was let through, and they have to know.
      const other = await asked();
      other.gateway.kind = "refuse";
      other.gateway.approvalTaken = false;
      begin();
      await other.pass(400);
      other.gateway.pendingApproval = null;
      other.gateway.clickedApproval = { id: "p1", approved: true };
      end("Nein, lass das");
      await other.pass(1_000);
      expect(other.calls.at(-1)).toBe("refuse p1 spoken");
      expect(other.voice.notice.value).toMatch(/zu spät|too late/);
    });

    it("still is what they speak of just after it: a no that follows the click on the button ends nothing", async () => {
      const t = await asked();
      t.gateway.kind = "refuse";
      t.gateway.pendingApproval = null;
      t.gateway.clickedApproval = { id: "p1", approved: false };
      await t.pass(1_000);
      world.heard.length = 0;
      await t.say("Nein, lass das");
      expect(t.gateway.judgedBy.approval).toBe("Ich möchte etwas einplanen, in 20 Minuten: Erinnere an die Probe. Darf ich?");
      expect(t.calls.filter((call) => call === "cancel" || call.startsWith("refuse"))).toEqual([]);
      expect(t.gateway.isLoading).toBe(true);
      expect(world.heard).toEqual(["Gut, dann lasse ich das."]);
      // Later on it is said to the work.
      await t.pass(5_000);
      t.gateway.kind = "stop";
      await t.say("Lass das");
      expect(t.gateway.judgedBy.approval).toBeUndefined();
      expect(t.calls).toContain("cancel");
    });

    it("tells them of a yes it ran out under before it was heard in full", async () => {
      const t = await asked(CONTENT);
      t.gateway.kind = "approve";
      begin();
      await t.pass(400);
      t.gateway.pendingApproval = null;
      world.heard.length = 0;
      end("Ja");
      await t.pass(1_000);
      expect(t.calls.filter((call) => call.startsWith("approve"))).toEqual([]);
      expect(world.heard.join(" ")).toBe("Das ist nicht angekommen. Warum, steht auf dem Bildschirm.");
      expect(t.voice.notice.value).toMatch(/zu spät|too late/);
    });

    it("is another person's in an admin's voice, too: not read out, given by a click only, and a no turns down this one call", async () => {
      const t = await talking();
      await t.say("Erinnere mich an die Probe");
      await t.pass(3_000);
      world.heard.length = 0;
      t.gateway.pendingApproval = { ...REMINDER, askedOf: "mira" };
      await t.pass(3_000);
      expect(world.heard.join(" ")).not.toContain("Erinnere an die Probe");
      expect(t.voice.approvalBySpeech.value).toBe(false);
      t.gateway.kind = "approve";
      await t.say("Ja");
      // The judge knows of it, and that it stands on the screen only.
      expect(t.gateway.judgedBy.approval).toBe("");
      expect(world.heard.at(-1)).toBe("Darauf brauche ich eine Antwort auf dem Bildschirm.");
      expect(t.calls.filter((call) => /^(?:approve|refuse)/.test(call))).toEqual([]);
      t.gateway.kind = "refuse";
      await t.say("Nein, lass das");
      expect(t.calls.filter((call) => /^(?:approve|refuse|cancel)/.test(call))).toEqual(["refuse p1 spoken"]);
      expect(t.gateway.isLoading).toBe(true);
    });

    it("leaves another person's question to them: an admin's words neither answer it nor end that person's work", async () => {
      const t = await talking();
      await t.say("Erinnere mich an die Probe");
      await t.pass(3_000);
      // Nothing is read out while it works, so nothing read out can say whose question it is.
      for (const updates of ["voice", "off"] as const) {
        t.voice.speechUpdates.value = updates;
        world.heard.length = 0;
        t.gateway.kind = "message";
        t.gateway.pendingInputRequest = { inputId: "q1", question: "Welchen Raum möchtest du?", askedOf: "mira" };
        await t.pass(3_000);
        expect(world.heard.join(" ")).not.toContain("Raum");
        await t.say("Das Foyer");
        t.gateway.kind = "refuse";
        await t.say("Nein, lass das");
        expect(t.gateway.judgedBy.approval).toBe("");
        expect(t.calls.filter((call) => /^(?:answer|approve|refuse|cancel)/.test(call))).toEqual([]);
        expect(t.gateway.pendingInputRequest).not.toBeNull();
        expect(t.gateway.isLoading).toBe(true);
        t.gateway.pendingInputRequest = null;
        await t.pass(1_000);
      }
    });
  });

  it("adds what is said to the turn, marked as spoken in case it opens the next one", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    await t.pass(2_000);
    await t.say("Für zwei Personen");
    expect(t.sent.at(-1)).toEqual({ text: "Für zwei Personen", mark: { spoken: true } });
    expect(world.heard.at(-1)).toBe("Ist notiert.");
  });

  it("names the work soon after the acknowledgement, and goes silent when asked to, but for its questions and its answer", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    const steps = t.gateway.messages.at(-1)!.steps!;
    steps.push({ id: "1", kind: "tool", name: "web_search" });
    await t.pass(7_000);
    expect(world.heard).toEqual(["Alles klar.", "Ich suche gerade nach Informationen."]);
    t.gateway.kind = "quiet";
    await t.say("Sei ruhig, mach weiter");
    expect(t.calls.filter((call) => call === "cancel")).toEqual([]);
    expect(t.sent).toHaveLength(1);
    world.heard.length = 0;
    steps.push({ id: "2", kind: "tool", name: "web_fetch" });
    t.gateway.liveProgress = { text: "Drei Zelte sind in der engeren Wahl.", kind: "step" };
    await t.pass(60_000);
    expect(world.heard).toEqual([]);
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Für wie viele Personen?" };
    await t.pass(1_100);
    expect(world.heard.join(" ")).toBe("Für wie viele Personen?");
    t.gateway.pendingInputRequest = null;
    await t.answer(PROSE);
    expect(world.heard.join(" ")).toContain(PROSE);
  });

  it("stops the turn when told to", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    await t.pass(2_000);
    t.gateway.kind = "stop";
    await t.say("Lass gut sein");
    expect(t.calls.at(-1)).toBe("cancel");
    expect(t.sent).toHaveLength(1);
  });
});

it("is called off when the button is pressed again while the browser asks for the microphone", async () => {
  const t = setup();
  let allow!: () => void;
  world.permission = new Promise<void>((resolve) => { allow = resolve; });
  void t.voice.toggleConversation();
  await t.pass();
  await t.voice.toggleConversation();
  allow();
  await t.pass();
  expect(t.voice.conversation.value).toBe(false);
  expect(world.mic!.closed).toBe(true);
  expect(world.screenOn).toBe(false);
});

describe("called by its wake word", () => {
  const spokenCall = (clear = false) => ({ word: "Hey Starling", sound: vi.fn(async () => ({ samples: new Float32Array(1), rate: 16_000, word: 0, clear })), inVain: vi.fn() });

  it("begins to listen with what was said since, and asks whether that was meant for it", async () => {
    const t = setup();
    const call = spokenCall();
    await t.voice.answerCall(call);
    await t.pass();
    expect([t.voice.conversation.value, call.sound.mock.calls.length, world.tones]).toEqual([true, 1, ["listen"]]);
    t.gateway.kind = "backchannel";
    await t.say("Und nun das Wetter.");
    expect(t.calls).toEqual(['interpret call "Und nun das Wetter." over "Hey Starling"']);
    expect(t.sent).toEqual([]);
    t.gateway.kind = "message";
    await t.say("Hey Starling, wie wird das Wetter?");
    expect(t.sent.map(({ text }) => text)).toEqual(["Wie wird das Wetter?"]);
    await t.pass(60_000);
    expect(call.inVain).not.toHaveBeenCalled();
  });

  it("does not ask about words that begin with a clear call, and the next call is judged by itself", async () => {
    const t = setup();
    await t.voice.answerCall(spokenCall(true));
    await t.say("Hey Starling, wie wird das Wetter?");
    expect([t.calls, t.sent.map(({ text }) => text)]).toEqual([[], ["Wie wird das Wetter?"]]);
    await t.voice.toggleConversation();
    t.gateway.isLoading = false;
    await t.pass();
    await t.voice.answerCall({ ...spokenCall(), sound: async () => null });
    await t.say("Hey Starling, und morgen?");
    expect(t.calls).toEqual(['interpret call "Hey Starling, und morgen?" over "Hey Starling"']);
  });

  it("does not know a call for clear whose sound it cannot have, whatever the one before was", async () => {
    const t = setup();
    await t.voice.answerCall(spokenCall(true));
    await t.voice.toggleConversation();
    await t.pass();
    await t.voice.answerCall({ ...spokenCall(), sound: async () => { throw new Error("The ear is gone"); } });
    await t.say("Hey Starling, und morgen?");
    expect(t.calls).toEqual(['interpret call "Hey Starling, und morgen?" over "Hey Starling"']);
  });

  it("goes by the call that began the talk when there is another one meanwhile", async () => {
    const t = setup();
    const [first, second] = [spokenCall(true), spokenCall()];
    await t.voice.answerCall(first);
    await t.voice.answerCall(second);
    await t.say("Hey Starling, wie wird das Wetter?");
    expect([t.calls, second.sound.mock.calls.length]).toEqual([[], 0]);
    await t.voice.toggleConversation();
    // While the browser still asks for the microphone, too.
    let allow!: () => void;
    world.permission = new Promise<void>((resolve) => { allow = resolve; });
    void t.voice.answerCall(first);
    await t.pass();
    await t.voice.answerCall(second);
    allow();
    await t.pass(15_000);
    expect([first.inVain.mock.calls.length, second.inVain.mock.calls.length]).toEqual([1, 0]);
  });

  it("closes the microphone when nobody came, and tells who called", async () => {
    const t = setup();
    const call = spokenCall();
    await t.voice.answerCall(call);
    await t.pass(14_000);
    expect([t.voice.conversation.value, call.inVain.mock.calls.length]).toEqual([true, 0]);
    await t.pass(1_000);
    expect([t.voice.conversation.value, world.mic!.closed, world.screenOn, call.inVain.mock.calls.length]).toEqual([false, true, false, 1]);
    // By hand after that, it listens as ever.
    await t.voice.toggleConversation();
    await t.pass(60_000);
    expect([t.voice.conversation.value, world.mic!.options.soundBefore, call.inVain.mock.calls.length]).toEqual([true, undefined, 1]);
  });

  it("answers in writing what was typed before a call that nobody made", async () => {
    const t = setup({}, { noSwitch: true });
    const type = async (words: string) => {
      t.gateway.messages.push({ id: `u-${words}`, role: "user", content: words }, { id: "streaming", role: "assistant", content: "", steps: [] });
      t.gateway.isLoading = true;
      await t.pass();
    };
    await type("Wie wird das Wetter?");
    await t.voice.answerCall(spokenCall());
    await t.pass(15_000);
    expect([t.voice.conversation.value, t.voice.busy.value]).toEqual([false, false]);
    await t.answer(PROSE); await t.pass(1_000);
    expect(world.heard).toEqual([]);
    // Typed after it had come: they write to it, also when they have spoken with it before.
    await t.voice.toggleConversation(); await t.voice.toggleConversation();
    await t.voice.answerCall(spokenCall());
    await type("Und am Abend?");
    await t.pass(60_000);
    expect(t.voice.conversation.value).toBe(false);
    await t.answer("Am Abend regnet es."); await t.pass(1_000);
    expect(world.heard).toEqual([]);
    // A talk that was called off before it had begun is none either.
    await type("Und übermorgen?");
    let allow!: () => void;
    world.permission = new Promise<void>((resolve) => { allow = resolve; });
    void t.voice.toggleConversation(); await t.pass();
    await t.voice.toggleConversation(); allow(); await t.pass();
    await t.answer("Übermorgen schneit es."); await t.pass(1_000);
    expect(world.heard).toEqual([]);
    // Whoever has spoken to it hears the answer after the talk as well.
    await t.voice.answerCall(spokenCall());
    await t.say("Und nachts?");
    await t.voice.toggleConversation();
    await t.answer("Nachts friert es."); await t.pass(1_000);
    expect(world.heard).toEqual(["Nachts friert es."]);
  });

  it("tells who called also when the talk ends in another way before anybody has said anything", async () => {
    const heard = ref(true);
    const t = setup({}, { heard });
    const outcome = async (end: (call: ReturnType<typeof spokenCall>) => unknown) => {
      const call = spokenCall();
      await t.voice.answerCall(call);
      await end(call);
      await t.pass();
      expect(t.voice.conversation.value).toBe(false);
      heard.value = true;
      await t.pass(60_000);
      return call.inVain.mock.calls;
    };
    expect(await outcome(() => { heard.value = false; }), "out of sight").toEqual([[{ cannotHear: false }]]);
    expect(await outcome(() => { world.mic!.events.onLost?.(); }), "pulled out").toEqual([[{ cannotHear: true }]]);
    expect(await outcome(async () => { await t.say("Wie wird das Wetter?"); heard.value = false; }), "somebody was there").toEqual([]);
    const { transcribeAudio } = t.gateway;
    t.gateway.transcribeAudio = async () => { throw new Error("no speech service"); };
    expect(await outcome(async () => { await t.say("Und morgen?"); await t.pass(15_000); }), "nothing is understood").toEqual([[{ cannotHear: true }]]);
    expect(t.voice.notice.value).toContain("no speech service");
    t.gateway.transcribeAudio = transcribeAudio;
    // Before the browser gives the microphone, or when it does not.
    let answer!: () => void;
    world.permission = new Promise<void>((resolve) => { answer = resolve; });
    const [waits, refused] = [spokenCall(), spokenCall()];
    void t.voice.answerCall(waits);
    await t.pass();
    heard.value = false;
    await t.pass();
    expect(waits.inVain.mock.calls).toEqual([[{ cannotHear: false }]]);
    answer();
    heard.value = true;
    // Refused only once nobody waits for it any more, it is told to nobody.
    let refuse!: (why: Error) => void;
    world.permission = new Promise<void>((_resolve, reject) => { refuse = reject; });
    const over = spokenCall();
    void t.voice.answerCall(over);
    await t.pass();
    heard.value = false;
    await t.pass();
    t.voice.notice.value = "";
    refuse(new Error("Permission denied"));
    await t.pass();
    expect([t.voice.notice.value, over.inVain.mock.calls]).toEqual(["", [[{ cannotHear: false }]]]);
    heard.value = true;
    world.permission = Promise.reject(new Error("Permission denied"));
    await t.voice.answerCall(refused);
    await t.pass();
    expect([t.voice.conversation.value, t.voice.notice.value, refused.inVain.mock.calls]).toEqual([false, "Permission denied", [[{ cannotHear: true }]]]);
  });

  describe("tells whoever is not before the screen why it does not hear them", () => {
    const TOLD = ["Das ist nicht angekommen.", "Warum, steht auf dem Bildschirm."];
    /** Called while what they had typed is worked on. What they say is lost, and they are being told so. */
    async function beingTold(before: (t: World) => Promise<void> = async () => {}) {
      const t = setup({}, { noSwitch: true });
      t.gateway.messages.push({ id: "u-1", role: "user", content: "Such mir ein Zelt" }, { id: "streaming", role: "assistant", content: "", steps: [] });
      t.gateway.isLoading = true;
      await t.voice.answerCall(spokenCall());
      await before(t);
      t.gateway.transcribeAudio = async () => { throw new Error("no speech service"); };
      world.heard.length = 0;
      world.holding.add(TOLD[0]!);
      await t.say("Und morgen?");
      expect(world.clip?.text).toBe(TOLD[0]);
      return t;
    }

    it("to the end, also when the talk ends with that, and says nothing more after it", async () => {
      const t = await beingTold();
      t.gateway.liveProgress = { text: "Ich vergleiche jetzt die drei Zelte.", kind: "step" };
      await t.pass(14_000);
      await t.say("Und morgen?");
      await t.pass(1_000);
      expect([t.voice.conversation.value, world.clip?.text]).toEqual([false, TOLD[0]]);
      world.clip!.end();
      await t.pass(1_000);
      expect([world.heard.slice(-2), t.voice.busy.value]).toEqual([TOLD, false]);
      await t.pass(30_000);
      expect(world.heard).not.toContain("Ich vergleiche jetzt die drei Zelte.");
    });

    it("also when the microphone is pulled out while they speak over it, and does not read out the answer to what they had typed", async () => {
      let summary!: (text: string) => void;
      const t = await beingTold(async (called) => {
        called.gateway.summarizeForSpeech = () => new Promise((resolve) => { summary = resolve; });
        await called.answer(`${PROSE} `.repeat(12));
        expect(called.voice.preparingReply.value).toBe(true);
      });
      begin();
      await t.pass();
      expect(world.clip?.paused).toBe(true);
      world.mic!.events.onLost!();
      await t.pass();
      expect([t.voice.conversation.value, world.clip?.paused]).toEqual([false, false]);
      world.clip!.end();
      summary("Morgen trocken, dann windig.");
      await t.pass(5_000);
      expect([world.heard, t.voice.busy.value]).toEqual([TOLD, false]);
    });

    it("to the end, also when the turn ends meanwhile, and only then reads its answer, unless they stop that", async () => {
      for (const stopped of [false, true]) {
        const t = await beingTold();
        await t.answer(PROSE);
        await t.pass(1_000);
        expect([world.clip?.text, world.heard]).toEqual([TOLD[0], [TOLD[0]]]);
        if (stopped) {
          t.gateway.transcribeAudio = async (audio) => ({ text: await audio.text(), language: "de" });
          t.gateway.kind = "stop";
          await t.say("Stopp");
        } else world.clip!.end();
        await t.pass(1_000);
        expect(world.heard.join(" ")).toBe(stopped ? TOLD[0] : [...TOLD, PROSE].join(" "));
        expect(t.sent).toEqual([]);
        world.leave();
      }
    });

    it("but not when they end the talk themselves", async () => {
      const t = await beingTold();
      await t.voice.toggleConversation();
      await t.pass();
      expect([t.voice.conversation.value, world.clip]).toEqual([false, null]);
    });
  });

  it("puts no tone over somebody who speaks to it already", async () => {
    const t = setup();
    world.speaksAlready = true;
    await t.voice.answerCall(spokenCall());
    await t.pass();
    expect([t.phase(), world.tones]).toEqual(["hearing", []]);
  });

  it("is not called off by a press on Talk before it has begun, and ended by one after that", async () => {
    const t = setup();
    let allow!: () => void;
    world.permission = new Promise<void>((resolve) => { allow = resolve; });
    const call = spokenCall();
    void t.voice.answerCall(call);
    await t.pass();
    await t.voice.toggleConversation();
    allow();
    await t.pass();
    expect([t.voice.conversation.value, call.inVain.mock.calls.length]).toEqual([true, 0]);
    await t.voice.toggleConversation();
    expect(t.voice.conversation.value).toBe(false);
  });

  it("ends no talk that has begun, or is about to", async () => {
    const t = setup();
    let allow!: () => void;
    world.permission = new Promise<void>((resolve) => { allow = resolve; });
    void t.voice.toggleConversation();
    await t.pass();
    const call = spokenCall();
    await t.voice.answerCall(call);
    allow();
    await t.pass();
    await t.voice.answerCall(call);
    await t.pass(60_000);
    expect([t.voice.conversation.value, world.mic!.closed, world.mic!.options.soundBefore, call.inVain.mock.calls.length]).toEqual([true, false, undefined, 0]);
  });

  it("knows what the turn waits for, as it was read out", async () => {
    const t = setup();
    t.voice.speakEnabled.value = true;
    t.gateway.messages.push({ id: "u-1", role: "user", content: "Welches Zelt?" }, { id: "streaming", role: "assistant", content: "", steps: [] });
    t.gateway.isLoading = true;
    await t.pass();
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Das grüne oder das blaue?" };
    await t.pass(2_000);
    await t.voice.answerCall(spokenCall());
    await t.pass(5_000);
    await t.say("Hey Starling, das blaue.");
    expect(t.calls[0]).toBe('interpret call "Hey Starling, das blaue." over "Hey Starling"');
    expect(t.gateway.judgedBy.approval).toContain("Das grüne oder das blaue?");
    expect(t.calls.at(-1)).toBe("answer q1 Das blaue.");
  });

  it("gives them their whole time to answer a question once it has read it to them", async () => {
    const t = setup();
    t.gateway.messages.push({ id: "u-1", role: "user", content: "Welches Zelt?" }, { id: "streaming", role: "assistant", content: "", steps: [] });
    t.gateway.isLoading = true;
    await t.voice.answerCall(spokenCall());
    await t.pass(5_000);
    world.holding.add("Das grüne oder das blaue?");
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Das grüne oder das blaue?" };
    await t.pass(8_000);
    expect([world.clip?.text, t.phase()]).toEqual(["Das grüne oder das blaue?", "speaking"]);
    world.clip!.end();
    world.holding.clear();
    await t.pass(14_000);
    expect(t.voice.conversation.value).toBe(true);
    await t.pass(1_000);
    expect(t.voice.conversation.value).toBe(false);
  });
});

describe("whether somebody speaks, or is about to", () => {
  it("is so from the start of a turn until its answer was read out, with the replies read aloud", async () => {
    const t = setup();
    t.voice.speakEnabled.value = true;
    await t.pass();
    expect(t.voice.busy.value).toBe(false);
    t.gateway.isLoading = true;
    await t.pass();
    expect(t.voice.busy.value).toBe(true);
    // Not for a moment between the end of the turn and the first word of its answer.
    const seen: boolean[] = [];
    const watching = watch(t.voice.busy, (busy) => { seen.push(busy); }, { flush: "sync" });
    world.holding.add("Morgen bleibt es trocken.");
    await t.answer(PROSE);
    expect(world.clip?.text).toBe("Morgen bleibt es trocken.");
    expect(t.voice.busy.value).toBe(true);
    expect(seen).toEqual([]);
    world.clip!.end();
    world.holding.clear();
    await t.pass(1_000);
    expect(world.heard.join(" ")).toBe(PROSE);
    expect(t.voice.busy.value).toBe(false);
    watching();
    world.leave();
  });

  it("ends with a turn that leaves nothing to read, and is no matter while nothing is read aloud", async () => {
    const t = setup();
    t.voice.speakEnabled.value = true;
    t.gateway.isLoading = true;
    await t.pass();
    t.gateway.isLoading = false;
    await t.pass(1_000);
    expect(t.voice.busy.value).toBe(false);
    t.voice.speakEnabled.value = false;
    t.gateway.isLoading = true;
    await t.pass();
    expect(t.voice.busy.value).toBe(false);
    world.leave();
  });

  it("is so for the whole of a spoken conversation, and while the mic button records", async () => {
    const t = await talking();
    expect(t.voice.busy.value).toBe(true);
    await t.voice.toggleConversation();
    await t.pass();
    expect(t.voice.busy.value).toBe(false);
    void t.voice.startRecording();
    await t.pass();
    expect(t.voice.recording.value).toBe("recording");
    expect(t.voice.busy.value).toBe(true);
    world.leave();
  });
});

it("records nothing after all when the page is left while the browser asks for the mic button's microphone", async () => {
  const t = setup();
  let allow!: () => void;
  world.permission = new Promise<void>((resolve) => { allow = resolve; });
  const outcome = t.voice.startRecording();
  expect((await t.voice.startRecording()).kind).toBe("error");
  world.leave();
  expect(world.mic!.closed).toBe(true);
  allow();
  expect(await outcome).toEqual({ kind: "empty" });
  expect(t.voice.recording.value).toBe("idle");
});

it("has the voice ready from the moment replies are read aloud, and no longer than that", async () => {
  const t = setup();
  let warmed = 0;
  t.gateway.warmSpeech = async () => { warmed += 1; return 0; };
  t.voice.speakEnabled.value = false;
  await t.pass(30 * 60_000);
  expect(warmed).toBe(0);
  t.voice.toggleSpeak(); await t.pass();
  expect(warmed).toBeGreaterThan(0);
  t.voice.toggleSpeak(); await t.pass();
  const before = warmed;
  await t.pass(30 * 60_000);
  expect(warmed).toBe(before);
});

describe("a page that can be out of sight", () => {
  const LINE = "Ich vergleiche jetzt die drei Zelte.";
  const progress = async (t: World, ms = 30_000) => { t.gateway.liveProgress = { text: LINE, kind: "step" }; await t.pass(ms); };

  it.each([
    ["nobody sees it", (heard: Ref<boolean>, now: boolean) => { heard.value = !now; }],
    ["the screen is locked", (_heard: Ref<boolean>, now: boolean) => { world.lock(now); }],
  ])("closes its microphone while %s and says nothing, and tells of the turn again after that", async (_while, away) => {
    const heard = ref(true);
    const t = await talking({ heard });
    await t.say("Such mir ein Zelt");
    world.holding.add(LINE);
    await progress(t, 1_000);
    expect(world.clip?.text).toBe(LINE);
    away(heard, true);
    await t.pass();
    expect([world.clip, world.mic!.closed, t.voice.conversation.value, t.phase()]).toEqual([null, true, false, "off"]);
    world.heard.length = 0; world.tones.length = 0; world.mic = null; world.holding.clear();
    await progress(t);
    await t.voice.toggleConversation();
    await t.pass();
    expect([world.heard, world.tones, world.mic, t.voice.conversation.value]).toEqual([[], [], null, false]);
    away(heard, false);
    await t.pass();
    await progress(t);
    expect(world.heard).toContain(LINE);
  });

  it("ends a recording from the microphone's button as well", async () => {
    const t = setup();
    const recorded = t.voice.startRecording();
    await t.pass();
    expect(t.voice.recording.value).toBe("recording");
    world.lock(true);
    await t.pass();
    expect([world.mic!.closed, t.voice.recording.value, await recorded]).toEqual([true, "idle", { kind: "empty" }]);
  });

  it("tells of a turn that began meanwhile from when it is there, and reads its answer", async () => {
    const heard = ref(false);
    const t = await talking({ heard });
    expect(t.voice.conversation.value).toBe(false);
    t.voice.toggleSpeak();
    t.gateway.messages.push({ id: "u-1", role: "user", content: "Such mir ein Zelt" }, { id: "streaming", role: "assistant", content: "", steps: [] });
    t.gateway.isLoading = true;
    await progress(t);
    expect(world.heard).toEqual([]);
    heard.value = true;
    await t.pass(60_000);
    expect(world.heard).toEqual([expect.stringMatching(/arbeite|dran|dabei/)]);
    await t.answer(PROSE);
    await t.pass(5_000);
    expect(world.heard.join(" ")).toContain("Morgen bleibt es trocken.");
  });

  it("reads no answer aloud that came meanwhile, and closes a microphone the browser was still asking for", async () => {
    const heard = ref(true);
    const t = await talking({ heard });
    await t.say("Wie wird das Wetter?");
    heard.value = false;
    await t.pass();
    world.heard.length = 0; world.tones.length = 0;
    await t.answer(PROSE);
    await t.pass(2_500);
    heard.value = true;
    await t.pass(5_000);
    expect([world.heard, world.tones]).toEqual([[], []]);
    let allow!: () => void;
    world.permission = new Promise<void>((resolve) => { allow = resolve; });
    const begun = t.voice.toggleConversation();
    heard.value = false;
    await t.pass();
    allow();
    await begun;
    expect([world.mic!.closed, t.voice.conversation.value]).toEqual([true, false]);
  });

  it("reads the answer it comes back with, unless the page is left, or goes on with something else, before that", async () => {
    const answered = async (meanwhile: (t: World) => void = () => {}) => {
      const heard = ref(true);
      const t = await talking({ heard });
      await t.say("Wie wird das Wetter?");
      heard.value = false;
      await t.pass();
      world.heard.length = 0;
      await t.answer(PROSE);
      await t.pass(500);
      meanwhile(t);
      heard.value = true;
      await t.pass(5_000);
      return world.heard.join(" ");
    };
    expect(await answered()).toBe(PROSE);
    expect(await answered(() => { world.leave(); })).toBe("");
    expect(await answered((t) => { t.gateway.currentSessionId = "s-2"; })).toBe("");
    expect(await answered((t) => { t.voice.speakEnabled.value = false; })).toBe("");
  });

  it("without a switch for it answers in the way it was asked, and leaves the switch of the chat as it is", async () => {
    const t = await talking({ noSwitch: true });
    const type = async (words: string) => {
      world.heard.length = 0; world.tones.length = 0;
      t.gateway.messages.push({ id: `u-${words}`, role: "user", content: words }, { id: "streaming", role: "assistant", content: "", steps: [] });
      t.gateway.isLoading = true;
      await t.pass();
    };
    await type("Wie wird das Wetter?");
    await t.answer(PROSE); await t.pass(1_000);
    expect(world.heard.join(" "), "typed in the middle of a talk").toBe(PROSE);
    world.heard.length = 0;
    await t.say("Und am Abend?"); await t.voice.toggleConversation(); await t.pass();
    expect([t.voice.conversation.value, t.voice.busy.value, t.voice.speakEnabled.value]).toEqual([false, true, false]);
    await t.answer("Am Abend regnet es."); await t.pass(1_000);
    expect(world.heard.at(-1), "spoken, the talk is over since").toBe("Am Abend regnet es.");
    let arrives!: () => void;
    t.deliverAfter(new Promise((resolve) => { arrives = resolve; }));
    await t.voice.toggleConversation(); await t.pass();
    await t.say("Und nachts?"); await t.voice.toggleConversation(); arrives(); await t.pass();
    expect([t.voice.conversation.value, t.gateway.isLoading]).toEqual([false, true]);
    await t.answer("Nachts friert es."); await t.pass(1_000);
    expect(world.heard.at(-1), "over before the message had arrived").toBe("Nachts friert es.");
    // On in the chat, long ago.
    t.voice.speakEnabled.value = true;
    await type("Und übermorgen?");
    expect(t.voice.busy.value).toBe(false);
    await progress(t);
    await t.answer("Übermorgen schneit es."); await t.pass(5_000);
    expect([world.heard, world.tones]).toEqual([[], []]);
    world.leave();
  });

  it("sent away, it says not a word more about how far the turn is, but still asks and answers", async () => {
    const t = await talking();
    await t.say("Such mir ein Zelt");
    t.voice.quietTurn();
    world.heard.length = 0;
    await progress(t);
    expect(world.heard).toEqual([]);
    t.gateway.pendingInputRequest = { inputId: "q1", question: "Für wie viele Personen?" };
    await t.pass(2_000);
    expect(world.heard).toEqual(["Für wie viele Personen?"]);
  });

  it("falls silent on request, in a talk or without one", async () => {
    const t = await talking();
    await t.say("Wie wird das Wetter?");
    world.holding.add("Morgen bleibt es trocken.");
    await t.answer(PROSE);
    t.voice.hush();
    await t.pass();
    expect([world.clip, world.mic!.closed, t.voice.conversation.value, t.voice.speakEnabled.value]).toEqual([null, true, false, true]);
    void t.voice.replay();
    await t.pass();
    expect(world.clip?.text).toBe("Morgen bleibt es trocken.");
    t.voice.hush();
    await t.pass();
    expect(world.clip).toBeNull();
  });
});

it("ends with a word on the screen when the microphone is taken away", async () => {
  const t = await talking();
  await t.say("Wie wird das Wetter?");
  world.holding.add("Morgen bleibt es trocken.");
  await t.answer(PROSE);
  world.mic!.events.onLost!();
  await t.pass();
  expect(world.clip).toBeNull();
  expect(t.voice.conversation.value).toBe(false);
  expect(t.phase()).toBe("off");
  expect(world.screenOn).toBe(false);
  expect(world.tones.at(-1)).toBe("error");
  expect(t.voice.notice.value).toMatch(/microphone is gone|Mikrofon ist weg/);
});

it("no longer tells of an answer as cut off once it was read again to its end", async () => {
  const t = await talking();
  await t.say("Wie wird das Wetter?");
  world.holding.add("Morgen bleibt es trocken.");
  await t.answer(PROSE);
  t.gateway.kind = "stop";
  await t.say("Stopp");
  world.holding.clear();
  await t.voice.replay();
  t.gateway.kind = "message";
  await t.say("Danke");
  expect(t.sent.at(-1)).toEqual({ text: "Danke", mark: { spoken: true } });
});

it("closes the microphone, falls silent and lets the screen go dark when the conversation ends", async () => {
  const t = await talking();
  await t.say("Wie wird das Wetter?");
  world.holding.add("Morgen bleibt es trocken.");
  await t.answer(PROSE);
  expect(world.screenOn).toBe(true);
  await t.voice.toggleConversation();
  await t.pass();
  expect(world.screenOn).toBe(false);
  expect(world.mic!.closed).toBe(true);
  expect(world.clip).toBeNull();
  expect(t.phase()).toBe("off");
});

export type { SpeechTiming };
