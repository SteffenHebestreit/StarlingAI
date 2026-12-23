export const DEFAULT_TTS_CHUNK_MAX_CHARS = 400;

function normalizeParagraph(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function splitLongWords(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const word of words) {
    if (word.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let offset = 0; offset < word.length; offset += maxChars) {
        chunks.push(word.slice(offset, offset + maxChars));
      }
      continue;
    }

    if (!current) {
      current = word;
      continue;
    }

    if ((current.length + 1 + word.length) <= maxChars) {
      current = `${current} ${word}`;
      continue;
    }

    chunks.push(current);
    current = word;
  }

  if (current) chunks.push(current);
  return chunks;
}

function packSegments(segments: string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const segment of segments) {
    const cleaned = normalizeParagraph(segment);
    if (!cleaned) continue;

    if (cleaned.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      chunks.push(...splitLongWords(cleaned, maxChars));
      continue;
    }

    if (!current) {
      current = cleaned;
      continue;
    }

    if ((current.length + 1 + cleaned.length) <= maxChars) {
      current = `${current} ${cleaned}`;
      continue;
    }

    chunks.push(current);
    current = cleaned;
  }

  if (current) chunks.push(current);
  return chunks;
}

/**
 * A paragraph's sentences: it is cut at the white space after a sentence's end mark, and nowhere
 * else, so every character stays in a sentence. The sentences used to be MATCHED instead, and a mark
 * not followed by white space ended no match: "Version 3.5 is out." came back as "5 is out.", and a
 * German answer with "z.B." and a URL lost a third of its text before it was spoken. A cut after an
 * abbreviation ("z.B. 4,50") only splits a sentence; the packing below joins it up again.
 */
export function splitIntoSentences(paragraph: string): string[] {
  const sentences = paragraph.split(/(?<=[.!?…])\s+/).map(normalizeParagraph).filter(Boolean);
  return sentences.length > 0 ? sentences : [paragraph];
}

function splitParagraphIntoSentences(paragraph: string): string[] {
  return splitIntoSentences(paragraph);
}

function splitLongSentence(sentence: string, maxChars: number): string[] {
  // Cut, as above, at the white space after a clause mark, so "10:30" and "1,5" stay whole.
  const clauses = sentence.split(/(?<=[,;:])\s+/).map(normalizeParagraph).filter(Boolean);
  if (clauses && clauses.length > 1 && clauses.every((clause) => clause.length <= maxChars)) {
    return packSegments(clauses, maxChars);
  }
  return splitLongWords(sentence, maxChars);
}

export function splitTextForTts(text: string, maxChars = DEFAULT_TTS_CHUNK_MAX_CHARS): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const paragraphs = normalized.split(/\n\s*\n+/).map(normalizeParagraph).filter(Boolean);
  const chunks: string[] = [];

  for (const paragraph of paragraphs) {
    const sentences = splitParagraphIntoSentences(paragraph);
    const nextChunks: string[] = [];
    let current = "";

    for (const sentence of sentences) {
      if (sentence.length > maxChars) {
        if (current) {
          nextChunks.push(current);
          current = "";
        }
        nextChunks.push(...splitLongSentence(sentence, maxChars));
        continue;
      }

      if (!current) {
        current = sentence;
        continue;
      }

      if ((current.length + 1 + sentence.length) <= maxChars) {
        current = `${current} ${sentence}`;
        continue;
      }

      nextChunks.push(current);
      current = sentence;
    }

    if (current) nextChunks.push(current);
    chunks.push(...nextChunks);
  }

  return chunks.length > 0 ? chunks : splitLongWords(normalized, maxChars);
}

function concatByteArrays(chunks: Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  return Buffer.from(bytes.subarray(offset, offset + length)).toString("ascii");
}

function writeAscii(bytes: Uint8Array, offset: number, value: string): void {
  bytes.set(Buffer.from(value, "ascii"), offset);
}

/**
 * A WAV begun before its length was known gives a size that cannot be true: 0xFFFFFFFF, or one just
 * under 2 GB, whichever its writer takes. From here on it is not believed (over 10 hours at 24 kHz).
 */
const UNKNOWN_WAV_SIZE = 0x7000_0000;

type ParsedWavChunk = {
  formatChunk: Uint8Array;
  formatKey: string;
  audioData: Uint8Array;
};

function parseWavChunk(bytes: Uint8Array): ParsedWavChunk {
  if (bytes.byteLength < 12) {
    throw new Error("Chunked TTS merge requires WAV responses, but one response was too small to be a WAV file.");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") {
    throw new Error("Chunked TTS merge requires WAV responses, but one response was not a RIFF/WAVE file.");
  }

  let offset = 12;
  let formatChunk: Uint8Array | null = null;
  const dataChunks: Uint8Array[] = [];

  while ((offset + 8) <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkSize >= UNKNOWN_WAV_SIZE ? bytes.byteLength : chunkStart + chunkSize;
    if (chunkEnd > bytes.byteLength) {
      throw new Error("Chunked TTS merge received a truncated WAV response.");
    }

    const chunkBody = bytes.slice(chunkStart, chunkEnd);
    if (chunkId === "fmt ") {
      formatChunk = chunkBody;
    } else if (chunkId === "data") {
      dataChunks.push(chunkBody);
    }

    offset = chunkEnd + ((chunkEnd - chunkStart) % 2);
  }

  if (!formatChunk || dataChunks.length === 0) {
    throw new Error("Chunked TTS merge requires WAV responses with both fmt and data chunks.");
  }

  return {
    formatChunk,
    formatKey: Buffer.from(formatChunk).toString("base64"),
    audioData: concatByteArrays(dataChunks),
  };
}

