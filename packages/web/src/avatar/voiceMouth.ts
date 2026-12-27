/**
 * The avatar's mouth to a voice, as well as the voice is known. What it says tells the shapes, its sound
 * when each of them is due. Without the sound it is the words the browser tells of, and without the
 * words the sound alone, by which the mouth opens and shuts and no more.
 */
import type { SpeechStream } from "../speech/speechStream";
import type { WordHeard } from "../speech/utteranceHeard";
import { mouthAt, type MouthShape } from "./mouthShapes";
import { SoundTimes } from "./soundTimes";
import { SpeechMouth, inventedOpening } from "./speechMouth";
import { saidText, type SaidText } from "./speechSounds";
import { spokenTimes } from "./spokenTimes";

/** A voice that is heard now, and what is known of it. */
export interface HeardVoice {
  /** Seconds since its beginning. */
  readonly second: number;
  /** Its sound. */
  readonly stream?: SpeechStream;
  /** What it says from its beginning to its end, and in which language: a two-letter code or a locale. */
  readonly text?: string;
  readonly language?: string;
  /** Without its sound: the words it has come to, as the browser tells of them. */
  readonly words?: readonly WordHeard[];
}

/** The mouth is ahead of its sound, and a frame is seen a moment after it is drawn. */
const AHEAD_SECONDS = 0.04;
/** When its words have been over for so long and it still speaks, it says something else. */
const OVER_SECONDS = 0.5;

/** The sounds of a text. Null where nobody can tell: the mouth goes by the voice alone, and the avatar must not stop for a text. */
function soundsOf(text: string, language: string): SaidText | null {
  try {
    return saidText(text, language);
  } catch (error) {
    console.warn("The avatar cannot read what is said.", error);
    return null;
  }
}

/** One text in one voice. */
interface Speech {
  readonly text: string | undefined;
  readonly language: string | undefined;
  readonly stream: SpeechStream | undefined;
  readonly said: SaidText | null;
  readonly times: SoundTimes | null;
}

export class VoiceMouth {
  private readonly loudness = new SpeechMouth();
  private speech: Speech | null = null;

  at(voice: HeardVoice): MouthShape {
    const { stream, second, text = "", words } = voice;
    const { said, times } = this.speechOf(voice);
    const spans = said ? times?.placesAt(second) ?? spokenTimes(said, { text, second, words }) : [];
    // A voice that tells of its words would have told of others. It may only be late to tell of its end.
    if ((words?.length && spans.length) || second < (spans.at(-1)?.end ?? -Infinity) + OVER_SECONDS) return mouthAt(spans, second + AHEAD_SECONDS);
    return { open: stream ? this.loudness.openAt(stream, second) : inventedOpening(second), colour: 0 };
  }

  private speechOf({ text, stream, language }: HeardVoice): Speech {
    const { speech } = this;
    if (speech && speech.text === text && speech.language === language && speech.stream === stream) return speech;
    const said = text ? soundsOf(text, language ?? "") : null;
    this.speech = { text, language, stream, said, times: said && stream ? new SoundTimes(said.sounds, stream) : null };
    return this.speech;
  }
}
