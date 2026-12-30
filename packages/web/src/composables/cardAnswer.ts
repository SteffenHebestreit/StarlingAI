/**
 * Answers given on a card that asks: an approval, a question of the agent's.
 *
 * Several can wait at once, and once one is answered the next stands in the same place, with its
 * buttons under the same cursor. The second click of a double click would have approved a call nobody
 * had read, and so would one aimed at a card that ran out at that moment. So a card takes an answer
 * only once it has been on screen for a moment, and one answer at a time. The same goes for whatever
 * else moves into the place of a card that was answered.
 */
import { computed, onScopeDispose, ref, shallowReactive, watch, type ComputedRef, type WritableComputedRef } from "vue";

/** Longer than the pause within a double click; nobody has read a card by then. */
const SEEN_AFTER_MS = 600;

export interface CardAnswer {
  /** The card takes an answer now. */
  ready: ComputedRef<boolean>;
  /** Send one: what `send` gives, or undefined when the card did not take it or it did not get through. */
  answer: <T>(send: () => Promise<T>) => Promise<T | undefined>;
}

/** For the card with the id `card()` gives, none while there is none: a card that comes into another one's place goes by both ids. `notSent` tells the person of a failed send, and why. */
export function useCardAnswer(card: () => string | null | undefined, notSent: (error: unknown) => void): CardAnswer {
  const seen = ref(false);
  const sending = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(card, (id) => {
    clearTimeout(timer);
    seen.value = false;
    if (id) timer = setTimeout(() => { seen.value = true; }, SEEN_AFTER_MS);
  }, { immediate: true, flush: "sync" });
  onScopeDispose(() => clearTimeout(timer));

  const ready = computed(() => seen.value && !sending.value);
  return {
    ready,
    answer: async (send) => {
      if (!ready.value) return undefined;
      sending.value = true;
      try {
        return await send();
      } catch (error) {
        notSent(error);
        return undefined;
      } finally {
        sending.value = false;
      }
    },
  };
}

/** A question of the agent's, and the chat it belongs to. */
export interface AskedQuestion {
  inputId: string;
  sessionId: string;
}

export interface AnswerDraft {
  /** What is typed for the question on the card. */
  text: WritableComputedRef<string>;
  /** Something is typed, for the question on the card or another, and was neither sent nor handed on yet. */
  typed: ComputedRef<boolean>;
  /** Take what is typed for a question out, to send an answer. The function it gives puts it back when that did not count. */
  take: (inputId: string) => () => void;
}

/**
 * What the person types as an answer, for each question by itself. The next one takes the card's place
 * while they type, and Enter would have sent it the words meant for the one before.
 *
 * `shown` is the question on the card, `open` all that wait, `chat` the chat on screen. `leftOver` gets
 * what was typed for one that ended without it, answered on another page or run out: once the chat it
 * was typed in is on screen.
 */
export function useAnswerDraft(
  shown: () => AskedQuestion | null,
  open: () => readonly AskedQuestion[],
  chat: () => string | null,
  leftOver: (text: string) => void,
): AnswerDraft {
  const drafts = shallowReactive(new Map<string, { sessionId: string; text: string }>());
  const handOn = (): void => {
    const waiting = new Set(open().map(({ inputId }) => inputId));
    for (const [inputId, { sessionId, text }] of [...drafts]) {
      if (waiting.has(inputId) || sessionId !== chat()) continue;
      drafts.delete(inputId);
      if (text.trim()) leftOver(text);
    }
  };
  watch([open, chat], handOn, { flush: "sync" });
  return {
    text: computed({
      get: () => drafts.get(shown()?.inputId ?? "")?.text ?? "",
      set: (text) => {
        const question = shown();
        if (question) drafts.set(question.inputId, { sessionId: question.sessionId, text });
      },
    }),
    typed: computed(() => [...drafts.values()].some(({ text }) => text.trim() !== "")),
    take: (inputId) => {
      const taken = drafts.get(inputId);
      drafts.delete(inputId);
      return () => {
        if (!taken || drafts.get(inputId)?.text) return;
        drafts.set(inputId, taken);
        handOn();
      };
    },
  };
}
