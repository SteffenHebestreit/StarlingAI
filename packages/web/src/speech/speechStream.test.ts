import { describe, expect, it, vi } from "vitest";
import { allOf, Playout, receiveSpeech, SpeechStream, wavHeader } from "./speechStream";

/** Lets every promise chain that can move, move. */
async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A part of a WAV: its name, and what it holds; `size` where it says another length than it has. */
function part(name: string, content: Uint8Array, size = content.length): Uint8Array {
  const bytes = new Uint8Array(8 + content.length + (content.length % 2));
  bytes.set(new TextEncoder().encode(name));
  new DataView(bytes.buffer).setUint32(4, size, true);
  bytes.set(content, 8);
  return bytes;
}

function format({ code = 1, channels = 1, rate = 24_000, bits = 16, kind }: { code?: number; channels?: number; rate?: number; bits?: number; kind?: number } = {}): Uint8Array {
  const view = new DataView(new ArrayBuffer(kind === undefined ? 16 : 40));
  view.setUint16(0, code, true);
  view.setUint16(2, channels, true);
  view.setUint32(4, rate, true);
  view.setUint32(8, (rate * channels * bits) / 8, true);
  view.setUint16(12, (channels * bits) / 8, true);
  view.setUint16(14, bits, true);
  if (kind !== undefined) {
    view.setUint16(16, 22, true);
    view.setUint16(24, kind, true);
  }
  return part("fmt ", new Uint8Array(view.buffer));
}

const pcm = (...samples: number[]) => new Uint8Array(Int16Array.from(samples).buffer);

function wav(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = [...new TextEncoder().encode("RIFF"), 0xff, 0xff, 0xff, 0xff, ...new TextEncoder().encode("WAVE"), ...parts.flatMap((each) => [...each])];
  return Uint8Array.from(bytes);
}

/** An answer whose parts the test sends. */
function answer(type = "audio/wav") {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }), { headers: { "Content-Type": type } });
  return { response, body };
}

const samplesOf = (stream: SpeechStream) => [...stream.read(0, stream.length)].map((sample) => Math.round(sample * 32_768));

/** A clip at 1 kHz: for each stretch how long it is in milliseconds and how loud. */
const clip = (...stretches: Array<[ms: number, level: number]>) => Float32Array.from(stretches.flatMap(([ms, level]) => new Array<number>(ms).fill(level)));

describe("where a voice begins", () => {
  const onsetOf = (samples: Float32Array) => SpeechStream.of(samples, 1_000).onset;

  it("is a moment before the first sound, however soft the whole clip is", () => {
    for (const loud of [0.9, 0.05]) expect(onsetOf(clip([400, loud * 0.01], [500, -loud], [200, 0]))).toBeCloseTo(0.3);
  });

  it("takes a soft beginning for sound", () => {
    expect(onsetOf(clip([400, 0], [100, 0.02], [500, 0.5]))).toBeCloseTo(0.3);
  });

  it("is the start for a clip that begins at once, one of nothing but silence, and an empty one", () => {
    expect(onsetOf(clip([50, 0], [500, 0.5]))).toBe(0);
    expect(onsetOf(clip([500, 0]))).toBe(0);
    expect(onsetOf(new Float32Array(0))).toBe(0);
  });

  it("is the same however the clip arrives", () => {
    const samples = clip([403, 0], [597, 0.5]);
    const stream = new SpeechStream(1_000);
    for (let at = 0; at < samples.length; at += 7) stream.push(samples.subarray(at, at + 7));
    expect(stream.onset).toBeCloseTo(0.3);
    expect(stream.onset).toBe(onsetOf(samples));
  });

  it("is not a breath, though nothing louder has arrived yet; nor is it known while all is silent", () => {
    const stream = new SpeechStream(1_000);
    stream.push(clip([400, 0.005]));
    expect(stream.onset).toBeCloseTo(0.4);
    stream.push(clip([200, 0.5]));
    expect(stream.onset).toBeCloseTo(0.3);
    const soft = new SpeechStream(1_000);
    soft.push(clip([200, 0], [300, 0.005]));
    soft.finish();
    // All of it is there: it is soft, and that is the voice.
    expect(soft.onset).toBeCloseTo(0.1);
  });
});

