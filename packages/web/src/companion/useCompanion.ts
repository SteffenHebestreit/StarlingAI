/**
 * What the figure on the desktop does (pages/Companion.vue): when it comes and goes, what it has to tell,
 * and the conversation that is held with it. The app says whether it can be seen (desktop/bridge.ts).
 */
import { computed, nextTick, ref, shallowReactive, watch } from "vue";
import { appUpdatePending, applyAppUpdate } from "../composables/appUpdate";
import type { CompanionBridge } from "../desktop/bridge";
import { arrange, type StageSurface } from "../stage/stageModel";
import { stageText } from "../stage/stageText";
import { useStage } from "../stage/useStage";
import { useNotificationStore, type BrowserNotificationItem } from "../stores/notifications";
import { CALLED_MS, CONVERSATION_MS, ELSEWHERE_MS, isHere, NEWS_MS, NOBODY_THERE_S, readingMs, type Reason } from "./companionModel";

const KEPT_NEWS = 20;
/** A talk that nobody goes on with ends: the microphone is not left open. */
const TALK_MS = 40_000;
const TYPED_MS = 120_000;
/** What the store calls the notice of a card (stores/gateway.ts promptNotice). */
const PROMPT = "prompt:";

export interface News extends BrowserNotificationItem { from: number; until: number; seen: boolean }
const newsKey = ({ id, createdAt }: Pick<BrowserNotificationItem, "id" | "createdAt">): string => `news:${id}:${createdAt}`;