export function mergeWavAudioChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    throw new Error("Chunked TTS merge requires at least one audio response.");
  }
  if (chunks.length === 1) return chunks[0]!;

  const parsedChunks = chunks.map(parseWavChunk);
  const baseFormat = parsedChunks[0]?.formatKey;
  if (!baseFormat) {
    throw new Error("Chunked TTS merge could not read the WAV format chunk.");
  }

  for (const parsed of parsedChunks.slice(1)) {
    if (parsed.formatKey !== baseFormat) {
      throw new Error("Chunked TTS merge requires all WAV responses to share the same audio format.");
    }
  }

  const formatChunk = parsedChunks[0]!.formatChunk;
  const audioData = concatByteArrays(parsedChunks.map((parsed) => parsed.audioData));
  const formatPadding = formatChunk.byteLength % 2;
  const dataPadding = audioData.byteLength % 2;
  const totalLength = 12 + 8 + formatChunk.byteLength + formatPadding + 8 + audioData.byteLength + dataPadding;
  const merged = new Uint8Array(totalLength);
  const view = new DataView(merged.buffer);

  writeAscii(merged, 0, "RIFF");
  view.setUint32(4, totalLength - 8, true);
  writeAscii(merged, 8, "WAVE");

  let offset = 12;
  writeAscii(merged, offset, "fmt ");
  view.setUint32(offset + 4, formatChunk.byteLength, true);
  merged.set(formatChunk, offset + 8);
  offset += 8 + formatChunk.byteLength + formatPadding;

  writeAscii(merged, offset, "data");
  view.setUint32(offset + 4, audioData.byteLength, true);
  merged.set(audioData, offset + 8);

  return merged;
}

/** A response's body, read within `timeoutMs` when one is given. */
export async function readBodyWithin(response: Response, timeoutMs?: number): Promise<ArrayBuffer> {
  if (!timeoutMs || timeoutMs <= 0) return response.arrayBuffer();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response.arrayBuffer(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void response.body?.cancel().catch(() => undefined);
          reject(new Error(`Speech synthesis timed out after ${Math.round(timeoutMs / 1000)} s while the audio was being read`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A response's body, handed on as it arrives. One that brings nothing for `timeoutMs` is broken off,
 * and so is the reader's side: a stream that merely ended would pass for the whole speech. Rejects
 * when not even the first part comes, while the reply can still say so; a later failure can only cut
 * it off, and `onBreakOff` hears why.
 */
export async function bodyAsItArrives(
  body: ReadableStream<Uint8Array>,
  timeoutMs: number,
  onBreakOff?: (error: unknown) => void,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const next = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Speech synthesis stalled for ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        }),
      ]);
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  let first: Awaited<ReturnType<typeof next>> | null = await next();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = first ?? await next();
        first = null;
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch (error) {
        onBreakOff?.(error);
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

export async function sendChunkedTtsRequests<TInput extends { text: string }>(
  input: TInput,
  options: {
    maxChunkChars?: number;
    requestChunk: (nextInput: TInput) => Promise<Response>;
    /** Max chunks synthesized concurrently (default 2; 1 = the old sequential path). */
    maxConcurrency?: number;
    /** Time allowed to read one chunk's audio once its headers arrived (the request's own timeout
     *  ends with the headers, so a service that stalls mid-body held the request forever). */
    bodyTimeoutMs?: number;
  },
): Promise<Response> {
  const chunks = splitTextForTts(input.text, options.maxChunkChars);
  if (chunks.length <= 1) {
    return options.requestChunk(input);
  }

  // Chunks are independent and merge preserves index order, so synthesize with a
  // bounded pool instead of strictly sequentially (long passages → sum/concurrency).
  // Failure semantics are preserved: return the LOWEST-index failing chunk's response
  // (or the 502 for non-WAV), and never merge when any chunk failed.
  const concurrency = Math.max(1, Math.min(options.maxConcurrency ?? 2, chunks.length));
  const results: Array<Uint8Array | null> = new Array(chunks.length).fill(null);
  let failureIndex = Number.POSITIVE_INFINITY;
  let failureResponse: Response | null = null;
  let nextIndex = 0;

  const recordFailure = (i: number, response: Response): void => {
    if (i < failureIndex) { failureIndex = i; failureResponse = response; }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = nextIndex++;
      if (i >= chunks.length || i > failureIndex) return; // done, or a lower chunk already failed
      const response = await options.requestChunk({ ...input, text: chunks[i]! } as TInput);
      if (!response.ok) { recordFailure(i, response); return; }
      const ct = response.headers.get("content-type") ?? "audio/wav";
      // audio/x-wav and audio/wave are WAV too; only "audio/wav" was accepted, a 502 for long text.
      if (!/audio\/(?:x-)?wav/i.test(ct)) {
        recordFailure(i, new Response(JSON.stringify({
          error: `Chunked TTS merge requires WAV audio, but the backend returned '${ct}'.`,
        }), { status: 502, headers: { "Content-Type": "application/json" } }));
        return;
      }
      results[i] = new Uint8Array(await readBodyWithin(response, options.bodyTimeoutMs));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (failureResponse) return failureResponse;

  return new Response(mergeWavAudioChunks(results as Uint8Array[]).buffer.slice(0) as ArrayBuffer, {
    status: 200,
    headers: { "Content-Type": "audio/wav" },
  });
}