describe("a stream of speech", () => {
  it("gives what has arrived, in any stretch, and silence around it", () => {
    const stream = new SpeechStream(1_000);
    stream.push(Float32Array.of(1, 2, 3));
    stream.push(new Float32Array(0));
    stream.push(Float32Array.of(4, 5));
    expect([...stream.read(-2, 7)]).toEqual([0, 0, 1, 2, 3, 4, 5, 0, 0]);
    expect([...stream.read(1, 4)]).toEqual([2, 3, 4]);
    expect([...stream.read(4, 2)]).toEqual([]);
    expect(stream.length).toBe(5);
  });

  it("tells each arrival and its end, and takes nothing after that", async () => {
    const stream = new SpeechStream(1_000);
    const heard = vi.fn();
    const forget = stream.onMore(heard);
    stream.push(clip([10, 0.5]));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(stream).toMatchObject({ ended: false, whole: false, error: undefined });
    stream.finish();
    expect(heard).toHaveBeenCalledTimes(2);
    expect(stream).toMatchObject({ ended: true, whole: true, error: undefined });
    stream.push(clip([10, 0.5]));
    stream.breakOff(new Error("too late"));
    expect(heard).toHaveBeenCalledTimes(2);
    expect(stream).toMatchObject({ length: 10, whole: true });
    await expect(stream.made).resolves.toBeUndefined();
    forget();
    const other = new SpeechStream(1_000);
    const silent = vi.fn();
    other.onMore(silent)();
    other.breakOff(new Error("The voice failed"));
    expect(silent).not.toHaveBeenCalled();
    expect(other).toMatchObject({ ended: true, whole: false, error: { message: "The voice failed" } });
    await expect(allOf(other)).rejects.toThrow("The voice failed");
    await expect(allOf(new Blob())).resolves.toBeUndefined();
  });

  it("waits until enough of the voice is there, not of the silence before it", async () => {
    const stream = new SpeechStream(1_000);
    const ready = vi.fn();
    void stream.voiceAhead(0.3, new AbortController().signal).then(ready);
    // The voice begins at 0.4 s, and a moment of the silence before that belongs to it.
    for (const more of [clip([400, 0]), clip([100, 0.5]), clip([99, 0.5])]) {
      stream.push(more);
      await flush();
      expect(ready).not.toHaveBeenCalled();
    }
    stream.push(clip([2, 0.5]));
    await flush();
    expect(ready).toHaveBeenCalled();
  });

  it("does not wait for more than there will be, nor longer than it is listened to, and tells when it broke off before that", async () => {
    const short = new SpeechStream(1_000);
    const waiting = short.voiceAhead(0.3, new AbortController().signal);
    short.push(clip([50, 0.5]));
    short.finish();
    await expect(waiting).resolves.toBeUndefined();
    await expect(short.voiceAhead(5, new AbortController().signal)).resolves.toBeUndefined();

    const broken = new SpeechStream(1_000);
    const hopeless = broken.voiceAhead(0.3, new AbortController().signal);
    broken.breakOff(new Error("The voice failed"));
    await expect(hopeless).rejects.toThrow("The voice failed");

    const abort = new AbortController();
    const stopped = new SpeechStream(1_000);
    const left = stopped.voiceAhead(0.3, abort.signal);
    abort.abort();
    await expect(left).resolves.toBeUndefined();
    // Nobody is told any more.
    stopped.breakOff(new Error("Aborted"));
    await expect(stopped.voiceAhead(0.3, abort.signal)).resolves.toBeUndefined();
  });
});