export function useCompanion({ bridge, focusField }: { bridge: CompanionBridge | undefined; focusField: () => void }) {
  const notifications = useNotificationStore();
  const stage = useStage({ beginAtOnce: false, onSend: () => { begunHere.value = true; } });
  const { gateway, voice, lang, now, needsSignIn, scene, caption, imageSettings, draft, startAnew, talking, phase, activity, canTalk } = stage;

  // ── Coming and going ────────────────────────────────────────────────────────
  /** A turn runs that was asked for here. One that another page began in this conversation is that page's to tell. */
  const begunHere = ref(false);
  const turns = ref(0);
  const answer = ref({ key: "", until: 0 });
  const touchedAt = ref(0);
  const typedAt = ref(0);
  const talkedAt = ref(0);
  const over = ref(false);
  const putAway = shallowReactive(new Set<string>());
  /** When each question was first seen here. */
  const askedAt = shallowReactive(new Map<string, number>());

  const waiting = computed(() => [...gateway.waitsForMe, ...gateway.sessionUserInputs.map(({ inputId }) => inputId)]);
  watch(waiting, (ids) => {
    for (const id of askedAt.keys()) if (!ids.includes(id)) askedAt.delete(id);
    for (const id of ids) if (!askedAt.has(id)) askedAt.set(id, Date.now());
  }, { immediate: true });

  const reasons = computed<Reason[]>(() => [
    ...waiting.value.map((id) => ({ key: `waits:${id}`, from: begunHere.value ? undefined : (askedAt.get(id) ?? now.value) + ELSEWHERE_MS })),
    ...news.value.map(({ from, until, ...item }) => ({ key: newsKey(item), from, until })),
    ...(gateway.isLoading && begunHere.value ? [{ key: `turn:${turns.value}` }] : []),
    { key: answer.value.key, until: answer.value.until },
    ...(activity.value && begunHere.value ? [{ key: `voice:${turns.value}` }] : []),
    ...(talking.value ? [{ key: "talk", until: talkedAt.value + TALK_MS }] : []),
    { key: "typed", until: draft.value.trim() ? typedAt.value + TYPED_MS : 0 },
    { key: "called", until: touchedAt.value + CALLED_MS },
    ...(over.value ? [{ key: "over" }] : []),
  ]);
  const here = computed(() => !bridge || isHere(reasons.value, putAway, now.value));
  /** The app shows it. It keeps it back from somebody who does not want to be disturbed, and from the pictures the assistant takes. */
  const visible = ref(!bridge);
  const seen = computed(() => here.value && visible.value);

  function touch(): void {
    touchedAt.value = Date.now();
  }
  function putAwayNow(): void {
    for (const { key } of reasons.value) if (!["talk", "typed", "called", "over"].includes(key)) putAway.add(key);
    if (visible.value) for (const item of news.value) item.seen = true;
    [touchedAt.value, typedAt.value, talkedAt.value, over.value] = [0, 0, 0, false];
    voice.stopSpeaking();
  }
  watch(draft, () => { typedAt.value = Date.now(); });
  watch([phase, activity, () => gateway.isLoading], () => { talkedAt.value = Date.now(); });
  watch(() => gateway.isLoading, (running) => {
    if (running) {
      turns.value += 1;
      return;
    }
    if (!begunHere.value) return;
    const shown = surfaces.value.reduce((sum, { text, rows }) => sum + (text?.length ?? (rows?.length ?? 0) * 30), 0);
    answer.value = { key: `answer:${turns.value}`, until: Date.now() + readingMs(scene.value.caption.length + shown) };
  });

  // ── The conversation ────────────────────────────────────────────────────────
  const composing = ref(!bridge);
  const lastWord = computed(() => gateway.messages.at(-1)?.timestamp.getTime() ?? 0);
  /** What was said last still belongs to now, or waits for an answer. */
  const goesOn = computed(() => gateway.isLoading || waiting.value.length > 0 || lastWord.value > now.value - CONVERSATION_MS);
  /** The conversation is on show, and not only a piece of news. */
  const inTalk = computed(() => goesOn.value && (composing.value || talking.value || begunHere.value));
  /** Only what belongs to the last answer: what was shown before it stands in the window, where there is room. */
  const surfaces = computed(() => {
    const { main, sides } = arrange({ shown: scene.value.shown, standing: scene.value.fresh }, null, 1);
    return main ? [...sides, main] : [];
  });
  const finalWords = computed(() => inTalk.value && scene.value.caption !== "");
  const words = computed(() => {
    if (gateway.modelUnreachable && (composing.value || inTalk.value)) return stageText.modelUnreachable(lang);
    if (gateway.accessDenied && composing.value) return stageText.accessDenied(lang);
    if (inTalk.value && (scene.value.asked || scene.value.caption)) return caption.value;
    if (talking.value) return stageText.listening(lang);
    return composing.value ? stageText.greeting(lang) : "";
  });

  async function call(by: "hand" | "word"): Promise<void> {
    putAway.clear();
    if (!goesOn.value && gateway.currentSessionId) gateway.leaveSession();
    touch();
    for (const item of news.value) item.seen = true;
    composing.value = true;
    if (by === "word") {
      if (canTalk.value && !talking.value) await voice.toggleConversation();
      return;
    }
    await nextTick();
    focusField();
  }
  async function changeDraft(surface: StageSurface): Promise<void> {
    draft.value = stageText.changeInstead(lang, surface.id, draft.value);
    composing.value = true;
    await nextTick();
    focusField();
  }

  /** The window goes on with it. Held in two places, it would be read out in both. */
  function openWindow(path?: string): void {
    const session = gateway.currentSessionId;
    bridge?.open(path ? { path } : session && goesOn.value ? { session } : {});
    leave();
  }
  function leave(): void {
    putAwayNow();
    begunHere.value = false;
    gateway.leaveSession();
  }
  // Its form needs more room than a card has.
  watch(imageSettings, (form) => {
    if (!form) return;
    gateway.closeUserInputForm();
    openWindow();
  });

  const tools = computed(() => [
    { name: "window", label: stageText.onStage(lang), path: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7", run: () => openWindow() },
    ...(composing.value && goesOn.value && gateway.currentSessionId ? [{ name: "new", label: stageText.newConversation(lang), path: "M12 5v14M5 12h14", run: () => { void startAnew(); } }] : []),
    { name: "away", label: stageText.putAway(lang), path: "M6 6l12 12M18 6L6 18", run: putAwayNow },
  ]);

  // ── News ────────────────────────────────────────────────────────────────────
  const news = ref<News[]>([]);
  const onCard = computed(() => waiting.value.map((id) => PROMPT + id));
  let known = new Set<string>();
  // The store takes a notice down after some seconds, seen or not. Here it waits for somebody to be there.
  watch(() => notifications.items, (items) => {
    const told = items.filter(({ id }) => !onCard.value.includes(id));
    const come = told.filter((item) => !known.has(newsKey(item))).map((item): News => {
      const from = Date.now() + (item.id.startsWith(PROMPT) ? ELSEWHERE_MS : 0);
      return { ...item, from, until: from + NEWS_MS, seen: false };
    });
    known = new Set(told.map(newsKey));
    // A question is over when its notice is. The same matter told anew takes the place of what was said before.
    const kept = news.value.filter(({ id }) => !come.some((item) => item.id === id) && (!id.startsWith(PROMPT) || told.some((item) => item.id === id)));
    if (come.length > 0 || kept.length !== news.value.length) news.value = [...come, ...kept].slice(0, KEPT_NEWS);
  }, { immediate: true });

  function drop(item: BrowserNotificationItem): void {
    news.value = news.value.filter(({ id }) => id !== item.id);
    notifications.dismiss(item.id);
  }
  /** Read, and done with: the click on it is no wish to talk. */
  function dismiss(item: BrowserNotificationItem): void {
    drop(item);
    if (!composing.value) [touchedAt.value, over.value] = [0, false];
  }
  function run(item: BrowserNotificationItem): void {
    drop(item);
    item.action?.run();
  }
  /** What it is about: a conversation goes on right here, everything else has a page of its own in the window. */
  async function open(item: BrowserNotificationItem): Promise<void> {
    drop(item);
    if (item.sessionId && item.targetPath === "/") {
      const opened = await gateway.switchSession(item.sessionId).then(() => true, () => false);
      if (opened) {
        begunHere.value = true;
        composing.value = true;
        touch();
        return;
      }
    }
    openWindow(item.targetPath || "/");
  }

  // Somebody who was away finds what came: its time begins when the computer is used again.
  let looking = false;
  watch(now, async (time) => {
    if (!bridge || looking || time % 5_000 >= 1_000) return;
    const fresh = news.value.filter((item) => !item.seen);
    if (fresh.length === 0 || !seen.value) return;
    looking = true;
    const idle = await bridge.idle().catch(() => 0);
    looking = false;
    for (const item of fresh) {
      if (idle > NOBODY_THERE_S) item.until = Date.now() + NEWS_MS;
      else if (item.until - Date.now() < NEWS_MS / 2) item.seen = true;
    }
  });
  watch(() => ({ signedIn: !needsSignIn.value, unread: seen.value ? 0 : news.value.length + waiting.value.length }), (state, before) => {
    if (state.signedIn !== before?.signedIn || state.unread !== before.unread) bridge?.tell(state);
  }, { immediate: true });
  // Signed in in the app's window, which shares its storage with this page.
  watch(() => gateway.token, (token) => { if (token && !gateway.connected) gateway.connect(); });

  watch(here, (shown) => {
    bridge?.show(shown);
    if (shown) return;
    if (talking.value) void voice.toggleConversation();
    // What somebody had in front of them is no news any more. What nobody was there for stays, and is counted next to the clock.
    news.value = news.value.filter(({ seen }) => !seen);
    composing.value = false;
    begunHere.value &&= gateway.isLoading;
    // Nobody looks: the moment for a new version of this page.
    if (appUpdatePending.value && !gateway.isLoading && !draft.value.trim()) applyAppUpdate();
  }, { immediate: true });

  const side = ref<"left" | "right">("right");
  bridge?.onEvent((event) => {
    if (event.type === "called") void call(event.by);
    else if (event.type === "side") side.value = event.side;
    else if (event.type === "visible") {
      visible.value = event.visible;
      // Taken from under the pointer, it is not told that the pointer is gone.
      if (!event.visible) over.value = false;
    } else leave();
  });

  return { ...stage, here, over, side, news, composing, inTalk, surfaces, words, finalWords, tools, touch, putAwayNow, call, changeDraft, openWindow, dismiss, run, open };
}