describe("wavHeader", () => {
  const known = { sampleRate: 24_000, channels: 1, dataAt: 44, dataLength: 4 };

  it("tells where the sound begins, once that has arrived", () => {
    const bytes = wav(format(), part("data", pcm(1, 2)));
    expect(wavHeader(bytes)).toEqual(known);
    for (let length = 0; length < 44; length += 1) expect(wavHeader(bytes.subarray(0, length))).toBe("more");
    expect(wavHeader(bytes.subarray(0, 44))).toEqual(known);
  });

  it("reads past what else a file may tell before its sound", () => {
    // Three bytes, and one to make them even.
    const note = part("LIST", new Uint8Array(3));
    expect(wavHeader(wav(format({ rate: 22_050, channels: 2 }), note, part("data", pcm(1, 2))))).toEqual({ sampleRate: 22_050, channels: 2, dataAt: 56, dataLength: 4 });
    expect(wavHeader(wav(note, format({ code: 0xfffe, kind: 1 }), part("data", pcm(1, 2))))).toMatchObject({ sampleRate: 24_000, dataLength: 4 });
  });

  it("knows a file that was begun before its length was known", () => {
    for (const size of [0, 0x7fff_ffff, 0xffff_ffff]) expect(wavHeader(wav(format(), part("data", pcm(1, 2), size)))).toEqual({ ...known, dataLength: undefined });
  });

  it.each([
    ["something else", new TextEncoder().encode("ID3 an audio file of another kind")],
    ["a beginning of something else", Uint8Array.of(0xff, 0xfb, 0x90)],
    ["another RIFF file", Uint8Array.from([...new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000AVI LIST")])],
    ["samples of another kind", wav(format({ code: 3, bits: 32 }), part("data", pcm(1, 2)))],
    ["samples of another kind, told in the extension", wav(format({ code: 0xfffe, kind: 3 }), part("data", pcm(1, 2)))],
    ["samples of another size", wav(format({ bits: 24 }), part("data", pcm(1, 2)))],
    ["sound before its format", wav(part("data", pcm(1, 2)))],
    ["a header without an end", wav(format(), part("junk", new Uint8Array(70_000)))],
  ])("is none for %s", (_, bytes) => {
    expect(wavHeader(bytes)).toBeNull();
  });
});

describe("receiveSpeech", () => {
  it("gives a WAV while it still arrives, however it is cut", async () => {
    const samples = Array.from({ length: 60 }, (_, index) => index * 500 - 15_000);
    const bytes = wav(format(), part("data", pcm(...samples), 0xffff_ffff));
    for (const size of [1, 3, 44, 45, 1_000]) {
      const { response, body } = answer();
      const received = receiveSpeech(response);
      const cut = Math.max(46, size);
      for (let at = 0; at < cut; at += size) body.enqueue(bytes.slice(at, Math.min(at + size, cut)));
      const stream = await received as SpeechStream;
      expect(stream).toBeInstanceOf(SpeechStream);
      expect(stream.sampleRate).toBe(24_000);
      await flush();
      expect(stream.ended).toBe(false);
      expect(samplesOf(stream)).toEqual(samples.slice(0, Math.floor((Math.min(cut, bytes.length) - 44) / 2)));
      for (let at = cut; at < bytes.length; at += size) body.enqueue(bytes.slice(at, at + size));
      body.close();
      await stream.made;
      expect(samplesOf(stream)).toEqual(samples);
    }
  });

  it("takes the mean of several channels, and only the sound of a file that has more after it", async () => {
    const file = wav(format({ channels: 2 }), part("data", pcm(100, 300, -50, 50)), part("LIST", pcm(9, 9, 9, 9)));
    const stream = await receiveSpeech(new Response(file)) as SpeechStream;
    await stream.made;
    expect(samplesOf(stream)).toEqual([200, 0]);
  });

  it("knows a sound that broke off: by its connection, or by its length", async () => {
    const { response, body } = answer();
    body.enqueue(wav(format(), part("data", pcm(1, 2), 0xffff_ffff)));
    const stream = await receiveSpeech(response) as SpeechStream;
    await flush();
    expect(samplesOf(stream)).toEqual([1, 2]);
    body.error(new Error("connection lost"));
    await expect(stream.made).rejects.toThrow("connection lost");

    const short = await receiveSpeech(new Response(wav(format(), part("data", pcm(1, 2), 100)))) as SpeechStream;
    await expect(short.made).rejects.toThrow("less sound");
    expect(samplesOf(short)).toEqual([1, 2]);
  });

  it("does not take an answer without a sound for speech that was said", async () => {
    for (const size of [0, 0xffff_ffff]) {
      const empty = await receiveSpeech(new Response(wav(format(), part("data", pcm(), size)))) as SpeechStream;
      await expect(empty.made).rejects.toThrow("no sound");
      expect(empty.whole).toBe(false);
    }
  });

  it("gives everything else whole, as what it is", async () => {
    const { response, body } = answer("audio/mpeg");
    const received = receiveSpeech(response);
    for (const text of ["ID", "3 and ", "a long song"]) body.enqueue(new TextEncoder().encode(text));
    await flush();
    body.close();
    const audio = await received as Blob;
    expect(audio).toBeInstanceOf(Blob);
    expect(audio.type).toBe("audio/mpeg");
    expect(await audio.text()).toBe("ID3 and a long song");
    // A WAV that ends in its header is for the browser to refuse.
    expect(await receiveSpeech(new Response(wav(format())))).toBeInstanceOf(Blob);
    expect(await receiveSpeech(new Response(null))).toBeInstanceOf(Blob);
  });

  it("fails when the answer does before it is known what it is", async () => {
    const { response, body } = answer();
    const received = receiveSpeech(response);
    body.enqueue(Uint8Array.of(0x52, 0x49));
    body.error(new Error("connection lost"));
    await expect(received).rejects.toThrow("connection lost");
  });
});

describe("Playout", () => {
  const tone = (hertz: number, rate: number, seconds: number) =>
    new Float32Array(Math.round(rate * seconds)).map((_, index) => 0.5 * Math.sin((2 * Math.PI * hertz * index) / rate));
  /** The largest difference between two sounds, but for `edge` samples at each end. */
  const apart = (one: Float32Array, other: Float32Array, edge = 0) =>
    one.slice(edge, one.length - edge).reduce((most, sample, index) => Math.max(most, Math.abs(sample - other[index + edge]!)), 0);

  it("leaves the samples alone at the page's own rate", () => {
    const stream = new SpeechStream(1_000);
    stream.push(Float32Array.of(1, 2, 3, 4));
    const playout = new Playout(stream, 1, 1_000);
    expect(playout.frames).toBe(3);
    expect([...playout.read(0, 2)]).toEqual([2, 3]);
    expect([...playout.read(2, 3)]).toEqual([4]);
    expect(new Playout(stream, 9, 1_000).frames).toBe(0);
  });

  it.each([48_000, 44_100, 16_000])("sounds the same at %i samples a second", (rate) => {
    const playout = new Playout(SpeechStream.of(tone(440, 24_000, 0.5), 24_000), 0, rate);
    expect(playout.frames).toBe(rate / 2);
    expect(apart(playout.read(0, playout.frames), tone(440, rate, 0.5), 200)).toBeLessThan(1e-4);
  });

  it.each([48_000, 44_100, 16_000])("is one sound at %i samples a second, wherever it is cut and however it arrives", (rate) => {
    const samples = tone(440, 24_000, 0.5);
    const whole = new Playout(SpeechStream.of(samples, 24_000), 1_000, rate);
    const stream = new SpeechStream(24_000);
    const playout = new Playout(stream, 1_000, rate);
    const parts: number[] = [];
    for (let at = 0; at < samples.length; at += 1_237) {
      stream.push(samples.subarray(at, at + 1_237));
      parts.push(...playout.read(parts.length, playout.frames));
    }
    expect(parts.length).toBeLessThan(whole.frames);
    stream.finish();
    parts.push(...playout.read(parts.length, playout.frames));
    expect(parts).toHaveLength(whole.frames);
    expect(apart(Float32Array.from(parts), whole.read(0, whole.frames))).toBe(0);
  });

  it("takes out what a lower rate cannot carry, instead of turning it into another tone", () => {
    const playout = new Playout(SpeechStream.of(tone(10_500, 24_000, 0.5), 24_000), 0, 16_000);
    expect(apart(playout.read(0, playout.frames), new Float32Array(playout.frames), 200)).toBeLessThan(0.01);
  });
});
